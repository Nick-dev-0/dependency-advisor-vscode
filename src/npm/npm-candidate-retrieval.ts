import { mapWithConcurrency } from '../recommend/concurrency';
import { DEFAULT_MAX_CANDIDATES, DEFAULT_ROWS_PER_SEARCH, DEFAULT_SEARCH_CONCURRENCY, sanitizeSearchTerm } from '../recommend/candidate-retrieval';
import type { RetrievalPlan, RetrievalResult, RetrievedCandidate } from '../recommend/candidate-retrieval';
import { isPackageName } from './npm-lockfile';
import { MAX_NPM_SEARCH_LENGTH } from './npm-registry';
import type { NpmLatestRelease, NpmPackageSource, NpmSearchHit } from './npm-registry';

// Used to find the download count and release date of a package that was suggested by name.
const NAME_SEARCH_SIZE = 5;

export interface NpmRetrievalOptions {
    maxCandidates?: number;
    rowsPerSearch?: number;
    concurrency?: number;
    signal?: AbortSignal;
}

// A name is put into an install command that the person pastes into a shell, so one that a shell or npm
// would read as something else is refused.
export function isRecommendablePackageName(value: unknown): value is string {
    return isPackageName(value) && !/^[-~]/.test(value);
}

interface Found {
    name: string;
    hit?: NpmSearchHit;
    // Already read for a suggested package. Search results are read later.
    latest?: NpmLatestRelease;
}

interface Checked {
    candidate?: RetrievedCandidate;
    deprecated?: string;
    withoutStableRelease?: string;
    failed?: string;
}

type Task = { kind: 'suggested'; name: string } | { kind: 'term'; term: string };

interface Outcome {
    task: Task;
    found: Found[];
    notFound?: boolean;
    failure?: string;
}

function describeFailure(error: unknown): string {
    return error instanceof Error ? error.message : 'unknown error';
}

function listNames(names: readonly string[], reason: string): string | undefined {
    if (names.length === 0) {
        return undefined;
    }

    if (names.length === 1) {
        return `${names[0]} was left out because it ${reason}.`;
    }

    return `${names.length} packages were left out, such as ${names[0]} and ${names[1]}. Each one ${reason}.`;
}

