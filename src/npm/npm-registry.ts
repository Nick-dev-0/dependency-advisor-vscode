import { isEsmOnly } from './npm-compatibility';
import { REPOSITORY_URL } from '../ai/ai-consent';
import type { AiConsent, AiDisclosure } from '../ai/ai-consent';
import { isPackageName, isPackageVersion } from './npm-lockfile';

export const NPM_REGISTRY_HOST = 'registry.npmjs.org';
export const DEFAULT_NPM_TIMEOUT_MS = 20_000;
// Large packages list thousands of versions. The short form of next was 26 MB when this was written.
export const DEFAULT_MAX_NPM_BYTES = 50_000_000;
// One version of a package and a page of search results are both small.
export const DEFAULT_MAX_NPM_ANSWER_BYTES = 2_000_000;
// Recommendations ask about more packages than an upgrade check, so each request gets less time.
export const DEFAULT_NPM_DISCOVERY_TIMEOUT_MS = 10_000;
// The registry refuses a search text outside these lengths.
export const MIN_NPM_SEARCH_LENGTH = 2;
export const MAX_NPM_SEARCH_LENGTH = 64;
// Kept apart from the consent for upgrade advice, which promises that only vulnerable package names are sent.
export const NPM_SEARCH_CONSENT_KEY = `${NPM_REGISTRY_HOST}/recommendations`;

const LICENSE_TEXT = /^[A-Za-z0-9 .+()-]{1,60}$/;

// What the registry says about the newest version of a package.
export interface NpmLatestRelease {
    version: string;
    deprecated: boolean;
    license?: string;
    hasTypes: boolean;
    esmOnly?: boolean;
    // The Node versions the package says it works with.
    nodeRange?: string;
}

export interface NpmSearchHit {
    name: string;
    version: string;
    timestamp?: number;
    monthlyDownloads?: number;
    insecure: boolean;
}

export interface NpmPackageSource {
    search(text: string, size: number, signal?: AbortSignal): Promise<NpmSearchHit[]>;
    // Resolves to undefined when the registry does not have the package.
    readLatest(name: string, signal?: AbortSignal): Promise<NpmLatestRelease | undefined>;
}

export function createNpmRegistryDisclosure(): AiDisclosure {
    return {
        message: 'Look up newer versions on the npm registry?',
        detail: `This sends the names of the packages that have known vulnerabilities to ${NPM_REGISTRY_HOST}, to find newer releases. Nothing else about your project is sent and no AI model is involved. You are only asked once.`,
        repositoryUrl: REPOSITORY_URL
    };
}

export async function ensureNpmRegistryConsent(consent: Pick<AiConsent, 'has' | 'grant'>, confirm: (disclosure: AiDisclosure) => Promise<boolean>): Promise<boolean> {
    if (consent.has(NPM_REGISTRY_HOST)) {
        return true;
    }

    if (!await confirm(createNpmRegistryDisclosure())) {
        return false;
    }

    await consent.grant(NPM_REGISTRY_HOST);

    return true;
}

export function createNpmSearchDisclosure(): AiDisclosure {
    return {
        message: 'Search the npm registry for recommendations?',
        detail: `This sends search words and package names that the AI model chose for your question to ${NPM_REGISTRY_HOST}, to find packages and check that they exist. Nothing else about your project is sent to it. You are only asked once.`,
        repositoryUrl: REPOSITORY_URL
    };
}

