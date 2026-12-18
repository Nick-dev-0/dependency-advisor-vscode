import type { StateStore } from '../ai/ai-consent';
import { mapWithConcurrency } from '../recommend/concurrency';
import { DepsDevError } from './deps-dev-client';
import type { DepsDevLookup } from './deps-dev-client';

export const DEFAULT_HEALTH_BUDGET_MS = 15_000;
export const DEFAULT_HEALTH_CONCURRENCY = 3;
export const HEALTH_CACHE_KEY = 'dependencyAdvisor.health.cache.v1';
export const HEALTH_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const HEALTH_CACHE_MAX_ENTRIES = 300;

export interface PackageHealth {
    licenses: string[];
    deprecated: boolean;
    deprecatedReason?: string;
    repository?: string;
    stars?: number;
    openIssues?: number;
    scorecard?: { score: number; date?: string };
}

export type HealthResult =
    | { status: 'found'; health: PackageHealth }
    // deps.dev has no record of this version.
    | { status: 'none' }
    | { status: 'unknown'; reason: string };

export interface HealthCoordinate {
    groupId: string;
    artifactId: string;
    version: string;
}

export interface HealthRunOptions {
    signal?: AbortSignal;
    budgetMs?: number;
    concurrency?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isShortText(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= 120;
}

// Stored data is read back as untrusted.
export function readStoredHealth(value: unknown): HealthResult | undefined {
    if (!isRecord(value)) {
        return undefined;
    }

    if (value.status === 'none') {
        return { status: 'none' };
    }

    if (value.status !== 'found' || !isRecord(value.health)) {
        return undefined;
    }

    const stored = value.health;

    if (!Array.isArray(stored.licenses) || !stored.licenses.every(isShortText) || stored.licenses.length > 4 || typeof stored.deprecated !== 'boolean') {
        return undefined;
    }

    const card = stored.scorecard;
    const scorecardValid = card === undefined || (isRecord(card) && typeof card.score === 'number' && card.score >= 0 && card.score <= 10 && (card.date === undefined || (typeof card.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(card.date))));
    const repositoryValid = stored.repository === undefined || (typeof stored.repository === 'string' && /^[a-z.]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(stored.repository));

    if (!scorecardValid || !repositoryValid || (stored.stars !== undefined && !isCount(stored.stars)) || (stored.openIssues !== undefined && !isCount(stored.openIssues))
        || (stored.deprecatedReason !== undefined && !isShortText(stored.deprecatedReason))) {
        return undefined;
    }

    return {
        status: 'found',
        health: {
            licenses: [...stored.licenses],
            deprecated: stored.deprecated,
            ...(stored.deprecatedReason === undefined ? {} : { deprecatedReason: stored.deprecatedReason as string }),
            ...(stored.repository === undefined ? {} : { repository: stored.repository as string }),
            ...(stored.stars === undefined ? {} : { stars: stored.stars as number }),
            ...(stored.openIssues === undefined ? {} : { openIssues: stored.openIssues as number }),
            ...(card === undefined ? {} : { scorecard: { score: (card as { score: number }).score, ...((card as { date?: string }).date === undefined ? {} : { date: (card as { date: string }).date }) } })
        }
    };
}

export class PackageHealthChecker {
    public constructor(
        private readonly lookup: DepsDevLookup,
        private readonly state?: StateStore,
        private readonly now: () => number = Date.now
    ) {}

    public async check(coordinate: HealthCoordinate, signal?: AbortSignal): Promise<HealthResult> {
        const key = `${coordinate.groupId}:${coordinate.artifactId}:${coordinate.version}`;
        const cached = this.readCached(key);

        if (cached !== undefined) {
            return cached;
        }

        let result: HealthResult;

        try {
            result = await this.fetch(coordinate, signal);
        } catch (error) {
            return { status: 'unknown', reason: error instanceof DepsDevError ? error.message : 'deps.dev could not be checked.' };
        }

        await this.store(key, result);

        return result;
    }

    private async fetch(coordinate: HealthCoordinate, signal: AbortSignal | undefined): Promise<HealthResult> {
        const version = await this.lookup.getVersion(coordinate.groupId, coordinate.artifactId, coordinate.version, signal);

        if (version === undefined) {
            return { status: 'none' };
        }

        const health: PackageHealth = {
            licenses: version.licenses,
            deprecated: version.deprecated,
            ...(version.deprecatedReason === undefined ? {} : { deprecatedReason: version.deprecatedReason })
        };
        const repository = version.projectIds[0];

        if (repository !== undefined) {
            health.repository = repository;

            // A failed look at the repository only leaves out the repository facts.
            try {
                const project = await this.lookup.getProject(repository, signal);

                if (project?.stars !== undefined) {
                    health.stars = project.stars;
                }

                if (project?.openIssues !== undefined) {
                    health.openIssues = project.openIssues;
                }

                if (project?.scorecard !== undefined) {
                    health.scorecard = project.scorecard;
                }
            } catch (error) {
                if (signal?.aborted) {
                    throw error;
                }
            }
        }

        return { status: 'found', health };
    }

