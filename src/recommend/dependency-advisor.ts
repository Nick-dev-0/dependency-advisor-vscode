import { describeNodeNeed } from '../npm/npm-compatibility';
import { createProjectSummary, formatProjectSummary } from '../ai/project-summary';
import type { ChatProvider, ChatUsage } from '../ai/chat-provider';
import { requestStructured } from '../ai/structured-output';
import type { ProjectContext } from '../models/project-context';
import { checkPackageHealth } from '../health/package-health';
import type { HealthResult, PackageHealthChecker } from '../health/package-health';
import { checkJavaFit } from '../compatibility/java-fit-checker';
import type { JavaFitChecker } from '../compatibility/java-fit-checker';
import type { FittingVersion, JavaFit } from '../compatibility/java-fit';
import { findArtifactInProjectContext } from '../project/project-context-lookup';
import { libraryLabel } from '../security/vulnerability-types';
import { retrieveNpmCandidates } from '../npm/npm-candidate-retrieval';
import type { NpmPackageSource } from '../npm/npm-registry';
import { buildCandidateFacts } from './candidate-facts';
import type { CandidateFacts } from './candidate-facts';
import { retrieveCandidates } from './candidate-retrieval';
import type { ArtifactSearch, RetrievalOptions, SlowRequest } from './candidate-retrieval';
import type { Exchange } from './conversation';
import { createCandidateNames, replaceCandidateIds } from './model-text';
import { createPlanMessages, createRankingMessages, normalizeQuestion } from './recommendation-prompts';
import { createRankingValidator, NPM_SEARCH_PLAN_SCHEMA, RANKING_SCHEMA, SEARCH_PLAN_SCHEMA, validateNpmSearchPlan, validateSearchPlan } from './recommendation-schemas';
import { createDependencySnippet } from './dependency-snippet';
import type { Confidence, DependencyScope } from './recommendation-schemas';

export const DEFAULT_ADVISOR_MAX_OUTPUT_TOKENS = 4000;

export class AdvisorError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'AdvisorError';
    }
}

export interface Recommendation {
    groupId: string;
    artifactId: string;
    version: string;
    versionManaged: boolean;
    newestVersion?: string;
    versionOrigin?: CandidateFacts['versionOrigin'];
    scope: DependencyScope;
    presence: CandidateFacts['presence'];
    presentVersion?: string;
    transitiveVia?: string;
    lastReleased?: string;
    monthsSinceRelease?: number;
    versionCount?: number;
    reason: string;
    tradeoffs?: string;
    confidence: Confidence;
    snippet: string;
    // How the version compares with the Java version of the project. Missing when the check was not run.
    javaFit?: JavaFit;
    // The newest older release that fits, offered when the recommended one is built for a newer Java.
    fittingVersion?: FittingVersion;
    // What deps.dev knows about the version, such as its license. Missing when the check was not run.
    health?: HealthResult;
    // Only known for npm packages.
    monthlyDownloads?: number;
    license?: string;
    hasTypes?: boolean;
    esmOnly?: boolean;
    // Set when the package needs a newer Node than the project says it supports, or a recent one.
    nodeNeed?: string;
}

// An artifact that is already in the project and covers the request.
export interface CoveringArtifact {
    groupId: string;
    artifactId: string;
    presence: 'direct' | 'transitive';
    presentVersion?: string;
    transitiveVia?: string;
}

export interface ConsideredArtifact {
    groupId: string;
    artifactId: string;
    version: string;
    recommended: boolean;
}

export interface SearchedFor {
    terms: string[];
    suggested: string[];
}

export interface AdvisorTimings {
    planMs: number;
    searchMs?: number;
    rankMs?: number;
    totalMs: number;
}

