import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { cleanText, DepsDevClient, DepsDevError, parseProject, parseVersion } from '../../../health/deps-dev-client';

const json = (value: unknown, init: ResponseInit = {}): Response => new Response(JSON.stringify(value), init);

function clientFor(response: () => Response, seen: { url?: string; init?: RequestInit } = {}, timeoutMs = 1000, maxBytes = 1_000_000): DepsDevClient {
    return new DepsDevClient((async (url: string | URL | Request, init?: RequestInit) => {
        seen.url = String(url);
        seen.init = init;

        return response();
    }) as typeof fetch, timeoutMs, maxBytes);
}

async function failure(work: Promise<unknown>): Promise<string> {
    try {
        await work;
    } catch (error) {
        assert.ok(error instanceof DepsDevError, String(error));

        return error.message;
    }

    throw new Error('Expected a failure.');
}

suite('deps.dev answers', () => {
    test('reads licenses, deprecation and source repositories, with the source repository first', () => {
        assert.deepStrictEqual(parseVersion({
            licenses: ['Apache-2.0', 'Apache-2.0', 'MIT'],
            isDeprecated: true,
            deprecatedReason: 'Use   the new\nartifact',
            relatedProjects: [
                { projectKey: { id: 'github.com/other/issues' }, relationType: 'ISSUE_TRACKER' },
                { projectKey: { id: 'github.com/owner/name' }, relationType: 'SOURCE_REPO' },
                { projectKey: { id: 'evil.example/x/y' }, relationType: 'SOURCE_REPO' },
                { projectKey: { id: 'github.com/../x' }, relationType: 'SOURCE_REPO' }
            ]
        }), { licenses: ['Apache-2.0', 'MIT'], deprecated: true, deprecatedReason: 'Use the new artifact', projectIds: ['github.com/owner/name', 'github.com/other/issues'] });
    });

    test('copes with a version that has little or odd data', () => {
        assert.deepStrictEqual(parseVersion({}), { licenses: [], deprecated: false, projectIds: [] });
        assert.deepStrictEqual(parseVersion({ licenses: [1, null, ''], isDeprecated: 'yes', relatedProjects: 'x' }), { licenses: [], deprecated: false, projectIds: [] });
        assert.strictEqual(parseVersion('nope'), undefined);
        assert.strictEqual(parseVersion(null), undefined);
    });

    test('reads stars, issues and the scorecard', () => {
        assert.deepStrictEqual(parseProject({ starsCount: 120, openIssuesCount: '7', scorecard: { overallScore: 7.349, date: '2026-11-01T00:00:00Z' } }), { stars: 120, openIssues: 7, scorecard: { score: 7.3, date: '2026-11-01' } });
        assert.deepStrictEqual(parseProject({ starsCount: -1, openIssuesCount: 1.5, scorecard: { overallScore: 11 } }), {});
        assert.deepStrictEqual(parseProject({ scorecard: { overallScore: 5, date: 'soon' } }), { scorecard: { score: 5 } });
        assert.strictEqual(parseProject([]), undefined);
    });

    test('shortens long text and removes control characters', () => {
        assert.strictEqual(cleanText('a\u0000b'), 'a b');
        assert.strictEqual(cleanText('x'.repeat(200))?.length, 120);
        assert.strictEqual(cleanText('   '), undefined);
        assert.strictEqual(cleanText(5), undefined);
    });
});

suite('deps.dev client', () => {
    test('asks for a Maven version with the name encoded and does not follow redirects', async () => {
        const seen: { url?: string; init?: RequestInit } = {};

        const version = await clientFor(() => json({ licenses: ['MIT'] }), seen).getVersion('com.h2database', 'h2', '2.2.224');

        assert.strictEqual(seen.url, 'https://api.deps.dev/v3/systems/maven/packages/com.h2database%3Ah2/versions/2.2.224');
        assert.strictEqual(seen.init?.redirect, 'error');
        assert.deepStrictEqual(version?.licenses, ['MIT']);
    });

    test('asks for a project with the id encoded and refuses ids that are not repositories', async () => {
        const seen: { url?: string } = {};
        const client = clientFor(() => json({ starsCount: 5 }), seen);

        assert.deepStrictEqual(await client.getProject('github.com/owner/name'), { stars: 5 });
        assert.strictEqual(seen.url, 'https://api.deps.dev/v3/projects/github.com%2Fowner%2Fname');

        seen.url = undefined;
        assert.strictEqual(await client.getProject('github.com/../../etc'), undefined);
        assert.strictEqual(await client.getProject('https://evil.example/x/y'), undefined);
        assert.strictEqual(seen.url, undefined);
    });

    test('does not send a request for invalid coordinates', async () => {
        const seen: { url?: string } = {};

        assert.strictEqual(await clientFor(() => json({}), seen).getVersion('g/../x', 'a', '1.0'), undefined);
        assert.strictEqual(seen.url, undefined);
    });

    test('returns nothing when deps.dev has no record', async () => {
        assert.strictEqual(await clientFor(() => new Response('', { status: 404 })).getVersion('g', 'a', '1.0'), undefined);
    });

    test('explains rate limits, other HTTP errors and unreadable answers', async () => {
        assert.strictEqual(await failure(clientFor(() => new Response('', { status: 429 })).getVersion('g', 'a', '1.0')), 'deps.dev is limiting requests right now. Try again in a minute.');
        assert.strictEqual(await failure(clientFor(() => new Response('', { status: 500 })).getVersion('g', 'a', '1.0')), 'deps.dev returned HTTP 500.');
        assert.strictEqual(await failure(clientFor(() => new Response('<html>')).getVersion('g', 'a', '1.0')), 'deps.dev sent an answer that could not be read.');
    });

    test('refuses an answer that is too big, declared or not', async () => {
        assert.strictEqual(await failure(clientFor(() => new Response('{}', { headers: { 'content-length': '5000' } }), {}, 1000, 100).getVersion('g', 'a', '1.0')), 'deps.dev sent more data than expected.');
        assert.strictEqual(await failure(clientFor(() => new Response('x'.repeat(5000)), {}, 1000, 100).getVersion('g', 'a', '1.0')), 'deps.dev sent more data than expected.');
    });

    test('says when it cannot be reached or is too slow or was cancelled', async () => {
        const offline = new DepsDevClient((async () => { throw new TypeError('fetch failed'); }) as typeof fetch);

        assert.strictEqual(await failure(offline.getVersion('g', 'a', '1.0')), 'deps.dev could not be reached.');

        const hang = ((_url: string | URL | Request, init?: RequestInit) => new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)))) as typeof fetch;

        assert.strictEqual(await failure(new DepsDevClient(hang, 30).getVersion('g', 'a', '1.0')), 'deps.dev took longer than 0 seconds to answer.');

        const controller = new AbortController();
        const pending = new DepsDevClient(hang).getVersion('g', 'a', '1.0', controller.signal);

        controller.abort();
        assert.strictEqual(await failure(pending), 'The check was cancelled.');
    });
});
