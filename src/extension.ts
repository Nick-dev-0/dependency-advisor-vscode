
import * as vscode from 'vscode';
import * as path from 'node:path';
import { registerMavenCentralSearchCommand } from './commands/maven-central-search-command';
import { inspectMavenWorkspace } from './maven/maven-project-inspector';
import { MavenProjectContextStore } from './maven/maven-project-context-store';

function isPomEditor(editor: vscode.TextEditor | undefined): boolean {
    return editor !== undefined
        && editor.document.uri.scheme === 'file'
        && path.basename(editor.document.uri.fsPath).toLowerCase() === 'pom.xml';
}

export function activate(context: vscode.ExtensionContext): void {
    console.log('Dependency Advisor is now active.');

    const projectContextStore = new MavenProjectContextStore();
    const outputChannel = vscode.window.createOutputChannel('Dependency Advisor');

    context.subscriptions.push(outputChannel);

    let inspectionPromise: Promise<boolean> | undefined;
    let hasCompletedInspection = false;
    let hasTriggeredAutomaticInspection = false;

    const runProjectInspection = async (force: boolean, showCompletionMessage: boolean): Promise<boolean> => {
    if (inspectionPromise) {
        return await inspectionPromise;
    }

    if (!force && hasCompletedInspection) {
        return true;
    }

    hasCompletedInspection = false;

    const currentInspection = inspectMavenWorkspace(
        outputChannel,
        projectContextStore,
        { showCompletionMessage }
    );

    inspectionPromise = currentInspection;

    try {
        const inspectionCompleted = await currentInspection;
        hasCompletedInspection = inspectionCompleted;
        return inspectionCompleted;
    } finally {
        inspectionPromise = undefined;
    }
};

    registerMavenCentralSearchCommand(
        context,
        projectContextStore,
        () => runProjectInspection(false, false)
    );

    const inspectProjectCommand = vscode.commands.registerCommand(
        'dependency-advisor.inspectCurrentProject', async () => {
            hasTriggeredAutomaticInspection = true;
            await runProjectInspection(true, true);
        }
    );

    context.subscriptions.push(inspectProjectCommand);

    const triggerAutomaticInspection = (editor: vscode.TextEditor | undefined): void => {
        if (hasTriggeredAutomaticInspection || !isPomEditor(editor)) {
            return;
        }

        hasTriggeredAutomaticInspection = true;

        void vscode.commands.executeCommand('dependency-advisor.inspectCurrentProject').then(undefined, (error: unknown) => {
            vscode.window.showErrorMessage(`Dependency Advisor could not start the inspection: ${error instanceof Error ? error.message : String(error)}`);
        });
    };

    context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(triggerAutomaticInspection));

    triggerAutomaticInspection(vscode.window.activeTextEditor);
}

export function deactivate(): void {}
