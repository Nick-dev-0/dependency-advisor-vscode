import { ProviderError } from '../ai/chat-provider';
import type { MavenCentralArtifact, MavenCentralArtifactSearchResult } from '../models/maven-central-artifact';
import type { MavenCentralArtifactVersionSearchResult } from '../models/maven-central-artifact-version';
import { mapWithConcurrency } from './concurrency';
import { runHedged } from './hedged-request';
import { isPreReleaseVersion, pickNewestStableVersion } from './version-utils';

export const DEFAULT_MAX_CANDIDATES = 12;
export const DEFAULT_ROWS_PER_SEARCH = 8;
export const DEFAULT_SEARCH_CONCURRENCY = 4;
export const DEFAULT_METADATA_CONCURRENCY = 12;
// Maven Central usually answers within a fraction of a second, so a request that takes longer is treated as stuck.
export const DEFAULT_SEARCH_DEADLINE_MS = 10_000;
// The second attempt has to start well before the grace period ends, or it never gets a chance to answer.
export const DEFAULT_SEARCH_HEDGE_MS = 1_000;
// How long a search may keep running once every other lookup has finished and there are results to work with.
export const DEFAULT_SEARCH_GRACE_MS = 3_000;
export const DEFAULT_METADATA_DEADLINE_MS = 8_000;
export const DEFAULT_METADATA_HEDGE_MS = 2_000;
export const SLOW_REQUEST_MS = 3_000;

const MAX_SEARCH_TERM_LENGTH = 60;
const MAX_REPORTED_SLOW_REQUESTS = 5;
const VERSION_LOOKUP_ROWS = 100;
const COORDINATE_PART = /^[A-Za-z0-9_.-]{1,100}$/;
const VERSION_TEXT = /^[A-Za-z0-9_.+~-]{1,100}$/;

export interface LookupOptions {
    timeoutMs?: number;
    signal?: AbortSignal;
}

export interface ArtifactMetadata {
    release?: string;
    latest?: string;
    versions: string[];
    lastUpdated?: number;
}

export interface ArtifactSearch {
    searchArtifacts(query: string, options?: LookupOptions & { rows?: number; start?: number }): Promise<MavenCentralArtifactSearchResult>;
    searchArtifactVersions(groupId: string, artifactId: string, options?: LookupOptions & { rows?: number; start?: number }): Promise<MavenCentralArtifactVersionSearchResult>;
    // Optional. Reads the plain metadata file of an artifact, which is much quicker and more current than the search index.
    // Resolves to undefined when the artifact does not exist.
    readArtifactMetadata?(groupId: string, artifactId: string, options?: LookupOptions): Promise<ArtifactMetadata | undefined>;
    // Optional. Reads the packaging of one released version, so parent and BOM artifacts can be left out.
    readArtifactPackaging?(groupId: string, artifactId: string, version: string, options?: LookupOptions): Promise<string | undefined>;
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
    metadataConcurrency?: number;
    searchDeadlineMs?: number;
    searchHedgeMs?: number;
    searchGraceMs?: number;
    metadataDeadlineMs?: number;
    metadataHedgeMs?: number;
    timer?: () => number;
    signal?: AbortSignal;
}

export interface RetrievedCandidate {
    groupId: string;
    artifactId: string;
    version: string;
    packaging?: string;
    timestamp?: number;
    versionCount?: number;
    // Only known for npm packages.
    monthlyDownloads?: number;
    license?: string;
    hasTypes?: boolean;
    esmOnly?: boolean;
    nodeRange?: string;
}

export interface SlowRequest {
    label: string;
    ms: number;
    // Missing when the request failed.
    attempts?: number;
    failed: boolean;
}

