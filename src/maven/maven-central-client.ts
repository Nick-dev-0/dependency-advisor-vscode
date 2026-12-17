import type { MavenCentralSearchDocument, MavenCentralSearchResponse } from '../models/maven-central';

const MAVEN_CENTRAL_SEARCH_ENDPOINT = 'https://search.maven.org/solrsearch/select';
const DEFAULT_SEARCH_ROWS = 20;
const MAX_SEARCH_ROWS = 100;
const DEFAULT_SEARCH_TIMEOUT_MS = 240_000;
export interface MavenCentralSearchOptions {
    rows?: number;
    start?: number;
    core?: 'gav';
    timeoutMs?: number;
    signal?: AbortSignal;
}

export class MavenCentralSearchError extends Error {
    constructor(message: string, statusCode?: number, retryAfter?: string) {
        super(message);
        this.name = 'MavenCentralSearchError';
        this.statusCode = statusCode;
        this.retryAfter = retryAfter;
    }

    readonly statusCode?: number;
    readonly retryAfter?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isStringRecord(value: unknown): value is Record<string, string> {
    return isRecord(value) && Object.values(value).every((item) => typeof item === 'string');
}

function isMavenCentralSearchDocument(value: unknown): value is MavenCentralSearchDocument {
    if (!isRecord(value)) {
        return false;
    }

    return typeof value.id === 'string'
        && typeof value.g === 'string'
        && typeof value.a === 'string'
        && (value.latestVersion === undefined || typeof value.latestVersion === 'string')
        && (value.v === undefined || typeof value.v === 'string')
        && (value.repositoryId === undefined || typeof value.repositoryId === 'string')
        && (value.p === undefined || typeof value.p === 'string')
        && (value.timestamp === undefined || typeof value.timestamp === 'number')
        && (value.versionCount === undefined || typeof value.versionCount === 'number')
        && (value.text === undefined || isStringArray(value.text))
        && (value.ec === undefined || isStringArray(value.ec));
}

function isMavenCentralSearchResponse(value: unknown): value is MavenCentralSearchResponse {
    if (!isRecord(value) || !isRecord(value.responseHeader) || !isRecord(value.response)) {
        return false;
    }

    const responseHeader = value.responseHeader;
    const response = value.response;

    return typeof responseHeader.status === 'number'
        && typeof responseHeader.QTime === 'number'
        && (responseHeader.params === undefined || isStringRecord(responseHeader.params))
        && typeof response.numFound === 'number'
        && typeof response.start === 'number'
        && Array.isArray(response.docs)
        && response.docs.every(isMavenCentralSearchDocument);
}

export class MavenCentralSearchClient {
    constructor(private readonly fetchImplementation: typeof fetch = fetch) {}

    async search(query: string, options: MavenCentralSearchOptions = {}): Promise<MavenCentralSearchResponse> {
        if (typeof query !== 'string' || !query.trim()) {
            throw new Error('Maven Central search query cannot be empty.');
        }

        const rows = options.rows ?? DEFAULT_SEARCH_ROWS;
        const start = options.start ?? 0;
        const timeoutMs = options.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;

        if (!Number.isSafeInteger(rows) || rows < 1 || rows > MAX_SEARCH_ROWS) {
            throw new RangeError(`Maven Central search rows must be between 1 and ${MAX_SEARCH_ROWS}.`);
        }

        if (!Number.isSafeInteger(start) || start < 0) {
            throw new RangeError('Maven Central search start must be a non-negative integer.');
        }

        if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
            throw new RangeError('Maven Central search timeout must be a positive integer.');
        }

        const url = new URL(MAVEN_CENTRAL_SEARCH_ENDPOINT);

        url.searchParams.set('q', query.trim());
        url.searchParams.set('rows', String(rows));
        url.searchParams.set('start', String(start));
        url.searchParams.set('wt', 'json');

        if (options.core) {
            url.searchParams.set('core', options.core);
        }

        const timeoutSignal = AbortSignal.timeout(timeoutMs);
        const requestSignal = options.signal === undefined ? timeoutSignal : AbortSignal.any([options.signal, timeoutSignal]);
        let httpResponse: Response;

        try {
            httpResponse = await this.fetchImplementation(url.toString(), {
                method: 'GET',
                headers: {
                    Accept: 'application/json'
                },
                redirect: 'error',
                signal: requestSignal
            });
        } catch (error: unknown) {
            if (options.signal?.aborted) {
                throw new MavenCentralSearchError('Maven Central search was cancelled.');
            }

            if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
                throw new MavenCentralSearchError(`Maven Central search request timed out after ${timeoutMs}ms.`);
            }

            const message = error instanceof Error ? error.message : String(error);

            throw new MavenCentralSearchError(`Maven Central search request failed: ${message}`);
        }

        if (!httpResponse.ok) {
            const retryAfter = httpResponse.headers.get('Retry-After') ?? undefined;

            throw new MavenCentralSearchError(
                `Maven Central search returned HTTP ${httpResponse.status}.`,
                httpResponse.status,
                retryAfter
            );
        }

        let responseBody: unknown;

        try {
            responseBody = await httpResponse.json();
        } catch (error: unknown) {
            if (options.signal?.aborted) {
                throw new MavenCentralSearchError('Maven Central search was cancelled.');
            }

            if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
                throw new MavenCentralSearchError(`Maven Central search request timed out after ${timeoutMs}ms.`);
            }

            throw new MavenCentralSearchError('Maven Central search returned invalid JSON.');
        }

        if (!isMavenCentralSearchResponse(responseBody)) {
            throw new MavenCentralSearchError('Maven Central search response does not match the expected structure.');
        }

        if (responseBody.responseHeader.status !== 0) {
            throw new MavenCentralSearchError(`Maven Central search reported API status ${responseBody.responseHeader.status}.`);
        }

        return responseBody;
    }
}