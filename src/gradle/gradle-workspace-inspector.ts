import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ProjectContextStore } from '../project/project-context-store';
import { describeLeftOut, isExcludedFile, withoutExcluded } from '../project/vscode-excluded-folders';
import { selectGradleBuilds } from './gradle-build-discovery';
import { readGradleBuild } from './gradle-build-reader';
import { describeGradleJarCompatibility } from './gradle-jar-compatibility';
import { findConfiguredExecutable } from '../maven/maven-environment';
import { findGradleWrapper, findInstalledGradle } from './gradle-runner';

type GradleApprovalChoice = 'run' | 'skip' | 'cancel';

interface GradleApprovalItem extends vscode.QuickPickItem {
    choice: 'run' | 'skip';
}

async function requestGradleApproval(): Promise<GradleApprovalChoice> {
    const selected = await vscode.window.showQuickPick<GradleApprovalItem>(
        [
            {
                label: '$(shield-check) Run Gradle Analysis',
                description: 'Read the resolved dependency tree',
                detail: 'Gradle runs the build scripts and plugins of the project and may download artifacts. Only proceed in workspaces you trust.',
                choice: 'run'
            },
            {
                label: '$(search) Skip Gradle Projects',
                description: 'Gradle projects are not read without running Gradle',
                detail: 'Recommendations will not know about the dependencies of Gradle projects.',
                choice: 'skip'
            }
        ],
        {
            title: 'Prepare Gradle Project Context',
            placeHolder: 'Choose how to prepare this workspace...',
            matchOnDescription: true,
            matchOnDetail: true
        }
    );

    return selected?.choice ?? 'cancel';
}

// 'failed' means that there are Gradle builds but not one project could be read from them.
export type GradleInspectionResult = 'done' | 'failed' | 'cancelled';

// Replaces the Gradle projects in the store and leaves the Maven projects as they are.
export async function inspectGradleWorkspace(outputChannel: vscode.OutputChannel, projectContextStore: ProjectContextStore, cacheDirectory?: string): Promise<GradleInspectionResult> {
    if (!vscode.workspace.workspaceFolders || vscode.workspace.workspaceFolders.length === 0) {
        projectContextStore.clearBuildTool('gradle');

        return 'done';
    }

    const ignored = '**/{node_modules,.gradle,build,buildSrc}/**';
    const [settingsFiles, buildFiles] = await Promise.all([
        vscode.workspace.findFiles('**/{settings.gradle,settings.gradle.kts}', ignored),
        vscode.workspace.findFiles('**/{build.gradle,build.gradle.kts}', ignored)
    ]);
    const includedSettings = withoutExcluded(settingsFiles);
    const includedBuilds = withoutExcluded(buildFiles);
    const leftOutFiles = settingsFiles.length - includedSettings.length + buildFiles.length - includedBuilds.length;
    const builds = selectGradleBuilds(includedSettings.map((file) => file.fsPath), includedBuilds.map((file) => file.fsPath));

    if (leftOutFiles > 0) {
        outputChannel.appendLine(describeLeftOut(leftOutFiles, 'Gradle file'));
    }

    if (builds.length === 0) {
        projectContextStore.clearBuildTool('gradle');

        return 'done';
    }

    outputChannel.appendLine(`Found ${builds.length} Gradle build(s).`);
    outputChannel.appendLine('');

    const approval = await requestGradleApproval();

    // Cancelling leaves the projects that were read before as they are.
    if (approval === 'cancel') {
        return 'cancelled';
    }

    projectContextStore.clearBuildTool('gradle');

    if (approval === 'skip') {
        outputChannel.appendLine('Gradle projects were skipped.');
        outputChannel.appendLine('');

        return 'done';
    }

    let leftOutProjects = 0;

    for (const build of builds) {
        const projectDirectory = build.directory;
        const buildUri = vscode.Uri.file(build.file);
        const workspaceFolder = vscode.workspace.getWorkspaceFolder(buildUri);

        outputChannel.appendLine(`Gradle build: ${build.file}`);

        if (!workspaceFolder) {
            outputChannel.appendLine('Could not determine the workspace folder for this build.');
            outputChannel.appendLine('');
            continue;
        }

        const configuredGradle = vscode.workspace.getConfiguration('dependencyAdvisor').get<string>('gradle.path', '').trim();
        let gradle: string | undefined;
        let source = 'Gradle from your settings';

        if (configuredGradle !== '') {
            gradle = await findConfiguredExecutable(configuredGradle);
        } else {
            gradle = await findGradleWrapper(projectDirectory, workspaceFolder.uri.fsPath);
            source = 'Gradle wrapper';

            if (gradle === undefined) {
                gradle = await findInstalledGradle(workspaceFolder.uri.fsPath);
                source = 'Installed Gradle';
            }
        }

        if (gradle === undefined) {
            outputChannel.appendLine(configuredGradle === ''
                ? 'No Gradle wrapper or installed Gradle was found. Install Gradle or add a wrapper, then inspect again.'
                : `The Gradle path in your settings is not a file that can be run. ${configuredGradle}`);
            outputChannel.appendLine('');
            continue;
        }

        outputChannel.appendLine(`${source}: ${gradle}`);

        try {
            // Gradle can take minutes on the first run, so the person is shown that it is still working.
            await vscode.window.withProgress(
                {
                    location: vscode.ProgressLocation.Notification,
                    title: `Dependency Advisor: Analyzing ${path.basename(projectDirectory)}`,
                    cancellable: false
                },
                async (progress) => {
                    progress.report({ message: 'Reading the Gradle dependencies. The first run can take a while.' });

                    const read = await readGradleBuild(gradle, projectDirectory);

                    read.notes.forEach((line) => outputChannel.appendLine(line));

                    // Gradle reads every module of a build. Those in excluded folders are not kept.
                    const kept = read.projects.filter((project) => !isExcludedFile(vscode.Uri.file(project.buildFile)));
                    const dropped = read.projects.length - kept.length;

                    if (dropped > 0) {
                        leftOutProjects += dropped;
                        outputChannel.appendLine(describeLeftOut(dropped, 'Gradle project'));
                    }

                    for (const project of kept) {
                        projectContextStore.add(project.buildFile, project.context);
                        project.description.forEach((line) => outputChannel.appendLine(line));

                        // A problem with a JAR must not lose the project that was already read.
                        try {
                            const lines = await describeGradleJarCompatibility(project.artifacts, project.context.javaTargetVersion, {
                                ...(cacheDirectory === undefined ? {} : { cacheDirectory }),
                                targetMayBeGradleJdk: project.context.javaConfiguration === 'compatibility-or-gradle-jdk',
                                onProgress: (completed, total) => progress.report({ message: `Inspecting dependency JARs of ${project.context.project.name} (${completed}/${total})...` })
                            });

                            lines.forEach((line) => outputChannel.appendLine(line));
                        } catch (error) {
                            outputChannel.appendLine(`Dependency JAR inspection failed. ${error instanceof Error ? error.message : String(error)}`);
                        }
                    }
                }
            );
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);

            outputChannel.appendLine(`Gradle could not be read. ${message}`);
        }

        outputChannel.appendLine('');
    }

    return projectContextStore.getBuildTools().includes('gradle') || leftOutProjects > 0 ? 'done' : 'failed';
}