export interface RetrievalResult {
    candidates: RetrievedCandidate[];
    unverifiedSuggestions: string[];
    warnings: string[];
    failedSearches: number;
    totalSearches: number;
    slowRequests: SlowRequest[];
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


function isRetryable(error: unknown): boolean {
    const statusCode = typeof error === 'object' && error !== null ? (error as { statusCode?: unknown }).statusCode : undefined;

    // A stuck or broken connection is worth another try. An answer such as 429 or 404 would only repeat.
    return typeof statusCode !== 'number' || statusCode >= 500;
}

type SearchTask =
    | { kind: 'term'; term: string }
    | { kind: 'suggested'; artifact: SuggestedArtifact };

interface TaskOutcome {
    task: SearchTask;
    artifacts: MavenCentralArtifact[];
    metadata?: ArtifactMetadata;
    notFound?: boolean;
    metadataFailed?: boolean;
    failure?: string;
    skipped?: boolean;
}

class SkippedSearchError extends Error {}

interface FoundArtifact {
    artifact: MavenCentralArtifact;
    metadata?: ArtifactMetadata;
    metadataFailed?: boolean;
}

interface ResolvedCandidate {
    candidate?: RetrievedCandidate;
    warning?: string;
    withoutStableRelease?: string;
}

interface ChosenRelease {
    version?: string;
    timestamp?: number;
    versionCount: number;
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
    if (signal?.aborted) {
        throw new ProviderError('cancelled', 'The request was cancelled.');
    }
}

// The newest stable release from the metadata file, and the time it was published when that is known for certain.
function chooseRelease(metadata: ArtifactMetadata, artifact: MavenCentralArtifact): ChosenRelease | undefined {
    const versions = metadata.versions.filter(isValidVersionText);
    const lastDeployed = metadata.release ?? metadata.latest;

    if (versions.length === 0 && lastDeployed === undefined) {
        return undefined;
    }

    const usableLast = lastDeployed !== undefined && isValidVersionText(lastDeployed) && !isPreReleaseVersion(lastDeployed) ? lastDeployed : undefined;
    const version = usableLast ?? pickNewestStableVersion(versions.map((entry) => ({ version: entry })));
    const versionCount = Math.max(metadata.versions.length, 1);

    if (version === undefined) {
        return { versionCount };
    }

    // The metadata file is rewritten whenever something is published, so its time belongs to the last published version only.
    const timestamp = version === lastDeployed && metadata.lastUpdated !== undefined
        ? metadata.lastUpdated
        : artifact.latestVersion === version ? artifact.timestamp : undefined;

    return { version, versionCount, ...(timestamp === undefined ? {} : { timestamp }) };
}

function describeWithoutStableRelease(names: readonly string[]): string | undefined {
    if (names.length === 0) {
        return undefined;
    }

    if (names.length === 1) {
        return `${names[0]} was left out because it has no stable release.`;
    }

    return `${names.length} artifacts were left out because they have no stable release, such as ${names[0]} and ${names[1]}.`;
}

export async function retrieveCandidates(search: ArtifactSearch, plan: RetrievalPlan, options: RetrievalOptions = {}): Promise<RetrievalResult> {
    const maxCandidates = options.maxCandidates ?? DEFAULT_MAX_CANDIDATES;
    const rows = options.rowsPerSearch ?? DEFAULT_ROWS_PER_SEARCH;
    const searchDeadlineMs = options.searchDeadlineMs ?? DEFAULT_SEARCH_DEADLINE_MS;
    const searchHedgeMs = options.searchHedgeMs ?? DEFAULT_SEARCH_HEDGE_MS;
    const searchGraceMs = options.searchGraceMs ?? DEFAULT_SEARCH_GRACE_MS;
    const metadataDeadlineMs = options.metadataDeadlineMs ?? DEFAULT_METADATA_DEADLINE_MS;
    const metadataHedgeMs = options.metadataHedgeMs ?? DEFAULT_METADATA_HEDGE_MS;
    const timer = options.timer ?? (() => performance.now());
    const warnings: string[] = [];
    const slowRequests: SlowRequest[] = [];

    const terms = [...new Set(plan.searchTerms.map(sanitizeSearchTerm).filter((term): term is string => term !== undefined))];
    const suggestions = plan.suggestedArtifacts.filter((artifact) => isValidCoordinatePart(artifact.groupId) && isValidCoordinatePart(artifact.artifactId));

    const tasks: SearchTask[] = [
        ...suggestions.map((artifact): SearchTask => ({ kind: 'suggested', artifact })),
        ...terms.map((term): SearchTask => ({ kind: 'term', term }))
    ];

    // A second attempt starts when the first one is slow, and the first answer wins.
    const timed = async <T>(label: string, kind: 'search' | 'metadata', call: (signal: AbortSignal, timeoutMs: number) => Promise<T>, signal = options.signal): Promise<T> => {
        const timeoutMs = kind === 'search' ? searchDeadlineMs : metadataDeadlineMs;
        const startedAt = timer();
        const note = (attempts: number | undefined): void => {
            const ms = Math.round(timer() - startedAt);

            if (ms >= SLOW_REQUEST_MS) {
                slowRequests.push({ label, ms, failed: attempts === undefined, ...(attempts === undefined ? {} : { attempts }) });
            }
        };

        try {
            const { value, attempts } = await runHedged((signal) => call(signal, timeoutMs), {
                hedgeAfterMs: kind === 'search' ? searchHedgeMs : metadataHedgeMs,
                shouldRetry: isRetryable,
                ...(signal === undefined ? {} : { signal })
            });

            note(attempts);

            return value;
        } catch (error) {
            note(undefined);
            throw error;
        }
    };

    // Once the only lookups left are searches, and something has been found, the searches get a short grace period.
    // Every lookup that starts or finishes restarts the period.
    const searching = new Map<SearchTask, AbortController>();
    let activeTasks = 0;
    let somethingFound = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;

    const restartGracePeriod = (): void => {
        clearTimeout(graceTimer);

        if (!somethingFound || searching.size === 0 || searching.size !== activeTasks) {
            return;
        }

        graceTimer = setTimeout(() => {
            searching.forEach((controller) => controller.abort(new SkippedSearchError()));
        }, searchGraceMs);
    };

    const searchIndex = async (task: SearchTask, label: string, query: string, rowCount: number): Promise<MavenCentralArtifactSearchResult> => {
        const controller = new AbortController();
        const signal = options.signal === undefined ? controller.signal : AbortSignal.any([options.signal, controller.signal]);

        searching.set(task, controller);
        restartGracePeriod();

        return timed(label, 'search', (attemptSignal, timeoutMs) => search.searchArtifacts(query, { rows: rowCount, timeoutMs, signal: attemptSignal }), signal);
    };

    const readMetadata = search.readArtifactMetadata?.bind(search);
    const readPackaging = search.readArtifactPackaging?.bind(search);

    const lookUpSuggestion = async (task: SearchTask, artifact: SuggestedArtifact): Promise<TaskOutcome> => {
        const name = `${artifact.groupId}:${artifact.artifactId}`;
        let metadataFailed = false;

        if (readMetadata !== undefined) {
            try {
                const metadata = await timed(`Metadata of ${name}`, 'metadata', (signal, timeoutMs) => readMetadata(artifact.groupId, artifact.artifactId, { timeoutMs, signal }));

                return metadata === undefined ? { task, artifacts: [], notFound: true } : { task, artifacts: [], metadata };
            } catch {
                throwIfCancelled(options.signal);
                metadataFailed = true;
            }
        }

        const query = `g:"${artifact.groupId}" AND a:"${artifact.artifactId}"`;
        const result = await searchIndex(task, `Lookup of ${name}`, query, 1);

        return { task, artifacts: result.artifacts, ...(metadataFailed ? { metadataFailed } : {}) };
    };

    const runTask = async (task: SearchTask): Promise<TaskOutcome> => {
        throwIfCancelled(options.signal);
        activeTasks++;

        try {
            const outcome = task.kind === 'suggested'
                ? await lookUpSuggestion(task, task.artifact)
                : { task, artifacts: (await searchIndex(task, `Search for "${task.term}"`, task.term, rows)).artifacts };

            somethingFound ||= outcome.artifacts.length > 0 || ('metadata' in outcome && outcome.metadata !== undefined);

            return outcome;
        } catch (error) {
            return { task, artifacts: [], failure: describeFailure(error), ...(error instanceof SkippedSearchError ? { skipped: true } : {}) };
        } finally {
            activeTasks--;
            searching.delete(task);
            restartGracePeriod();
        }
    };

    const suggestedTasks = tasks.filter((task) => task.kind === 'suggested');
    const termTasks = tasks.filter((task) => task.kind === 'term');
    const suggestedConcurrency = readMetadata === undefined ? options.concurrency ?? DEFAULT_SEARCH_CONCURRENCY : options.metadataConcurrency ?? DEFAULT_METADATA_CONCURRENCY;

    // Both groups run at the same time, so a slow search never holds up the quick metadata lookups.
    const [suggestedOutcomes, termOutcomes] = await Promise.all([
        mapWithConcurrency(suggestedTasks, suggestedConcurrency, runTask),
        mapWithConcurrency(termTasks, options.concurrency ?? DEFAULT_SEARCH_CONCURRENCY, runTask)
    ]);
    const outcomes = [...suggestedOutcomes, ...termOutcomes];

    throwIfCancelled(options.signal);

    const failedSearches = outcomes.filter((outcome) => outcome.failure !== undefined).length;
    const unverifiedSuggestions: string[] = [];
    const found = new Map<string, FoundArtifact>();

    for (const outcome of outcomes) {
        if (outcome.failure !== undefined) {
            const what = outcome.task.kind === 'term'
                ? `The Maven Central search for "${outcome.task.term}"`
                : `The Maven Central lookup for ${outcome.task.artifact.groupId}:${outcome.task.artifact.artifactId}`;

            warnings.push(outcome.skipped === true
                ? `${what} was skipped because it was taking too long.`
                : `${what} failed. ${outcome.failure}`);
            continue;
        }

        if (outcome.task.kind === 'suggested') {
            const { groupId, artifactId } = outcome.task.artifact;
            const key = `${groupId}:${artifactId}`;

            if (outcome.notFound === true) {
                unverifiedSuggestions.push(key);
                continue;
            }

            if (outcome.metadata !== undefined) {
                found.set(key, { artifact: { groupId, artifactId }, metadata: outcome.metadata });
                continue;
            }

            const exact = outcome.artifacts.find((artifact) => artifact.groupId === groupId && artifact.artifactId === artifactId);

            if (exact === undefined) {
                unverifiedSuggestions.push(key);
                continue;
            }

            found.set(key, { artifact: exact, ...(outcome.metadataFailed === true ? { metadataFailed: true } : {}) });
            continue;
        }

        for (const artifact of outcome.artifacts) {
            const key = `${artifact.groupId}:${artifact.artifactId}`;

            if (!found.has(key)) {
                found.set(key, { artifact });
            }
        }
    }

    // Names and versions go into a prompt, so anything that could not be a real Maven name is dropped
    // before it gets there. Maven Central already limits these characters, so this is a second line of defence.
    const wellFormed = [...found.values()].filter(({ artifact }) =>
        isValidCoordinatePart(artifact.groupId)
        && isValidCoordinatePart(artifact.artifactId)
        && (artifact.latestVersion === undefined || isValidVersionText(artifact.latestVersion))
    );
    const malformedCount = found.size - wellFormed.length;

    if (malformedCount > 0) {
        warnings.push(`${malformedCount} search ${malformedCount === 1 ? 'result was' : 'results were'} skipped because ${malformedCount === 1 ? 'its name or version was' : 'their names or versions were'} not valid.`);
    }

    const usable = wellFormed
        .filter((entry) => (entry.artifact.latestVersion !== undefined || entry.metadata !== undefined) && entry.artifact.packaging !== 'pom');

    const resolve = async (entry: FoundArtifact): Promise<ResolvedCandidate> => {
        throwIfCancelled(options.signal);

        const { artifact } = entry;
        const name = `${artifact.groupId}:${artifact.artifactId}`;
        let metadata = entry.metadata;

        if (metadata === undefined && entry.metadataFailed !== true && readMetadata !== undefined) {
            try {
                metadata = await timed(`Metadata of ${name}`, 'metadata', (signal, timeoutMs) => readMetadata(artifact.groupId, artifact.artifactId, { timeoutMs, signal }));
            } catch {
                throwIfCancelled(options.signal);
            }
        }

        const chosen = metadata === undefined ? undefined : chooseRelease(metadata, artifact);
        let version: string | undefined;
        let timestamp: number | undefined;
        let versionCount = artifact.versionCount;

        if (chosen !== undefined) {
            if (chosen.version === undefined) {
                return { withoutStableRelease: name };
            }

            version = chosen.version;
            timestamp = chosen.timestamp;
            versionCount = chosen.versionCount;
        } else {
            const latest = artifact.latestVersion;

            if (latest === undefined) {
                return {};
            }

            version = isPreReleaseVersion(latest) ? undefined : latest;
            timestamp = artifact.timestamp;

            if (version === undefined) {
                try {
                    const versions = await timed(`Versions of ${name}`, 'search', (signal, timeoutMs) => search.searchArtifactVersions(artifact.groupId, artifact.artifactId, { rows: VERSION_LOOKUP_ROWS, timeoutMs, signal }));

                    version = pickNewestStableVersion(versions.versions);
                    timestamp = versions.versions.find((release) => release.version === version)?.timestamp;
                } catch (error) {
                    throwIfCancelled(options.signal);

                    return { warning: `The versions of ${name} could not be loaded. ${describeFailure(error)}` };
                }

                if (version === undefined) {
                    return { withoutStableRelease: name };
                }

                if (!isValidVersionText(version)) {
                    return { warning: `${name} was left out because its newest stable version is not valid.` };
                }
            }
        }

        let packaging = artifact.packaging;

        if (packaging === undefined && readPackaging !== undefined) {
            try {
                packaging = await timed(`Packaging of ${name}`, 'metadata', (signal, timeoutMs) => readPackaging(artifact.groupId, artifact.artifactId, version as string, { timeoutMs, signal }));
            } catch {
                throwIfCancelled(options.signal);
            }

            if (packaging === 'pom') {
                return {};
            }
        }

        return {
            candidate: {
                groupId: artifact.groupId,
                artifactId: artifact.artifactId,
                version,
                ...(packaging === undefined ? {} : { packaging }),
                ...(timestamp === undefined ? {} : { timestamp }),
                ...(versionCount === undefined ? {} : { versionCount })
            }
        };
    };

    const resolveConcurrency = options.metadataConcurrency ?? DEFAULT_METADATA_CONCURRENCY;
    const resolved = await mapWithConcurrency(usable.slice(0, maxCandidates), resolveConcurrency, resolve);
    const missing = maxCandidates - resolved.filter((entry) => entry.candidate !== undefined).length;

    // Some artifacts only turn out to be unusable once their versions are known. One more round fills their places,
    // and there is only one so that a long run of unusable results cannot keep the person waiting.
    if (missing > 0) {
        resolved.push(...await mapWithConcurrency(usable.slice(maxCandidates, maxCandidates * 2), resolveConcurrency, resolve));
    }

    const withoutStableRelease = resolved.flatMap((entry) => entry.withoutStableRelease === undefined ? [] : [entry.withoutStableRelease]);

    warnings.push(...resolved.flatMap((entry) => entry.warning === undefined ? [] : [entry.warning]));

    const stableWarning = describeWithoutStableRelease(withoutStableRelease);

    if (stableWarning !== undefined) {
        warnings.push(stableWarning);
    }

    return {
        candidates: resolved.flatMap((entry) => entry.candidate === undefined ? [] : [entry.candidate]).slice(0, maxCandidates),
        unverifiedSuggestions,
        warnings,
        failedSearches,
        totalSearches: tasks.length,
        slowRequests: [...slowRequests].sort((left, right) => right.ms - left.ms).slice(0, MAX_REPORTED_SLOW_REQUESTS)
    };
}
