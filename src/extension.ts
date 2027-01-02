import * as vscode from 'vscode';
import * as path from 'node:path';
import { registerMavenCentralSearchCommand } from './commands/maven-central-search-command';
import { inspectWorkspace } from './project/workspace-inspector';
import { AutomaticInspectionTracker } from './project/automatic-inspection';
import { BUILD_TOOLS, buildToolOfPath } from './project/build-tool-choice';
import { detectWorkspaceBuildTools } from './project/workspace-build-tools';
import { InspectionCoordinator } from './project/inspection-coordinator';
import { ProjectContextStore } from './project/project-context-store';
import type { BuildTool } from './models/project-context';
import { clearJarIndexCache } from './maven/jar-index-cache';
import { registerAiSetupCommands } from './ai/vscode-ai-setup';
import { registerRecommendDependenciesCommand } from './commands/recommend-dependencies-command';
import { registerDependencyAdvisorPanel } from './panel/vscode-panel';
import { IgnoredFindings } from './security/ignored-findings';
import { AUTOMATIC_CHECK_SETTING, isAutomaticCheckOn, registerAutomaticCheck } from './security/vscode-automatic-check';
import type { AutomaticCheck } from './security/vscode-automatic-check';
import { VulnerabilityCache } from './security/vulnerability-cache';
import { BuildFileWarnings } from './security/vscode-build-file-warnings';
import { registerLicenseCheckCommand } from './license/license-command';
import { registerSbomExportCommand } from './sbom/sbom-command';
import { EXCLUDED_FOLDERS_SETTING } from './project/vscode-excluded-folders';

const BUILD_FILE_GLOB = '**/{pom.xml,build.gradle,build.gradle.kts,settings.gradle,settings.gradle.kts,libs.versions.toml,package.json,package-lock.json,npm-shrinkwrap.json,pnpm-lock.yaml,yarn.lock}';

function buildToolOfUri(uri: vscode.Uri): BuildTool | undefined {
    return buildToolOfPath(vscode.workspace.asRelativePath(uri, false));
}

