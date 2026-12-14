import { ProviderError } from '../ai/chat-provider';
import type { MavenCentralArtifact, MavenCentralArtifactSearchResult } from '../models/maven-central-artifact';
import type { MavenCentralArtifactVersionSearchResult } from '../models/maven-central-artifact-version';
import { mapWithConcurrency } from './concurrency';
import { isPreReleaseVersion, pickNewestStableVersion } from './version-utils';

export const DEFAULT_MAX_CANDIDATES = 12;
export const DEFAULT_ROWS_PER_SEARCH = 8;
export const DEFAULT_SEARCH_CONCURRENCY = 3;

const MAX_SEARCH_TERM_LENGTH = 60;
const VERSION_LOOKUP_ROWS = 100;
const COORDINATE_PART = /^[A-Za-z0-9_.-]{1,100}$/;
const VERSION_TEXT = /^[A-Za-z0-9_.+~-]{1,100}$/;

export interface ArtifactSearch {
    searchArtifacts(query: string, options?: { rows?: number; start?: number }): Promise<MavenCentralArtifactSearchResult>;
    searchArtifactVersions(groupId: string, artifactId: string, options?: { rows?: number; start?: number }): Promise<MavenCentralArtifactVersionSearchResult>;
}

export interface SuggestedArtifact {
    groupId: string;
    artifactId: string;
}

export interface RetrievalPlan {
    searchTerms: string[];
    suggestedArtifacts: SuggestedArtifact[];
}

export interface RetrievalOptions {
    maxCandidates?: number;
    rowsPerSearch?: number;
    concurrency?: number;
    signal?: AbortSignal;
}

export interface RetrievedCandidate {
    groupId: string;
    artifactId: string;
    version: string;
    packaging?: string;
    timestamp?: number;
    versionCount?: number;
}

export interface RetrievalResult {
    candidates: RetrievedCandidate[];
    unverifiedSuggestions: string[];
    warnings: string[];
    failedSearches: number;
    totalSearches: number;
}