export type AdvisorResult =
    | {
        kind: 'recommendations';
        summary: string;
        recommendations: Recommendation[];
        considered: ConsideredArtifact[];
        unverifiedSuggestions: string[];
        searched?: SearchedFor;
        warnings: string[];
        slowRequests?: SlowRequest[];
        timings?: AdvisorTimings;
        usage?: ChatUsage;
        // Set when the packages came from the npm registry and not from Maven Central.
        fromNpm?: boolean;
    }
    | { kind: 'clarification'; message: string; timings?: AdvisorTimings; usage?: ChatUsage }
    | { kind: 'covered'; artifacts: CoveringArtifact[]; note?: string; timings?: AdvisorTimings; usage?: ChatUsage }
    | {
        kind: 'no-candidates';
        message: string;
        unverifiedSuggestions: string[];
        searched?: SearchedFor;
        warnings: string[];
        slowRequests?: SlowRequest[];
        timings?: AdvisorTimings;
        usage?: ChatUsage;
        fromNpm?: boolean;
    };

export interface AdvisorDependencies {
    provider: ChatProvider;
    search: ArtifactSearch;
    now?: () => number;
    timer?: () => number;
    maxOutputTokens?: number;
    maxSummaryDependencies?: number;
    history?: readonly Exchange[];
    retrieval?: Omit<RetrievalOptions, 'signal'>;
    // When given, the JARs of the recommended versions are compared with the Java version of the project.
    javaFit?: JavaFitChecker;
    // When given, the recommended versions are looked up on deps.dev for license and project health.
    health?: PackageHealthChecker;
    // Needed for npm projects. Their packages come from here instead of from Maven Central.
    npm?: NpmPackageSource;
}

// Only artifacts that can be found in the project are kept, so the model cannot claim coverage that does not exist.
function findCoveringArtifacts(claimed: readonly { groupId: string; artifactId: string }[], projectContext: ProjectContext): CoveringArtifact[] {
    return claimed.flatMap(({ groupId, artifactId }): CoveringArtifact[] => {
        const presence = findArtifactInProjectContext({ groupId, artifactId }, projectContext);

        if (presence.status === 'direct') {
            return [{ groupId, artifactId, presence: 'direct', ...(presence.version === undefined ? {} : { presentVersion: presence.version }) }];
        }

        if (presence.status === 'transitive') {
            const entry = presence.paths[0]?.dependencyPath[0];

            return [{ groupId, artifactId, presence: 'transitive', ...(entry === undefined ? {} : { transitiveVia: libraryLabel(entry) }) }];
        }

        return [];
    });
}

function addUsage(total: ChatUsage | undefined, usage: ChatUsage | undefined): ChatUsage | undefined {
    if (usage === undefined) {
        return total;
    }

    return {
        ...(total?.inputTokens === undefined && usage.inputTokens === undefined ? {} : { inputTokens: (total?.inputTokens ?? 0) + (usage.inputTokens ?? 0) }),
        ...(total?.outputTokens === undefined && usage.outputTokens === undefined ? {} : { outputTokens: (total?.outputTokens ?? 0) + (usage.outputTokens ?? 0) })
    };
}

async function addJavaFit(checker: JavaFitChecker, recommendations: readonly Recommendation[], target: number | undefined, signal: AbortSignal | undefined): Promise<Recommendation[]> {
    const reports = await checkJavaFit(checker, recommendations, target, signal === undefined ? {} : { signal });

    return recommendations.map((recommendation, index) => {
        const report = reports[index];

        return report === undefined
            ? recommendation
            : { ...recommendation, javaFit: report.fit, ...(report.fitting === undefined ? {} : { fittingVersion: report.fitting }) };
    });
}

function withUsage<T extends object>(result: T, usage: ChatUsage | undefined): T & { usage?: ChatUsage } {
    return usage === undefined ? result : { ...result, usage };
}

