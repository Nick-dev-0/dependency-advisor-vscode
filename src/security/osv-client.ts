import { isPackageName, isPackageVersion } from '../npm/npm-lockfile';
import { isValidCoordinatePart, isValidVersionText } from '../recommend/candidate-retrieval';
import { runHedged } from '../recommend/hedged-request';
import { isNpmPackage, isOsvSeverity } from './vulnerability-types';
import type { OsvSeverity } from './vulnerability-types';

export const OSV_HOST = 'api.osv.dev';
export const OSV_BASE_URL = `https://${OSV_HOST}`;
export const DEFAULT_OSV_TIMEOUT_MS = 15_000;
export const DEFAULT_OSV_HEDGE_MS = 6_000;
export const DEFAULT_MAX_OSV_BYTES = 2_000_000;
export const MAX_BATCH_SIZE = 500;
export const MAX_SUMMARY_LENGTH = 200;

const MAX_FIXED_VERSIONS = 4;
const VULNERABILITY_ID = /^[A-Za-z0-9_.:-]{1,100}$/;

export class OsvError extends Error {
    public readonly statusCode?: number;

    public constructor(message: string, statusCode?: number) {
        super(message);
        this.name = 'OsvError';
        this.statusCode = statusCode;
    }
}

export interface OsvCoordinate {
    groupId: string;
    artifactId: string;
    version: string;
}

export interface OsvBatchEntry {
    ids: string[];
    // True when OSV has more results for this version than it returned.
    truncated: boolean;
}

export interface OsvVulnerabilityDetail {
    id: string;
    withdrawn: boolean;
    summary?: string;
    severity?: OsvSeverity;
    // Fixed versions by package name, for example "org.example:library".
    fixedByPackage: Record<string, string[]>;
}

export interface OsvRequestOptions {
    timeoutMs?: number;
    hedgeMs?: number;
    signal?: AbortSignal;
}

export interface OsvLookup {
    queryBatch(coordinates: readonly OsvCoordinate[], options?: OsvRequestOptions): Promise<OsvBatchEntry[]>;
    getVulnerability(id: string, options?: OsvRequestOptions): Promise<OsvVulnerabilityDetail | undefined>;
}

export function osvPackageName(coordinate: Pick<OsvCoordinate, 'groupId' | 'artifactId'>): string {
    return isNpmPackage(coordinate) ? coordinate.artifactId : `${coordinate.groupId}:${coordinate.artifactId}`;
}

export function isValidVulnerabilityId(value: string): boolean {
    return VULNERABILITY_ID.test(value);
}

export function isCheckableCoordinate(coordinate: OsvCoordinate): boolean {
    if (isNpmPackage(coordinate)) {
        return isPackageName(coordinate.artifactId) && isPackageVersion(coordinate.version);
    }

    return isValidCoordinatePart(coordinate.groupId) && isValidCoordinatePart(coordinate.artifactId) && isValidVersionText(coordinate.version);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Text from OSV is shown to people, so control characters and line breaks are removed and the length is limited.
export function cleanOsvText(value: unknown): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }

    const singleLine = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();

    if (singleLine === '') {
        return undefined;
    }

    return singleLine.length > MAX_SUMMARY_LENGTH ? `${singleLine.slice(0, MAX_SUMMARY_LENGTH - 3)}...` : singleLine;
}

function readSeverity(raw: Record<string, unknown>): OsvSeverity | undefined {
    const label = isRecord(raw.database_specific) ? raw.database_specific.severity : undefined;

    if (typeof label !== 'string') {
        return undefined;
    }

    const normalized = label.trim().toLowerCase() === 'medium' ? 'moderate' : label.trim().toLowerCase();

    return isOsvSeverity(normalized) ? normalized : undefined;
}

