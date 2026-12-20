import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ProjectContextStore } from '../project/project-context-store';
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

// Adds the Gradle projects to the store. The Maven inspection runs first and sets the store.
export async function inspectGradleWorkspace(outputChannel: vscode.OutputChannel, projectContextStore: ProjectContextStore): Promise<boolean> {
    if (!vscode.workspace.workspaceFolders || vscode.workspace.workspaceFolders.length === 0) {
        return true;
    }

    const settingsFiles = await vscode.workspace.findFiles('**/{settings.gradle,settings.gradle.kts}', '**/{node_modules,.gradle,build,buildSrc}/**');

    if (settingsFiles.length === 0) {
        return true;
    }

    outputChannel.appendLine(`Found ${settingsFiles.length} Gradle build(s).`);
    outputChannel.appendLine('');

    const approval = await requestGradleApproval();

    if (approval === 'cancel') {
        return false;
    }

    if (approval === 'skip') {
        outputChannel.appendLine('Gradle projects were skipped.');
        outputChannel.appendLine('');

        return true;
    }

    for (const settingsFile of settingsFiles) {
        const projectDirectory = path.dirname(settingsFile.fsPath);
        const workspaceFolder = vscode.workspace.getWorkspaceFolder(settingsFile);

        outputChannel.appendLine(`Gradle build: ${settingsFile.fsPath}`);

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
            const [report, style] = await Promise.all([readGradleReport(wrapper, projectDirectory), detectGradleBuildStyle(projectDirectory)]);
            const projectContext = createProjectContextFromGradle(report, style);

            projectContextStore.add(settingsFile.fsPath, projectContext);
            describeGradleInspection(report, projectContext).forEach((line) => outputChannel.appendLine(line));
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);

            outputChannel.appendLine(`Gradle could not be read. ${message}`);
        }

        outputChannel.appendLine('');
    }

    return true;
}
