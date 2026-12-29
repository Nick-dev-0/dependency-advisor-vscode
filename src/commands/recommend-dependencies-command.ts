import * as path from 'node:path';
import * as vscode from 'vscode';
import type { OsvLookup } from '../security/osv-client';
import { NpmRegistryClient, ensureNpmSearchConsent } from '../npm/npm-registry';
import { isNpmPackage } from '../security/vulnerability-types';
import type { UpgradeAdviceDependencies } from '../security/upgrade-advice';
import { createAiDisclosure } from '../ai/ai-consent';
import { ProviderError, isProviderError } from '../ai/chat-provider';
import { prepareChatProvider } from '../ai/chat-provider-factory';
import type { AiSetupDependencies } from '../ai/ai-setup';
import { createProjectSummary, formatProjectSummary } from '../ai/project-summary';
import { DepsDevClient } from '../health/deps-dev-client';
import { ensureHealthConsent } from '../health/health-consent';
import { PackageHealthChecker } from '../health/package-health';
import { JavaFitCache } from '../compatibility/java-fit-cache';
import { JavaFitChecker } from '../compatibility/java-fit-checker';
import { MavenCentralJarSource } from '../compatibility/jar-download';
import type { StateStore } from '../ai/ai-consent';
import { MavenCentralArtifactService } from '../maven/maven-central-artifact-service';
import { MavenMetadataClient } from '../maven/maven-metadata-client';
import type { ProjectContextStore } from '../project/project-context-store';
import type { BuildTool, ProjectContext } from '../models/project-context';
import { BUILD_TOOL_LABELS, filterProjectsByBuildTool, findProjectOfFile } from '../project/build-tool-choice';
import type { ArtifactSearch } from '../recommend/candidate-retrieval';
import { raceWithAbort } from '../recommend/concurrency';
import { Conversation } from '../recommend/conversation';
import { recommendDependencies } from '../recommend/dependency-advisor';
import type { AdvisorResult, Recommendation, AdvisorDependencies } from '../recommend/dependency-advisor';
import { normalizeQuestion } from '../recommend/recommendation-prompts';
import { describeSummarySize, resolveSummaryLimit } from '../recommend/summary-limit';
import { runWithClarifications } from './clarification-loop';
import { ALTERNATIVES_QUESTION, COVERED_HEADLINE, describeCoveringArtifact, createRecommendationQuickPickData, describeAdvisorError, describeConsidered, formatResultForOutput, formatRunStartedForOutput } from './recommendation-display';

// The recommendation passes its own, much shorter deadlines. This only applies to a request that does not.
const RECOMMENDATION_SEARCH_TIMEOUT_MS = 30_000;
const MAX_CLARIFICATION_ROUNDS = 3;
const TITLE = 'Dependency Advisor: Recommend Dependencies';
const AI_SETTINGS_PREFIX = 'dependencyAdvisor.ai';

export function createJavaFitChecker(state?: StateStore): JavaFitChecker | undefined {
    if (vscode.workspace.getConfiguration('dependencyAdvisor.recommendations').get<unknown>('checkJavaCompatibility') === false) {
        return undefined;
    }

    const metadata = new MavenMetadataClient();

    return new JavaFitChecker({
        jars: new MavenCentralJarSource(),
        readVersions: async (groupId, artifactId, signal) => (await metadata.readMetadata(groupId, artifactId, signal === undefined ? {} : { signal }))?.versions,
        ...(state === undefined ? {} : { cache: new JavaFitCache(state) })
    });
}

// The npm registry is only given when the person agreed to it. Without it there is no advice for npm packages.
export function createUpgradeAdviceDependencies(osv: OsvLookup, state?: StateStore, npm?: NpmRegistryClient): UpgradeAdviceDependencies {
    const metadata = new MavenMetadataClient();
    const javaFit = createJavaFitChecker(state);

    return {
        osv,
        readVersions: async (groupId, artifactId, signal) => isNpmPackage({ groupId })
            ? await npm?.readVersions(artifactId, signal)
            : (await metadata.readMetadata(groupId, artifactId, signal === undefined ? {} : { signal }))?.versions,
        ...(javaFit === undefined ? {} : { javaFit })
    };
}