function readFixedVersions(raw: Record<string, unknown>): Record<string, string[]> {
    const fixed: Record<string, string[]> = Object.create(null) as Record<string, string[]>;

    for (const affected of Array.isArray(raw.affected) ? raw.affected as unknown[] : []) {
        if (!isRecord(affected) || !isRecord(affected.package) || typeof affected.package.name !== 'string'
            // Maven names hold a colon and npm names never do, so one map can hold both without mixing them.
            || (affected.package.ecosystem !== 'Maven' && (affected.package.ecosystem !== 'npm' || affected.package.name.includes(':')))) {
            continue;
        }

        const versions = fixed[affected.package.name] ?? [];

        for (const range of Array.isArray(affected.ranges) ? affected.ranges as unknown[] : []) {
            for (const event of isRecord(range) && Array.isArray(range.events) ? range.events as unknown[] : []) {
                const version = isRecord(event) ? event.fixed : undefined;

                if (typeof version === 'string' && isValidVersionText(version) && !versions.includes(version) && versions.length < MAX_FIXED_VERSIONS) {
                    versions.push(version);
                }
            }
        }

        fixed[affected.package.name] = versions;
    }

    return fixed;
}

export function parseVulnerabilityDetail(raw: unknown, id: string): OsvVulnerabilityDetail | undefined {
    if (!isRecord(raw)) {
        return undefined;
    }

    const summary = cleanOsvText(raw.summary) ?? cleanOsvText(typeof raw.details === 'string' ? raw.details.split('\n')[0] : undefined);
    // A report of a malicious package has no rating, and it is the most serious kind there is.
    const severity = readSeverity(raw) ?? (id.startsWith('MAL-') ? 'critical' : undefined);

    return {
        id,
        withdrawn: typeof raw.withdrawn === 'string',
        ...(summary === undefined ? {} : { summary }),
        ...(severity === undefined ? {} : { severity }),
        fixedByPackage: readFixedVersions(raw)
    };
}

export function parseBatchResponse(raw: unknown, expectedCount: number): OsvBatchEntry[] {
    const results = isRecord(raw) ? raw.results : undefined;

    if (!Array.isArray(results) || results.length !== expectedCount) {
        throw new OsvError('OSV returned an answer that could not be understood.');
    }

    return results.map((result: unknown): OsvBatchEntry => {
        if (!isRecord(result)) {
            throw new OsvError('OSV returned an answer that could not be understood.');
        }

        const ids = [...new Set((Array.isArray(result.vulns) ? result.vulns as unknown[] : []).flatMap((entry): string[] =>
            isRecord(entry) && typeof entry.id === 'string' && VULNERABILITY_ID.test(entry.id) ? [entry.id] : []
        ))];

        return { ids, truncated: typeof result.next_page_token === 'string' && result.next_page_token !== '' };
    });
}

function isRetryable(error: unknown): boolean {
    const statusCode = typeof error === 'object' && error !== null ? (error as { statusCode?: unknown }).statusCode : undefined;

    // A stuck or broken connection is worth another try. An answer such as 429 or 404 would only repeat.
    return typeof statusCode !== 'number' || statusCode >= 500;
}

export class OsvClient implements OsvLookup {
    public constructor(
        private readonly fetchImplementation: typeof fetch = fetch,
        private readonly maxBytes: number = DEFAULT_MAX_OSV_BYTES
    ) {}

    // One entry per coordinate, in the same order. At most MAX_BATCH_SIZE coordinates at a time.
    public async queryBatch(coordinates: readonly OsvCoordinate[], options: OsvRequestOptions = {}): Promise<OsvBatchEntry[]> {
        if (coordinates.length === 0) {
            return [];
        }

        if (coordinates.length > MAX_BATCH_SIZE) {
            throw new RangeError(`OSV accepts at most ${MAX_BATCH_SIZE} dependencies at a time.`);
        }

        if (!coordinates.every(isCheckableCoordinate)) {
            throw new RangeError('A dependency name or version is not valid.');
        }

        const body = JSON.stringify({
            queries: coordinates.map((coordinate) => ({ package: { name: osvPackageName(coordinate), ecosystem: isNpmPackage(coordinate) ? 'npm' : 'Maven' }, version: coordinate.version }))
        });
        const answer = await this.send('/v1/querybatch', { method: 'POST', body }, options, false);

        return parseBatchResponse(answer, coordinates.length);
    }

