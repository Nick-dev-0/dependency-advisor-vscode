import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ProjectContextStore } from '../project/project-context-store';
import { selectGradleModules } from './gradle-module-selection';
import { selectGradleBuilds } from './gradle-build-discovery';
import { describeGradleInspection } from './gradle-inspection-text';
import { createProjectContextFromGradle } from './gradle-project-context';
import { detectGradleBuildStyle, findGradleWrapper, readGradleReport } from './gradle-runner';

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

// Replaces the Gradle projects in the store and leaves the Maven projects as they are.
export async function inspectGradleWorkspace(outputChannel: vscode.OutputChannel, projectContextStore: ProjectContextStore): Promise<boolean> {
    if (!vscode.workspace.workspaceFolders || vscode.workspace.workspaceFolders.length === 0) {
        projectContextStore.clearBuildTool('gradle');

        return true;
    }

    const ignored = '**/{node_modules,.gradle,build,buildSrc}/**';
    const [settingsFiles, buildFiles] = await Promise.all([
        vscode.workspace.findFiles('**/{settings.gradle,settings.gradle.kts}', ignored),
        vscode.workspace.findFiles('**/{build.gradle,build.gradle.kts}', ignored)
    ]);
    const builds = selectGradleBuilds(settingsFiles.map((file) => file.fsPath), buildFiles.map((file) => file.fsPath));

    if (builds.length === 0) {
        projectContextStore.clearBuildTool('gradle');

        return true;
    }

    outputChannel.appendLine(`Found ${builds.length} Gradle build(s).`);
    outputChannel.appendLine('');

    const approval = await requestGradleApproval();

    // Cancelling leaves the projects that were read before as they are.
    if (approval === 'cancel') {
        return false;
    }

    projectContextStore.clearBuildTool('gradle');

    if (approval === 'skip') {
        outputChannel.appendLine('Gradle projects were skipped.');
        outputChannel.appendLine('');

        return true;
    }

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

        const wrapper = await findGradleWrapper(projectDirectory, workspaceFolder.uri.fsPath);

        if (wrapper === undefined) {
            outputChannel.appendLine('No Gradle wrapper was found. Add one with "gradle wrapper" and inspect again.');
            outputChannel.appendLine('');
            continue;
        }

        outputChannel.appendLine(`Gradle wrapper: ${wrapper}`);

        try {
            const report = await readGradleReport(wrapper, projectDirectory);
            const selection = await selectGradleModules(report, projectDirectory);

            for (const failure of report.failed) {
                outputChannel.appendLine(`Gradle project ${failure.path} could not be read. ${failure.message}`);
            }

            selection.skipped.forEach((line) => outputChannel.appendLine(line));

            if (selection.selected.length === 0) {
                outputChannel.appendLine('No Gradle project with the Java plugin was found in this build.');
            }

            for (const { module, buildFile, directory } of selection.selected) {
                const projectContext = createProjectContextFromGradle(module, await detectGradleBuildStyle(directory));

                projectContextStore.add(buildFile, projectContext);
                describeGradleInspection(module, projectContext).forEach((line) => outputChannel.appendLine(line));
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);

            outputChannel.appendLine(`Gradle could not be read. ${message}`);
        }

        outputChannel.appendLine('');
    }

    return true;
}
