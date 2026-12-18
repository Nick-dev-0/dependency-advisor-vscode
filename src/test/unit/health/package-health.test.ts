import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import type { StateStore } from '../../../ai/ai-consent';
import { DepsDevError } from '../../../health/deps-dev-client';
import type { DepsDevLookup, DepsDevProject, DepsDevVersion } from '../../../health/deps-dev-client';
import { checkPackageHealth, describeHealth, HEALTH_CACHE_KEY, HEALTH_CACHE_TTL_MS, PackageHealthChecker, readStoredHealth } from '../../../health/package-health';
import type { HealthResult } from '../../../health/package-health';

class State implements StateStore {
    public readonly values = new Map<string, unknown>();

    public get<T>(key: string, fallback: T): T {
        return this.values.has(key) ? this.values.get(key) as T : fallback;
    }

    public async update(key: string, value: unknown): Promise<void> {
        this.values.set(key, value);
    }
}

class FakeLookup implements DepsDevLookup {
    public versionCalls = 0;
    public projectCalls = 0;

    public constructor(private readonly version: DepsDevVersion | undefined | Error, private readonly project: DepsDevProject | undefined | Error = undefined) {}

    public async getVersion(): Promise<DepsDevVersion | undefined> {
        this.versionCalls++;

        if (this.version instanceof Error) {
            throw this.version;
        }

        return this.version;
    }

    public async getProject(): Promise<DepsDevProject | undefined> {
        this.projectCalls++;

        if (this.project instanceof Error) {
            throw this.project;
        }

        return this.project;
    }
}

const coordinate = { groupId: 'g', artifactId: 'a', version: '1.0' };
const version: DepsDevVersion = { licenses: ['Apache-2.0'], deprecated: false, projectIds: ['github.com/o/n'] };

suite('Package health', () => {
    test('combines the version and its repository', async () => {
        const checker = new PackageHealthChecker(new FakeLookup(version, { stars: 1200, openIssues: 30, scorecard: { score: 7.5, date: '2026-11-01' } }));

        assert.deepStrictEqual(await checker.check(coordinate), { status: 'found', health: { licenses: ['Apache-2.0'], deprecated: false, repository: 'github.com/o/n', stars: 1200, openIssues: 30, scorecard: { score: 7.5, date: '2026-11-01' } } });
    });

    test('says there is no record when deps.dev does not know the version', async () => {
        assert.deepStrictEqual(await new PackageHealthChecker(new FakeLookup(undefined)).check(coordinate), { status: 'none' });
    });

    test('keeps the license when the repository cannot be read', async () => {
        const result = await new PackageHealthChecker(new FakeLookup(version, new DepsDevError('x'))).check(coordinate);

        assert.deepStrictEqual(result, { status: 'found', health: { licenses: ['Apache-2.0'], deprecated: false, repository: 'github.com/o/n' } });
    });

    test('does not look for a repository when none is linked', async () => {
        const lookup = new FakeLookup({ ...version, projectIds: [] });

        assert.strictEqual((await new PackageHealthChecker(lookup).check(coordinate)).status, 'found');
        assert.strictEqual(lookup.projectCalls, 0);
    });

    test('reports why the version could not be checked and does not remember it', async () => {
        const state = new State();
        const checker = new PackageHealthChecker(new FakeLookup(new DepsDevError('deps.dev could not be reached.')), state);

        assert.deepStrictEqual(await checker.check(coordinate), { status: 'unknown', reason: 'deps.dev could not be reached.' });
        assert.deepStrictEqual(await new PackageHealthChecker(new FakeLookup(new Error('boom'))).check(coordinate), { status: 'unknown', reason: 'deps.dev could not be checked.' });
        assert.strictEqual(state.values.size, 0);
    });

    test('remembers answers for a week', async () => {
        const state = new State();
        let now = 1000;
        const lookup = new FakeLookup(version);
        const checker = new PackageHealthChecker(lookup, state, () => now);

        await checker.check(coordinate);
        await checker.check(coordinate);
        assert.strictEqual(lookup.versionCalls, 1);

        now += HEALTH_CACHE_TTL_MS + 1;
        await checker.check(coordinate);
        assert.strictEqual(lookup.versionCalls, 2);
    });

    test('remembers that deps.dev has no record', async () => {
        const state = new State();
        const lookup = new FakeLookup(undefined);
        const checker = new PackageHealthChecker(lookup, state);

        await checker.check(coordinate);
        assert.deepStrictEqual(await checker.check(coordinate), { status: 'none' });
        assert.strictEqual(lookup.versionCalls, 1);
    });

    test('ignores stored data that was tampered with', async () => {
        const state = new State();
        state.values.set(HEALTH_CACHE_KEY, { 'g:a:1.0': { at: 1, result: { status: 'found', health: { licenses: [5], deprecated: false } } } });
        const lookup = new FakeLookup(version);

        await new PackageHealthChecker(lookup, state, () => 10).check(coordinate);

        assert.strictEqual(lookup.versionCalls, 1);
        assert.strictEqual(readStoredHealth({ status: 'found', health: { licenses: [], deprecated: false, repository: 'x y' } }), undefined);
        assert.strictEqual(readStoredHealth({ status: 'found', health: { licenses: [], deprecated: false, scorecard: { score: 99 } } }), undefined);
        assert.strictEqual(readStoredHealth({ status: 'unknown', reason: 'x' }), undefined);
        assert.strictEqual(readStoredHealth('x'), undefined);
    });

    test('keeps the order and turns a surprise into an unknown result', async () => {
        const lookup: DepsDevLookup = { getVersion: async (_g, artifactId) => { if (artifactId === 'b') { throw new Error('boom'); } return version; }, getProject: async () => undefined };
        const results = await checkPackageHealth(new PackageHealthChecker(lookup), [{ ...coordinate, artifactId: 'a' }, { ...coordinate, artifactId: 'b' }]);

        assert.deepStrictEqual(results.map((result) => result.status), ['found', 'unknown']);
    });

    test('stops waiting at the time limit', async () => {
        const lookup: DepsDevLookup = { getVersion: (_g, _a, _v, signal) => new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new DepsDevError('The check was cancelled.')))), getProject: async () => undefined };

        assert.deepStrictEqual(await checkPackageHealth(new PackageHealthChecker(lookup), [coordinate], { budgetMs: 30 }), [{ status: 'unknown', reason: 'The check was cancelled.' }]);
    });
});

