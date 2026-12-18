import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { checkJavaFit, JavaFitChecker } from '../../../compatibility/java-fit-checker';
import type { JavaFitDependencies } from '../../../compatibility/java-fit-checker';
import type { JavaFit } from '../../../compatibility/java-fit';
import type { JavaFitStore } from '../../../compatibility/java-fit-cache';
import { JarDownloadError } from '../../../compatibility/jar-download';
import type { JarSource } from '../../../compatibility/jar-download';
import { createClassFile, createStoredZip } from '../maven/test-jars';

const jarBuiltFor = (major: number): Buffer => createStoredZip([{ name: 'a/A.class', data: createClassFile(major) }]);

class FakeJars implements JarSource {
    public readonly requested: string[] = [];

    public constructor(private readonly jars: Record<string, Buffer | undefined | Error>) {}

    public async download(_groupId: string, artifactId: string, version: string): Promise<Buffer | undefined> {
        this.requested.push(version);

        const jar = this.jars[version];

        if (jar instanceof Error) {
            throw jar;
        }

        return jar;
    }
}

class MemoryStore implements JavaFitStore {
    public readonly values = new Map<string, JavaFit>();

    public get(key: string): JavaFit | undefined {
        return this.values.get(key);
    }

    public async set(key: string, fit: JavaFit): Promise<void> {
        this.values.set(key, fit);
    }
}

const coordinate = (version: string) => ({ groupId: 'g', artifactId: 'a', version });

function checkerFor(jars: FakeJars, extra: Partial<JavaFitDependencies> = {}): JavaFitChecker {
    return new JavaFitChecker({ jars, ...extra });
}

suite('Java fit checker', () => {
    test('downloads the JAR, compares it and remembers the answer', async () => {
        const jars = new FakeJars({ '2.0': jarBuiltFor(61) });
        const cache = new MemoryStore();
        const checker = checkerFor(jars, { cache });

        assert.deepStrictEqual(await checker.check(coordinate('2.0'), 17), { status: 'fits', builtFor: 17, target: 17 });
        assert.deepStrictEqual(await checker.check(coordinate('2.0'), 17), { status: 'fits', builtFor: 17, target: 17 });
        assert.deepStrictEqual(jars.requested, ['2.0']);
        assert.deepStrictEqual([...cache.values.keys()], ['g:a:2.0@17']);
    });

    test('keeps an answer for each Java version apart', async () => {
        const jars = new FakeJars({ '2.0': jarBuiltFor(65) });
        const checker = checkerFor(jars, { cache: new MemoryStore() });

        assert.strictEqual((await checker.check(coordinate('2.0'), 17)).status, 'too-new');
        assert.strictEqual((await checker.check(coordinate('2.0'), 21)).status, 'fits');
        assert.strictEqual((await checker.check(coordinate('2.0'), undefined)).status, 'not-compared');
    });

    test('says when a release has no JAR', async () => {
        assert.deepStrictEqual(await checkerFor(new FakeJars({})).check(coordinate('1.0'), 17), { status: 'unknown', reason: 'This version has no JAR on Maven Central to check.' });
    });

    test('turns a failed download into a reason and does not remember it', async () => {
        const cache = new MemoryStore();
        const jars = new FakeJars({ '1.0': new JarDownloadError('too-large', 'The JAR is larger than 40 MB.'), '1.1': new JarDownloadError('cancelled', 'x'), '1.2': new Error('boom') });
        const checker = checkerFor(jars, { cache });

        assert.deepStrictEqual(await checker.check(coordinate('1.0'), 17), { status: 'unknown', reason: 'The JAR is larger than 40 MB.' });
        assert.deepStrictEqual(await checker.check(coordinate('1.1'), 17), { status: 'unknown', reason: 'The check was stopped before it finished.' });
        assert.deepStrictEqual(await checker.check(coordinate('1.2'), 17), { status: 'unknown', reason: 'The JAR could not be downloaded.' });
        assert.strictEqual(cache.values.size, 0);
    });

    test('says when the file is not a readable JAR', async () => {
        const checker = checkerFor(new FakeJars({ '1.0': Buffer.from('not a zip') }));

        assert.deepStrictEqual(await checker.check(coordinate('1.0'), 17), { status: 'unknown', reason: 'The JAR could not be read.' });
    });

    test('does not fail when the answer cannot be stored', async () => {
        const cache: JavaFitStore = { get: () => undefined, set: async () => { throw new Error('disk full'); } };

        assert.strictEqual((await checkerFor(new FakeJars({ '1.0': jarBuiltFor(52) }), { cache }).check(coordinate('1.0'), 17)).status, 'fits');
    });
});