// Asks once before the first lookup. Returns nothing when the setting is off or the question was declined.
export async function createPackageHealthChecker(ai: Pick<AiSetupDependencies, 'consent' | 'ui'>, state?: StateStore): Promise<PackageHealthChecker | undefined> {
    if (vscode.workspace.getConfiguration('dependencyAdvisor.recommendations').get<unknown>('checkPackageHealth') === false) {
        return undefined;
    }

    if (!await ensureHealthConsent(ai.consent, (disclosure) => ai.ui.confirmDisclosure(disclosure))) {
        return undefined;
    }

    return new PackageHealthChecker(new DepsDevClient(), state);
}

export function readSummaryLimit(): number {
    return resolveSummaryLimit(vscode.workspace.getConfiguration(AI_SETTINGS_PREFIX).get<unknown>('maxDependenciesInSummary'));
}

export interface RecommendDependenciesOptions {
    projectContextStore: ProjectContextStore;
    ensureProjectContext: () => Promise<boolean>;
    ai: AiSetupDependencies;
    outputChannel: vscode.OutputChannel;
    state?: StateStore;
}

interface ProjectQuickPickItem extends vscode.QuickPickItem {
    projectContext: ProjectContext;
}

interface RecommendationQuickPickItem extends vscode.QuickPickItem {
    recommendation: Recommendation;
}

export function createSearch(): ArtifactSearch {
    const service = new MavenCentralArtifactService();
    const metadata = new MavenMetadataClient();

    return {
        searchArtifacts: (query, options) => service.searchArtifacts(query, { timeoutMs: RECOMMENDATION_SEARCH_TIMEOUT_MS, ...options }),
        searchArtifactVersions: (groupId, artifactId, options) => service.searchArtifactVersions(groupId, artifactId, { timeoutMs: RECOMMENDATION_SEARCH_TIMEOUT_MS, ...options }),
        readArtifactMetadata: (groupId, artifactId, options) => metadata.readMetadata(groupId, artifactId, options),
        readArtifactPackaging: (groupId, artifactId, version, options) => metadata.readPackaging(groupId, artifactId, version, options)
    };
}

export async function chooseProject(projectContextStore: ProjectContextStore, buildTool?: BuildTool): Promise<ProjectContext | undefined> {
    const allContexts = [...projectContextStore.getAll().entries()];
    const projectContexts = filterProjectsByBuildTool(allContexts, buildTool);

    if (projectContexts.length === 0) {
        void vscode.window.showInformationMessage(
            buildTool !== undefined && allContexts.length > 0
                ? `Dependency Advisor: No ${BUILD_TOOL_LABELS[buildTool]} project could be read. See the Dependency Advisor Output channel for details.`
                : 'Dependency Advisor: No project could be read. Open a folder that contains a pom.xml, a Gradle build or a package.json, or see the Dependency Advisor Output channel for details.'
        );
        return undefined;
    }

    if (projectContexts.length === 1) {
        return projectContexts[0][1];
    }

    // With several projects, the one that holds the open file is used. Otherwise the person is asked.
    const activeFile = vscode.window.activeTextEditor?.document.uri;
    const ofActiveFile = activeFile?.scheme === 'file' ? findProjectOfFile(projectContexts, activeFile.fsPath) : undefined;

    if (ofActiveFile !== undefined) {
        return ofActiveFile[1];
    }

    const mixed = new Set(projectContexts.map(([, projectContext]) => projectContext.buildTool)).size > 1;

    const items: ProjectQuickPickItem[] = projectContexts.map(([buildFilePath, projectContext]) => ({
        label: projectContext.project.name,
        description: `${vscode.workspace.asRelativePath(path.dirname(buildFilePath))}${mixed ? ` (${BUILD_TOOL_LABELS[projectContext.buildTool]})` : ''}`,
        projectContext
    }));

    return (await vscode.window.showQuickPick(items, { title: TITLE, placeHolder: 'Choose the project', ignoreFocusOut: true }))?.projectContext;
}