function isBuildFileUri(uri: vscode.Uri): boolean {
    return uri.scheme === 'file' && buildToolOfUri(uri) !== undefined;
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
    let automaticCheck: AutomaticCheck | undefined;
    let refreshNpm: (() => void) | undefined;
    // Stays set while an npm read is being redone, so another save still counts.
    let npmWasRead = false;

    const coordinator = new InspectionCoordinator(
        projectContextStore,
        async (buildTools, showCompletionMessage, quiet) => {
            const done = automaticCheck?.reading(buildTools);
            const outcome = await inspectWorkspace(outputChannel, projectContextStore, { buildTools, showCompletionMessage, quiet, cacheDirectory: jarIndexCacheDirectory });

            if (outcome !== false) {
                const retry = outcome === true ? [] : outcome.retry;

                done?.(projectContextStore.getBuildTools().filter((tool) => !retry.includes(tool)));
                npmWasRead ||= buildTools.includes('npm');
            }

            return outcome;
        },
        () => {
            vscode.window.showWarningMessage('A build file or workspace change occurred during the inspection. The inspection results were discarded. Run the command again to refresh project context.');
        }
    );

    // Tells the panel that a build tool may have appeared or gone, so it can offer the right choice.
    const buildFilesAddedOrRemoved = new vscode.EventEmitter<void>();

    const buildFileWatcher = vscode.workspace.createFileSystemWatcher(BUILD_FILE_GLOB);
    const invalidateFile = (uri: vscode.Uri, addedOrRemoved: boolean): void => {
        const buildTool = buildToolOfUri(uri);

        // Installing packages changes many files under node_modules, which are not build files of the person.
        if (buildTool === undefined) {
            return;
        }

        automaticCheck?.changed(buildTool);
        coordinator.invalidate(buildTool);

        // npm projects are only read from their files, so they can be read again without asking.
        if (buildTool === 'npm' && npmWasRead) {
            refreshNpm?.();
        }

        // A package.json only counts once it declares a dependency, so a change to it can add or remove npm.
        if (addedOrRemoved || buildTool === 'npm') {
            buildFilesAddedOrRemoved.fire();
        }
    };

    // The excluded folders or the workspace folders changed, so every project has to be read again.
    const forgetProjects = (): void => {
        BUILD_TOOLS.forEach((tool) => automaticCheck?.changed(tool));
        coordinator.invalidate();

        if (npmWasRead) {
            refreshNpm?.();
        }

        buildFilesAddedOrRemoved.fire();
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
        vscode.workspace.onDidChangeConfiguration((event) => {
            // What was read before may hold a folder that is now left out, or miss one that is back.
            if (event.affectsConfiguration(EXCLUDED_FOLDERS_SETTING)) {
                forgetProjects();
            }

            // Turned back on, so npm projects that changed in the meantime are read now.
            if (event.affectsConfiguration(AUTOMATIC_CHECK_SETTING) && npmWasRead) {
                refreshNpm?.();
            }
        }),
        vscode.workspace.onDidChangeWorkspaceFolders(forgetProjects)
    );

    // Without build tools, every one of them is inspected. With them, only those.
    const runProjectInspection = async (buildTools: readonly BuildTool[] | undefined, force: boolean, showCompletionMessage: boolean): Promise<boolean> => {
        if (!vscode.workspace.isTrusted) {
            const wanted = buildTools ?? BUILD_TOOLS;

            // Maven and Gradle run project code, so they are only started in a trusted workspace.
            if (showCompletionMessage && wanted.some((tool) => tool !== 'npm')) {
                const found = await detectWorkspaceBuildTools();

                if (!found.includes('npm') || found.some((tool) => tool !== 'npm')) {
                    vscode.window.showWarningMessage('Dependency Advisor does not run Maven or Gradle in an untrusted workspace. Trust this workspace to inspect the project.');
                }
            }

            // npm projects are only read from their files, which is fine without trust.
            if (!wanted.includes('npm') || !await coordinator.ensure({ buildTools: ['npm'], force, showCompletionMessage })) {
                return false;
            }

            // A request that also needs Maven or Gradle projects is not answered with the npm ones alone.
            const others = (await detectWorkspaceBuildTools()).filter((tool) => tool !== 'npm' && wanted.includes(tool));

            return others.length === 0 && projectContextStore.getBuildTools().includes('npm');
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

    registerSbomExportCommand(context, {
        projectContextStore,
        ensureProjectContext: () => runProjectInspection(undefined, false, false),
        state: context.globalState
    });

    const ignoredFindings = new IgnoredFindings(context.workspaceState);
    const buildFileWarnings = new BuildFileWarnings(ignoredFindings);

    context.subscriptions.push(buildFileWarnings);

    const panel = registerDependencyAdvisorPanel(context, {
        checked: () => automaticCheck?.request(),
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

    automaticCheck = registerAutomaticCheck(context, {
        projectContextStore,
        consent: aiDependencies.consent,
        cache: new VulnerabilityCache(context.globalState),
        ignoredFindings,
        buildFileWarnings,
        outputChannel,
        showResults: () => panel.checkAll()
    });
    ignoredFindings.onChange = () => automaticCheck?.request();

    // Installing changes several files one after another, so the read waits until they settle.
    let npmTimer: ReturnType<typeof setTimeout> | undefined;

    refreshNpm = () => {
        clearTimeout(npmTimer);
        npmTimer = setTimeout(() => {
            if (isAutomaticCheckOn()) {
                coordinator.ensure({ buildTools: ['npm'], quiet: true }).then(undefined, (error: unknown) => {
                    outputChannel.appendLine(`Reading the npm projects again failed. ${error instanceof Error ? error.message : String(error)}`);
                });
            }
        }, 2_000);
    };
    context.subscriptions.push({ dispose: () => clearTimeout(npmTimer) });

    // Opening a build file reads the projects of its own build tool, once. The other build tool is read when its own file is opened or when it is needed.
    const triggerAutomaticInspection = (editor: vscode.TextEditor | undefined): void => {
        if (editor === undefined || !isBuildFileEditor(editor)) {
            return;
        }

        const buildTool = buildToolOfUri(editor.document.uri);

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
