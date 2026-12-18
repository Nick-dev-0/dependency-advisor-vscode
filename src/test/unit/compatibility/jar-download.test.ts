import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { JarDownloadError, MavenCentralJarSource } from '../../../compatibility/jar-download';

function responseOf(body: Uint8Array | string, init: ResponseInit = {}): Response {
    return new Response(body as ConstructorParameters<typeof Response>[0], init);
}

const fetchReturning = (response: () => Response | Promise<Response>, seen: { url?: string; init?: RequestInit } = {}): typeof fetch =>
    (async (url: string | URL | Request, init?: RequestInit) => {
        seen.url = String(url);
        seen.init = init;

        return await response();
    }) as typeof fetch;

async function failure(work: Promise<unknown>): Promise<JarDownloadError> {
    try {
        await work;
    } catch (error) {
        assert.ok(error instanceof JarDownloadError, String(error));

        return error;
    }

    throw new Error('Expected a failure.');
}

suite('Maven Central JAR download', () => {
    test('downloads the JAR of a release without following redirects', async () => {
        const seen: { url?: string; init?: RequestInit } = {};
        const source = new MavenCentralJarSource(fetchReturning(() => responseOf(Buffer.from('jar bytes')), seen));

        const jar = await source.download('org.apache.commons', 'commons-csv', '1.12.0');

        assert.strictEqual(jar?.toString(), 'jar bytes');
        assert.strictEqual(seen.url, 'https://repo1.maven.org/maven2/org/apache/commons/commons-csv/1.12.0/commons-csv-1.12.0.jar');
        assert.strictEqual(seen.init?.redirect, 'error');
    });

    test('returns nothing when the release has no JAR', async () => {
        assert.strictEqual(await new MavenCentralJarSource(fetchReturning(() => responseOf('', { status: 404 }))).download('g', 'a', '1.0'), undefined);
    });

    test('reports any other HTTP error', async () => {
        const error = await failure(new MavenCentralJarSource(fetchReturning(() => responseOf('', { status: 503 }))).download('g', 'a', '1.0'));

        assert.strictEqual(error.failure, 'http');
        assert.strictEqual(error.message, 'Maven Central returned HTTP 503.');
    });

    test('refuses a JAR whose declared size is over the limit without reading it', async () => {
        const source = new MavenCentralJarSource(fetchReturning(() => responseOf('x', { headers: { 'content-length': '5000' } })), 1000);

        assert.strictEqual((await failure(source.download('g', 'a', '1.0'))).failure, 'too-large');
    });

    test('stops reading a JAR that turns out bigger than it declared', async () => {
        const source = new MavenCentralJarSource(fetchReturning(() => responseOf(Buffer.alloc(5000))), 1000);

        assert.strictEqual((await failure(source.download('g', 'a', '1.0'))).failure, 'too-large');
    });

    test('refuses a version or name that is not valid', async () => {
        const source = new MavenCentralJarSource(fetchReturning(() => responseOf('x')));

        await assert.rejects(() => source.download('g', 'a', '../../x'));
        await assert.rejects(() => source.download('g', 'a/../b', '1.0'));
        await assert.rejects(() => source.download('g..x', 'a', '1.0'));
    });

    test('says when Maven Central cannot be reached', async () => {
        const source = new MavenCentralJarSource(fetchReturning(() => { throw new TypeError('fetch failed'); }));

        const error = await failure(source.download('g', 'a', '1.0'));

        assert.strictEqual(error.failure, 'network');
        assert.strictEqual(error.message, 'Maven Central could not be reached.');
    });

    test('says when the download is too slow', async () => {
        const slow: typeof fetch = (async (_url: string | URL | Request, init?: RequestInit) => await new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        })) as typeof fetch;

        const error = await failure(new MavenCentralJarSource(slow).download('g', 'a', '1.0', { timeoutMs: 20 }));

        assert.strictEqual(error.failure, 'timeout');
        assert.ok(error.message.startsWith('The download took longer than'));
    });

    test('says when the caller cancelled', async () => {
        const controller = new AbortController();
        const slow: typeof fetch = (async (_url: string | URL | Request, init?: RequestInit) => await new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        })) as typeof fetch;
        const pending = new MavenCentralJarSource(slow).download('g', 'a', '1.0', { signal: controller.signal });

        controller.abort();

        assert.strictEqual((await failure(pending)).failure, 'cancelled');
    });
});
