import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { MAX_BATCH_SIZE, OsvClient, OsvError, parseBatchResponse, parseVulnerabilityDetail } from '../../../security/osv-client';

const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status });
// The fixed versions live in an object without a prototype, so a package called __proto__ cannot do harm.
const plain = (detail: { fixedByPackage: object } | undefined): unknown => detail === undefined ? undefined : { ...detail, fixedByPackage: { ...detail.fixedByPackage } };
const coordinate = { groupId: 'org.example', artifactId: 'library', version: '1.2.3' };

suite('OSV client', () => {
    test('asks for a batch with the Maven package name and version, and refuses redirects', async () => {
        let url = '';
        let init: RequestInit | undefined;
        const client = new OsvClient(async (input, requestInit) => {
            url = String(input);
            init = requestInit;

            return json({ results: [{ vulns: [{ id: 'GHSA-aaaa-bbbb-cccc', modified: 'x' }, { id: 'GHSA-aaaa-bbbb-cccc' }, { id: 'bad id' }] }, {}] });
        });

        const entries = await client.queryBatch([coordinate, { ...coordinate, artifactId: 'other' }]);

        assert.strictEqual(url, 'https://api.osv.dev/v1/querybatch');
        assert.strictEqual(init?.method, 'POST');
        assert.strictEqual(init?.redirect, 'error');
        assert.deepStrictEqual(JSON.parse(init?.body as string), {
            queries: [
                { package: { name: 'org.example:library', ecosystem: 'Maven' }, version: '1.2.3' },
                { package: { name: 'org.example:other', ecosystem: 'Maven' }, version: '1.2.3' }
            ]
        });
        assert.deepStrictEqual(entries, [{ ids: ['GHSA-aaaa-bbbb-cccc'], truncated: false }, { ids: [], truncated: false }]);
    });

    test('notices when OSV has more results than it returned', () => {
        assert.deepStrictEqual(parseBatchResponse({ results: [{ vulns: [{ id: 'A-1' }], next_page_token: 'abc' }] }, 1), [{ ids: ['A-1'], truncated: true }]);
    });

    test('does not send nothing, too many or invalid coordinates', async () => {
        const client = new OsvClient(async () => { throw new Error('must not be called'); });

        assert.deepStrictEqual(await client.queryBatch([]), []);
        await assert.rejects(client.queryBatch(Array.from({ length: MAX_BATCH_SIZE + 1 }, () => coordinate)), RangeError);
        await assert.rejects(client.queryBatch([{ ...coordinate, groupId: 'a" OR "b' }]), RangeError);
        await assert.rejects(client.queryBatch([{ ...coordinate, version: '1 2' }]), RangeError);
    });

    test('rejects an answer that does not match the question', async () => {
        const client = new OsvClient(async () => json({ results: [{}] }));

        await assert.rejects(client.queryBatch([coordinate, coordinate]), OsvError);
        await assert.rejects(new OsvClient(async () => json({ nothing: true })).queryBatch([coordinate]), OsvError);
        await assert.rejects(new OsvClient(async () => json({ results: ['x'] })).queryBatch([coordinate]), OsvError);
    });

    test('tries again after a server error but not after a rate limit', async () => {
        let calls = 0;
        const flaky = new OsvClient(async () => (++calls === 1 ? json({}, 503) : json({ results: [{}] })));

        assert.deepStrictEqual(await flaky.queryBatch([coordinate], { hedgeMs: 5 }), [{ ids: [], truncated: false }]);
        assert.strictEqual(calls, 2);

        calls = 0;
        const limited = new OsvClient(async () => { calls++; return json({}, 429); });

        await assert.rejects(limited.queryBatch([coordinate], { hedgeMs: 5 }), /limiting requests/);
        assert.strictEqual(calls, 1);
    });

    test('starts a second attempt when the first one hangs', async () => {
        let calls = 0;
        const client = new OsvClient((_input, init) => {
            if (++calls === 1) {
                return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
            }

            return Promise.resolve(json({ results: [{}] }));
        });

        assert.deepStrictEqual(await client.queryBatch([coordinate], { hedgeMs: 10 }), [{ ids: [], truncated: false }]);
    });

    test('reports a timeout, a network failure and a cancellation in plain words', async () => {
        const hanging = new OsvClient((_input, init) => new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))));

        await assert.rejects(hanging.queryBatch([coordinate], { timeoutMs: 100, hedgeMs: 50 }), /did not answer within 0\.1 seconds/);
        await assert.rejects(new OsvClient(async () => { throw new TypeError('fetch failed'); }).queryBatch([coordinate], { hedgeMs: 5 }), /could not be reached/);

        const controller = new AbortController();
        const pending = hanging.queryBatch([coordinate], { signal: controller.signal });

        controller.abort();
        await assert.rejects(pending, /cancelled/);
    });

    test('refuses answers that are too large or are not JSON', async () => {
        await assert.rejects(new OsvClient(async () => json({ results: [{}], padding: 'x'.repeat(200) }), 100).queryBatch([coordinate]), /more data than expected/);
        await assert.rejects(new OsvClient(async () => new Response('<html>')).queryBatch([coordinate]), /could not be read/);
    });

    test('reads the details of a vulnerability', async () => {
        let url = '';
        const client = new OsvClient(async (input) => {
            url = String(input);

            return json({
                id: 'GHSA-aaaa-bbbb-cccc',
                summary: '  Remote code\nexecution  ',
                database_specific: { severity: 'HIGH' },
                affected: [
                    { package: { ecosystem: 'Maven', name: 'org.example:library' }, ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '1.2.5' }, { fixed: '1.2.5' }, { fixed: '2.0.1' }, { fixed: 'bad version' }] }] },
                    { package: { ecosystem: 'npm', name: 'org.example:library' }, ranges: [{ events: [{ fixed: '9.9.9' }] }] },
                    { package: { ecosystem: 'Maven', name: 'org.example:other' }, ranges: [{ events: [{ fixed: '3.0.0' }] }] }
                ]
            });
        });

        assert.deepStrictEqual(plain(await client.getVulnerability('GHSA-aaaa-bbbb-cccc')), {
            id: 'GHSA-aaaa-bbbb-cccc',
            withdrawn: false,
            summary: 'Remote code execution',
            severity: 'high',
            fixedByPackage: { 'org.example:library': ['1.2.5', '2.0.1'], 'org.example:other': ['3.0.0'] }
        });
        assert.strictEqual(url, 'https://api.osv.dev/v1/vulns/GHSA-aaaa-bbbb-cccc');
    });

    test('falls back to the first line of the details, understands other severity words and withdrawn entries', () => {
        const detail = parseVulnerabilityDetail({ details: 'First line.\nSecond line.', withdrawn: '2024-01-01', database_specific: { severity: 'MEDIUM' } }, 'CVE-1');

        assert.deepStrictEqual(plain(detail), { id: 'CVE-1', withdrawn: true, summary: 'First line.', severity: 'moderate', fixedByPackage: {} });
        assert.strictEqual(parseVulnerabilityDetail({ database_specific: { severity: 'catastrophic' } }, 'X-1')?.severity, undefined);
        assert.strictEqual(parseVulnerabilityDetail('nope', 'X-1'), undefined);
    });

    test('handles a package that is called __proto__', () => {
        const detail = parseVulnerabilityDetail({ affected: [{ package: { ecosystem: 'Maven', name: '__proto__' }, ranges: [{ events: [{ fixed: '1.0' }] }] }] }, 'X-1');

        assert.deepStrictEqual(detail?.fixedByPackage['__proto__'], ['1.0']);
        assert.strictEqual(({} as { fixed?: unknown }).fixed, undefined);
    });

    test('shortens long summaries and keeps text on one line', () => {
        const detail = parseVulnerabilityDetail({ summary: `a\u0000b ${'x'.repeat(500)}` }, 'X-1');

        assert.ok(detail?.summary?.startsWith('a b x'));
        assert.strictEqual(detail?.summary?.length, 200);
    });

    test('says nothing is known for an unknown identifier and refuses a bad one', async () => {
        assert.strictEqual(await new OsvClient(async () => json({}, 404)).getVulnerability('NOPE-1'), undefined);
        await assert.rejects(new OsvClient(async () => json({})).getVulnerability('../etc'), RangeError);
    });
});
