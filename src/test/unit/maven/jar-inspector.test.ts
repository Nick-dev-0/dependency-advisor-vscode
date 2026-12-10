import * as assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { inspectMavenJar, parseJavaClassFileVersion, type MavenJarInspectionOptions, type MavenJarInspectionResult } from '../../../maven/jar-inspector';

const MULTI_RELEASE_JAR_BASE64 = [
    'UEsDBBQAAAAIAI6oiV1PG6BdMAAAAC4AAAAUAAAATUVUQS1JTkYvTUFOSUZFU1QuTUbzTczLTEst',
    'LtENSy0qzszPs1Iw1DPg5fItzSnJ1A1KzUlNLE61UigpKk3l5eLlAgBQSwMEFAAAAAgAjqiJXWUP',
    'y/YKAAAACAAAABYAAABjb20vZXhhbXBsZS9CYXNlLmNsYXNzO/Vv1z4GBgZbAFBLAwQUAAAACACO',
    'qIldZQ/L9goAAAAIAAAAMAAAAE1FVEEtSU5GL3ZlcnNpb25zLzE3L2NvbS9leGFtcGxlL1ZlcnNp',
    'b25lZC5jbGFzczv1b9c+BgYGWwBQSwMEFAAAAAgAjqiJXXIyeK8KAAAACAAAADAAAABNRVRBLUlO',
    'Ri92ZXJzaW9ucy8yMS9jb20vZXhhbXBsZS9WZXJzaW9uZWQuY2xhc3M79W/XPgYGBkcAUEsDBBQA',
    'AAAIAI6oiV1uAOXPCgAAAAgAAAAuAAAATUVUQS1JTkYvdmVyc2lvbnMvMjEvY29tL2V4YW1wbGUv',
    'UHJldmlldy5jbGFzczv1b9e+//8ZHAFQSwECFAMUAAAACACOqIldTxugXTAAAAAuAAAAFAAAAAAA',
    'AAAAAAAAgAEAAAAATUVUQS1JTkYvTUFOSUZFU1QuTUZQSwECFAMUAAAACACOqIldZQ/L9goAAAAI',
    'AAAAFgAAAAAAAAAAAAAAgAFiAAAAY29tL2V4YW1wbGUvQmFzZS5jbGFzc1BLAQIUAxQAAAAIAI6o',
    'iV1lD8v2CgAAAAgAAAAwAAAAAAAAAAAAAACAAaAAAABNRVRBLUlORi92ZXJzaW9ucy8xNy9jb20v',
    'ZXhhbXBsZS9WZXJzaW9uZWQuY2xhc3NQSwECFAMUAAAACACOqIldcjJ4rwoAAAAIAAAAMAAAAAAA',
    'AAAAAAAAgAH4AAAATUVUQS1JTkYvdmVyc2lvbnMvMjEvY29tL2V4YW1wbGUvVmVyc2lvbmVkLmNs',
    'YXNzUEsBAhQDFAAAAAgAjqiJXW4A5c8KAAAACAAAAC4AAAAAAAAAAAAAAIABUAEAAE1FVEEtSU5G',
    'L3ZlcnNpb25zLzIxL2NvbS9leGFtcGxlL1ByZXZpZXcuY2xhc3NQSwUGAAAAAAUABQCeAQAApgEA',
    'AAAA'
].join('');

const NON_MULTI_RELEASE_JAR_BASE64 = [
    'UEsDBBQAAAAIAKeoiV2yfwLuGwAAABkAAAAUAAAATUVUQS1JTkYvTUFOSUZFU1QuTUbzTczLTEst',
    'LtENSy0qzszPs1Iw1DPg5eLlAgBQSwMEFAAAAAgAp6iJXXvmHhYKAAAACAAAABYAAABjb20vZXhh',
    'bXBsZS9CYXNlLmNsYXNzO/Vv1z4GBgZzAFBLAwQUAAAACACnqIldcjJ4rwoAAAAIAAAALwAAAE1F',
    'VEEtSU5GL3ZlcnNpb25zLzIxL2NvbS9leGFtcGxlL0luYWN0aXZlLmNsYXNzO/Vv1z4GBgZHAFBL',
    'AQIUAxQAAAAIAKeoiV2yfwLuGwAAABkAAAAUAAAAAAAAAAAAAACAAQAAAABNRVRBLUlORi9NQU5J',
    'RkVTVC5NRlBLAQIUAxQAAAAIAKeoiV175h4WCgAAAAgAAAAWAAAAAAAAAAAAAACAAU0AAABjb20v',
    'ZXhhbXBsZS9CYXNlLmNsYXNzUEsBAhQDFAAAAAgAp6iJXXIyeK8KAAAACAAAAC8AAAAAAAAAAAAA',
    'AIABiwAAAE1FVEEtSU5GL3ZlcnNpb25zLzIxL2NvbS9leGFtcGxlL0luYWN0aXZlLmNsYXNzUEsF',
    'BgAAAAADAAMA4wAAAOIAAAAAAA=='
].join('');

function createClassFileHeader(majorVersion: number, minorVersion = 0): Buffer {
    const header = Buffer.alloc(8);

    header.writeUInt32BE(0xCAFEBABE, 0);
    header.writeUInt16BE(minorVersion, 4);
    header.writeUInt16BE(majorVersion, 6);

    return header;
}

