import * as path from 'node:path';
import * as vscode from 'vscode';
import { ProviderError, isProviderError } from '../ai/chat-provider';
import { prepareChatProvider } from '../ai/chat-provider-factory';
import { findAiProvider } from '../ai/ai-providers';
import type { AiSetupDependencies } from '../ai/ai-setup';
import { createProjectSummary, formatProjectSummary } from '../ai/project-summary';
import type { BuildTool } from '../models/project-context';
import { detectWorkspaceBuildTools } from '../project/workspace-build-tools';
import { chooseProject, conversationKey, createRecommendationSources, createUpgradeAdviceDependencies, ensureConsent, readSummaryLimit } from '../commands/recommend-dependencies-command';
import { describeAdvisorError, formatResultForOutput, formatRunStartedForOutput } from '../commands/recommendation-display';
import type { ProjectContextStore } from '../project/project-context-store';
import { raceWithAbort } from '../recommend/concurrency';
import { libraryLabel } from '../security/vulnerability-types';
import { runLicenseCheck } from '../license/license-command';
import { OsvClient, OsvError } from '../security/osv-client';
import { ensureNpmRegistryConsent, NpmRegistryClient } from '../npm/npm-registry';
import type { OsvCoordinate } from '../security/osv-client';
import { ensureOsvConsent } from '../security/osv-consent';
import type { BuildFileWarnings } from '../security/vscode-build-file-warnings';
import { collectOtherVersions, collectProjectDependencies } from '../security/project-dependencies';
import type { ProjectContext } from '../models/project-context';
import { withoutIgnored } from '../security/ignored-findings';
import { readSharedIgnoreList } from '../security/shared-ignore-list';
import { sharedIgnoreFolder } from '../security/vscode-build-file-warnings';
import type { IgnoredFindings } from '../security/ignored-findings';
import { adviseUpgrades } from '../security/upgrade-advice';
import type { ProjectDependencies } from '../security/project-dependencies';
import { VulnerabilityCache } from '../security/vulnerability-cache';
import { checkVulnerabilities } from '../security/vulnerability-check';
import { createArtifactView, createProjectView, createWorkspaceView, formatVulnerabilityLines } from '../security/vulnerability-display';
import type { CheckedProject } from '../security/vulnerability-display';
import { listProjects, reportForProject, uniqueCoordinates } from '../security/check-all-projects';
import type { StateStore } from '../ai/ai-consent';
import { recommendDependencies } from '../recommend/dependency-advisor';
import { describeSummarySize } from '../recommend/summary-limit';
import { PanelController } from './panel-controller';
import type { LicenseOutcome, PanelActions, PanelCommand, RecommendOutcome, VulnerabilityOutcome } from './panel-controller';
import { createNonce, createPanelHtml } from './panel-html';
import { parseWebviewMessage } from './panel-protocol';
import { createAiStatusView } from './panel-view';

const BUILD_FILES_DEBOUNCE_MS = 500;

export const PANEL_VIEW_ID = 'dependencyAdvisor.panel';

export interface PanelOptions {
    projectContextStore: ProjectContextStore;
    // Inspects the given build tool only. Every build tool when none is given.
    ensureProjectContext: (buildTool: BuildTool | undefined) => Promise<boolean>;
    // Fires when a build file was added or deleted or the workspace folders changed.
    buildFilesAddedOrRemoved: vscode.Event<void>;
    ai: AiSetupDependencies;
    outputChannel: vscode.OutputChannel;
    secretsChanged: (listener: () => void) => vscode.Disposable;
    state: StateStore;
    buildFileWarnings: BuildFileWarnings;
    ignoredFindings: IgnoredFindings;
    // Called after a vulnerability check, so the status bar can show its result.
    checked?: () => void;
}

const COMMANDS: Record<PanelCommand, string> = {
    setUp: 'dependency-advisor.setUpAiProvider',
    removeKey: 'dependency-advisor.removeAiApiKey',
    testConnection: 'dependency-advisor.testAiConnection',
    openSettings: 'dependency-advisor.openAiSettings'
};

