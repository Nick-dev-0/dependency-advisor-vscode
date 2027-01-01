import { isProviderError } from '../ai/chat-provider';
import type { ChatUsage } from '../ai/chat-provider';
import { describeProviderError } from '../ai/provider-messages';
import { StructuredOutputError } from '../ai/structured-output';
import { describeHealth } from '../health/package-health';
import { describeJavaFit } from '../compatibility/java-fit';
import { describeDownloads, describeReleaseAge } from '../recommend/candidate-facts';
import { isNpmPackage, libraryLabel } from '../security/vulnerability-types';
import { AdvisorError } from '../recommend/dependency-advisor';
import type { SlowRequest } from '../recommend/candidate-retrieval';
import type { AdvisorResult, AdvisorTimings, ConsideredArtifact, CoveringArtifact, Recommendation, SearchedFor } from '../recommend/dependency-advisor';

export const COVERED_HEADLINE = 'You can already do this with what your project has.';
export const ALTERNATIVES_QUESTION = 'Show me other libraries I could use for this instead';

export function describePresence(recommendation: Pick<Recommendation, 'presentVersion' | 'transitiveVia'> & { presence: Recommendation['presence'] }): string {
    switch (recommendation.presence) {
        case 'direct':
            return recommendation.presentVersion === undefined ? 'already a direct dependency' : `already a direct dependency at ${recommendation.presentVersion}`;
        case 'transitive':
            return recommendation.transitiveVia === undefined ? 'already a transitive dependency' : `already included through ${recommendation.transitiveVia}`;
        case 'not-found':
            return 'not in the project';
        default:
            return 'presence in the project is unknown';
    }
}

export function describeCoveringArtifact(artifact: CoveringArtifact): string {
    return `${libraryLabel(artifact)}, ${describePresence(artifact)}`;
}

export function describeRelease(recommendation: Recommendation): string | undefined {
    const age = recommendation.monthsSinceRelease === undefined ? '' : ` (${describeReleaseAge(recommendation.monthsSinceRelease)})`;
    const count = recommendation.versionCount === undefined ? '' : `, ${recommendation.versionCount} releases`;

    // When the project manages an older version, the date belongs to the newest release, so that version is named.
    if (recommendation.newestVersion !== undefined) {
        const date = recommendation.lastReleased === undefined ? '' : ` on ${recommendation.lastReleased}${age}`;

        return `Newest release ${recommendation.newestVersion}${date}${count}`;
    }

    if (recommendation.lastReleased === undefined) {
        return undefined;
    }

    return `Last release ${recommendation.lastReleased}${age}${count}`;
}

// The extra facts about a recommendation, grouped under short headings. Only groups that have something to say are returned.
export interface DetailGroup {
    heading?: string;
    lines: string[];
}

type DetailedRecommendation = Pick<Recommendation, 'scope' | 'javaFit' | 'fittingVersion' | 'health' | 'monthlyDownloads' | 'license' | 'hasTypes' | 'esmOnly' | 'nodeNeed'> & { groupId?: string };

// What the npm registry said about a package. These take the place of the deps.dev facts.
function describeNpmFacts(recommendation: DetailedRecommendation): string[] {
    return [
        ...(recommendation.license === undefined ? [] : [`License ${recommendation.license}`]),
        ...(recommendation.monthlyDownloads === undefined ? [] : [`${describeDownloads(recommendation.monthlyDownloads)} downloads in the last month`]),
        ...(recommendation.hasTypes === true ? ['Includes TypeScript types'] : []),
        ...(recommendation.esmOnly === true ? ['ESM only. Use import. require only works on Node 20.19, 22.12 and newer'] : []),
        ...(recommendation.nodeNeed === undefined ? [] : [recommendation.nodeNeed])
    ];
}

