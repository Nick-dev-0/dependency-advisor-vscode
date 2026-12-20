import * as vscode from 'vscode';
import * as path from 'node:path';
import { registerMavenCentralSearchCommand } from './commands/maven-central-search-command';
import { inspectWorkspace } from './project/workspace-inspector';
import { ProjectContextStore } from './project/project-context-store';
import { clearJarIndexCache } from './maven/jar-index-cache';
import { registerAiSetupCommands } from './ai/vscode-ai-setup';
import { registerRecommendDependenciesCommand } from './commands/recommend-dependencies-command';
import { registerDependencyAdvisorPanel } from './panel/vscode-panel';

const BUILD_FILE_NAMES = new Set(['pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', 'libs.versions.toml']);
const BUILD_FILE_GLOB = '**/{pom.xml,build.gradle,build.gradle.kts,settings.gradle,settings.gradle.kts,libs.versions.toml}';

function isBuildFileUri(uri: vscode.Uri): boolean {
    return uri.scheme === 'file'
        && BUILD_FILE_NAMES.has(path.basename(uri.fsPath).toLowerCase());
}

function isBuildFileEditor(editor: vscode.TextEditor | undefined): boolean {
    return editor !== undefined && isBuildFileUri(editor.document.uri);
}

export function activate(context: vscode.ExtensionContext): void {
    console.log('Dependency Advisor is now active.');

    const projectContextStore = new ProjectContextStore();
    const jarIndexCacheDirectory = path.join(context.globalStorageUri.fsPath, 'jar-index-cache');
    const outputChannel = vscode.window.createOutputChannel('Dependency Advisor');

    context.subscriptions.push(outputChannel);

    let inspectionPromise: Promise<boolean> | undefined;
    let hasCompletedInspection = false;
    let hasTriggeredAutomaticInspection = false;
    let inspectionRevision = 0;

    const invalidateProjectContext = (): void => {
        inspectionRevision++;
        hasCompletedInspection = false;
        projectContextStore.clear();
    };

    const buildFileWatcher = vscode.workspace.createFileSystemWatcher(BUILD_FILE_GLOB);

    context.subscriptions.push(
        buildFileWatcher,
        buildFileWatcher.onDidChange(() => invalidateProjectContext()),
        buildFileWatcher.onDidCreate(() => invalidateProjectContext()),
        buildFileWatcher.onDidDelete(() => invalidateProjectContext()),
        vscode.workspace.onDidSaveTextDocument((document) => {
            if (isBuildFileUri(document.uri) && vscode.workspace.getWorkspaceFolder(document.uri)) {
                invalidateProjectContext();
            }
        }),
        vscode.workspace.onDidChangeWorkspaceFolders(() => invalidateProjectContext())
    );

    const runProjectInspection = async (force: boolean, showCompletionMessage: boolean): Promise<boolean> => {
        if (!vscode.workspace.isTrusted) {
            // Maven and Gradle run project code, so they are only started in a trusted workspace.
            if (showCompletionMessage) {
                vscode.window.showWarningMessage('Dependency Advisor does not run Maven or Gradle in an untrusted workspace. Trust this workspace to inspect the project.');
            }

            return false;
        }

        if (inspectionPromise) {
            return await inspectionPromise;
        }

        if (!force && hasCompletedInspection) {
            return true;
        }

        hasCompletedInspection = false;

        const revisionAtStart = inspectionRevision;

        const currentInspection = (async (): Promise<boolean> => {
            try {
                const inspectionCompleted = await inspectWorkspace(
                    outputChannel,
                    projectContextStore,
                    { showCompletionMessage, cacheDirectory: jarIndexCacheDirectory }
                );

                if (!inspectionCompleted) {
                    return false;
                }

                if (revisionAtStart !== inspectionRevision) {
                    projectContextStore.clear();
                    hasCompletedInspection = false;

                    vscode.window.showWarningMessage('A build file or workspace change occurred during the inspection. The inspection results were discarded. Run the command again to refresh project context.');

                    return false;
                }

                hasCompletedInspection = true;
                return true;
            } finally {
                inspectionPromise = undefined;
            }
        })();

        inspectionPromise = currentInspection;

        return await currentInspection;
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

    const clearJarCacheCommand = vscode.commands.registerCommand(
        'dependency-advisor.clearJarInspectionCache', async () => {
            try {
                await clearJarIndexCache(jarIndexCacheDirectory);
                vscode.window.showInformationMessage('Dependency Advisor: The JAR inspection cache was cleared.');
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);

                vscode.window.showErrorMessage(`Dependency Advisor: The JAR inspection cache could not be cleared. ${message}`);
            }
        }
    );

    context.subscriptions.push(inspectProjectCommand, clearJarCacheCommand);

    const aiDependencies = registerAiSetupCommands(context);

    registerRecommendDependenciesCommand(context, {
        projectContextStore,
        ensureProjectContext: () => runProjectInspection(false, false),
        ai: aiDependencies,
        outputChannel,
        state: context.globalState
    });

    registerDependencyAdvisorPanel(context, {
        projectContextStore,
        ensureProjectContext: () => runProjectInspection(false, false),
        ai: aiDependencies,
        outputChannel,
        secretsChanged: (listener) => context.secrets.onDidChange(() => listener()),
        state: context.globalState
    });

    const triggerAutomaticInspection = (editor: vscode.TextEditor | undefined): void => {
        if (hasTriggeredAutomaticInspection || !isBuildFileEditor(editor)) {
            return;
        }

        hasTriggeredAutomaticInspection = true;

        void vscode.commands.executeCommand('dependency-advisor.inspectCurrentProject').then(undefined, (error: unknown) => {
            vscode.window.showErrorMessage(`Dependency Advisor could not start the inspection: ${error instanceof Error ? error.message : String(error)}`);
        });
    };

    context.subscriptions.push(
        vscode.window.onDidChangeActiveTextEditor(triggerAutomaticInspection),
        vscode.workspace.onDidGrantWorkspaceTrust(() => {
            if (isBuildFileEditor(vscode.window.activeTextEditor)) {
                void runProjectInspection(false, false);
            }
        })
    );

    triggerAutomaticInspection(vscode.window.activeTextEditor);
}

export function deactivate(): void {}