export async function ensureNpmSearchConsent(consent: Pick<AiConsent, 'has' | 'grant'>, confirm: (disclosure: AiDisclosure) => Promise<boolean>): Promise<boolean> {
    if (consent.has(NPM_SEARCH_CONSENT_KEY)) {
        return true;
    }

    if (!await confirm(createNpmSearchDisclosure())) {
        return false;
    }

    await consent.grant(NPM_SEARCH_CONSENT_KEY);

    return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// The stable versions worth suggesting. Nothing above the version tagged latest, and no deprecated one.
export function readSuggestableVersions(raw: unknown): string[] | undefined {
    if (!isRecord(raw) || !isRecord(raw.versions)) {
        return undefined;
    }

    const published = raw.versions;
    const tagged = isRecord(raw['dist-tags']) ? raw['dist-tags'].latest : undefined;
    const numbers = (version: string): number[] => version.split(/[-+]/)[0].split('.').map(Number);
    const isAbove = (version: string, limit: string): boolean => {
        const [left, right] = [numbers(version), numbers(limit)];
        const index = left.findIndex((part, position) => part !== right[position]);

        return index >= 0 && left[index] > right[index];
    };
    const stable = Object.keys(published).filter((version) =>
        isPackageVersion(version) && !version.split('+')[0].includes('-') && (!isPackageVersion(tagged) || !isAbove(version, tagged)));
    const current = stable.filter((version) => {
        const details = published[version];

        return !isRecord(details) || typeof details.deprecated !== 'string';
    });

    // When the whole package is deprecated, a fixed version of it is still better than a vulnerable one.
    return current.length > 0 ? current : stable;
}

export function readLatestRelease(raw: unknown): NpmLatestRelease | undefined {
    if (!isRecord(raw) || !isPackageVersion(raw.version)) {
        return undefined;
    }

    const license = typeof raw.license === 'string' && LICENSE_TEXT.test(raw.license) ? raw.license : undefined;

    const node = isRecord(raw.engines) ? raw.engines.node : undefined;

    return {
        version: raw.version,
        deprecated: raw.deprecated !== undefined && raw.deprecated !== false && raw.deprecated !== '',
        ...(license === undefined ? {} : { license }),
        hasTypes: typeof raw.types === 'string' || typeof raw.typings === 'string',
        ...(isEsmOnly(raw) ? { esmOnly: true } : {}),
        ...(typeof node === 'string' ? { nodeRange: node } : {})
    };
}

// Entries that do not look like a package are left out.
export function readSearchHits(raw: unknown): NpmSearchHit[] | undefined {
    if (!isRecord(raw) || !Array.isArray(raw.objects)) {
        return undefined;
    }

    return (raw.objects as unknown[]).flatMap((entry): NpmSearchHit[] => {
        if (!isRecord(entry) || !isRecord(entry.package)) {
            return [];
        }

        const { name, version, date } = entry.package;

        if (!isPackageName(name) || !isPackageVersion(version)) {
            return [];
        }

        const timestamp = typeof date === 'string' ? Date.parse(date) : NaN;
        const monthly = isRecord(entry.downloads) ? entry.downloads.monthly : undefined;
        const insecure = isRecord(entry.flags) ? entry.flags.insecure : undefined;

        return [{
            name,
            version,
            ...(Number.isFinite(timestamp) && timestamp > 0 ? { timestamp } : {}),
            ...(typeof monthly === 'number' && Number.isSafeInteger(monthly) && monthly >= 0 ? { monthlyDownloads: monthly } : {}),
            insecure: insecure !== undefined && insecure !== 0 && insecure !== false
        }];
    });
}

export class NpmRegistryClient implements NpmPackageSource {
    public constructor(
        private readonly fetchImplementation: typeof fetch = fetch,
        private readonly maxBytes: number = DEFAULT_MAX_NPM_BYTES,
        private readonly maxAnswerBytes: number = DEFAULT_MAX_NPM_ANSWER_BYTES
    ) {}

    // Resolves to undefined when the registry does not have the package.
    public async readVersions(name: string, signal?: AbortSignal): Promise<string[] | undefined> {
        if (!isPackageName(name)) {
            throw new RangeError('The package name is not valid.');
        }

        // The short form of the package document, which leaves out readmes and most other fields.
        const answer = await this.getJson(name.replace('/', '%2F'), DEFAULT_NPM_TIMEOUT_MS, this.maxBytes, signal, 'application/vnd.npm.install-v1+json');

        return answer === undefined ? undefined : readSuggestableVersions(answer);
    }

    public async readLatest(name: string, signal?: AbortSignal): Promise<NpmLatestRelease | undefined> {
        if (!isPackageName(name)) {
            throw new RangeError('The package name is not valid.');
        }

        const answer = await this.getJson(`${name.replace('/', '%2F')}/latest`, DEFAULT_NPM_DISCOVERY_TIMEOUT_MS, this.maxAnswerBytes, signal);

        if (answer === undefined) {
            return undefined;
        }

        const release = readLatestRelease(answer);

        if (release === undefined) {
            throw new Error('The npm registry answer could not be read.');
        }

        return release;
    }

    public async search(text: string, size: number, signal?: AbortSignal): Promise<NpmSearchHit[]> {
        if (text.length < MIN_NPM_SEARCH_LENGTH || text.length > MAX_NPM_SEARCH_LENGTH) {
            throw new RangeError('The search text is not valid.');
        }

        const answer = await this.getJson(`-/v1/search?text=${encodeURIComponent(text)}&size=${size}`, DEFAULT_NPM_DISCOVERY_TIMEOUT_MS, this.maxAnswerBytes, signal);
        const hits = answer === undefined ? undefined : readSearchHits(answer);

        if (hits === undefined) {
            throw new Error('The npm registry answer could not be read.');
        }

        return hits;
    }

    // Resolves to undefined when the registry answers that there is nothing there.
    private async getJson(path: string, timeoutMs: number, maxBytes: number, signal: AbortSignal | undefined, accept = 'application/json'): Promise<unknown> {
        const timeout = AbortSignal.timeout(timeoutMs);
        const response = await this.fetchImplementation(`https://${NPM_REGISTRY_HOST}/${path}`, {
            headers: { Accept: accept },
            redirect: 'error',
            signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout])
        });

        if (!response.ok || response.body === null) {
            await response.body?.cancel();

            if (response.status === 404) {
                return undefined;
            }

            throw new Error(`The npm registry returned HTTP ${response.status}.`);
        }

        const chunks: Uint8Array[] = [];
        let received = 0;

        for await (const chunk of response.body) {
            received += chunk.byteLength;

            if (received > maxBytes) {
                throw new Error('The npm registry returned more data than expected.');
            }

            chunks.push(chunk);
        }

        return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    }
}
