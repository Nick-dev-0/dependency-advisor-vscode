import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { MavenMetadataClient, MavenMetadataError, parseMavenMetadata, parseMetadataTimestamp, parsePomPackaging } from '../../../maven/maven-metadata-client';

const sampleMetadata = `<?xml version="1.0" encoding="UTF-8"?>
<metadata>
  <groupId>org.xerial</groupId>
  <artifactId>sqlite-jdbc</artifactId>
  <versioning>
    <latest>3.55.0.0</latest>
    <release>3.55.0.0</release>
    <versions>
      <version>3.49.1.0</version>
      <version>3.53.4.0</version>
      <version>3.55.0.0</version>
    </versions>
    <lastUpdated>20261209061745</lastUpdated>
  </versioning>
</metadata>`;

function xmlResponse(body: string, status = 200): Response {
    return new Response(body, { status, headers: { 'Content-Type': 'application/xml' } });
}

function createClient(handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>, maxBytes?: number): MavenMetadataClient {
    return new MavenMetadataClient((input, init) => Promise.resolve(handler(String(input), init)), maxBytes);
}

suite('Maven metadata parsing', () => {
    test('reads the release, the last update and the versions', () => {
        assert.deepStrictEqual(parseMavenMetadata(sampleMetadata), {
            release: '3.55.0.0',
            latest: '3.55.0.0',
            versions: ['3.49.1.0', '3.53.4.0', '3.55.0.0'],
            lastUpdated: Date.UTC(2026, 11, 9, 6, 17, 45)
        });
    });

    test('reads a file that lists a single version', () => {
        const xml = '<metadata><versioning><release>1.0</release><versions><version>1.0</version></versions></versioning></metadata>';

        assert.deepStrictEqual(parseMavenMetadata(xml), { release: '1.0', versions: ['1.0'] });
    });

    test('reads a file without a version list', () => {
        assert.deepStrictEqual(parseMavenMetadata('<metadata><versioning><latest>2.0</latest></versioning></metadata>'), { latest: '2.0', versions: [] });
    });

    test('ignores values that are too long or empty', () => {
        const xml = `<metadata><versioning><release>${'1'.repeat(101)}</release><versions><version> </version><version>2.0</version></versions></versioning></metadata>`;

        assert.deepStrictEqual(parseMavenMetadata(xml), { versions: ['2.0'] });
    });

    test('gives nothing for text that is not Maven metadata', () => {
        assert.strictEqual(parseMavenMetadata('<html><body>Not found</body></html>'), undefined);
        assert.strictEqual(parseMavenMetadata('plain text'), undefined);
        assert.strictEqual(parseMavenMetadata(''), undefined);
    });

    test('does not expand entities', () => {
        const xml = '<!DOCTYPE metadata [<!ENTITY big "AAAA">]><metadata><versioning><release>&big;</release></versioning></metadata>';

        assert.notStrictEqual(parseMavenMetadata(xml)?.release, 'AAAA');
    });
});

suite('Metadata timestamps', () => {
    test('reads the Maven format as UTC', () => {
        assert.strictEqual(parseMetadataTimestamp('20261209061745'), Date.UTC(2026, 11, 9, 6, 17, 45));
    });

    test('rejects text that is not a real date', () => {
        for (const value of ['20261309061745', '20260230061745', '20261209256145', '2026120906174', 'yesterday', '']) {
            assert.strictEqual(parseMetadataTimestamp(value), undefined, value);
        }

        assert.strictEqual(parseMetadataTimestamp(undefined), undefined);
    });
});

suite('POM packaging', () => {
    test('reads the packaging', () => {
        assert.strictEqual(parsePomPackaging('<project><packaging>pom</packaging></project>'), 'pom');
        assert.strictEqual(parsePomPackaging('<project><packaging>Bundle</packaging></project>'), 'bundle');
    });

    test('treats a missing packaging as a jar', () => {
        assert.strictEqual(parsePomPackaging('<project><artifactId>a</artifactId></project>'), 'jar');
    });

    test('gives nothing for text that is not a POM', () => {
        assert.strictEqual(parsePomPackaging('<html></html>'), undefined);
        assert.strictEqual(parsePomPackaging('nothing'), undefined);
    });
});