export function sanitizeSearchTerm(term: string): string | undefined {
    const cleaned = term.replace(/[^A-Za-z0-9 ._-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_SEARCH_TERM_LENGTH).trim();

    return cleaned.length >= 2 ? cleaned : undefined;
}

export function isValidCoordinatePart(value: string): boolean {
    return COORDINATE_PART.test(value);
}

export function isValidVersionText(value: string): boolean {
    return VERSION_TEXT.test(value);
}

function describeFailure(error: unknown): string {
    return error instanceof Error ? error.message : 'unknown error';
}

type SearchTask =
    | { kind: 'term'; term: string }
    | { kind: 'suggested'; artifact: SuggestedArtifact };

interface TaskOutcome {
    task: SearchTask;
    artifacts: MavenCentralArtifact[];
    failure?: string;
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
    if (signal?.aborted) {
        throw new ProviderError('cancelled', 'The request was cancelled.');
    }
}

export async function retrieveCandidates(search: ArtifactSearch, plan: RetrievalPlan, options: RetrievalOptions = {}): Promise<RetrievalResult> {
    const maxCandidates = options.maxCandidates ?? DEFAULT_MAX_CANDIDATES;
    const rows = options.rowsPerSearch ?? DEFAULT_ROWS_PER_SEARCH;
    const warnings: string[] = [];

    const terms = [...new Set(plan.searchTerms.map(sanitizeSearchTerm).filter((term): term is string => term !== undefined))];
    const suggestions = plan.suggestedArtifacts.filter((artifact) => isValidCoordinatePart(artifact.groupId) && isValidCoordinatePart(artifact.artifactId));

    const tasks: SearchTask[] = [
        ...suggestions.map((artifact): SearchTask => ({ kind: 'suggested', artifact })),
        ...terms.map((term): SearchTask => ({ kind: 'term', term }))
    ];

    const outcomes = await mapWithConcurrency(tasks, options.concurrency ?? DEFAULT_SEARCH_CONCURRENCY, async (task): Promise<TaskOutcome> => {
        throwIfCancelled(options.signal);

        try {
            if (task.kind === 'suggested') {
                const query = `g:"${task.artifact.groupId}" AND a:"${task.artifact.artifactId}"`;
                const result = await search.searchArtifacts(query, { rows: 1 });

                return { task, artifacts: result.artifacts };
            }

            const result = await search.searchArtifacts(task.term, { rows });

            return { task, artifacts: result.artifacts };
        } catch (error) {
            return { task, artifacts: [], failure: describeFailure(error) };
        }
    });

    throwIfCancelled(options.signal);

    const failedSearches = outcomes.filter((outcome) => outcome.failure !== undefined).length;
    const unverifiedSuggestions: string[] = [];
    const found = new Map<string, MavenCentralArtifact>();

    for (const outcome of outcomes) {
        if (outcome.failure !== undefined) {
            warnings.push(outcome.task.kind === 'term'
                ? `The Maven Central search for "${outcome.task.term}" failed. ${outcome.failure}`
                : `The Maven Central lookup for ${outcome.task.artifact.groupId}:${outcome.task.artifact.artifactId} failed. ${outcome.failure}`);
            continue;
        }

        if (outcome.task.kind === 'suggested') {
            const { groupId, artifactId } = outcome.task.artifact;
            const exact = outcome.artifacts.find((artifact) => artifact.groupId === groupId && artifact.artifactId === artifactId);

            if (exact === undefined) {
                unverifiedSuggestions.push(`${groupId}:${artifactId}`);
                continue;
            }

            found.set(`${groupId}:${artifactId}`, exact);
            continue;
        }

        for (const artifact of outcome.artifacts) {
            const key = `${artifact.groupId}:${artifact.artifactId}`;

            if (!found.has(key)) {
                found.set(key, artifact);
            }
        }
    }

    // Names and versions go into a prompt, so anything that could not be a real Maven name is dropped
    // before it gets there. Maven Central already limits these characters, so this is a second line of defence.
    const wellFormed = [...found.values()].filter((artifact) =>
        isValidCoordinatePart(artifact.groupId)
        && isValidCoordinatePart(artifact.artifactId)
        && (artifact.latestVersion === undefined || isValidVersionText(artifact.latestVersion))
    );
    const malformedCount = found.size - wellFormed.length;

    if (malformedCount > 0) {
        warnings.push(`${malformedCount} search ${malformedCount === 1 ? 'result was' : 'results were'} skipped because ${malformedCount === 1 ? 'its name or version was' : 'their names or versions were'} not valid.`);
    }

    const usable = wellFormed
        .filter((artifact) => artifact.latestVersion !== undefined && artifact.packaging !== 'pom')
        .slice(0, maxCandidates);

    const resolved = await mapWithConcurrency(usable, options.concurrency ?? DEFAULT_SEARCH_CONCURRENCY, async (artifact): Promise<RetrievedCandidate | undefined> => {
        throwIfCancelled(options.signal);

        const latest = artifact.latestVersion as string;
        let version: string | undefined = isPreReleaseVersion(latest) ? undefined : latest;
        let timestamp = artifact.timestamp;

        if (version === undefined) {
            try {
                const versions = await search.searchArtifactVersions(artifact.groupId, artifact.artifactId, { rows: VERSION_LOOKUP_ROWS });

                version = pickNewestStableVersion(versions.versions);
                timestamp = versions.versions.find((release) => release.version === version)?.timestamp;
            } catch (error) {
                warnings.push(`The versions of ${artifact.groupId}:${artifact.artifactId} could not be loaded. ${describeFailure(error)}`);
                return undefined;
            }

            if (version === undefined) {
                warnings.push(`${artifact.groupId}:${artifact.artifactId} was left out because it has no stable release.`);
                return undefined;
            }

            if (!isValidVersionText(version)) {
                warnings.push(`${artifact.groupId}:${artifact.artifactId} was left out because its newest stable version is not valid.`);
                return undefined;
            }
        }

        return {
            groupId: artifact.groupId,
            artifactId: artifact.artifactId,
            version,
            ...(artifact.packaging === undefined ? {} : { packaging: artifact.packaging }),
            ...(timestamp === undefined ? {} : { timestamp }),
            ...(artifact.versionCount === undefined ? {} : { versionCount: artifact.versionCount })
        };
    });

    return {
        candidates: resolved.filter((candidate): candidate is RetrievedCandidate => candidate !== undefined),
        unverifiedSuggestions,
        warnings,
        failedSearches,
        totalSearches: tasks.length
    };
}
