import { XMLParser } from 'fast-xml-parser';

export const MAVEN_CENTRAL_REPOSITORY_URL = 'https://repo1.maven.org/maven2';
export const DEFAULT_METADATA_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_METADATA_BYTES = 2_000_000;

const MAX_VERSIONS = 5000;
const MAX_VERSION_LENGTH = 100;
const NAME_PART = /^[A-Za-z0-9_.-]{1,100}$/;
const VERSION_PART = /^[A-Za-z0-9_.+~-]{1,100}$/;
const LAST_UPDATED = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/;

const xmlParser = new XMLParser({ processEntities: false, parseTagValue: false });

export class MavenMetadataError extends Error {
    public readonly statusCode?: number;

    public constructor(message: string, statusCode?: number) {
        super(message);
        this.name = 'MavenMetadataError';
        this.statusCode = statusCode;
    }
}

export interface MavenArtifactMetadata {
    release?: string;
    latest?: string;
    versions: string[];
    lastUpdated?: number;
}

export interface MavenMetadataRequestOptions {
    timeoutMs?: number;
    signal?: AbortSignal;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toArray(value: unknown): unknown[] {
    if (Array.isArray(value)) {
        return value;
    }

    return value === undefined || value === null ? [] : [value];
}

function readText(value: unknown): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }

    const trimmed = value.trim();

    return trimmed === '' ? undefined : trimmed;
}

function readVersion(value: unknown): string | undefined {
    const text = readText(value);

    return text !== undefined && text.length <= MAX_VERSION_LENGTH ? text : undefined;
}

// Maven writes this as yyyyMMddHHmmss in UTC. Anything that is not a real date is ignored.
export function parseMetadataTimestamp(value: string | undefined): number | undefined {
    const match = value === undefined ? null : LAST_UPDATED.exec(value);

    if (match === null) {
        return undefined;
    }

    const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
    const time = Date.UTC(year, month - 1, day, hour, minute, second);
    const date = new Date(time);

    const isRealDate = date.getUTCFullYear() === year
        && date.getUTCMonth() === month - 1
        && date.getUTCDate() === day
        && date.getUTCHours() === hour
        && date.getUTCMinutes() === minute
        && date.getUTCSeconds() === second;

    return isRealDate ? time : undefined;
}

export function parseMavenMetadata(xml: string): MavenArtifactMetadata | undefined {
    let parsed: unknown;

    try {
        parsed = xmlParser.parse(xml);
    } catch {
        return undefined;
    }

    const metadata = isRecord(parsed) ? parsed.metadata : undefined;
    const versioning = isRecord(metadata) ? metadata.versioning : undefined;

    if (!isRecord(versioning)) {
        return undefined;
    }

    const versionList = isRecord(versioning.versions) ? versioning.versions.version : undefined;
    const versions = toArray(versionList)
        .map(readVersion)
        .filter((version): version is string => version !== undefined)
        .slice(0, MAX_VERSIONS);

    const release = readVersion(versioning.release);
    const latest = readVersion(versioning.latest);
    const lastUpdated = parseMetadataTimestamp(readText(versioning.lastUpdated));

    return {
        ...(release === undefined ? {} : { release }),
        ...(latest === undefined ? {} : { latest }),
        versions,
        ...(lastUpdated === undefined ? {} : { lastUpdated })
    };
}

// A POM without a packaging element is a jar.
export function parsePomPackaging(xml: string): string | undefined {
    let parsed: unknown;

    try {
        parsed = xmlParser.parse(xml);
    } catch {
        return undefined;
    }

    const project = isRecord(parsed) ? parsed.project : undefined;

    if (!isRecord(project)) {
        return undefined;
    }

    const packaging = readText(project.packaging);

    return packaging === undefined ? 'jar' : packaging.toLowerCase();
}

function isSafeName(value: string): boolean {
    return NAME_PART.test(value) && !value.includes('..');
}