export async function recommendDependencies(
    dependencies: AdvisorDependencies,
    projectContext: ProjectContext,
    question: string,
    signal?: AbortSignal
): Promise<AdvisorResult> {
    const normalizedQuestion = normalizeQuestion(question);

    if (normalizedQuestion === '') {
        throw new AdvisorError('Describe what you need a dependency for.');
    }

    const now = dependencies.now ?? Date.now;
    const timer = dependencies.timer ?? (() => performance.now());
    const startedAt = timer();
    const forNpm = projectContext.buildTool === 'npm';
    const npm = forNpm ? dependencies.npm : undefined;

    if (forNpm && npm === undefined) {
        throw new AdvisorError('The npm registry is needed to recommend packages for this project.');
    }

    const registry = forNpm ? 'the npm registry' : 'Maven Central';
    const maxOutputTokens = dependencies.maxOutputTokens ?? DEFAULT_ADVISOR_MAX_OUTPUT_TOKENS;
    const projectSummary = formatProjectSummary(createProjectSummary(
        projectContext,
        dependencies.maxSummaryDependencies === undefined ? {} : { maxDependencies: dependencies.maxSummaryDependencies }
    ));
    const signalOption = signal === undefined ? {} : { signal };
    let usage: ChatUsage | undefined;

    const planResult = await requestStructured(dependencies.provider, {
        messages: createPlanMessages(projectSummary, normalizedQuestion, dependencies.history, forNpm),
        jsonSchema: forNpm ? NPM_SEARCH_PLAN_SCHEMA : SEARCH_PLAN_SCHEMA,
        validate: forNpm ? validateNpmSearchPlan : validateSearchPlan,
        maxOutputTokens,
        ...signalOption
    });

    usage = addUsage(usage, planResult.usage);

    const planDoneAt = timer();
    const planMs = Math.round(planDoneAt - startedAt);
    let plan = planResult.value;
    const claimed = plan.coveredBy ?? [];
    const covering = findCoveringArtifacts(claimed, projectContext);

    if (covering.length > 0) {
        return withUsage({
            kind: 'covered' as const,
            artifacts: covering,
            ...(plan.coveredNote === undefined ? {} : { note: plan.coveredNote }),
            timings: { planMs, totalMs: planMs }
        }, usage);
    }

    // None of the claimed artifacts is in the project, so they are treated as ordinary suggestions and looked up.
    if (claimed.length > 0 && plan.searchTerms.length === 0 && plan.suggestedArtifacts.length === 0) {
        plan = { searchTerms: [], suggestedArtifacts: claimed };
    }

    const hasSearch = plan.searchTerms.length > 0 || plan.suggestedArtifacts.length > 0;

    if (plan.clarification !== undefined || !hasSearch) {
        return withUsage({
            kind: 'clarification' as const,
            message: plan.clarification ?? 'The request could not be turned into a search. Try describing what the dependency should do.',
            timings: { planMs, totalMs: planMs }
        }, usage);
    }

    const searched: SearchedFor = {
        terms: plan.searchTerms,
        suggested: plan.suggestedArtifacts.map(libraryLabel)
    };
    const retrieval = npm === undefined
        ? await retrieveCandidates(dependencies.search, plan, { ...dependencies.retrieval, ...signalOption })
        : await retrieveNpmCandidates(npm, plan, { ...dependencies.retrieval, ...signalOption });
    const searchDoneAt = timer();
    const searchMs = Math.round(searchDoneAt - planDoneAt);

    if (retrieval.totalSearches > 0 && retrieval.failedSearches === retrieval.totalSearches) {
        throw new AdvisorError(`${forNpm ? 'The npm registry' : 'Maven Central'} could not be searched. ${retrieval.warnings[0] ?? ''}`.trim());
    }

    if (retrieval.candidates.length === 0) {
        return withUsage({
            kind: 'no-candidates' as const,
            message: `No suitable ${forNpm ? 'packages' : 'artifacts'} were found on ${registry} for this request. Try different words.`,
            ...(forNpm ? { fromNpm: true } : {}),
            unverifiedSuggestions: retrieval.unverifiedSuggestions,
            searched,
            warnings: retrieval.warnings,
            ...(retrieval.slowRequests.length === 0 ? {} : { slowRequests: retrieval.slowRequests }),
            timings: { planMs, searchMs, totalMs: Math.round(searchDoneAt - startedAt) }
        }, usage);
    }

    const facts = buildCandidateFacts(retrieval.candidates, projectContext, now());
    const factsById = new Map(facts.map((entry) => [entry.id, entry]));
    const candidateNames = createCandidateNames(facts);
    const withNames = (text: string): string => replaceCandidateIds(text, candidateNames);

    const rankingResult = await requestStructured(dependencies.provider, {
        messages: createRankingMessages(projectSummary, normalizedQuestion, facts, dependencies.history),
        jsonSchema: RANKING_SCHEMA,
        validate: createRankingValidator(new Set(factsById.keys())),
        maxOutputTokens,
        ...signalOption
    });

    usage = addUsage(usage, rankingResult.usage);

    const rankDoneAt = timer();

    const warnings = [...retrieval.warnings];

    warnings.push(...projectContext.warnings);

    const pickedIds = new Set(rankingResult.value.picks.map((pick) => pick.id));
    const recommendations = rankingResult.value.picks.map((pick): Recommendation => {
        const entry = factsById.get(pick.id) as CandidateFacts;
        const nodeNeed = describeNodeNeed(entry.nodeRange, projectContext.nodeRange);

        return {
            groupId: entry.groupId,
            artifactId: entry.artifactId,
            version: entry.version,
            versionManaged: entry.versionManaged,
            ...(entry.newestVersion === undefined ? {} : { newestVersion: entry.newestVersion }),
            ...(entry.versionOrigin === undefined ? {} : { versionOrigin: entry.versionOrigin }),
            scope: pick.scope,
            presence: entry.presence,
            ...(entry.presentVersion === undefined ? {} : { presentVersion: entry.presentVersion }),
            ...(entry.transitiveVia === undefined ? {} : { transitiveVia: entry.transitiveVia }),
            ...(entry.lastReleased === undefined ? {} : { lastReleased: entry.lastReleased }),
            ...(entry.monthsSinceRelease === undefined ? {} : { monthsSinceRelease: entry.monthsSinceRelease }),
            ...(entry.versionCount === undefined ? {} : { versionCount: entry.versionCount }),
            reason: withNames(pick.reason),
            ...(pick.tradeoffs === undefined ? {} : { tradeoffs: withNames(pick.tradeoffs) }),
            confidence: pick.confidence,
            ...(entry.monthlyDownloads === undefined ? {} : { monthlyDownloads: entry.monthlyDownloads }),
            ...(entry.license === undefined ? {} : { license: entry.license }),
            ...(entry.hasTypes === true ? { hasTypes: true } : {}),
            ...(entry.esmOnly === true ? { esmOnly: true } : {}),
            ...(nodeNeed === undefined ? {} : { nodeNeed }),
            snippet: createDependencySnippet(entry.groupId, entry.artifactId, entry.versionManaged ? undefined : entry.version, pick.scope, projectContext.snippetStyle, projectContext.catalogLibraries?.get(`${entry.groupId}:${entry.artifactId}`))
        };
    });

    // Java compatibility and the deps.dev lookup are for Maven artifacts. The npm facts came with the search.
    const [withJavaFit, healthResults] = await Promise.all([
        dependencies.javaFit === undefined || forNpm
            ? recommendations
            : addJavaFit(dependencies.javaFit, recommendations, projectContext.javaTargetVersion, signal),
        dependencies.health === undefined || forNpm ? undefined : checkPackageHealth(dependencies.health, recommendations, signal === undefined ? {} : { signal })
    ]);
    const checkedRecommendations = withJavaFit.map((recommendation, index) => {
        const health = healthResults?.[index];

        return health === undefined ? recommendation : { ...recommendation, health };
    });

    return withUsage({
        kind: 'recommendations' as const,
        ...(forNpm ? { fromNpm: true } : {}),
        summary: withNames(rankingResult.value.summary),
        recommendations: checkedRecommendations,
        considered: facts.map((entry): ConsideredArtifact => ({
            groupId: entry.groupId,
            artifactId: entry.artifactId,
            version: entry.version,
            recommended: pickedIds.has(entry.id)
        })),
        unverifiedSuggestions: retrieval.unverifiedSuggestions,
        searched,
        warnings,
        ...(retrieval.slowRequests.length === 0 ? {} : { slowRequests: retrieval.slowRequests }),
        timings: { planMs, searchMs, rankMs: Math.round(rankDoneAt - searchDoneAt), totalMs: Math.round(rankDoneAt - startedAt) }
    }, usage);
}