export function describeDetails(recommendation: DetailedRecommendation): DetailGroup[] {
    const npm = recommendation.groupId !== undefined && isNpmPackage({ groupId: recommendation.groupId });
    const java = describeJavaFit(recommendation.javaFit, recommendation.fittingVersion);
    const info = npm ? describeNpmFacts(recommendation) : describeHealth(recommendation.health);
    const scope = npm
        ? `Goes in ${recommendation.scope === 'test' ? 'devDependencies' : 'dependencies'}`
        : `Scope ${recommendation.scope}`;

    return [
        { lines: [scope] },
        ...(java.length === 0 ? [] : [{ heading: 'Java compatibility', lines: java }]),
        ...(info.length === 0 ? [] : [{ heading: 'Package info', lines: info }])
    ];
}

export function describeSlowRequests(slowRequests: readonly SlowRequest[] | undefined): string[] {
    return (slowRequests ?? []).map((request) => {
        const outcome = request.failed
            ? ' and failed'
            : request.attempts !== undefined && request.attempts > 1 ? ' and a second attempt was needed' : '';

        return `Slow request. ${request.label} took ${formatSeconds(request.ms)}${outcome}.`;
    });
}

// Where the offered version comes from, so an older one is not called the latest.
export function describeVersionOrigin(recommendation: Recommendation): string {
    if (recommendation.versionManaged) {
        return 'managed by the project';
    }

    switch (recommendation.versionOrigin) {
        case 'other-modules':
            return 'same as your other modules';
        case 'catalog':
            return 'from your version catalog';
        default:
            return 'latest stable release';
    }
}

export interface RecommendationQuickPickData {
    label: string;
    description: string;
    detail: string;
}

export function createRecommendationQuickPickData(recommendation: Recommendation): RecommendationQuickPickData {
    const version = recommendation.versionManaged ? `${recommendation.version} (managed)` : recommendation.version;

    return {
        label: libraryLabel(recommendation),
        description: `${version}, ${describePresence(recommendation)}`,
        detail: recommendation.tradeoffs === undefined ? recommendation.reason : `${recommendation.reason} Downside. ${recommendation.tradeoffs}`
    };
}

export function formatUsage(usage: ChatUsage | undefined): string | undefined {
    if (usage === undefined || (usage.inputTokens === undefined && usage.outputTokens === undefined)) {
        return undefined;
    }

    return `Token use: ${usage.inputTokens ?? 0} input, ${usage.outputTokens ?? 0} output`;
}

export function describeConsidered(considered: readonly ConsideredArtifact[], fromNpm = false): string {
    const what = fromNpm ? 'package' : 'artifact';

    return `Considered ${considered.length} ${considered.length === 1 ? what : `${what}s`} from ${describeRegistry(fromNpm)}.`;
}

export function describeRegistry(fromNpm: boolean | undefined): string {
    return fromNpm === true ? 'the npm registry' : 'Maven Central';
}

function formatSeconds(milliseconds: number): string {
    return `${(milliseconds / 1000).toFixed(1)} s`;
}

export function describeTimings(timings: AdvisorTimings | undefined, fromNpm = false): string | undefined {
    if (timings === undefined) {
        return undefined;
    }

    const parts = [
        `${formatSeconds(timings.totalMs)} in total`,
        `${formatSeconds(timings.planMs)} planning`,
        ...(timings.searchMs === undefined ? [] : [`${formatSeconds(timings.searchMs)} on ${describeRegistry(fromNpm)}`]),
        ...(timings.rankMs === undefined ? [] : [`${formatSeconds(timings.rankMs)} ranking`])
    ];

    return `Time taken. ${parts.join(', ')}`;
}

export function describeSearch(searched: SearchedFor | undefined): string[] {
    if (searched === undefined) {
        return [];
    }

    return [
        ...(searched.terms.length === 0 ? [] : [`Search terms. ${searched.terms.join(', ')}`]),
        ...(searched.suggested.length === 0 ? [] : [`Suggested by the model. ${searched.suggested.join(', ')}`])
    ];
}