suite('Maven metadata client', () => {
    test('asks the Maven Central file server for the metadata file', async () => {
        let requestedUrl = '';
        let requestedInit: RequestInit | undefined;
        const client = createClient((url, init) => {
            requestedUrl = url;
            requestedInit = init;
            return xmlResponse(sampleMetadata);
        });

        const metadata = await client.readMetadata('org.xerial', 'sqlite-jdbc');

        assert.strictEqual(requestedUrl, 'https://repo1.maven.org/maven2/org/xerial/sqlite-jdbc/maven-metadata.xml');
        assert.strictEqual(requestedInit?.method, 'GET');
        assert.strictEqual(requestedInit?.redirect, 'error');
        assert.ok(requestedInit?.signal);
        assert.strictEqual(metadata?.release, '3.55.0.0');
    });

    test('returns nothing when the artifact does not exist', async () => {
        const client = createClient(() => xmlResponse('Not Found', 404));

        assert.strictEqual(await client.readMetadata('g', 'missing'), undefined);
    });

    test('reports other HTTP errors with their status', async () => {
        const client = createClient(() => xmlResponse('Unavailable', 503));

        await assert.rejects(client.readMetadata('g', 'a'), (error: unknown) => error instanceof MavenMetadataError && error.statusCode === 503 && error.message.includes('HTTP 503'));
    });

    test('reports metadata that cannot be read', async () => {
        const client = createClient(() => xmlResponse('<html>captive portal</html>'));

        await assert.rejects(client.readMetadata('g', 'a'), /could not be read/);
    });

    test('reports a connection failure', async () => {
        const client = createClient(() => {
            throw new TypeError('fetch failed');
        });

        await assert.rejects(client.readMetadata('g', 'a'), /could not be reached\. fetch failed/);
    });

    test('never sends names that could change the path', async () => {
        let calls = 0;
        const client = createClient(() => {
            calls++;
            return xmlResponse(sampleMetadata);
        });

        for (const [groupId, artifactId] of [['a..b', 'x'], ['..', 'x'], ['', 'x'], ['g', '../x'], ['g', 'x..y'], ['g', ''], ['g/h', 'x'], ['g', 'x/y'], ['g', 'a b']]) {
            await assert.rejects(client.readMetadata(groupId, artifactId), MavenMetadataError, `${groupId}:${artifactId}`);
        }

        assert.strictEqual(calls, 0);
    });

    test('gives up after the time limit', async () => {
        const client = createClient((_url, init) => new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }));

        await assert.rejects(client.readMetadata('g', 'a', { timeoutMs: 30 }), /did not answer within/);
    });

    test('stops when the caller cancels', async () => {
        const controller = new AbortController();
        const client = createClient((_url, init) => new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }));
        const pending = client.readMetadata('g', 'a', { signal: controller.signal });

        controller.abort();

        await assert.rejects(pending, /cancelled/);
    });

    test('rejects a reply that is larger than allowed', async () => {
        const client = createClient(() => xmlResponse(sampleMetadata), 50);

        await assert.rejects(client.readMetadata('g', 'a'), /more data than expected/);
    });

    test('rejects an invalid time limit', async () => {
        const client = createClient(() => xmlResponse(sampleMetadata));

        for (const timeoutMs of [0, -5, 1.5, NaN]) {
            await assert.rejects(client.readMetadata('g', 'a', { timeoutMs }), RangeError);
        }
    });

    test('reads the packaging from the POM of one version', async () => {
        let requestedUrl = '';
        const client = createClient((url) => {
            requestedUrl = url;
            return xmlResponse('<project><packaging>pom</packaging></project>');
        });

        assert.strictEqual(await client.readPackaging('org.example', 'bom', '1.2.3+build'), 'pom');
        assert.strictEqual(requestedUrl, 'https://repo1.maven.org/maven2/org/example/bom/1.2.3%2Bbuild/bom-1.2.3%2Bbuild.pom');
    });

    test('returns nothing when the POM does not exist', async () => {
        const client = createClient(() => xmlResponse('Not Found', 404));

        assert.strictEqual(await client.readPackaging('g', 'a', '1.0'), undefined);
    });

    test('rejects versions that could change the path', async () => {
        let calls = 0;
        const client = createClient(() => {
            calls++;
            return xmlResponse('<project/>');
        });

        for (const version of ['..', '1..2', '../1.0', '1.0/x', '', 'a b']) {
            await assert.rejects(client.readPackaging('g', 'a', version), MavenMetadataError, version);
        }

        assert.strictEqual(calls, 0);
    });
});
