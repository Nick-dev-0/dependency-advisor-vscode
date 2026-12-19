import { createProjectSummary, formatProjectSummary } from '../ai/project-summary';
import type { ChatProvider, ChatUsage } from '../ai/chat-provider';
import { requestStructured } from '../ai/structured-output';
import type { MavenProjectContext } from '../models/maven-project-context';
import { checkPackageHealth } from '../health/package-health';
import type { HealthResult, PackageHealthChecker } from '../health/package-health';
import { checkJavaFit } from '../compatibility/java-fit-checker';
import type { JavaFitChecker } from '../compatibility/java-fit-checker';
import type { FittingVersion, JavaFit } from '../compatibility/java-fit';
import { getMavenJavaBytecodeTargetVersion } from '../maven/maven-project-context';
import { findArtifactInProjectContext } from '../maven/maven-project-context-lookup';
import { buildCandidateFacts } from './candidate-facts';
import type { CandidateFacts } from './candidate-facts';
import { retrieveCandidates } from './candidate-retrieval';
import type { ArtifactSearch, RetrievalOptions, SlowRequest } from './candidate-retrieval';
import type { Exchange } from './conversation';
import { createCandidateNames, replaceCandidateIds } from './model-text';
import { createPlanMessages, createRankingMessages, normalizeQuestion } from './recommendation-prompts';
import { createRankingValidator, RANKING_SCHEMA, SEARCH_PLAN_SCHEMA, validateSearchPlan } from './recommendation-schemas';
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
}

// Only artifacts that can be found in the project are kept, so the model cannot claim coverage that does not exist.
function findCoveringArtifacts(claimed: readonly { groupId: string; artifactId: string }[], projectContext: MavenProjectContext): CoveringArtifact[] {
    return claimed.flatMap(({ groupId, artifactId }): CoveringArtifact[] => {
        const presence = findArtifactInProjectContext({ groupId, artifactId }, projectContext);

        if (presence.status === 'direct') {
            return [{ groupId, artifactId, presence: 'direct', ...(presence.version === undefined ? {} : { presentVersion: presence.version }) }];
        }

        if (presence.status === 'transitive') {
            const entry = presence.paths[0]?.dependencyPath[0];

            return [{ groupId, artifactId, presence: 'transitive', ...(entry === undefined ? {} : { transitiveVia: `${entry.groupId}:${entry.artifactId}` }) }];
        }

        return [];
    });
}

function escapeXml(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function createDependencySnippet(groupId: string, artifactId: string, version: string | undefined, scope: DependencyScope): string {
    return [
        '<dependency>',
        `    <groupId>${escapeXml(groupId)}</groupId>`,
        `    <artifactId>${escapeXml(artifactId)}</artifactId>`,
        ...(version === undefined ? [] : [`    <version>${escapeXml(version)}</version>`]),
        ...(scope === 'compile' ? [] : [`    <scope>${scope}</scope>`]),
        '</dependency>'
    ].join('\n');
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
    projectContext: MavenProjectContext,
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
    const maxOutputTokens = dependencies.maxOutputTokens ?? DEFAULT_ADVISOR_MAX_OUTPUT_TOKENS;
    const projectSummary = formatProjectSummary(createProjectSummary(
        projectContext,
        dependencies.maxSummaryDependencies === undefined ? {} : { maxDependencies: dependencies.maxSummaryDependencies }
    ));
    const signalOption = signal === undefined ? {} : { signal };
    let usage: ChatUsage | undefined;

    const planResult = await requestStructured(dependencies.provider, {
        messages: createPlanMessages(projectSummary, normalizedQuestion, dependencies.history),
        jsonSchema: SEARCH_PLAN_SCHEMA,
        validate: validateSearchPlan,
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
        suggested: plan.suggestedArtifacts.map((artifact) => `${artifact.groupId}:${artifact.artifactId}`)
    };
    const retrieval = await retrieveCandidates(dependencies.search, plan, { ...dependencies.retrieval, ...signalOption });
    const searchDoneAt = timer();
    const searchMs = Math.round(searchDoneAt - planDoneAt);

    if (retrieval.totalSearches > 0 && retrieval.failedSearches === retrieval.totalSearches) {
        throw new AdvisorError(`Maven Central could not be searched. ${retrieval.warnings[0] ?? ''}`.trim());
    }

    if (retrieval.candidates.length === 0) {
        return withUsage({
            kind: 'no-candidates' as const,
            message: 'No suitable artifacts were found on Maven Central for this request. Try different words.',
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

    if (projectContext.effectiveProject === undefined) {
        warnings.push('The effective POM was not available, so versions managed by a parent POM or BOM may not have been detected.');
    }

    if (projectContext.dependencyTree === undefined) {
        warnings.push('The dependency tree was not available, so dependencies that arrive transitively may not have been detected.');
    }

    const pickedIds = new Set(rankingResult.value.picks.map((pick) => pick.id));
    const recommendations = rankingResult.value.picks.map((pick): Recommendation => {
        const entry = factsById.get(pick.id) as CandidateFacts;

        return {
            groupId: entry.groupId,
            artifactId: entry.artifactId,
            version: entry.version,
            versionManaged: entry.versionManaged,
            ...(entry.newestVersion === undefined ? {} : { newestVersion: entry.newestVersion }),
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
            snippet: createDependencySnippet(entry.groupId, entry.artifactId, entry.versionManaged ? undefined : entry.version, pick.scope)
        };
    });

    const [withJavaFit, healthResults] = await Promise.all([
        dependencies.javaFit === undefined
            ? recommendations
            : addJavaFit(dependencies.javaFit, recommendations, getMavenJavaBytecodeTargetVersion(projectContext.javaCompatibilityAnalysis), signal),
        dependencies.health === undefined ? undefined : checkPackageHealth(dependencies.health, recommendations, signal === undefined ? {} : { signal })
    ]);
    const checkedRecommendations = withJavaFit.map((recommendation, index) => {
        const health = healthResults?.[index];

        return health === undefined ? recommendation : { ...recommendation, health };
    });

    return withUsage({
        kind: 'recommendations' as const,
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
