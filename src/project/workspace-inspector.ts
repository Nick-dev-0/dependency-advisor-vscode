import * as vscode from 'vscode';
import { inspectGradleWorkspace } from '../gradle/gradle-workspace-inspector';
import { inspectMavenWorkspace } from '../maven/maven-project-inspector';
import type { MavenProjectInspectionOptions } from '../maven/maven-project-inspector';
import type { ProjectContextStore } from './project-context-store';

// Reads the Maven projects first, which resets the store, and then adds the Gradle projects.
export async function inspectWorkspace(outputChannel: vscode.OutputChannel, projectContextStore: ProjectContextStore, options: MavenProjectInspectionOptions = {}): Promise<boolean> {
    if (!await inspectMavenWorkspace(outputChannel, projectContextStore, { ...options, showCompletionMessage: false })) {
        return false;
    }

    if (!await inspectGradleWorkspace(outputChannel, projectContextStore)) {
        return false;
    }

    const folderCount = vscode.workspace.workspaceFolders?.length ?? 0;

    if (options.showCompletionMessage !== false && folderCount > 0) {
        const tools = projectContextStore.getBuildTools();
        const found = tools.length === 0 ? 'no Maven or Gradle project' : tools.map((tool) => tool === 'maven' ? 'Maven' : 'Gradle').join(' and ') + ' project(s)';

        void vscode.window.showInformationMessage(`Dependency Advisor checked ${folderCount} workspace folder(s) and found ${found}.`);
    }

    return true;
}