suite('Looking for an older release that fits', () => {
    const versions = ['3.0', '3.0-beta1', '2.9', '2.8', '2.7', '2.6', '2.5', '2.4', '3.1'];

    test('returns the newest older release that fits and skips pre-releases and newer ones', async () => {
        const jars = new FakeJars({ '3.0': jarBuiltFor(65), '2.9': jarBuiltFor(65), '2.8': jarBuiltFor(55), '2.7': jarBuiltFor(52) });
        const checker = checkerFor(jars, { readVersions: async () => versions });

        assert.deepStrictEqual(await checker.findFittingVersion(coordinate('3.0'), 17), { version: '2.8', builtFor: 11 });
        assert.deepStrictEqual(jars.requested, ['2.9', '2.8']);
    });

    test('looks at four older releases at most', async () => {
        const jars = new FakeJars({});
        const checker = checkerFor(jars, { readVersions: async () => versions });

        assert.strictEqual(await checker.findFittingVersion(coordinate('3.0'), 17), undefined);
        assert.deepStrictEqual(jars.requested, ['2.9', '2.8', '2.7', '2.6']);
    });

    test('only offers the same kind of release', async () => {
        const jars = new FakeJars({ '33.0-android': jarBuiltFor(52), '33.0-jre': jarBuiltFor(52) });
        const checker = checkerFor(jars, { readVersions: async () => ['33.0-android', '33.0-jre', '32.0-android', '34.0-jre'] });

        assert.deepStrictEqual(await checker.findFittingVersion(coordinate('34.0-jre'), 17), { version: '33.0-jre', builtFor: 8 });
        assert.deepStrictEqual(jars.requested, ['33.0-jre']);
    });

    test('does not offer the other kind of release even when it is newer', async () => {
        const jars = new FakeJars({ '33.0-jre': jarBuiltFor(52), '32.0-android': jarBuiltFor(52) });
        const checker = checkerFor(jars, { readVersions: async () => ['33.0-jre', '32.0-android', '34.0-jre'] });

        assert.deepStrictEqual(await checker.findFittingVersion(coordinate('34.0-android'), 17), { version: '32.0-android', builtFor: 8 });
        assert.deepStrictEqual(jars.requested, ['32.0-android']);
    });

    test('gives up quietly without a version list or when it cannot be read', async () => {
        assert.strictEqual(await checkerFor(new FakeJars({})).findFittingVersion(coordinate('3.0'), 17), undefined);
        assert.strictEqual(await checkerFor(new FakeJars({}), { readVersions: async () => { throw new Error('x'); } }).findFittingVersion(coordinate('3.0'), 17), undefined);
        assert.strictEqual(await checkerFor(new FakeJars({}), { readVersions: async () => undefined }).findFittingVersion(coordinate('3.0'), 17), undefined);
    });

    test('stops when cancelled', async () => {
        const controller = new AbortController();
        const jars = new FakeJars({ '2.9': jarBuiltFor(65) });
        const checker = checkerFor(jars, { readVersions: async () => versions });

        controller.abort();

        assert.strictEqual(await checker.findFittingVersion(coordinate('3.0'), 17, { signal: controller.signal }), undefined);
        assert.deepStrictEqual(jars.requested, []);
    });
});

suite('Checking the recommended versions', () => {
    test('only looks for an older release when the version is too new', async () => {
        const jars = new FakeJars({ '2.0': jarBuiltFor(52), '3.0': jarBuiltFor(65), '2.9': jarBuiltFor(61) });
        const checker = checkerFor(jars, { readVersions: async () => ['2.9', '3.0'] });

        const reports = await checkJavaFit(checker, [coordinate('2.0'), coordinate('3.0')], 17);

        assert.deepStrictEqual(reports, [
            { fit: { status: 'fits', builtFor: 8, target: 17 } },
            { fit: { status: 'too-new', builtFor: 21, target: 17, tooNew: 1, total: 1 }, fitting: { version: '2.9', builtFor: 17 } }
        ]);
    });

    test('does not look for older releases when the project has no Java version', async () => {
        const jars = new FakeJars({ '3.0': jarBuiltFor(65) });
        const reports = await checkJavaFit(checkerFor(jars, { readVersions: async () => ['2.9'] }), [coordinate('3.0')], undefined);

        assert.deepStrictEqual(reports, [{ fit: { status: 'not-compared', builtFor: 21 } }]);
        assert.deepStrictEqual(jars.requested, ['3.0']);
    });

    test('keeps the order of the recommendations', async () => {
        const jars = new FakeJars({ '1': jarBuiltFor(52), '2': jarBuiltFor(65), '3': jarBuiltFor(55) });

        const reports = await checkJavaFit(checkerFor(jars), [coordinate('1'), coordinate('2'), coordinate('3')], 11, { concurrency: 1 });

        assert.deepStrictEqual(reports.map((report) => report.fit.status), ['fits', 'too-new', 'fits']);
    });

    test('stops waiting when the time limit is reached and says so', async () => {
        const jars: JarSource = { download: async () => await new Promise<Buffer | undefined>(() => undefined) };
        const checker = new JavaFitChecker({ jars: { download: async (g, a, v, options) => await Promise.race([jars.download(g, a, v), new Promise<never>((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(new JarDownloadError('cancelled', 'x'))))]) } });

        const reports = await checkJavaFit(checker, [coordinate('1.0')], 17, { budgetMs: 30 });

        assert.deepStrictEqual(reports, [{ fit: { status: 'unknown', reason: 'The check was stopped before it finished.' } }]);
    });

    test('turns an unexpected failure into an unknown result', async () => {
        const checker = { check: async () => { throw new Error('boom'); }, findFittingVersion: async () => undefined } as unknown as JavaFitChecker;

        assert.deepStrictEqual(await checkJavaFit(checker, [coordinate('1.0')], 17), [{ fit: { status: 'unknown', reason: 'The check did not finish.' } }]);
    });
});