    // Resolves to undefined when OSV does not know the identifier.
    public async getVulnerability(id: string, options: OsvRequestOptions = {}): Promise<OsvVulnerabilityDetail | undefined> {
        if (!VULNERABILITY_ID.test(id)) {
            throw new RangeError('The vulnerability identifier is not valid.');
        }

        const answer = await this.send(`/v1/vulns/${encodeURIComponent(id)}`, { method: 'GET' }, options, true);

        return answer === undefined ? undefined : parseVulnerabilityDetail(answer, id);
    }

    private async send(path: string, init: { method: 'GET' | 'POST'; body?: string }, options: OsvRequestOptions, allowNotFound: boolean): Promise<unknown> {
        const timeoutMs = options.timeoutMs ?? DEFAULT_OSV_TIMEOUT_MS;

        if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
            throw new RangeError('The OSV timeout must be a positive integer.');
        }

        try {
            const { value } = await runHedged((attemptSignal) => this.sendOnce(path, init, timeoutMs, attemptSignal, allowNotFound), {
                hedgeAfterMs: options.hedgeMs ?? DEFAULT_OSV_HEDGE_MS,
                shouldRetry: isRetryable,
                ...(options.signal === undefined ? {} : { signal: options.signal })
            });

            return value;
        } catch (error) {
            if (options.signal?.aborted) {
                throw new OsvError('The check was cancelled.');
            }

            throw error;
        }
    }

    private async sendOnce(path: string, init: { method: 'GET' | 'POST'; body?: string }, timeoutMs: number, attemptSignal: AbortSignal, allowNotFound: boolean): Promise<unknown> {
        const signal = AbortSignal.any([attemptSignal, AbortSignal.timeout(timeoutMs)]);
        let response: Response;

        try {
            response = await this.fetchImplementation(`${OSV_BASE_URL}${path}`, {
                method: init.method,
                headers: { Accept: 'application/json', ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }) },
                ...(init.body === undefined ? {} : { body: init.body }),
                redirect: 'error',
                signal
            });
        } catch (error) {
            throw this.translateFailure(error, attemptSignal, timeoutMs);
        }

        if (response.status === 404 && allowNotFound) {
            await response.body?.cancel();

            return undefined;
        }

        if (!response.ok) {
            await response.body?.cancel();

            throw new OsvError(response.status === 429 ? 'OSV is limiting requests right now. Try again in a minute.' : `OSV returned HTTP ${response.status}.`, response.status);
        }

        let text: string;

        try {
            text = await this.readLimitedText(response);
        } catch (error) {
            throw this.translateFailure(error, attemptSignal, timeoutMs);
        }

        try {
            return JSON.parse(text) as unknown;
        } catch {
            throw new OsvError('OSV returned an answer that could not be read.');
        }
    }

    private async readLimitedText(response: Response): Promise<string> {
        if (response.body === null) {
            return '';
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let received = 0;
        let text = '';

        for (;;) {
            const { done, value } = await reader.read();

            if (done) {
                break;
            }

            received += value.byteLength;

            if (received > this.maxBytes) {
                await reader.cancel();
                throw new OsvError('OSV returned more data than expected.');
            }

            text += decoder.decode(value, { stream: true });
        }

        return text + decoder.decode();
    }

    private translateFailure(error: unknown, attemptSignal: AbortSignal, timeoutMs: number): Error {
        if (error instanceof OsvError) {
            return error;
        }

        if (attemptSignal.aborted) {
            return new OsvError('The check was cancelled.');
        }

        if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
            return new OsvError(`OSV did not answer within ${Number((timeoutMs / 1000).toFixed(1))} seconds.`);
        }

        return new OsvError(`OSV could not be reached. ${error instanceof Error ? error.message : ''}`.trim());
    }
}