// The same job as retrieveCandidates does for Maven. Only packages that the registry knows are kept.
export async function retrieveNpmCandidates(source: NpmPackageSource, plan: RetrievalPlan, options: NpmRetrievalOptions = {}): Promise<RetrievalResult> {
    const maxCandidates = options.maxCandidates ?? DEFAULT_MAX_CANDIDATES;
    const rows = options.rowsPerSearch ?? DEFAULT_ROWS_PER_SEARCH;
    const concurrency = options.concurrency ?? DEFAULT_SEARCH_CONCURRENCY;
    const { signal } = options;
    const throwIfCancelled = (): void => signal?.throwIfAborted();

    const terms = [...new Set(plan.searchTerms.map(sanitizeSearchTerm).filter((term): term is string => term !== undefined))];
    const suggestions = [...new Set(plan.suggestedArtifacts.map((artifact) => artifact.artifactId).filter(isRecommendablePackageName))];
    const tasks: Task[] = [
        ...suggestions.map((name): Task => ({ kind: 'suggested', name })),
        ...terms.map((term): Task => ({ kind: 'term', term }))
    ];

    const lookUpName = async (name: string): Promise<NpmSearchHit | undefined> => {
        if (name.length > MAX_NPM_SEARCH_LENGTH) {
            return undefined;
        }

        try {
            return (await source.search(name, NAME_SEARCH_SIZE, signal)).find((hit) => hit.name === name);
        } catch {
            // Only the download count and the release date are lost.
            throwIfCancelled();

            return undefined;
        }
    };

    const runTask = async (task: Task): Promise<Outcome> => {
        throwIfCancelled();

        try {
            if (task.kind === 'term') {
                const hits = await source.search(task.term, rows, signal);

                return { task, found: hits.filter((hit) => !hit.insecure && isRecommendablePackageName(hit.name)).map((hit) => ({ name: hit.name, hit })) };
            }

            const [latest, hit] = await Promise.all([source.readLatest(task.name, signal), lookUpName(task.name)]);

            return latest === undefined
                ? { task, found: [], notFound: true }
                : { task, found: [{ name: task.name, latest, ...(hit === undefined ? {} : { hit }) }] };
        } catch (error) {
            throwIfCancelled();

            return { task, found: [], failure: describeFailure(error) };
        }
    };

    const outcomes = await mapWithConcurrency(tasks, concurrency, runTask);

    throwIfCancelled();

    const warnings: string[] = [];
    const unverifiedSuggestions: string[] = [];

    for (const outcome of outcomes) {
        if (outcome.failure !== undefined) {
            const what = outcome.task.kind === 'term'
                ? `The npm search for "${outcome.task.term}"`
                : `The npm lookup for ${outcome.task.name}`;

            warnings.push(`${what} failed. ${outcome.failure}`);
        } else if (outcome.notFound === true && outcome.task.kind === 'suggested') {
            unverifiedSuggestions.push(outcome.task.name);
        }
    }

    // Suggestions come first. The searches then take turns, so the first one cannot fill every place.
    const found = new Map<string, Found>();
    const add = (entry: Found | undefined): void => {
        if (entry !== undefined && !found.has(entry.name)) {
            found.set(entry.name, entry);
        }
    };
    const searches = outcomes.filter((outcome) => outcome.task.kind === 'term').map((outcome) => outcome.found);

    outcomes.filter((outcome) => outcome.task.kind === 'suggested').forEach((outcome) => outcome.found.forEach(add));

    for (let index = 0; searches.some((list) => index < list.length); index++) {
        searches.forEach((list) => add(list[index]));
    }

    const check = async ({ name, hit, latest }: Found): Promise<Checked> => {
        throwIfCancelled();

        let release = latest;

        if (release === undefined) {
            try {
                release = await source.readLatest(name, signal);
            } catch (error) {
                throwIfCancelled();

                return { failed: `${name} could not be checked. ${describeFailure(error)}` };
            }

            if (release === undefined) {
                return {};
            }
        }

        if (release.deprecated) {
            return { deprecated: name };
        }

        if (release.version.split('+')[0].includes('-')) {
            return { withoutStableRelease: name };
        }

        return {
            candidate: {
                groupId: '',
                artifactId: name,
                version: release.version,
                // The date of the search belongs to one version. It is only used when it is the same one.
                ...(hit?.timestamp === undefined || hit.version !== release.version ? {} : { timestamp: hit.timestamp }),
                ...(hit?.monthlyDownloads === undefined ? {} : { monthlyDownloads: hit.monthlyDownloads }),
                ...(release.license === undefined ? {} : { license: release.license }),
                ...(release.hasTypes ? { hasTypes: true } : {}),
                ...(release.esmOnly ? { esmOnly: true } : {}),
                ...(release.nodeRange === undefined ? {} : { nodeRange: release.nodeRange })
            }
        };
    };

    const entries = [...found.values()];
    const checked = await mapWithConcurrency(entries.slice(0, maxCandidates), concurrency, check);
    const missing = maxCandidates - checked.filter((entry) => entry.candidate !== undefined).length;

    // One more round fills the places of the packages that turned out to be unusable.
    if (missing > 0) {
        checked.push(...await mapWithConcurrency(entries.slice(maxCandidates, maxCandidates + missing), concurrency, check));
    }

    warnings.push(...checked.flatMap((entry) => entry.failed === undefined ? [] : [entry.failed]));

    for (const warning of [
        listNames(checked.flatMap((entry) => entry.deprecated ?? []), 'is deprecated'),
        listNames(checked.flatMap((entry) => entry.withoutStableRelease ?? []), 'has no stable release')
    ]) {
        if (warning !== undefined) {
            warnings.push(warning);
        }
    }

    const candidates = checked.flatMap((entry) => entry.candidate ?? []).slice(0, maxCandidates);
    // When nothing could be checked, the searches did not really work, even though they answered.
    const nothingChecked = candidates.length === 0 && checked.length > 0 && checked.every((entry) => entry.failed !== undefined);

    return {
        candidates,
        unverifiedSuggestions,
        warnings,
        failedSearches: nothingChecked ? tasks.length : outcomes.filter((outcome) => outcome.failure !== undefined).length,
        totalSearches: tasks.length,
        slowRequests: []
    };
}