export function formatRunStartedForOutput(question: string): string[] {
    return ['', `Recommend Dependencies is working on "${question}". This can take up to a minute, and the results will appear here when it finishes.`];
}

function describeUnverified(unverifiedSuggestions: readonly string[], fromNpm: boolean | undefined): string[] {
    return unverifiedSuggestions.length === 0 ? [] : [`Not found on ${describeRegistry(fromNpm)}. ${unverifiedSuggestions.join(', ')}`];
}

export function formatResultForOutput(question: string, result: AdvisorResult, projectNote?: string): string[] {
    const lines = [`Recommend Dependencies`, `Request: ${question}`];

    if (projectNote !== undefined) {
        lines.push(`Project summary. ${projectNote}`);
    }

    if (result.kind === 'clarification') {
        lines.push(`The model needs more detail. ${result.message}`);
    } else if (result.kind === 'covered') {
        lines.push(COVERED_HEADLINE);

        if (result.note !== undefined) {
            lines.push(result.note);
        }

        lines.push(...result.artifacts.map((artifact) => `   ${describeCoveringArtifact(artifact)}`));
    } else if (result.kind === 'no-candidates') {
        lines.push(result.message);
        lines.push(...describeUnverified(result.unverifiedSuggestions, result.fromNpm));
        lines.push(...describeSearch(result.searched));
        lines.push(...result.warnings.map((warning) => `Warning. ${warning}`));
        lines.push(...describeSlowRequests(result.slowRequests));
    } else {
        lines.push(`Summary. ${result.summary}`);

        result.recommendations.forEach((recommendation, index) => {
            lines.push('');
            lines.push(`${index + 1}. ${libraryLabel(recommendation)} ${recommendation.version} (${recommendation.confidence} confidence)`);
            lines.push(`   Why. ${recommendation.reason}`);

            if (recommendation.tradeoffs !== undefined) {
                lines.push(`   Downside. ${recommendation.tradeoffs}`);
            }

            lines.push(`   Project. ${describePresence(recommendation)}`);
            lines.push(`   Version. ${describeVersionOrigin(recommendation)}`);

            const release = describeRelease(recommendation);

            if (release !== undefined) {
                lines.push(`   ${release}`);
            }

            // The scope is already part of the snippet, so only the headed groups are written here.
            for (const group of describeDetails(recommendation).filter((entry) => entry.heading !== undefined)) {
                lines.push(`   ${group.heading}`);
                lines.push(...group.lines.map((line) => `      ${line}`));
            }

            lines.push(...recommendation.snippet.split('\n').map((line) => `   ${line}`));
        });

        const notRecommended = result.considered.filter((artifact) => !artifact.recommended);

        lines.push('');
        lines.push(describeConsidered(result.considered, result.fromNpm));

        if (notRecommended.length > 0) {
            lines.push(`Not recommended. ${notRecommended.map((artifact) => `${libraryLabel(artifact)} ${artifact.version}`).join(', ')}`);
        }

        lines.push(...describeUnverified(result.unverifiedSuggestions, result.fromNpm));
        lines.push(...describeSearch(result.searched));
        lines.push(...result.warnings.map((warning) => `Warning. ${warning}`));
        lines.push(...describeSlowRequests(result.slowRequests));
    }

    const timing = describeTimings(result.timings, 'fromNpm' in result && result.fromNpm === true);

    if (timing !== undefined) {
        lines.push(timing);
    }

    const usage = formatUsage(result.usage);

    if (usage !== undefined) {
        lines.push(usage);
    }

    return lines;
}

export function describeAdvisorError(error: unknown): string {
    if (error instanceof AdvisorError) {
        return error.message;
    }

    if (error instanceof StructuredOutputError) {
        return 'The model did not give an answer that could be used. Try again, or try a different model.';
    }

    if (isProviderError(error)) {
        return describeProviderError(error);
    }

    return error instanceof Error ? `Something went wrong. ${error.message}` : 'Something went wrong.';
}