async function inspectFixtureJar(base64: string, options: MavenJarInspectionOptions = {}): Promise<MavenJarInspectionResult> {
    const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'dependency-advisor-jar-test-'));
    const jarPath = path.join(temporaryDirectory, 'fixture.jar');

    try {
        await writeFile(jarPath, Buffer.from(base64, 'base64'));
        return await inspectMavenJar(jarPath, options);
    } finally {
        await rm(temporaryDirectory, { recursive: true, force: true });
    }
}

suite('Maven JAR inspector', () => {
    test('extracts the Java release from a class file header', () => {
        const version = parseJavaClassFileVersion(createClassFileHeader(69));

        assert.deepStrictEqual(version, {
            majorVersion: 69,
            minorVersion: 0,
            javaVersion: 25,
            previewFeatures: false
        });
    });

    test('identifies class files that use preview features', () => {
        const version = parseJavaClassFileVersion(createClassFileHeader(69, 65535));

        assert.strictEqual(version.javaVersion, 25);
        assert.strictEqual(version.previewFeatures, true);
    });

    test('rejects class file headers shorter than eight bytes', () => {
        assert.throws(() => parseJavaClassFileVersion(Buffer.alloc(4)), /shorter than 8 bytes/);
    });

    test('rejects class files with an invalid magic number', () => {
        assert.throws(() => parseJavaClassFileVersion(Buffer.alloc(8)), /invalid magic number/);
    });

    test('inspects base and versioned classes in a multi-release JAR', async () => {
        const result = await inspectFixtureJar(MULTI_RELEASE_JAR_BASE64);

        assert.strictEqual(result.isMultiRelease, true);
        assert.strictEqual(result.classCount, 4);
        assert.strictEqual(result.baseClassCount, 1);
        assert.deepStrictEqual(result.highestBaseClassVersion, { majorVersion: 61, minorVersion: 0, javaVersion: 17, previewFeatures: false });
        assert.deepStrictEqual(result.versionedClassVersions, [
            {
                javaRelease: 17,
                classCount: 1,
                highestClassVersion: { majorVersion: 61, minorVersion: 0, javaVersion: 17, previewFeatures: false }
            },
            {
                javaRelease: 21,
                classCount: 2,
                highestClassVersion: { majorVersion: 65, minorVersion: 65535, javaVersion: 21, previewFeatures: true }
            }
        ]);
        assert.deepStrictEqual(result.invalidClassEntries, []);
    });

    test('ignores versioned classes when the JAR is not marked as multi-release', async () => {
        const result = await inspectFixtureJar(NON_MULTI_RELEASE_JAR_BASE64);

        assert.strictEqual(result.isMultiRelease, false);
        assert.strictEqual(result.classCount, 1);
        assert.strictEqual(result.baseClassCount, 1);
        assert.deepStrictEqual(result.highestBaseClassVersion, { majorVersion: 55, minorVersion: 0, javaVersion: 11, previewFeatures: false });
        assert.deepStrictEqual(result.versionedClassVersions, []);
    });

    test('selects the Java 17 implementation of a multi-release JAR for a Java 17 target', async () => {
        const result = await inspectFixtureJar(MULTI_RELEASE_JAR_BASE64, { targetJavaVersion: 17 });

        assert.deepStrictEqual(result.targetCompatibility, {
            targetJavaVersion: 17,
            selectedClassCount: 2,
            highestSelectedClassVersion: { majorVersion: 61, minorVersion: 0, javaVersion: 17, previewFeatures: false },
            classFilesExceedingTarget: 0,
            previewClassCount: 0,
            previewClassVersionMismatchCount: 0
        });
    });

    test('selects the Java 21 implementation of a multi-release JAR for a Java 21 target', async () => {
        const result = await inspectFixtureJar(MULTI_RELEASE_JAR_BASE64, { targetJavaVersion: 21 });

        assert.deepStrictEqual(result.targetCompatibility, {
            targetJavaVersion: 21,
            selectedClassCount: 3,
            highestSelectedClassVersion: { majorVersion: 65, minorVersion: 65535, javaVersion: 21, previewFeatures: true },
            classFilesExceedingTarget: 0,
            previewClassCount: 1,
            previewClassVersionMismatchCount: 0
        });
    });

    test('uses only base classes when the target Java release predates multi-release JARs', async () => {
        const result = await inspectFixtureJar(MULTI_RELEASE_JAR_BASE64, { targetJavaVersion: 8 });

        assert.deepStrictEqual(result.targetCompatibility, {
            targetJavaVersion: 8,
            selectedClassCount: 1,
            highestSelectedClassVersion: { majorVersion: 61, minorVersion: 0, javaVersion: 17, previewFeatures: false },
            classFilesExceedingTarget: 1,
            previewClassCount: 0,
            previewClassVersionMismatchCount: 0
        });
    });

    test('rejects an invalid target Java version', async () => {
        await assert.rejects(() => inspectFixtureJar(MULTI_RELEASE_JAR_BASE64, { targetJavaVersion: 0 }), RangeError);
    });
});