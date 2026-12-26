import * as vscode from 'vscode';
import * as path from 'node:path';
import { registerMavenCentralSearchCommand } from './commands/maven-central-search-command';
import { inspectWorkspace } from './project/workspace-inspector';
import { AutomaticInspectionTracker } from './project/automatic-inspection';
import { buildToolOfFile } from './project/build-tool-choice';
import { InspectionCoordinator } from './project/inspection-coordinator';
import { ProjectContextStore } from './project/project-context-store';
import type { BuildTool } from './models/project-context';
import { clearJarIndexCache } from './maven/jar-index-cache';
import { registerAiSetupCommands } from './ai/vscode-ai-setup';
import { registerRecommendDependenciesCommand } from './commands/recommend-dependencies-command';
import { registerDependencyAdvisorPanel } from './panel/vscode-panel';
import { IgnoredFindings } from './security/ignored-findings';
import { BuildFileWarnings } from './security/vscode-build-file-warnings';
import { registerLicenseCheckCommand } from './license/license-command';

const BUILD_FILE_GLOB = '**/{pom.xml,build.gradle,build.gradle.kts,settings.gradle,settings.gradle.kts,libs.versions.toml}';

function isBuildFileUri(uri: vscode.Uri): boolean {
    return uri.scheme === 'file'
        && buildToolOfFile(path.basename(uri.fsPath)) !== undefined;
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

    const automaticInspection = new AutomaticInspectionTracker();

    const coordinator = new InspectionCoordinator(
        projectContextStore,
        (buildTools, showCompletionMessage) => inspectWorkspace(outputChannel, projectContextStore, { buildTools, showCompletionMessage, cacheDirectory: jarIndexCacheDirectory }),
        () => {
            vscode.window.showWarningMessage('A build file or workspace change occurred during the inspection. The inspection results were discarded. Run the command again to refresh project context.');
        }
    );

    // Tells the panel that a build tool may have appeared or gone, so it can offer the right choice.
    const buildFilesAddedOrRemoved = new vscode.EventEmitter<void>();

    const buildFileWatcher = vscode.workspace.createFileSystemWatcher(BUILD_FILE_GLOB);
    const invalidateFile = (uri: vscode.Uri, addedOrRemoved: boolean): void => {
        coordinator.invalidate(buildToolOfFile(path.basename(uri.fsPath)));

        if (addedOrRemoved) {
            buildFilesAddedOrRemoved.fire();
        }
    };

    context.subscriptions.push(
        buildFilesAddedOrRemoved,
        buildFileWatcher,
        buildFileWatcher.onDidChange((uri) => invalidateFile(uri, false)),
        buildFileWatcher.onDidCreate((uri) => invalidateFile(uri, true)),
        buildFileWatcher.onDidDelete((uri) => invalidateFile(uri, true)),
        vscode.workspace.onDidSaveTextDocument((document) => {
            if (isBuildFileUri(document.uri) && vscode.workspace.getWorkspaceFolder(document.uri)) {
                invalidateFile(document.uri, false);
            }
        }),
        vscode.workspace.onDidChangeWorkspaceFolders(() => {
            coordinator.invalidate();
            buildFilesAddedOrRemoved.fire();
        })
    );

    // Without build tools, every one of them is inspected. With them, only those.
    const runProjectInspection = async (buildTools: readonly BuildTool[] | undefined, force: boolean, showCompletionMessage: boolean): Promise<boolean> => {
        if (!vscode.workspace.isTrusted) {
            // Maven and Gradle run project code, so they are only started in a trusted workspace.
            if (showCompletionMessage) {
                vscode.window.showWarningMessage('Dependency Advisor does not run Maven or Gradle in an untrusted workspace. Trust this workspace to inspect the project.');
            }

            return false;
        }

        return await coordinator.ensure({ ...(buildTools === undefined ? {} : { buildTools }), force, showCompletionMessage });
    };

    registerMavenCentralSearchCommand(
        context,
        projectContextStore,
        () => runProjectInspection(undefined, false, false)
    );

    const inspectProjectCommand = vscode.commands.registerCommand(
        'dependency-advisor.inspectCurrentProject', async () => {
            automaticInspection.markAllStarted();
            await runProjectInspection(undefined, true, true);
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
        ensureProjectContext: () => runProjectInspection(undefined, false, false),
        ai: aiDependencies,
        outputChannel,
        state: context.globalState
    });

    registerLicenseCheckCommand(context, {
        projectContextStore,
        ensureProjectContext: () => runProjectInspection(undefined, false, false),
        confirm: (disclosure) => aiDependencies.ui.confirmDisclosure(disclosure),
        outputChannel,
        state: context.globalState
    });

    const ignoredFindings = new IgnoredFindings(context.workspaceState);
    const buildFileWarnings = new BuildFileWarnings(ignoredFindings);

    context.subscriptions.push(buildFileWarnings);

    registerDependencyAdvisorPanel(context, {
        buildFileWarnings,
        ignoredFindings,
        projectContextStore,
        ensureProjectContext: (buildTool) => runProjectInspection(buildTool === undefined ? undefined : [buildTool], false, false),
        buildFilesAddedOrRemoved: buildFilesAddedOrRemoved.event,
        ai: aiDependencies,
        outputChannel,
        secretsChanged: (listener) => context.secrets.onDidChange(() => listener()),
        state: context.globalState
    });

    // Opening a build file reads the projects of its own build tool, once. The other build tool is read when its own file is opened or when it is needed.
    const triggerAutomaticInspection = (editor: vscode.TextEditor | undefined): void => {
        if (editor === undefined || !isBuildFileEditor(editor)) {
            return;
        }

        const buildTool = buildToolOfFile(path.basename(editor.document.uri.fsPath));

        if (buildTool === undefined) {
            return;
        }

        const decision = automaticInspection.decide(buildTool, vscode.workspace.isTrusted);

        if (decision.showUntrustedNotice) {
            vscode.window.showWarningMessage('Dependency Advisor does not run Maven or Gradle in an untrusted workspace. Trust this workspace to inspect the project.');
        }

        if (!decision.start) {
            return;
        }

        runProjectInspection([buildTool], false, true).then(undefined, (error: unknown) => {
            vscode.window.showErrorMessage(`Dependency Advisor could not start the inspection: ${error instanceof Error ? error.message : String(error)}`);
        });
    };

    context.subscriptions.push(
        vscode.window.onDidChangeActiveTextEditor(triggerAutomaticInspection),
        vscode.workspace.onDidGrantWorkspaceTrust(() => triggerAutomaticInspection(vscode.window.activeTextEditor))
    );

    triggerAutomaticInspection(vscode.window.activeTextEditor);
}

export function deactivate(): void {}
