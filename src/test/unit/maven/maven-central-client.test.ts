import assert from 'node:assert/strict';
import type { MavenCentralSearchResponse } from '../../../models/maven-central';
import { MavenCentralSearchClient, MavenCentralSearchError } from '../../../maven/maven-central-client';

const sampleResponse: MavenCentralSearchResponse = {
    responseHeader: {
        status: 0,
        QTime: 2,
        params: {
            q: 'guice',
            rows: '20',
            start: '0',
            wt: 'json'
        }
    },
    response: {
        numFound: 1,
        start: 0,
        docs: [
            {
                id: 'com.google.inject:guice',
                g: 'com.google.inject',
                a: 'guice',
                latestVersion: '7.0.0',
                p: 'jar',
                timestamp: 1730000000000,
                versionCount: 5,
                text: ['com.google.inject', 'guice'],
                ec: ['.jar', '.pom', '-sources.jar']
            }
        ]
    }
};

function createJsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: {
            'Content-Type': 'application/json',
            ...headers
        }
    });
}

suite('MavenCentralSearchClient', () => {
    test('search returns a validated Maven Central response', async () => {
        const client = new MavenCentralSearchClient(async () => createJsonResponse(sampleResponse));

        const response = await client.search('guice');

        assert.deepEqual(response, sampleResponse);
    });

    test('search trims the query and uses the expected default request parameters', async () => {
        let requestedUrl: URL | undefined;
        let requestedInit: RequestInit | undefined;

        const client = new MavenCentralSearchClient(async (input, init) => {
            requestedUrl = new URL(String(input));
            requestedInit = init;
            return createJsonResponse(sampleResponse);
        });

        await client.search('  guice  ');

        assert.equal(requestedUrl?.searchParams.get('q'), 'guice');
        assert.equal(requestedUrl?.searchParams.get('rows'), '20');
        assert.equal(requestedUrl?.searchParams.get('start'), '0');
        assert.equal(requestedUrl?.searchParams.get('wt'), 'json');
        assert.equal(requestedUrl?.searchParams.has('core'), false);
        assert.equal(requestedInit?.method, 'GET');
        assert.equal(new Headers(requestedInit?.headers).get('Accept'), 'application/json');
        assert.ok(requestedInit?.signal);
        assert.strictEqual(requestedInit?.redirect, 'error');
    });

    test('search correctly encodes a coordinate query', async () => {
        let requestedUrl: URL | undefined;

        const client = new MavenCentralSearchClient(async (input) => {
            requestedUrl = new URL(String(input));
            return createJsonResponse(sampleResponse);
        });

        const query = 'g:com.google.inject AND a:guice';

        await client.search(query);

        assert.equal(requestedUrl?.searchParams.get('q'), query);
    });

    test('search supports custom pagination options', async () => {
        let requestedUrl: URL | undefined;

        const client = new MavenCentralSearchClient(async (input) => {
            requestedUrl = new URL(String(input));
            return createJsonResponse(sampleResponse);
        });

        await client.search('guice', { rows: 50, start: 25 });

        assert.equal(requestedUrl?.searchParams.get('rows'), '50');
        assert.equal(requestedUrl?.searchParams.get('start'), '25');
    });

    test('search adds the gav core when requested', async () => {
        let requestedUrl: URL | undefined;

        const client = new MavenCentralSearchClient(async (input) => {
            requestedUrl = new URL(String(input));
            return createJsonResponse(sampleResponse);
        });

        await client.search('g:com.google.inject AND a:guice', { core: 'gav' });

        assert.equal(requestedUrl?.searchParams.get('core'), 'gav');
    });

    test('search rejects an empty query', async () => {
        const client = new MavenCentralSearchClient(async () => createJsonResponse(sampleResponse));

        await assert.rejects(() => client.search(''), /Maven Central search query cannot be empty/);
        await assert.rejects(() => client.search('   '), /Maven Central search query cannot be empty/);
    });

    test('search rejects invalid rows values', async () => {
        const client = new MavenCentralSearchClient(async () => createJsonResponse(sampleResponse));

        for (const rows of [0, 101, 1.5, NaN]) {
            await assert.rejects(() => client.search('guice', { rows }), RangeError);
        }
    });

    test('search rejects invalid start values', async () => {
        const client = new MavenCentralSearchClient(async () => createJsonResponse(sampleResponse));

        for (const start of [-1, 1.5, NaN]) {
            await assert.rejects(() => client.search('guice', { start }), RangeError);
        }
    });

    test('search rejects invalid timeout values', async () => {
        const client = new MavenCentralSearchClient(async () => createJsonResponse(sampleResponse));

        for (const timeoutMs of [0, -1, 1.5, NaN]) {
            await assert.rejects(() => client.search('guice', { timeoutMs }), RangeError);
        }
    });

    test('search reports an HTTP error and captures the Retry-After header', async () => {
        const client = new MavenCentralSearchClient(async () => createJsonResponse({}, 429, { 'Retry-After': '120' }));

        await assert.rejects(() => client.search('guice'),
            (error: unknown) => error instanceof MavenCentralSearchError && error.statusCode === 429 && error.retryAfter === '120'
        );
    });

    test('search reports an HTTP error when Retry-After is not provided', async () => {
        const client = new MavenCentralSearchClient(async () => createJsonResponse({}, 500));

        await assert.rejects(() => client.search('guice'),
            (error: unknown) => error instanceof MavenCentralSearchError && error.statusCode === 500 && error.retryAfter === undefined
        );
    });

    test('search wraps network failures in MavenCentralSearchError', async () => {
        const client = new MavenCentralSearchClient(async () => {
            throw new Error('Connection refused');
        });

        await assert.rejects(() => client.search('guice'),
            (error: unknown) => error instanceof MavenCentralSearchError && error.message.includes('Connection refused')
        );
    });

    test('search reports a request timeout', async () => {
        const timeoutError = new Error('Request timed out.');
        timeoutError.name = 'TimeoutError';

        const client = new MavenCentralSearchClient(async () => {
            throw timeoutError;
        });

        await assert.rejects(() => client.search('guice', { timeoutMs: 25 }), /timed out after 25ms/);
    });

    test('search stops when the caller cancels and says so', async () => {
        const controller = new AbortController();
        const client = new MavenCentralSearchClient((_input, init) => new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }));
        const pending = client.search('guice', { signal: controller.signal });

        controller.abort();

        await assert.rejects(pending, /cancelled/);
    });

    test('search does not start when the caller has already cancelled', async () => {
        const controller = new AbortController();
        let calls = 0;
        const client = new MavenCentralSearchClient(async (_input, init) => {
            calls++;
            init?.signal?.throwIfAborted();
            return createJsonResponse(sampleResponse);
        });

        controller.abort();

        await assert.rejects(client.search('guice', { signal: controller.signal }), /cancelled/);
        assert.ok(calls <= 1);
    });

    test('search reports invalid JSON', async () => {
        const client = new MavenCentralSearchClient(async () => new Response('{ invalid JSON', {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
        }));

        await assert.rejects(() => client.search('guice'), /Maven Central search returned invalid JSON/);
    });

    test('search rejects a response with an invalid structure', async () => {
        const invalidResponse = {
            responseHeader: {
                status: 0,
                QTime: 2
            },
            response: {
                numFound: 1,
                start: 0,
                docs: [
                    {
                        id: 'com.google.inject:guice',
                        g: 'com.google.inject',
                        a: 'guice',
                        timestamp: 'not-a-number'
                    }
                ]
            }
        };

        const client = new MavenCentralSearchClient(async () => createJsonResponse(invalidResponse));

        await assert.rejects(() => client.search('guice'), /Maven Central search response does not match the expected structure/);
    });

    test('search rejects a non-zero API response status', async () => {
        const apiErrorResponse = {
            ...sampleResponse,
            responseHeader: {
                ...sampleResponse.responseHeader,
                status: 1
            }
        };

        const client = new MavenCentralSearchClient(async () => createJsonResponse(apiErrorResponse));

        await assert.rejects(() => client.search('guice'), /Maven Central search reported API status 1/);
    });
});