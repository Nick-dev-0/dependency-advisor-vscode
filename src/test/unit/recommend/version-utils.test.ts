import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { mapWithConcurrency, raceWithAbort } from '../../../recommend/concurrency';
import { compareVersions, isPreReleaseVersion, pickNewestStableVersion } from '../../../recommend/version-utils';

suite('Pre-release versions', () => {
    test('recognizes common pre-release markers', () => {
        for (const version of ['1.0.0-alpha', '2.0.0-beta.1', '3.1.0-RC1', '4.0.0.M2', '4.0.0-M1', '5.0-SNAPSHOT', '1.0.0-preview', '2.0.0-ea', '1.0-CR2', '1.0.0-dev', '2.0-milestone-1', '3.0.0-incubating', '1.0.0.Alpha3', '2.0.0-rc.2']) {
            assert.strictEqual(isPreReleaseVersion(version), true, version);
        }
    });

    test('treats ordinary releases and release qualifiers as stable', () => {
        for (const version of ['1.0.0', '2.17.2', '33.0.0-jre', '33.0.0-android', '5.3.30.RELEASE', '1.2.3.Final', '1.0.0.GA', '4.13.2', '1.0.0-SP1', '20240303']) {
            assert.strictEqual(isPreReleaseVersion(version), false, version);
        }
    });
});

suite('Version comparison', () => {
    test('compares numbers by value', () => {
        assert.ok(compareVersions('2.10.0', '2.9.0') > 0);
        assert.ok(compareVersions('1.9', '1.10') < 0);
        assert.ok(compareVersions('10', '9') > 0);
    });

    test('treats missing trailing zeros as equal', () => {
        assert.strictEqual(compareVersions('1.0', '1.0.0'), 0);
        assert.strictEqual(compareVersions('2', '2.0.0.0'), 0);
        assert.strictEqual(compareVersions('2.0.0.0', '2'), 0);
        assert.strictEqual(compareVersions('1.0.0', '1.0'), 0);
    });

    test('orders by a later number when earlier ones match', () => {
        assert.ok(compareVersions('1.2.3', '1.2.4') < 0);
        assert.ok(compareVersions('1.2.10', '1.2.4') > 0);
    });

    test('orders qualifiers as text when the numbers are equal', () => {
        assert.ok(compareVersions('1.0-sp1', '1.0') > 0);
        assert.ok(compareVersions('33.0.0-android', '33.0.0-jre') < 0);
        assert.strictEqual(compareVersions('1.0-jre', '1.0-JRE'), 0);
    });
});

suite('Newest stable version', () => {
    test('picks the highest stable version and ignores pre-releases', () => {
        assert.strictEqual(pickNewestStableVersion([
            { version: '2.0.0-beta1' },
            { version: '1.9.0' },
            { version: '1.10.2' },
            { version: '1.10.1' },
            { version: '3.0.0-RC1' }
        ]), '1.10.2');
    });

    test('prefers a higher version over a later backport release', () => {
        assert.strictEqual(pickNewestStableVersion([
            { version: '2.0.0', timestamp: 1000 },
            { version: '1.9.5', timestamp: 5000 }
        ]), '2.0.0');
    });

    test('uses the release time when two entries have the same version', () => {
        assert.strictEqual(pickNewestStableVersion([
            { version: '1.0.0', timestamp: 100 },
            { version: '1.0', timestamp: 200 }
        ]), '1.0');
    });

    test('returns nothing when there is no stable version', () => {
        assert.strictEqual(pickNewestStableVersion([]), undefined);
        assert.strictEqual(pickNewestStableVersion([{ version: '1.0-alpha' }, { version: '1.0-SNAPSHOT' }]), undefined);
    });
});

suite('Limited concurrency', () => {
    test('returns results in the order of the items', async () => {
        const results = await mapWithConcurrency([30, 10, 20], 3, async (delay, index) => {
            await new Promise((resolve) => setTimeout(resolve, delay));
            return `${index}:${delay}`;
        });

        assert.deepStrictEqual(results, ['0:30', '1:10', '2:20']);
    });

    test('never runs more tasks at once than the limit', async () => {
        let running = 0;
        let peak = 0;

        await mapWithConcurrency(Array.from({ length: 10 }, (_, index) => index), 3, async () => {
            running++;
            peak = Math.max(peak, running);
            await new Promise((resolve) => setTimeout(resolve, 5));
            running--;
        });

        assert.strictEqual(peak, 3);
    });

    test('treats a limit below one as one and handles an empty list', async () => {
        let peak = 0;
        let running = 0;

        await mapWithConcurrency([1, 2, 3], 0, async () => {
            running++;
            peak = Math.max(peak, running);
            await new Promise((resolve) => setTimeout(resolve, 2));
            running--;
        });

        assert.strictEqual(peak, 1);
        assert.deepStrictEqual(await mapWithConcurrency([], 3, async () => 1), []);
    });

    test('passes a failure on to the caller', async () => {
        await assert.rejects(mapWithConcurrency([1, 2], 2, async (item) => {
            if (item === 2) {
                throw new Error('failed');
            }
            return item;
        }), /failed/);
    });
});

suite('Racing work against an abort', () => {
    test('returns the result when the work finishes first', async () => {
        const controller = new AbortController();

        assert.strictEqual(await raceWithAbort(Promise.resolve('done'), controller.signal, () => new Error('aborted')), 'done');
    });

    test('passes a failure of the work on', async () => {
        const controller = new AbortController();

        await assert.rejects(raceWithAbort(Promise.reject(new Error('failed')), controller.signal, () => new Error('aborted')), /failed/);
    });

    test('stops waiting as soon as the signal fires', async () => {
        const controller = new AbortController();
        const never = new Promise<string>(() => undefined);

        setTimeout(() => controller.abort(), 10);

        await assert.rejects(raceWithAbort(never, controller.signal, () => new Error('aborted')), /aborted/);
    });

    test('throws at once when the signal has already fired', async () => {
        const controller = new AbortController();
        controller.abort();

        await assert.rejects(raceWithAbort(Promise.resolve('late'), controller.signal, () => new Error('aborted')), /aborted/);
    });

    test('does not leave an unhandled rejection when the work fails after the abort', async () => {
        const controller = new AbortController();
        let rejectWork: (error: Error) => void = () => undefined;
        const work = new Promise<string>((_, reject) => {
            rejectWork = reject;
        });
        const unhandled: unknown[] = [];
        const listener = (reason: unknown): void => {
            unhandled.push(reason);
        };

        process.on('unhandledRejection', listener);
        setTimeout(() => controller.abort(), 5);

        await assert.rejects(raceWithAbort(work, controller.signal, () => new Error('aborted')), /aborted/);
        rejectWork(new Error('too late'));
        await new Promise((resolve) => setTimeout(resolve, 20));
        process.off('unhandledRejection', listener);

        assert.deepStrictEqual(unhandled, []);
    });

    test('removes its listener from the signal', async () => {
        const controller = new AbortController();
        let aborts = 0;

        await raceWithAbort(Promise.resolve(1), controller.signal, () => {
            aborts++;
            return new Error('aborted');
        });
        controller.abort();

        assert.strictEqual(aborts, 0);
    });
});
