import { REPOSITORY_URL } from '../ai/ai-consent';
import type { AiConsent, AiDisclosure } from '../ai/ai-consent';
import { isPackageName, isPackageVersion } from './npm-lockfile';

export const NPM_REGISTRY_HOST = 'registry.npmjs.org';
export const DEFAULT_NPM_TIMEOUT_MS = 20_000;
// Large packages list thousands of versions. The short form of next was 26 MB when this was written.
export const DEFAULT_MAX_NPM_BYTES = 50_000_000;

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

export class NpmRegistryClient {
    public constructor(
        private readonly fetchImplementation: typeof fetch = fetch,
        private readonly maxBytes: number = DEFAULT_MAX_NPM_BYTES
    ) {}

    // Resolves to undefined when the registry does not have the package.
    public async readVersions(name: string, signal?: AbortSignal): Promise<string[] | undefined> {
        if (!isPackageName(name)) {
            throw new RangeError('The package name is not valid.');
        }

        const timeout = AbortSignal.timeout(DEFAULT_NPM_TIMEOUT_MS);
        const response = await this.fetchImplementation(`https://${NPM_REGISTRY_HOST}/${name.replace('/', '%2F')}`, {
            // The short form of the package document, which leaves out readmes and most other fields.
            headers: { Accept: 'application/vnd.npm.install-v1+json' },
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

            if (received > this.maxBytes) {
                throw new Error('The npm registry returned more data than expected.');
            }

            chunks.push(chunk);
        }

        return readSuggestableVersions(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown);
    }
}
