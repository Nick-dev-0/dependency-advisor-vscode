import * as vscode from 'vscode';
import { inspectGradleWorkspace } from '../gradle/gradle-workspace-inspector';
import { inspectMavenWorkspace } from '../maven/maven-project-inspector';
import type { MavenProjectInspectionOptions } from '../maven/maven-project-inspector';
import type { BuildTool } from '../models/project-context';
import type { InspectionOutcome } from './inspection-coordinator';
import { BUILD_TOOL_LABELS, BUILD_TOOLS } from './build-tool-choice';
import type { ProjectContextStore } from './project-context-store';

export interface WorkspaceInspectionOptions extends MavenProjectInspectionOptions {
    // The build tools to inspect. All of them when left out. The projects of the others stay as they are.
    buildTools?: readonly BuildTool[];
}

// Reads the Maven projects first and then the Gradle projects.
export async function inspectWorkspace(outputChannel: vscode.OutputChannel, projectContextStore: ProjectContextStore, options: WorkspaceInspectionOptions = {}): Promise<InspectionOutcome> {
    const buildTools = options.buildTools ?? BUILD_TOOLS;
    // An inspection of one build tool adds to the Output channel, so what the other one reported stays readable.
    const clearOutput = BUILD_TOOLS.every((tool) => buildTools.includes(tool));
    const failed: BuildTool[] = [];

    if (buildTools.includes('maven')) {
        if (!await inspectMavenWorkspace(outputChannel, projectContextStore, { ...(options.cacheDirectory === undefined ? {} : { cacheDirectory: options.cacheDirectory }), showCompletionMessage: false, clearOutput })) {
            return false;
        }
    } else {
        // The Maven inspection writes the header. Without it, this does.
        outputChannel.appendLine('');
        outputChannel.appendLine('Dependency Advisor - Current Workspace');
        outputChannel.appendLine('');
    }

    if (buildTools.includes('gradle')) {
        const result = await inspectGradleWorkspace(outputChannel, projectContextStore, options.cacheDirectory);

        if (result === 'cancelled') {
            return false;
        }

        if (result === 'failed') {
            failed.push('gradle');
        }
    }

    // Shown here, after every build tool was read, so it also opens for a workspace that only uses Gradle.
    if (vscode.workspace.getConfiguration('dependencyAdvisor').get<boolean>('showInspectionOutput', false)) {
        outputChannel.show(true);
    }

    const folderCount = vscode.workspace.workspaceFolders?.length ?? 0;

    if (options.showCompletionMessage !== false && folderCount > 0) {
        const tools = projectContextStore.getBuildTools().filter((tool) => buildTools.includes(tool));
        const found = tools.length === 0 ? `no ${buildTools.map((tool) => BUILD_TOOL_LABELS[tool]).join(' or ')} project` : tools.map((tool) => tool === 'maven' ? 'Maven' : 'Gradle').join(' and ') + ' project(s)';

        if (failed.length > 0) {
            void vscode.window.showWarningMessage('Dependency Advisor could not read the Gradle project. See the Dependency Advisor Output channel for the reason.');
        } else {
            void vscode.window.showInformationMessage(`Dependency Advisor checked ${folderCount} workspace folder(s) and found ${found}.`);
        }
    }

    return failed.length > 0 ? { retry: failed } : true;
}