suite('Package health wording', () => {
    const found = (health: Partial<Extract<HealthResult, { status: 'found' }>['health']>): HealthResult => ({ status: 'found', health: { licenses: ['Apache-2.0'], deprecated: false, repository: 'github.com/o/n', ...health } });

    test('lists license, scorecard and repository activity', () => {
        assert.deepStrictEqual(describeHealth(found({ scorecard: { score: 7.5, date: '2026-11-01' }, stars: 12345, openIssues: 1 })), [
            'Package health. License Apache-2.0.',
            'Package health. OpenSSF Scorecard 7.5 out of 10, last checked 2026-11-01.',
            'Package health. 12,345 stars and 1 open issues on github.com/o/n.'
        ]);
    });

    test('warns about a deprecated version with the reason', () => {
        assert.deepStrictEqual(describeHealth(found({ deprecated: true, deprecatedReason: 'Moved to a new group.' })).slice(1), ['Package health. Marked as deprecated. Moved to a new group.']);
        assert.deepStrictEqual(describeHealth(found({ deprecated: true })).slice(1), ['Package health. Marked as deprecated.']);
    });

    test('says when information is missing', () => {
        assert.deepStrictEqual(describeHealth(found({ licenses: [], repository: undefined })), ['Package health. No license information was found.', 'Package health. No source repository is linked to this version.']);
        assert.deepStrictEqual(describeHealth({ status: 'none' }), ['Package health. deps.dev has no information about this version.']);
        assert.deepStrictEqual(describeHealth({ status: 'unknown', reason: 'deps.dev could not be reached.' }), ['Package health. Could not be checked. deps.dev could not be reached.']);
        assert.deepStrictEqual(describeHealth(undefined), []);
    });

    test('avoids em dashes, semicolons and brackets', () => {
        assert.ok(!/[;\u2014\u2013()]/.test(describeHealth(found({ deprecated: true, scorecard: { score: 1 }, stars: 1 })).join(' ')));
    });
});