export async function ensureConsent(ai: AiSetupDependencies, host: string, isLocal: boolean, apiKeyRequired: boolean): Promise<boolean> {
    if (ai.consent.has(host)) {
        return true;
    }

    const accepted = await ai.ui.confirmDisclosure(createAiDisclosure({ host, isLocal, apiKeyRequired }));

    if (accepted) {
        await ai.consent.grant(host);
    }

    return accepted;
}

// What differs between the build tools when asking for recommendations. Java compatibility and deps.dev
// are for Maven artifacts, so an npm project never asks about them. It needs the npm registry instead,
// and without the person's agreement there is nothing to search.
export async function createRecommendationSources(ai: Pick<AiSetupDependencies, 'consent' | 'ui'>, projectContext: ProjectContext, state?: StateStore): Promise<Pick<AdvisorDependencies, 'search' | 'javaFit' | 'health' | 'npm'> | undefined> {
    if (projectContext.buildTool === 'npm') {
        const agreed = await ensureNpmSearchConsent(ai.consent, (disclosure) => ai.ui.confirmDisclosure(disclosure));

        return agreed ? { search: createSearch(), npm: new NpmRegistryClient() } : undefined;
    }

    const javaFit = createJavaFitChecker(state);
    const health = await createPackageHealthChecker(ai, state);

    return { search: createSearch(), ...(javaFit === undefined ? {} : { javaFit }), ...(health === undefined ? {} : { health }) };
}

export function conversationKey(projectContext: ProjectContext): string {
    return `${projectContext.project.groupId ?? ''}:${projectContext.project.name}`;
}

async function askQuestion(prompt: string): Promise<string | undefined> {
    return await vscode.window.showInputBox({
        title: TITLE,
        prompt,
        placeHolder: 'For example: parse CSV files, or retry failed HTTP calls',
        ignoreFocusOut: true,
        validateInput: (value) => normalizeQuestion(value) === '' ? 'Describe what you need a dependency for.' : undefined
    });
}

async function showRecommendations(result: Extract<AdvisorResult, { kind: 'recommendations' }>): Promise<void> {
    if (result.recommendations.length === 0) {
        void vscode.window.showInformationMessage(`Dependency Advisor: ${result.summary === '' ? 'None of the artifacts found fit this request.' : result.summary}`);
        return;
    }

    const items: RecommendationQuickPickItem[] = result.recommendations.map((recommendation) => ({
        ...createRecommendationQuickPickData(recommendation),
        recommendation
    }));

    const selected = await vscode.window.showQuickPick(items, {
        title: TITLE,
        placeHolder: `Select a recommendation to copy ${result.fromNpm === true ? 'its install command' : 'its dependency'}. ${describeConsidered(result.considered, result.fromNpm)}`,
        matchOnDescription: true,
        matchOnDetail: true,
        ignoreFocusOut: true
    });

    if (selected !== undefined) {
        await vscode.env.clipboard.writeText(selected.recommendation.snippet);
        void vscode.window.showInformationMessage(`Dependency Advisor: The ${result.fromNpm === true ? 'install command' : 'dependency'} for ${selected.recommendation.artifactId} was copied to the clipboard.`);
    }
}