function createGroupPath(groupId: string): string {
    const segments = groupId.split('.');

    if (!NAME_PART.test(groupId) || segments.some((segment) => segment === '')) {
        throw new MavenMetadataError('The group ID is not a valid Maven name.');
    }

    return segments.map(encodeURIComponent).join('/');
}

export function createArtifactUrl(groupId: string, artifactId: string): string {
    if (!isSafeName(artifactId)) {
        throw new MavenMetadataError('The artifact ID is not a valid Maven name.');
    }

    return `${MAVEN_CENTRAL_REPOSITORY_URL}/${createGroupPath(groupId)}/${encodeURIComponent(artifactId)}`;
}

export class MavenMetadataClient {
    public constructor(
        private readonly fetchImplementation: typeof fetch = fetch,
        private readonly maxBytes: number = DEFAULT_MAX_METADATA_BYTES
    ) {}

    // Returns undefined when Maven Central has no such artifact.
    public async readMetadata(groupId: string, artifactId: string, options: MavenMetadataRequestOptions = {}): Promise<MavenArtifactMetadata | undefined> {
        const text = await this.readText(`${createArtifactUrl(groupId, artifactId)}/maven-metadata.xml`, options);

        if (text === undefined) {
            return undefined;
        }

        const metadata = parseMavenMetadata(text);

        if (metadata === undefined) {
            throw new MavenMetadataError('Maven Central returned metadata that could not be read.');
        }

        return metadata;
    }

    // Returns undefined when the POM does not exist or cannot be read.
    public async readPackaging(groupId: string, artifactId: string, version: string, options: MavenMetadataRequestOptions = {}): Promise<string | undefined> {
        if (!VERSION_PART.test(version) || version.includes('..')) {
            throw new MavenMetadataError('The version is not a valid Maven version.');
        }

        const encodedVersion = encodeURIComponent(version);
        const text = await this.readText(`${createArtifactUrl(groupId, artifactId)}/${encodedVersion}/${encodeURIComponent(artifactId)}-${encodedVersion}.pom`, options);

        return text === undefined ? undefined : parsePomPackaging(text);
    }

    private async readText(url: string, options: MavenMetadataRequestOptions): Promise<string | undefined> {
        const timeoutMs = options.timeoutMs ?? DEFAULT_METADATA_TIMEOUT_MS;

        if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
            throw new RangeError('The metadata timeout must be a positive integer.');
        }

        const timeoutSignal = AbortSignal.timeout(timeoutMs);
        const signal = options.signal === undefined ? timeoutSignal : AbortSignal.any([options.signal, timeoutSignal]);

        try {
            const response = await this.fetchImplementation(url, {
                method: 'GET',
                headers: { Accept: 'application/xml, text/xml' },
                redirect: 'error',
                signal
            });

            if (response.status === 404) {
                await response.body?.cancel();
                return undefined;
            }

            if (!response.ok) {
                await response.body?.cancel();
                throw new MavenMetadataError(`Maven Central returned HTTP ${response.status}.`, response.status);
            }

            return await this.readLimitedText(response);
        } catch (error) {
            throw this.translateFailure(error, options.signal, timeoutMs);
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
                throw new MavenMetadataError('Maven Central returned more data than expected.');
            }

            text += decoder.decode(value, { stream: true });
        }

        return text + decoder.decode();
    }

    private translateFailure(error: unknown, userSignal: AbortSignal | undefined, timeoutMs: number): Error {
        if (error instanceof MavenMetadataError || error instanceof RangeError) {
            return error;
        }

        if (userSignal?.aborted) {
            return new MavenMetadataError('The lookup was cancelled.');
        }

        if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
            return new MavenMetadataError(`Maven Central did not answer within ${Number((timeoutMs / 1000).toFixed(1))} seconds.`);
        }

        return new MavenMetadataError(`Maven Central could not be reached. ${error instanceof Error ? error.message : ''}`.trim());
    }
}