function createActions(options: PanelOptions): PanelActions {
    const { ai, outputChannel } = options;
    const osv = new OsvClient();
    const cache = new VulnerabilityCache(options.state);
    let lastChecked: ProjectContext | undefined;

    // Every library version is asked about once. Ignored findings, advice and warnings are still worked out for each project.
    const checkAllProjects = async (signal: AbortSignal): Promise<VulnerabilityOutcome> => {
        if (!await options.ensureProjectContext(undefined)) {
            return { kind: 'failed', message: 'The projects could not be inspected. See the Dependency Advisor Output channel for details.' };
        }

        const contexts = options.projectContextStore.getAll();
        const projects = listProjects(contexts, (buildFile) => vscode.workspace.asRelativePath(path.dirname(buildFile)));
        const coordinates = uniqueCoordinates(projects);

        if (coordinates.length === 0) {
            return { kind: 'failed', message: projects.length === 0 ? 'No project could be read. See the Dependency Advisor Output channel for details.' : 'The projects have no dependencies to check.' };
        }

        if (signal.aborted) {
            return { kind: 'cancelled' };
        }

        try {
            const found = await raceWithAbort(checkVulnerabilities(osv, coordinates, { cache, signal }), signal, () => new OsvError('The check was cancelled.'));
            const own = options.ignoredFindings.list();
            const otherNotes = new Set<string>();
            const checked: CheckedProject[] = [];
            let npm: NpmRegistryClient | undefined;
            let npmAsked = false;
            let marked = 0;
            let notPlaced = 0;

            for (const { name, buildFile, context, project } of projects) {
                const shared = await readSharedIgnoreList(sharedIgnoreFolder(buildFile), vscode.workspace.isTrusted);
                const part = reportForProject(found, project, shared.findings, own);
                let advice: Map<string, string[]> | undefined;

                shared.notes.forEach((note) => otherNotes.add(note));

                if (part.report.checks.some((check) => check.status === 'checked' && check.vulnerabilities.length > 0)) {
                    // Advice is an extra, so a problem with it never loses the result of the check.
                    try {
                        if (context.buildTool === 'npm' && !npmAsked) {
                            npmAsked = true;
                            npm = await ensureNpmRegistryConsent(ai.consent, (disclosure) => ai.ui.confirmDisclosure(disclosure)) ? new NpmRegistryClient() : undefined;

                            if (npm === undefined) {
                                otherNotes.add('Newer releases were not looked up, because you did not allow the npm registry.');
                            }
                        }

                        advice = await raceWithAbort(
                            adviseUpgrades(createUpgradeAdviceDependencies(osv, options.state, context.buildTool === 'npm' ? npm : undefined), part.report, project.dependencies, {
                                cache,
                                ignored: [...shared.findings, ...own],
                                signal,
                                ...(context.javaTargetVersion === undefined ? {} : { javaTarget: context.javaTargetVersion }),
                                otherVersions: collectOtherVersions(contexts.values(), context)
                            }),
                            signal,
                            () => new OsvError('The check was cancelled.')
                        );
                    } catch (error) {
                        if (signal.aborted) {
                            return { kind: 'cancelled' };
                        }

                        outputChannel.appendLine(`Upgrade advice could not be worked out for ${name}. ${error instanceof Error ? error.message : String(error)}`);
                    }
                }

                const warnings = await options.buildFileWarnings.show(buildFile, context, project, part.report, advice);

                marked += warnings.marked;
                notPlaced += warnings.notPlaced;
                checked.push({ name, project, ...part, ...(advice === undefined ? {} : { advice }) });
            }

            const view = createWorkspaceView(checked);

            view.notes.push(...otherNotes);

            if (marked > 0) {
                view.notes.push('Warnings were added to your build files. See the Problems panel.');
            }

            if (notPlaced > 0) {
                view.notes.push('Some findings could not be matched to a line of a build file.');
            }

            formatVulnerabilityLines('All projects', view).forEach((line) => outputChannel.appendLine(line));

            return { kind: 'result', view };
        } catch (error) {
            if (signal.aborted) {
                return { kind: 'cancelled' };
            }

            const message = error instanceof Error ? error.message : 'Something went wrong.';

            outputChannel.appendLine(`Vulnerability check failed. ${message}`);

            return { kind: 'failed', message: `The check could not be completed. ${message}` };
        }
    };

    return {
        async readStatus() {
            const settings = ai.configuration.read();
            const provider = findAiProvider(settings.provider ?? 'openai');
            const hasStoredKey = provider === undefined ? false : await ai.keys.has(provider.id);

            return createAiStatusView({ settings, hasStoredKey });
        },
        readBuildTools: detectWorkspaceBuildTools,
        async runCommand(command) {
            await vscode.commands.executeCommand(COMMANDS[command]);
        },
        async recommend(question, signal, conversation, buildTool): Promise<RecommendOutcome> {
            const prepared = await prepareChatProvider(ai.configuration.read(), ai.keys);

            if (!prepared.ok) {
                return { kind: 'not-ready', message: prepared.problems.join(' ') };
            }

            const { provider, connection } = prepared.prepared;

            if (!await ensureConsent(ai, connection.host, connection.isLocal, connection.provider.requiresApiKey)) {
                return { kind: 'declined' };
            }

            if (!await options.ensureProjectContext(buildTool)) {
                return { kind: 'failed', message: 'The project could not be inspected. See the Dependency Advisor Output channel for details.' };
            }

            const projectContext = await chooseProject(options.projectContextStore, buildTool);

            if (projectContext === undefined) {
                return { kind: 'declined' };
            }

            if (signal.aborted) {
                return { kind: 'cancelled' };
            }

            const sources = await createRecommendationSources(ai, projectContext, options.state);

            if (sources === undefined) {
                return { kind: 'declined' };
            }

            const summaryLimit = readSummaryLimit();
            const summary = createProjectSummary(projectContext, { maxDependencies: summaryLimit });
            const projectNote = describeSummarySize(summary, formatProjectSummary(summary));

            formatRunStartedForOutput(question).forEach((line) => outputChannel.appendLine(line));

            try {
                const result = await raceWithAbort(
                    recommendDependencies({ provider, ...sources, maxSummaryDependencies: summaryLimit, history: conversation.historyFor(conversationKey(projectContext)) }, projectContext, question, signal),
                    signal,
                    () => new ProviderError('cancelled', 'The request was cancelled.')
                );

                outputChannel.appendLine('');
                formatResultForOutput(question, result, projectNote).forEach((line) => outputChannel.appendLine(line));

                return { kind: 'result', result, projectNote };
            } catch (error) {
                if (isProviderError(error) && error.kind === 'cancelled') {
                    return { kind: 'cancelled' };
                }

                const message = describeAdvisorError(error);

                outputChannel.appendLine(`Recommend Dependencies failed. ${message}`);

                return { kind: 'failed', message };
            }
        },
        async checkVulnerabilities(request, signal, buildTool): Promise<VulnerabilityOutcome> {
            if (!await ensureOsvConsent(ai.consent, (disclosure) => ai.ui.confirmDisclosure(disclosure))) {
                return { kind: 'declined' };
            }

            if (request.kind === 'all-projects') {
                const outcome = await checkAllProjects(signal);

                if (outcome.kind === 'result') {
                    options.checked?.();
                }

                return outcome;
            }

            let coordinates: OsvCoordinate[];
            let project: ProjectDependencies | undefined;
            let title: string;
            let checkedContext: ProjectContext | undefined;

            if (request.kind === 'artifact') {
                coordinates = [{ groupId: request.groupId, artifactId: request.artifactId, version: request.version }];
                title = `${libraryLabel(request)} ${request.version}`;
            } else {
                if (!await options.ensureProjectContext(buildTool)) {
                    return { kind: 'failed', message: 'The project could not be inspected. See the Dependency Advisor Output channel for details.' };
                }

                // A repeated check stays with its project as long as that project is still the inspected one.
                const repeated = request.sameProject && lastChecked !== undefined && [...options.projectContextStore.getAll().values()].includes(lastChecked);
                const projectContext = repeated ? lastChecked : await chooseProject(options.projectContextStore, buildTool);

                if (projectContext === undefined) {
                    return { kind: 'declined' };
                }

                lastChecked = projectContext;
                checkedContext = projectContext;
                project = collectProjectDependencies(projectContext);

                if (project.dependencies.length === 0) {
                    return { kind: 'failed', message: 'The project has no dependencies to check.' };
                }

                coordinates = project.dependencies;
                title = projectContext.project.name;
            }

            if (signal.aborted) {
                return { kind: 'cancelled' };
            }

            try {
                const found = await raceWithAbort(
                    checkVulnerabilities(osv, coordinates, { cache, signal }),
                    signal,
                    () => new OsvError('The check was cancelled.')
                );
                // The key of an inspected project is its build file.
                const buildFile = checkedContext === undefined
                    ? undefined
                    : [...options.projectContextStore.getAll()].find(([, context]) => context === checkedContext)?.[0];
                const shared = buildFile === undefined
                    ? { findings: [], notes: [] }
                    : await readSharedIgnoreList(sharedIgnoreFolder(buildFile), vscode.workspace.isTrusted);
                // Ignored findings only apply to the project. A recommendation is new, so all of its findings are shown.
                const own = project === undefined ? [] : options.ignoredFindings.list();
                const ignored = [...shared.findings, ...own];
                // The shared file goes first, so that a finding ignored in both places is counted for the file.
                const afterShared = withoutIgnored(found, shared.findings);
                const { report, hidden } = withoutIgnored(afterShared.report, own);
                const createView = (advice?: Map<string, string[]>) => {
                    if (project === undefined) {
                        return createArtifactView(report.checks[0]);
                    }

                    const view = createProjectView(project, report, advice, hidden, afterShared.hidden);

                    view.notes.push(...shared.notes);

                    return view;
                };
                let view = createView();
                let advice: Map<string, string[]> | undefined;

                if (project !== undefined && checkedContext !== undefined && view.entries.length > 0) {
                    // Advice is an extra, so a problem with it never loses the result of the check.
                    try {
                        // Newer npm versions are on another host, which is asked about once. Saying no leaves out the advice only.
                        const npm = checkedContext.buildTool === 'npm' && await ensureNpmRegistryConsent(ai.consent, (disclosure) => ai.ui.confirmDisclosure(disclosure))
                            ? new NpmRegistryClient()
                            : undefined;

                        advice = await raceWithAbort(
                            adviseUpgrades(createUpgradeAdviceDependencies(osv, options.state, npm), report, project.dependencies, {
                                cache,
                                ignored,
                                signal,
                                ...(checkedContext.javaTargetVersion === undefined ? {} : { javaTarget: checkedContext.javaTargetVersion }),
                                otherVersions: collectOtherVersions(options.projectContextStore.getAll().values(), checkedContext)
                            }),
                            signal,
                            () => new OsvError('The check was cancelled.')
                        );

                        view = createView(advice);

                        if (checkedContext.buildTool === 'npm' && npm === undefined) {
                            view.notes.push('Newer releases were not looked up, because you did not allow the npm registry.');
                        }
                    } catch (error) {
                        if (signal.aborted) {
                            return { kind: 'cancelled' };
                        }

                        outputChannel.appendLine(`Upgrade advice could not be worked out. ${error instanceof Error ? error.message : String(error)}`);
                    }
                }

                if (project !== undefined && checkedContext !== undefined && buildFile !== undefined) {
                    const { marked, notPlaced } = await options.buildFileWarnings.show(buildFile, checkedContext, project, report, advice);

                    if (marked > 0) {
                        view.notes.push(`Warnings were added to ${marked} ${marked === 1 ? 'line' : 'lines'} of your build files. See the Problems panel.`);
                    }

                    if (notPlaced > 0) {
                        view.notes.push(checkedContext.buildTool === 'npm'
                            ? `${notPlaced} could not be matched to a line of package.json.`
                            : `${notPlaced} could not be matched to a line, for example because a parent or a plugin brings them in.`);
                    }
                }

                formatVulnerabilityLines(title, view).forEach((line) => outputChannel.appendLine(line));
                options.checked?.();

                return { kind: 'result', view };
            } catch (error) {
                if (signal.aborted) {
                    return { kind: 'cancelled' };
                }

                const message = error instanceof OsvError ? error.message : error instanceof Error ? `Something went wrong. ${error.message}` : 'Something went wrong.';

                outputChannel.appendLine(`Vulnerability check failed. ${message}`);

                return { kind: 'failed', message: `The check could not be completed. ${message}` };
            }
        },
        async checkLicenses(signal, buildTool): Promise<LicenseOutcome> {
            if (!await options.ensureProjectContext(buildTool)) {
                return { kind: 'failed', message: 'The project could not be inspected. See the Dependency Advisor Output channel for details.' };
            }

            const projectContext = await chooseProject(options.projectContextStore, buildTool);

            if (projectContext === undefined) {
                return { kind: 'declined' };
            }

            try {
                const run = await runLicenseCheck(projectContext, {
                    projectContextStore: options.projectContextStore,
                    confirm: (disclosure) => ai.ui.confirmDisclosure(disclosure),
                    outputChannel,
                    state: options.state
                }, signal);

                if (run.kind === 'done') {
                    return { kind: 'result', view: run.view };
                }

                return run.kind === 'nothing' ? { kind: 'failed', message: 'The project has no dependencies to check.' } : run;
            } catch (error) {
                const message = error instanceof Error ? error.message : 'Something went wrong.';

                outputChannel.appendLine(`License check failed. ${message}`);

                return { kind: 'failed', message: `The check could not be completed. ${message}` };
            }
        },
        async ignoreFinding(finding) {
            await options.ignoredFindings.add([finding]);
        },
        async copy(snippet, artifactId) {
            await vscode.env.clipboard.writeText(snippet);
            void vscode.window.showInformationMessage(`Dependency Advisor: The ${/^(npm install|pnpm add|yarn add) /.test(snippet) ? 'install command' : 'dependency'} for ${artifactId} was copied to the clipboard.`);
        }
    };
}

