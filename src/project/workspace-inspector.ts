import * as vscode from 'vscode';
import { inspectGradleWorkspace } from '../gradle/gradle-workspace-inspector';
import { inspectMavenWorkspace } from '../maven/maven-project-inspector';
import type { MavenProjectInspectionOptions } from '../maven/maven-project-inspector';
import type { BuildTool } from '../models/project-context';
import { BUILD_TOOL_LABELS, BUILD_TOOLS } from './build-tool-choice';
import type { ProjectContextStore } from './project-context-store';

export interface WorkspaceInspectionOptions extends MavenProjectInspectionOptions {
    // The build tools to inspect. All of them when left out. The projects of the others stay as they are.
    buildTools?: readonly BuildTool[];
}

// Reads the Maven projects first and then the Gradle projects.
export async function inspectWorkspace(outputChannel: vscode.OutputChannel, projectContextStore: ProjectContextStore, options: WorkspaceInspectionOptions = {}): Promise<boolean> {
    const buildTools = options.buildTools ?? BUILD_TOOLS;

    if (buildTools.includes('maven')) {
        if (!await inspectMavenWorkspace(outputChannel, projectContextStore, { ...(options.cacheDirectory === undefined ? {} : { cacheDirectory: options.cacheDirectory }), showCompletionMessage: false })) {
            return false;
        }
    } else {
        // The Maven inspection clears the Output channel and writes the header. Without it, this does.
        outputChannel.clear();
        outputChannel.appendLine('Dependency Advisor - Current Workspace');
        outputChannel.appendLine('');
    }

    if (buildTools.includes('gradle') && !await inspectGradleWorkspace(outputChannel, projectContextStore)) {
        return false;
    }

    const folderCount = vscode.workspace.workspaceFolders?.length ?? 0;

    if (options.showCompletionMessage !== false && folderCount > 0) {
        const tools = projectContextStore.getBuildTools().filter((tool) => buildTools.includes(tool));
        const found = tools.length === 0 ? `no ${buildTools.map((tool) => BUILD_TOOL_LABELS[tool]).join(' or ')} project` : tools.map((tool) => tool === 'maven' ? 'Maven' : 'Gradle').join(' and ') + ' project(s)';

        void vscode.window.showInformationMessage(`Dependency Advisor checked ${folderCount} workspace folder(s) and found ${found}.`);
    }

    return true;
}