    private readCached(key: string): HealthResult | undefined {
        if (this.state === undefined) {
            return undefined;
        }

        const stored = this.state.get<unknown>(HEALTH_CACHE_KEY, {});

        if (!isRecord(stored) || !Object.prototype.hasOwnProperty.call(stored, key)) {
            return undefined;
        }

        const entry = stored[key];

        if (!isRecord(entry) || typeof entry.at !== 'number' || entry.at > this.now() || this.now() - entry.at > HEALTH_CACHE_TTL_MS) {
            return undefined;
        }

        return readStoredHealth(entry.result);
    }

    private async store(key: string, result: HealthResult): Promise<void> {
        if (this.state === undefined || result.status === 'unknown') {
            return;
        }

        try {
            const stored = this.state.get<unknown>(HEALTH_CACHE_KEY, {});
            const kept: [string, { at: number; result: HealthResult }][] = [];

            for (const [storedKey, entry] of Object.entries(isRecord(stored) ? stored : {})) {
                if (isRecord(entry) && typeof entry.at === 'number' && entry.at <= this.now() && this.now() - entry.at <= HEALTH_CACHE_TTL_MS) {
                    const restored = readStoredHealth(entry.result);

                    if (restored !== undefined) {
                        kept.push([storedKey, { at: entry.at, result: restored }]);
                    }
                }
            }

            kept.push([key, { at: this.now(), result }]);
            await this.state.update(HEALTH_CACHE_KEY, Object.fromEntries(kept.sort((left, right) => right[1].at - left[1].at).slice(0, HEALTH_CACHE_MAX_ENTRIES)));
        } catch {
            // Remembering is only a speed up.
        }
    }
}

export async function checkPackageHealth(checker: PackageHealthChecker, coordinates: readonly HealthCoordinate[], options: HealthRunOptions = {}): Promise<HealthResult[]> {
    const budget = AbortSignal.timeout(options.budgetMs ?? DEFAULT_HEALTH_BUDGET_MS);
    const signal = options.signal === undefined ? budget : AbortSignal.any([options.signal, budget]);

    return await mapWithConcurrency(coordinates, options.concurrency ?? DEFAULT_HEALTH_CONCURRENCY, async (coordinate): Promise<HealthResult> => {
        try {
            return await checker.check(coordinate, signal);
        } catch {
            return { status: 'unknown', reason: 'The check did not finish.' };
        }
    });
}

function formatCount(value: number): string {
    return value.toLocaleString('en-US');
}

export function describeHealth(result: HealthResult | undefined): string[] {
    if (result === undefined) {
        return [];
    }

    if (result.status === 'none') {
        return ['Package health. deps.dev has no information about this version.'];
    }

    if (result.status === 'unknown') {
        return [`Package health. Could not be checked. ${result.reason}`];
    }

    const { health } = result;
    const lines = [health.licenses.length === 0
        ? 'Package health. No license information was found.'
        : `Package health. License ${health.licenses.join(' and ')}.`];

    if (health.deprecated) {
        lines.push(`Package health. Marked as deprecated${health.deprecatedReason === undefined ? '.' : `. ${health.deprecatedReason.replace(/[.!?]+$/, '')}.`}`);
    }

    if (health.scorecard !== undefined) {
        lines.push(`Package health. OpenSSF Scorecard ${health.scorecard.score} out of 10${health.scorecard.date === undefined ? '' : `, last checked ${health.scorecard.date}`}.`);
    }

    if (health.stars !== undefined || health.openIssues !== undefined) {
        const parts = [
            ...(health.stars === undefined ? [] : [`${formatCount(health.stars)} stars`]),
            ...(health.openIssues === undefined ? [] : [`${formatCount(health.openIssues)} open issues`])
        ];

        lines.push(`Package health. ${parts.join(' and ')} on ${health.repository ?? 'the source repository'}.`);
    }

    if (health.repository === undefined) {
        lines.push('Package health. No source repository is linked to this version.');
    }

    return lines;
}
