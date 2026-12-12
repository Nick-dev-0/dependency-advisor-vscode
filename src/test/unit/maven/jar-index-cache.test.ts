import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { clearJarIndexCache, JarIndexCache } from '../../../maven/jar-index-cache';
import { JAR_CLASS_INDEX_SCHEMA_VERSION, scanMavenJar, type JarClassIndex, type JarClassIndexStore } from '../../../maven/jar-inspector';
import { inspectMavenDependencyJars } from '../../../maven/maven-dependency-jar-inspector';
import { createClassFile, createStoredZip, type StoredZipEntry } from './test-jars';

const SAMPLE_SHA256 = 'a'.repeat(64);
const OTHER_SHA256 = 'b'.repeat(64);
const DAY_IN_MILLISECONDS = 24 * 60 * 60 * 1000;

const SAMPLE_INDEX: JarClassIndex = {
    schemaVersion: JAR_CLASS_INDEX_SCHEMA_VERSION,
    isMultiRelease: false,
    singleClasses: [[61, 0, 3]],
    classGroups: [],
    moduleDescriptors: [],
    invalidClassEntries: []
};

async function withTemporaryDirectory(action: (directory: string) => Promise<void>): Promise<void> {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'dependency-advisor-cache-test-'));

    try {
        await action(directory);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

async function writeJar(directory: string, name: string, entries: readonly StoredZipEntry[]): Promise<{ jarPath: string; sha256: string }> {
    const content = createStoredZip(entries);
    const jarPath = path.join(directory, name);

    await writeFile(jarPath, content);

    return { jarPath, sha256: createHash('sha256').update(content).digest('hex') };
}

function createSampleJarEntries(extraClassNames: readonly string[] = []): StoredZipEntry[] {
    return [
        { name: 'a/One.class', data: createClassFile(61) },
        { name: 'a/Two.class', data: createClassFile(65) },
        ...extraClassNames.map((name) => ({ name, data: createClassFile(52) }))
    ];
}

suite('Maven JAR index cache', () => {
    test('reports a miss when no index has been stored', async () => {
        await withTemporaryDirectory(async (directory) => {
            const cache = new JarIndexCache(path.join(directory, 'cache'));

            assert.strictEqual(await cache.get(SAMPLE_SHA256), undefined);
            assert.strictEqual(cache.hits, 0);
            assert.strictEqual(cache.misses, 1);
        });
    });

    test('returns a stored index and counts the hit', async () => {
        await withTemporaryDirectory(async (directory) => {
            const cacheDirectory = path.join(directory, 'cache');
            const cache = new JarIndexCache(cacheDirectory);

            await cache.set(SAMPLE_SHA256, SAMPLE_INDEX);

            assert.deepStrictEqual(await cache.get(SAMPLE_SHA256), SAMPLE_INDEX);
            assert.strictEqual(cache.hits, 1);
            assert.strictEqual(cache.misses, 0);
            assert.deepStrictEqual(await readdir(cacheDirectory), [`${SAMPLE_SHA256}.json`]);
        });
    });

    test('treats a corrupt file as a miss and replaces it on the next write', async () => {
        await withTemporaryDirectory(async (directory) => {
            const cache = new JarIndexCache(directory);

            await writeFile(path.join(directory, `${SAMPLE_SHA256}.json`), '{ this is not json');

            assert.strictEqual(await cache.get(SAMPLE_SHA256), undefined);
            assert.strictEqual(cache.misses, 1);

            await cache.set(SAMPLE_SHA256, SAMPLE_INDEX);

            assert.deepStrictEqual(await cache.get(SAMPLE_SHA256), SAMPLE_INDEX);
        });
    });

    test('treats valid JSON with the wrong structure or schema version as a miss', async () => {
        await withTemporaryDirectory(async (directory) => {
            const cache = new JarIndexCache(directory);

            await writeFile(path.join(directory, `${SAMPLE_SHA256}.json`), JSON.stringify({ unexpected: true }));
            await writeFile(path.join(directory, `${OTHER_SHA256}.json`), JSON.stringify({ ...SAMPLE_INDEX, schemaVersion: JAR_CLASS_INDEX_SCHEMA_VERSION + 1 }));

            assert.strictEqual(await cache.get(SAMPLE_SHA256), undefined);
            assert.strictEqual(await cache.get(OTHER_SHA256), undefined);
            assert.strictEqual(cache.hits, 0);
            assert.strictEqual(cache.misses, 2);
        });
    });

    test('never uses a key that is not a SHA-256 hash as a file name', async () => {
        await withTemporaryDirectory(async (directory) => {
            const cacheDirectory = path.join(directory, 'cache');
            const cache = new JarIndexCache(cacheDirectory);

            await cache.set('../escape', SAMPLE_INDEX);

            assert.strictEqual(await cache.get('../escape'), undefined);
            assert.strictEqual(cache.writeFailures, 1);
            await assert.rejects(() => stat(cacheDirectory));
            await assert.rejects(() => stat(path.join(directory, 'escape.json')));
        });
    });

    test('leaves no temporary files behind after writing', async () => {
        await withTemporaryDirectory(async (directory) => {
            const cache = new JarIndexCache(directory);

            await Promise.all([
                cache.set(SAMPLE_SHA256, SAMPLE_INDEX),
                cache.set(SAMPLE_SHA256, SAMPLE_INDEX),
                cache.set(OTHER_SHA256, SAMPLE_INDEX)
            ]);

            assert.deepStrictEqual((await readdir(directory)).sort(), [`${SAMPLE_SHA256}.json`, `${OTHER_SHA256}.json`]);
            assert.strictEqual(cache.writeFailures, 0);
        });
    });

    test('counts a write failure instead of throwing when the directory cannot be created', async () => {
        await withTemporaryDirectory(async (directory) => {
            const blockingFile = path.join(directory, 'not-a-directory');

            await writeFile(blockingFile, 'occupied');

            const cache = new JarIndexCache(blockingFile);

            await cache.set(SAMPLE_SHA256, SAMPLE_INDEX);

            assert.strictEqual(cache.writeFailures, 1);
            assert.strictEqual(await cache.get(SAMPLE_SHA256), undefined);
        });
    });

    test('removes its temporary file when the final rename fails', async () => {
        await withTemporaryDirectory(async (directory) => {
            const cache = new JarIndexCache(directory);

            await mkdir(path.join(directory, `${SAMPLE_SHA256}.json`));
            await cache.set(SAMPLE_SHA256, SAMPLE_INDEX);

            assert.strictEqual(cache.writeFailures, 1);
            assert.deepStrictEqual(await readdir(directory), [`${SAMPLE_SHA256}.json`]);
        });
    });

    test('prunes old indexes and stale temporary files but keeps recent and unrelated files', async () => {
        await withTemporaryDirectory(async (directory) => {
            const cache = new JarIndexCache(directory);
            const oldDate = new Date(Date.now() - 100 * DAY_IN_MILLISECONDS);
            const staleTemporaryDate = new Date(Date.now() - 2 * 60 * 60 * 1000);
            const oldIndexPath = path.join(directory, `${SAMPLE_SHA256}.json`);
            const staleTemporaryPath = path.join(directory, `${SAMPLE_SHA256}.json.0123456789ab.tmp`);
            const freshTemporaryPath = path.join(directory, `${OTHER_SHA256}.json.ba9876543210.tmp`);

            await cache.set(SAMPLE_SHA256, SAMPLE_INDEX);
            await cache.set(OTHER_SHA256, SAMPLE_INDEX);
            await writeFile(staleTemporaryPath, '{}');
            await writeFile(freshTemporaryPath, '{}');
            await writeFile(path.join(directory, 'notes.txt'), 'unrelated');
            await utimes(path.join(directory, 'notes.txt'), oldDate, oldDate);
            await utimes(oldIndexPath, oldDate, oldDate);
            await utimes(staleTemporaryPath, staleTemporaryDate, staleTemporaryDate);

            assert.strictEqual(await cache.prune(), 2);
            assert.deepStrictEqual((await readdir(directory)).sort(), [`${OTHER_SHA256}.json`, `${OTHER_SHA256}.json.ba9876543210.tmp`, 'notes.txt']);
        });
    });

    test('keeps an entry that was used recently even when it was created long ago', async () => {
        await withTemporaryDirectory(async (directory) => {
            const cache = new JarIndexCache(directory);
            const oldDate = new Date(Date.now() - 100 * DAY_IN_MILLISECONDS);

            await cache.set(SAMPLE_SHA256, SAMPLE_INDEX);
            await utimes(path.join(directory, `${SAMPLE_SHA256}.json`), oldDate, oldDate);

            assert.deepStrictEqual(await cache.get(SAMPLE_SHA256), SAMPLE_INDEX);
            assert.strictEqual(await cache.prune(), 0);
        });
    });

    test('prune does nothing when the cache directory does not exist', async () => {
        await withTemporaryDirectory(async (directory) => {
            assert.strictEqual(await new JarIndexCache(path.join(directory, 'missing')).prune(), 0);
        });
    });

    test('clears the cache directory and tolerates a missing one', async () => {
        await withTemporaryDirectory(async (directory) => {
            const cacheDirectory = path.join(directory, 'cache');

            await new JarIndexCache(cacheDirectory).set(SAMPLE_SHA256, SAMPLE_INDEX);
            await clearJarIndexCache(cacheDirectory);
            await assert.rejects(() => stat(cacheDirectory));
            await clearJarIndexCache(cacheDirectory);
        });
    });
});

suite('Maven JAR scanning with an index cache', () => {
    test('stores the index under the SHA-256 of the JAR and reuses it', async () => {
        await withTemporaryDirectory(async (directory) => {
            const cacheDirectory = path.join(directory, 'cache');
            const cache = new JarIndexCache(cacheDirectory);
            const { jarPath, sha256 } = await writeJar(directory, 'library.jar', createSampleJarEntries());

            const firstScan = await scanMavenJar(jarPath, { indexCache: cache });

            assert.deepStrictEqual(await readdir(cacheDirectory), [`${sha256}.json`]);
            assert.strictEqual(cache.hits, 0);
            assert.strictEqual(cache.misses, 1);

            const secondScan = await scanMavenJar(jarPath, { indexCache: cache });

            assert.deepStrictEqual(secondScan, firstScan);
            assert.strictEqual(cache.hits, 1);
            assert.deepStrictEqual(firstScan, await scanMavenJar(jarPath));
        });
    });

    test('replaces an index that an earlier version of the extension stored', async () => {
        await withTemporaryDirectory(async (directory) => {
            const cacheDirectory = path.join(directory, 'cache');
            const cache = new JarIndexCache(cacheDirectory);
            const { jarPath, sha256 } = await writeJar(directory, 'library.jar', createSampleJarEntries());
            const indexPath = path.join(cacheDirectory, `${sha256}.json`);
            const earlierIndex = { schemaVersion: 1, isMultiRelease: false, singleClasses: [[52, 0, 9]], classGroups: [], invalidClassEntries: [] };

            await mkdir(cacheDirectory);
            await writeFile(indexPath, JSON.stringify(earlierIndex));

            const scanned = await scanMavenJar(jarPath, { indexCache: cache });

            assert.strictEqual(cache.hits, 0);
            assert.strictEqual(cache.misses, 1);
            assert.deepStrictEqual(JSON.parse(await readFile(indexPath, 'utf8')), scanned);
            assert.notDeepStrictEqual(scanned.singleClasses, earlierIndex.singleClasses);
        });
    });

    test('looks up the cache before reading any ZIP entries', async () => {
        await withTemporaryDirectory(async (directory) => {
            const jarPath = path.join(directory, 'not-a-zip.jar');
            const store: JarClassIndexStore = {
                get: async () => SAMPLE_INDEX,
                set: async () => assert.fail('A cached index must not be written again.')
            };

            await writeFile(jarPath, 'This is not a ZIP archive.');

            assert.deepStrictEqual(await scanMavenJar(jarPath, { indexCache: store }), SAMPLE_INDEX);
        });
    });

    test('scans again when the JAR contents change', async () => {
        await withTemporaryDirectory(async (directory) => {
            const cache = new JarIndexCache(path.join(directory, 'cache'));
            const jarPath = path.join(directory, 'library.jar');

            await writeFile(jarPath, createStoredZip(createSampleJarEntries()));
            const original = await scanMavenJar(jarPath, { indexCache: cache });

            await writeFile(jarPath, createStoredZip(createSampleJarEntries(['a/Three.class'])));
            const updated = await scanMavenJar(jarPath, { indexCache: cache });

            assert.strictEqual(cache.hits, 0);
            assert.strictEqual(cache.misses, 2);
            assert.notDeepStrictEqual(updated, original);
        });
    });

    test('does not cache a JAR that cannot be read as a ZIP archive', async () => {
        await withTemporaryDirectory(async (directory) => {
            const cacheDirectory = path.join(directory, 'cache');
            const jarPath = path.join(directory, 'broken.jar');

            await writeFile(jarPath, 'This is not a ZIP archive.');

            await assert.rejects(() => scanMavenJar(jarPath, { indexCache: new JarIndexCache(cacheDirectory) }));
            await assert.rejects(() => stat(cacheDirectory));
        });
    });

    test('does not use the cache for a JAR above the buffering limit', async () => {
        await withTemporaryDirectory(async (directory) => {
            let calls = 0;
            const store: JarClassIndexStore = {
                get: async () => {
                    calls++;
                    return undefined;
                },
                set: async () => {
                    calls++;
                }
            };
            const { jarPath } = await writeJar(directory, 'library.jar', createSampleJarEntries());

            assert.deepStrictEqual(await scanMavenJar(jarPath, { indexCache: store, maxBufferedJarBytes: 0 }), await scanMavenJar(jarPath));
            assert.strictEqual(calls, 0);
        });
    });
});

suite('Maven dependency JAR inspection with an index cache', () => {
    test('reuses cached indexes on a second run and returns identical results', async () => {
        await withTemporaryDirectory(async (directory) => {
            const cache = new JarIndexCache(path.join(directory, 'cache'));
            const first = await writeJar(directory, 'first.jar', createSampleJarEntries());
            const second = await writeJar(directory, 'second.jar', createSampleJarEntries(['b/Other.class']));
            const jarPaths = [first.jarPath, second.jarPath];

            const uncached = await inspectMavenDependencyJars(jarPaths, { targetJavaVersion: 17 });
            const firstRun = await inspectMavenDependencyJars(jarPaths, { targetJavaVersion: 17, indexCache: cache });

            assert.strictEqual(cache.hits, 0);
            assert.strictEqual(cache.misses, 2);

            const secondRun = await inspectMavenDependencyJars(jarPaths, { targetJavaVersion: 17, indexCache: cache });

            assert.strictEqual(cache.hits, 2);
            assert.deepStrictEqual(secondRun.inspections, uncached.inspections);
            assert.deepStrictEqual(firstRun.inspections, uncached.inspections);
            assert.strictEqual(secondRun.failedJars, 0);
        });
    });

    test('derives results for a different Java target from the same cached index', async () => {
        await withTemporaryDirectory(async (directory) => {
            const cache = new JarIndexCache(path.join(directory, 'cache'));
            const { jarPath } = await writeJar(directory, 'library.jar', createSampleJarEntries());

            await inspectMavenDependencyJars([jarPath], { targetJavaVersion: 17, indexCache: cache });

            const newTarget = await inspectMavenDependencyJars([jarPath], { targetJavaVersion: 21, indexCache: cache });

            assert.strictEqual(cache.hits, 1);
            assert.deepStrictEqual(newTarget.inspections, (await inspectMavenDependencyJars([jarPath], { targetJavaVersion: 21 })).inspections);
            assert.strictEqual(newTarget.compatibility?.classFilesExceedingTarget, 0);
        });
    });

    test('keeps the cache directory out of the way when nothing could be inspected', async () => {
        await withTemporaryDirectory(async (directory) => {
            const cacheDirectory = path.join(directory, 'cache');

            await mkdir(directory, { recursive: true });

            const summary = await inspectMavenDependencyJars([path.join(directory, 'missing.jar')], { indexCache: new JarIndexCache(cacheDirectory) });

            assert.strictEqual(summary.failedJars, 1);
            await assert.rejects(() => stat(cacheDirectory));
        });
    });
});