async function runRecommendation(options: RecommendDependenciesOptions): Promise<void> {
    const { ai, outputChannel } = options;
    const prepared = await prepareChatProvider(ai.configuration.read(), ai.keys);

    if (!prepared.ok) {
        const choice = await vscode.window.showWarningMessage(`Dependency Advisor: ${prepared.problems.join(' ')}`, 'Set Up AI Provider');

        if (choice === 'Set Up AI Provider') {
            await vscode.commands.executeCommand('dependency-advisor.setUpAiProvider');
        }

        return;
    }

    const { provider, connection } = prepared.prepared;

    if (!await ensureConsent(ai, connection.host, connection.isLocal, connection.provider.requiresApiKey)) {
        return;
    }

    if (!await options.ensureProjectContext()) {
        return;
    }

    const projectContext = await chooseProject(options.projectContextStore);

    if (projectContext === undefined) {
        return;
    }

    const sources = await createRecommendationSources(ai, projectContext, options.state);

    if (sources === undefined) {
        return;
    }

    const summaryLimit = readSummaryLimit();
    const summary = createProjectSummary(projectContext, { maxDependencies: summaryLimit });
    const summarySize = describeSummarySize(summary, formatProjectSummary(summary));
    // Lasts for this run of the command only, so closing a prompt forgets it.
    const conversation = new Conversation();
    const runOnce: (currentQuestion: string) => Promise<string | undefined> = async (currentQuestion): Promise<string | undefined> => {
        formatRunStartedForOutput(normalizeQuestion(currentQuestion)).forEach((line) => outputChannel.appendLine(line));

        const result = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: 'Dependency Advisor: Finding dependencies. This can take a minute.', cancellable: true },
            async (_progress, token): Promise<AdvisorResult | undefined> => {
                const controller = new AbortController();
                const subscription = token.onCancellationRequested(() => controller.abort());

                try {
                    return await raceWithAbort(
                        recommendDependencies({ provider, ...sources, maxSummaryDependencies: summaryLimit, history: conversation.historyFor(conversationKey(projectContext)) }, projectContext, currentQuestion, controller.signal),
                        controller.signal,
                        () => new ProviderError('cancelled', 'The request was cancelled.')
                    );
                } catch (error) {
                    if (isProviderError(error) && error.kind === 'cancelled') {
                        return undefined;
                    }

                    outputChannel.appendLine(`Recommend Dependencies failed. ${describeAdvisorError(error)}`);
                    void vscode.window.showErrorMessage(`Dependency Advisor: ${describeAdvisorError(error)}`);

                    return undefined;
                } finally {
                    subscription.dispose();
                }
            }
        );

        if (result === undefined) {
            return undefined;
        }

        conversation.record(normalizeQuestion(currentQuestion), result);
        outputChannel.appendLine('');
        formatResultForOutput(normalizeQuestion(currentQuestion), result, summarySize).forEach((line) => outputChannel.appendLine(line));

        if (result.kind === 'clarification') {
            return result.message;
        }

        if (result.kind === 'covered') {
            const names = result.artifacts.map(describeCoveringArtifact).join('. ');
            const choice = await vscode.window.showInformationMessage(`${COVERED_HEADLINE} ${names}.`, 'Show alternatives');

            return choice === undefined ? undefined : await runOnce(ALTERNATIVES_QUESTION);
        }

        if (result.kind === 'no-candidates') {
            void vscode.window.showInformationMessage(`Dependency Advisor: ${result.message}`);
            return undefined;
        }

        if (result.warnings.length > 0) {
            void vscode.window.showWarningMessage(`Dependency Advisor: ${result.warnings[0]}`);
        }

        await showRecommendations(result);
        return undefined;
    };

    const firstQuestion = await askQuestion(`What do you need a dependency for? ${summarySize}`);

    await runWithClarifications(firstQuestion, MAX_CLARIFICATION_ROUNDS, {
        run: runOnce,
        ask: (followUp) => askQuestion(followUp),
        giveUp: () => {
            void vscode.window.showInformationMessage('The model still needs more detail. Run the command again and describe what you need a bit more specifically.');
        }
    });
}

export function registerRecommendDependenciesCommand(context: vscode.ExtensionContext, options: RecommendDependenciesOptions): void {
    context.subscriptions.push(
        vscode.commands.registerCommand('dependency-advisor.openAiSettings', async () => {
            await vscode.commands.executeCommand('workbench.action.openSettings', AI_SETTINGS_PREFIX);
        }),
        vscode.commands.registerCommand('dependency-advisor.recommendDependencies', async () => {
            try {
                await runRecommendation(options);
            } catch (error) {
                void vscode.window.showErrorMessage(`Dependency Advisor: ${describeAdvisorError(error)}`);
            }
        })
    );
}
