import * as assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import {
    isJarClassIndex,
    JAR_CLASS_INDEX_SCHEMA_VERSION,
    scanMavenJar,
    summarizeJarClassIndex,
    type JarClassIndex
} from '../../../maven/jar-inspector';
import { createClassFile, createStoredZip } from './test-jars';

function createSampleIndex(): JarClassIndex {
    return {
        schemaVersion: JAR_CLASS_INDEX_SCHEMA_VERSION,
        isMultiRelease: true,
        singleClasses: [[52, 0, 1]],
        classGroups: [
            [[0, 52, 0], [17, 61, 0]],
            [[0, 52, 0], [0, 55, 0]],
            [[21, 65, 65535]]
        ],
        moduleDescriptors: [],
        invalidClassEntries: ['bad/Bad.class']
    };
}

suite('Maven JAR class index', () => {
    test('scans a JAR into single classes and class groups', async () => {
        const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'dependency-advisor-jar-test-'));
        const jarPath = path.join(temporaryDirectory, 'fixture.jar');

        try {
            await writeFile(jarPath, createStoredZip([
                { name: 'META-INF/MANIFEST.MF', data: Buffer.from('Manifest-Version: 1.0\r\nMulti-Release: true\r\n\r\n') },
                { name: 'a/One.class', data: createClassFile(52) },
                { name: 'a/Two.class', data: createClassFile(52) },
                { name: 'b/Dup.class', data: createClassFile(52) },
                { name: 'b/Dup.class', data: createClassFile(55) },
                { name: 'META-INF/versions/17/a/One.class', data: createClassFile(61) },
                { name: 'bad/Bad.class', data: Buffer.from('not a class file') }
            ]));

            assert.deepStrictEqual(await scanMavenJar(jarPath), {
                schemaVersion: JAR_CLASS_INDEX_SCHEMA_VERSION,
                isMultiRelease: true,
                singleClasses: [[52, 0, 1]],
                classGroups: [
                    [[0, 52, 0], [17, 61, 0]],
                    [[0, 52, 0], [0, 55, 0]]
                ],
                moduleDescriptors: [],
                invalidClassEntries: ['bad/Bad.class']
            });
        } finally {
            await rm(temporaryDirectory, { recursive: true, force: true });
        }
    });

    test('summarizes an index without a target release', () => {
        const result = summarizeJarClassIndex('fixture.jar', createSampleIndex());

        assert.strictEqual(result.classCount, 6);
        assert.strictEqual(result.baseClassCount, 4);
        assert.deepStrictEqual(result.highestBaseClassVersion, { majorVersion: 55, minorVersion: 0, javaVersion: 11, previewFeatures: false });
        assert.deepStrictEqual(result.versionedClassVersions, [
            { javaRelease: 17, classCount: 1, highestClassVersion: { majorVersion: 61, minorVersion: 0, javaVersion: 17, previewFeatures: false } },
            { javaRelease: 21, classCount: 1, highestClassVersion: { majorVersion: 65, minorVersion: 65535, javaVersion: 21, previewFeatures: true } }
        ]);
        assert.deepStrictEqual(result.invalidClassEntries, ['bad/Bad.class']);
        assert.strictEqual(result.targetCompatibility, undefined);
    });

    test('selects the highest release not above the target and lets the first entry win a tie', () => {
        const index = createSampleIndex();

        assert.deepStrictEqual(summarizeJarClassIndex('fixture.jar', index, { targetJavaVersion: 8 }).targetCompatibility, {
            targetJavaVersion: 8,
            selectedClassCount: 3,
            highestSelectedClassVersion: { majorVersion: 52, minorVersion: 0, javaVersion: 8, previewFeatures: false },
            classFilesExceedingTarget: 0,
            previewClassCount: 0,
            previewClassVersionMismatchCount: 0
        });

        assert.deepStrictEqual(summarizeJarClassIndex('fixture.jar', index, { targetJavaVersion: 17 }).targetCompatibility, {
            targetJavaVersion: 17,
            selectedClassCount: 3,
            highestSelectedClassVersion: { majorVersion: 61, minorVersion: 0, javaVersion: 17, previewFeatures: false },
            classFilesExceedingTarget: 0,
            previewClassCount: 0,
            previewClassVersionMismatchCount: 0
        });

        assert.deepStrictEqual(summarizeJarClassIndex('fixture.jar', index, { targetJavaVersion: 25 }).targetCompatibility, {
            targetJavaVersion: 25,
            selectedClassCount: 4,
            highestSelectedClassVersion: { majorVersion: 65, minorVersion: 65535, javaVersion: 21, previewFeatures: true },
            classFilesExceedingTarget: 0,
            previewClassCount: 1,
            previewClassVersionMismatchCount: 1
        });
    });

    test('counts selected classes above the target release', () => {
        const index: JarClassIndex = { ...createSampleIndex(), singleClasses: [[52, 0, 2], [61, 0, 3]] };

        assert.strictEqual(summarizeJarClassIndex('fixture.jar', index, { targetJavaVersion: 8 }).targetCompatibility?.classFilesExceedingTarget, 3);
    });

    test('rejects an invalid target Java version', () => {
        assert.throws(() => summarizeJarClassIndex('fixture.jar', createSampleIndex(), { targetJavaVersion: 0 }), RangeError);
    });

    test('summarizes the same result after a JSON round trip', () => {
        const index = createSampleIndex();
        const restored: unknown = JSON.parse(JSON.stringify(index));

        assert.ok(isJarClassIndex(restored));
        assert.deepStrictEqual(
            summarizeJarClassIndex('fixture.jar', restored, { targetJavaVersion: 17 }),
            summarizeJarClassIndex('fixture.jar', index, { targetJavaVersion: 17 })
        );
    });

    test('accepts a valid index and an empty index', () => {
        assert.ok(isJarClassIndex(createSampleIndex()));
        assert.ok(isJarClassIndex({ schemaVersion: JAR_CLASS_INDEX_SCHEMA_VERSION, isMultiRelease: false, singleClasses: [], classGroups: [], moduleDescriptors: [], invalidClassEntries: [] }));
    });

    test('rejects values that are not a valid index', () => {
        const valid = createSampleIndex();
        const invalidValues: unknown[] = [
            undefined,
            null,
            'index',
            [],
            { ...valid, schemaVersion: JAR_CLASS_INDEX_SCHEMA_VERSION + 1 },
            { ...valid, isMultiRelease: 'yes' },
            { ...valid, singleClasses: 'none' },
            { ...valid, singleClasses: [[52, 0]] },
            { ...valid, singleClasses: [[52, 0, 0]] },
            { ...valid, singleClasses: [[44, 0, 1]] },
            { ...valid, singleClasses: [[60, 3, 1]] },
            { ...valid, singleClasses: [[52.5, 0, 1]] },
            { ...valid, classGroups: [[]] },
            { ...valid, classGroups: [[[-1, 52, 0]]] },
            { ...valid, classGroups: [[[17, 61]]] },
            { ...valid, classGroups: [[[17, 61, 5]]] },
            { ...valid, invalidClassEntries: [42] }
        ];

        for (const value of invalidValues) {
            assert.strictEqual(isJarClassIndex(value), false, JSON.stringify(value));
        }
    });
});
