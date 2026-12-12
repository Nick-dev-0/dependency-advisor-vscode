import * as assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import {
    inspectMavenJar,
    isJarClassIndex,
    JAR_CLASS_INDEX_SCHEMA_VERSION,
    scanMavenJar,
    summarizeJarClassIndex,
    type MavenJarInspectionResult
} from '../../../maven/jar-inspector';
import { createClassFile, createStoredZip, type StoredZipEntry } from './test-jars';

const MULTI_RELEASE_MANIFEST = Buffer.from('Manifest-Version: 1.0\r\nMulti-Release: true\r\n\r\n');

async function inspectEntries(entries: readonly StoredZipEntry[], targetJavaVersion?: number): Promise<MavenJarInspectionResult> {
    const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'dependency-advisor-jar-test-'));
    const jarPath = path.join(temporaryDirectory, 'fixture.jar');

    try {
        await writeFile(jarPath, createStoredZip(entries));

        return await inspectMavenJar(jarPath, targetJavaVersion === undefined ? {} : { targetJavaVersion });
    } finally {
        await rm(temporaryDirectory, { recursive: true, force: true });
    }
}

suite('Maven JAR module descriptor', () => {
    test('stores the root module-info.class apart from ordinary classes', async () => {
        const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'dependency-advisor-jar-test-'));
        const jarPath = path.join(temporaryDirectory, 'fixture.jar');

        try {
            await writeFile(jarPath, createStoredZip([
                { name: 'META-INF/MANIFEST.MF', data: MULTI_RELEASE_MANIFEST },
                { name: 'a/One.class', data: createClassFile(52) },
                { name: 'module-info.class', data: createClassFile(53) },
                { name: 'META-INF/versions/11/module-info.class', data: createClassFile(55) }
            ]));

            assert.deepStrictEqual(await scanMavenJar(jarPath), {
                schemaVersion: JAR_CLASS_INDEX_SCHEMA_VERSION,
                isMultiRelease: true,
                singleClasses: [[52, 0, 1]],
                classGroups: [],
                moduleDescriptors: [[0, 53, 0], [11, 55, 0]],
                invalidClassEntries: []
            });
        } finally {
            await rm(temporaryDirectory, { recursive: true, force: true });
        }
    });

    test('does not report module-info.class as above a Java 8 target', async () => {
        const result = await inspectEntries([
            { name: 'a/One.class', data: createClassFile(52) },
            { name: 'module-info.class', data: createClassFile(53) }
        ], 8);

        assert.strictEqual(result.targetCompatibility?.classFilesExceedingTarget, 0);
        assert.strictEqual(result.targetCompatibility?.selectedClassCount, 1);
        assert.strictEqual(result.targetCompatibility?.highestSelectedClassVersion?.majorVersion, 52);
    });

    test('still reports ordinary classes above a Java 8 target when module-info.class is present', async () => {
        const result = await inspectEntries([
            { name: 'a/One.class', data: createClassFile(55) },
            { name: 'module-info.class', data: createClassFile(53) }
        ], 8);

        assert.strictEqual(result.targetCompatibility?.classFilesExceedingTarget, 1);
        assert.strictEqual(result.targetCompatibility?.selectedClassCount, 1);
        assert.strictEqual(result.targetCompatibility?.highestSelectedClassVersion?.majorVersion, 55);
    });

    test('counts module-info.class in the JAR totals whatever the target', async () => {
        const entries = [
            { name: 'a/One.class', data: createClassFile(52) },
            { name: 'module-info.class', data: createClassFile(53) }
        ];
        const withoutTarget = await inspectEntries(entries);
        const withJava8Target = await inspectEntries(entries, 8);

        for (const result of [withoutTarget, withJava8Target]) {
            assert.strictEqual(result.classCount, 2);
            assert.strictEqual(result.baseClassCount, 2);
            assert.strictEqual(result.highestBaseClassVersion?.majorVersion, 53);
        }
    });

    test('compares module-info.class with the target from Java 9 onwards', async () => {
        const entries = [
            { name: 'a/One.class', data: createClassFile(53) },
            { name: 'module-info.class', data: createClassFile(61) }
        ];
        const java9 = await inspectEntries(entries, 9);
        const java17 = await inspectEntries(entries, 17);

        assert.strictEqual(java9.targetCompatibility?.selectedClassCount, 2);
        assert.strictEqual(java9.targetCompatibility?.classFilesExceedingTarget, 1);
        assert.strictEqual(java17.targetCompatibility?.selectedClassCount, 2);
        assert.strictEqual(java17.targetCompatibility?.classFilesExceedingTarget, 0);
    });

    test('selects the versioned module-info.class by the usual multi-release rule', async () => {
        const entries = [
            { name: 'META-INF/MANIFEST.MF', data: MULTI_RELEASE_MANIFEST },
            { name: 'a/One.class', data: createClassFile(52) },
            { name: 'module-info.class', data: createClassFile(52) },
            { name: 'META-INF/versions/9/module-info.class', data: createClassFile(53) },
            { name: 'META-INF/versions/17/module-info.class', data: createClassFile(61) }
        ];
        const java8 = await inspectEntries(entries, 8);
        const java11 = await inspectEntries(entries, 11);
        const java21 = await inspectEntries(entries, 21);

        assert.deepStrictEqual(
            [java8, java11, java21].map((result) => [result.targetCompatibility?.selectedClassCount, result.targetCompatibility?.highestSelectedClassVersion?.majorVersion]),
            [[1, 52], [2, 53], [2, 61]]
        );
    });

    test('treats a module-info.class inside a package as an ordinary class', async () => {
        const result = await inspectEntries([
            { name: 'a/One.class', data: createClassFile(52) },
            { name: 'a/module-info.class', data: createClassFile(53) }
        ], 8);

        assert.strictEqual(result.targetCompatibility?.classFilesExceedingTarget, 1);
        assert.strictEqual(result.targetCompatibility?.selectedClassCount, 2);
    });

    test('reports an invalid module-info.class like any other invalid class', async () => {
        const result = await inspectEntries([
            { name: 'a/One.class', data: createClassFile(52) },
            { name: 'module-info.class', data: Buffer.from('not a class file') }
        ], 17);

        assert.deepStrictEqual(result.invalidClassEntries, ['module-info.class']);
        assert.strictEqual(result.classCount, 1);
        assert.strictEqual(result.targetCompatibility?.selectedClassCount, 1);
    });

    test('summarizes a stored index the same way as a freshly scanned one', async () => {
        const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'dependency-advisor-jar-test-'));
        const jarPath = path.join(temporaryDirectory, 'fixture.jar');

        try {
            await writeFile(jarPath, createStoredZip([
                { name: 'a/One.class', data: createClassFile(52) },
                { name: 'module-info.class', data: createClassFile(53) }
            ]));

            const restored: unknown = JSON.parse(JSON.stringify(await scanMavenJar(jarPath)));

            assert.ok(isJarClassIndex(restored));
            assert.deepStrictEqual(
                summarizeJarClassIndex(jarPath, restored, { targetJavaVersion: 8 }),
                await inspectMavenJar(jarPath, { targetJavaVersion: 8 })
            );
        } finally {
            await rm(temporaryDirectory, { recursive: true, force: true });
        }
    });

    test('rejects an index written before module descriptors were recorded or with invalid descriptors', () => {
        const valid = { schemaVersion: JAR_CLASS_INDEX_SCHEMA_VERSION, isMultiRelease: false, singleClasses: [], classGroups: [], moduleDescriptors: [[0, 53, 0]], invalidClassEntries: [] };
        const { moduleDescriptors: _omitted, ...withoutDescriptors } = valid;
        const invalidValues: unknown[] = [
            withoutDescriptors,
            { ...withoutDescriptors, schemaVersion: 1 },
            { ...valid, schemaVersion: 1 },
            { ...valid, moduleDescriptors: 'none' },
            { ...valid, moduleDescriptors: [[0, 53]] },
            { ...valid, moduleDescriptors: [[-1, 53, 0]] },
            { ...valid, moduleDescriptors: [[0, 44, 0]] }
        ];

        assert.ok(isJarClassIndex(valid));

        for (const value of invalidValues) {
            assert.strictEqual(isJarClassIndex(value), false, JSON.stringify(value));
        }
    });
});