class DependencyAdvisorPanelProvider implements vscode.WebviewViewProvider {
    private controller: PanelController | undefined;
    private ready = false;
    // Asked for before the page was ready to show it.
    private checkWanted = false;

    public constructor(private readonly extensionUri: vscode.Uri, private readonly options: PanelOptions) {}

    public resolveWebviewView(webviewView: vscode.WebviewView): void {
        const mediaRoot = vscode.Uri.joinPath(this.extensionUri, 'media');
        const { webview } = webviewView;

        webview.options = { enableScripts: true, localResourceRoots: [mediaRoot] };

        const nonce = createNonce();

        webview.html = createPanelHtml({
            cspSource: webview.cspSource,
            nonce,
            scriptUri: webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'panel.js')).toString(),
            styleUri: webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'panel.css')).toString()
        });

        this.controller?.dispose();

        const controller = new PanelController(createActions(this.options), {
            post: (message) => {
                void webview.postMessage(message);
            }
        });

        this.controller = controller;
        this.ready = false;

        const refresh = (): void => {
            void controller.refresh();
        };

        // Build files often change in bunches, for example when a branch is switched, so the panel waits a moment.
        let buildFilesTimer: ReturnType<typeof setTimeout> | undefined;

        const subscriptions = [
            webview.onDidReceiveMessage((message: unknown) => {
                void controller.handle(message).then(async () => {
                    if (parseWebviewMessage(message)?.type === 'ready') {
                        this.ready = true;
                        await this.runWantedCheck();
                    }
                });
            }),
            webviewView.onDidChangeVisibility(() => {
                if (webviewView.visible) {
                    refresh();
                }
            }),
            vscode.workspace.onDidChangeConfiguration((event) => {
                if (event.affectsConfiguration('dependencyAdvisor.ai')) {
                    refresh();
                }
            }),
            this.options.secretsChanged(refresh),
            this.options.buildFilesAddedOrRemoved(() => {
                clearTimeout(buildFilesTimer);
                buildFilesTimer = setTimeout(() => {
                    void controller.buildFilesChanged();
                }, BUILD_FILES_DEBOUNCE_MS);
            })
        ];

        webviewView.onDidDispose(() => {
            clearTimeout(buildFilesTimer);
            controller.dispose();
            this.ready = false;
            subscriptions.forEach((subscription) => subscription.dispose());
        });
    }

    public async checkAll(): Promise<void> {
        this.checkWanted = true;
        await vscode.commands.executeCommand('workbench.view.extension.dependencyAdvisor');

        if (this.ready) {
            await this.runWantedCheck();
        }
    }

    private async runWantedCheck(): Promise<void> {
        if (this.checkWanted) {
            this.checkWanted = false;
            await this.controller?.handle({ type: 'checkAllProjects' });
        }
    }
}

export function registerDependencyAdvisorPanel(context: vscode.ExtensionContext, options: PanelOptions): { checkAll: () => Promise<void> } {
    const provider = new DependencyAdvisorPanelProvider(context.extensionUri, options);

    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(PANEL_VIEW_ID, provider, { webviewOptions: { retainContextWhenHidden: true } }),
        vscode.commands.registerCommand('dependency-advisor.showPanel', async () => {
            await vscode.commands.executeCommand('workbench.view.extension.dependencyAdvisor');
        })
    );

    return { checkAll: () => provider.checkAll() };
}
