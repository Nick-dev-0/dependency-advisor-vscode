import { createArtifactUrl } from '../maven/maven-metadata-client';
import { isValidVersionText } from '../recommend/candidate-retrieval';

export const DEFAULT_JAR_TIMEOUT_MS = 20_000;
export const DEFAULT_MAX_JAR_BYTES = 40 * 1024 * 1024;

export type JarDownloadFailure = 'too-large' | 'timeout' | 'cancelled' | 'network' | 'http';

export class JarDownloadError extends Error {
    public constructor(public readonly failure: JarDownloadFailure, message: string) {
        super(message);
        this.name = 'JarDownloadError';
    }
}

export interface JarDownloadOptions {
    signal?: AbortSignal;
    timeoutMs?: number;
}

export interface JarSource {
    // Returns undefined when Maven Central has no JAR for this version.
    download(groupId: string, artifactId: string, version: string, options?: JarDownloadOptions): Promise<Buffer | undefined>;
}

function describeSize(bytes: number): string {
    return `${Math.round(bytes / (1024 * 1024))} MB`;
}

// Fetches the JAR of a release from Maven Central into memory. Releases never change, so the same address always gives the same file.
export class MavenCentralJarSource implements JarSource {
    public constructor(
        private readonly fetchImplementation: typeof fetch = fetch,
        private readonly maxBytes: number = DEFAULT_MAX_JAR_BYTES
    ) {}

    public async download(groupId: string, artifactId: string, version: string, options: JarDownloadOptions = {}): Promise<Buffer | undefined> {
        if (!isValidVersionText(version) || version.includes('..')) {
            throw new JarDownloadError('http', 'The version is not a valid Maven version.');
        }

        const timeoutMs = options.timeoutMs ?? DEFAULT_JAR_TIMEOUT_MS;
        const encodedVersion = encodeURIComponent(version);
        const url = `${createArtifactUrl(groupId, artifactId)}/${encodedVersion}/${encodeURIComponent(artifactId)}-${encodedVersion}.jar`;
        const timeoutSignal = AbortSignal.timeout(timeoutMs);
        const signal = options.signal === undefined ? timeoutSignal : AbortSignal.any([options.signal, timeoutSignal]);

        try {
            const response = await this.fetchImplementation(url, { method: 'GET', redirect: 'error', signal });

            if (response.status === 404) {
                await response.body?.cancel();

                return undefined;
            }

            if (!response.ok) {
                await response.body?.cancel();
                throw new JarDownloadError('http', `Maven Central returned HTTP ${response.status}.`);
            }

            const declared = Number(response.headers.get('content-length'));

            if (Number.isFinite(declared) && declared > this.maxBytes) {
                await response.body?.cancel();
                throw new JarDownloadError('too-large', `The JAR is larger than ${describeSize(this.maxBytes)}.`);
            }

            return await this.readLimited(response);
        } catch (error) {
            throw this.translate(error, options.signal, timeoutMs);
        }
    }

    private async readLimited(response: Response): Promise<Buffer> {
        if (response.body === null) {
            return Buffer.alloc(0);
        }

        const reader = response.body.getReader();
        const chunks: Buffer[] = [];
        let received = 0;

        for (;;) {
            const { done, value } = await reader.read();

            if (done) {
                break;
            }

            received += value.byteLength;

            if (received > this.maxBytes) {
                await reader.cancel();
                throw new JarDownloadError('too-large', `The JAR is larger than ${describeSize(this.maxBytes)}.`);
            }

            chunks.push(Buffer.from(value));
        }

        return Buffer.concat(chunks);
    }

    private translate(error: unknown, userSignal: AbortSignal | undefined, timeoutMs: number): Error {
        if (error instanceof JarDownloadError || error instanceof RangeError) {
            return error;
        }

        if (userSignal?.aborted) {
            return new JarDownloadError('cancelled', 'The check was cancelled.');
        }

        if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
            return new JarDownloadError('timeout', `The download took longer than ${Number((timeoutMs / 1000).toFixed(1))} seconds.`);
        }

        return new JarDownloadError('network', 'Maven Central could not be reached.');
    }
}
