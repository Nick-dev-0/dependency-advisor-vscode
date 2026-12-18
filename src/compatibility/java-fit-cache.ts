import type { StateStore } from '../ai/ai-consent';
import type { JavaFit } from './java-fit';

export const JAVA_FIT_CACHE_KEY = 'dependencyAdvisor.javaFit.cache.v1';
// A release never changes once published, so an answer stays right. The limit only keeps the stored data small.
export const JAVA_FIT_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const JAVA_FIT_CACHE_MAX_ENTRIES = 600;

interface CachedFit {
    at: number;
    fit: JavaFit;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRelease(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 99;
}

function isCount(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 10_000_000;
}

// Stored data is read back as untrusted, because it lives in a file that other software could change.
export function readStoredFit(value: unknown): JavaFit | undefined {
    if (!isRecord(value)) {
        return undefined;
    }

    switch (value.status) {
        case 'fits':
            return isRelease(value.builtFor) && isRelease(value.target) ? { status: 'fits', builtFor: value.builtFor, target: value.target } : undefined;
        case 'too-new':
            return isRelease(value.builtFor) && isRelease(value.target) && isCount(value.tooNew) && isCount(value.total) && value.total > 0 && value.tooNew <= value.total
                ? { status: 'too-new', builtFor: value.builtFor, target: value.target, tooNew: value.tooNew, total: value.total }
                : undefined;
        case 'not-compared':
            return isRelease(value.builtFor) ? { status: 'not-compared', builtFor: value.builtFor } : undefined;
        case 'no-code':
            return { status: 'no-code' };
        default:
            return undefined;
    }
}

function readEntry(value: unknown, now: number, ttlMs: number): CachedFit | undefined {
    if (!isRecord(value) || typeof value.at !== 'number' || value.at > now || now - value.at > ttlMs) {
        return undefined;
    }

    const fit = readStoredFit(value.fit);

    return fit === undefined ? undefined : { at: value.at, fit };
}

export interface JavaFitStore {
    get(key: string): JavaFit | undefined;
    set(key: string, fit: JavaFit): Promise<void>;
}

export class JavaFitCache implements JavaFitStore {
    public constructor(
        private readonly state: StateStore,
        private readonly now: () => number = Date.now,
        private readonly ttlMs: number = JAVA_FIT_CACHE_TTL_MS,
        private readonly maxEntries: number = JAVA_FIT_CACHE_MAX_ENTRIES
    ) {}

    public get(key: string): JavaFit | undefined {
        const stored = this.readAll();

        return Object.prototype.hasOwnProperty.call(stored, key) ? readEntry(stored[key], this.now(), this.ttlMs)?.fit : undefined;
    }

    // Only answers about the JAR itself are kept. A failed download says nothing about the release.
    public async set(key: string, fit: JavaFit): Promise<void> {
        if (fit.status === 'unknown') {
            return;
        }

        const now = this.now();
        const kept = new Map<string, CachedFit>();

        for (const [storedKey, value] of Object.entries(this.readAll())) {
            const entry = readEntry(value, now, this.ttlMs);

            if (entry !== undefined) {
                kept.set(storedKey, entry);
            }
        }

        kept.set(key, { at: now, fit });

        const newest = [...kept.entries()].sort((left, right) => right[1].at - left[1].at).slice(0, this.maxEntries);

        await this.state.update(JAVA_FIT_CACHE_KEY, Object.fromEntries(newest));
    }

    private readAll(): Record<string, unknown> {
        const value = this.state.get<unknown>(JAVA_FIT_CACHE_KEY, {});

        return isRecord(value) ? value : {};
    }
}
