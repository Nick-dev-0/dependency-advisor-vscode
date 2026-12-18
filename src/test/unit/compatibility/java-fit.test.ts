import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { describeJavaFit, evaluateJarIndex } from '../../../compatibility/java-fit';
import { scanMavenJarBuffer } from '../../../maven/jar-inspector';
import { createClassFile, createStoredZip } from '../maven/test-jars';

const MANIFEST_MULTI_RELEASE = Buffer.from('Manifest-Version: 1.0\r\nMulti-Release: true\r\n\r\n');

async function fitOf(entries: { name: string; data: Buffer }[], target: number | undefined) {
    return evaluateJarIndex(await scanMavenJarBuffer(createStoredZip(entries)), target);
}

const cls = (name: string, major: number) => ({ name, data: createClassFile(major) });

suite('Java fit of a JAR', () => {
    test('fits when every class is built for the target or older', async () => {
        assert.deepStrictEqual(await fitOf([cls('a/A.class', 52), cls('a/B.class', 61)], 17), { status: 'fits', builtFor: 17, target: 17 });
    });

    test('is too new when every class needs a later Java', async () => {
        assert.deepStrictEqual(await fitOf([cls('a/A.class', 65), cls('a/B.class', 65)], 17), { status: 'too-new', builtFor: 21, target: 17, tooNew: 2, total: 2 });
    });

    test('counts how many classes are too new when only some are', async () => {
        assert.deepStrictEqual(await fitOf([cls('a/A.class', 61), cls('a/B.class', 61), cls('a/C.class', 65)], 17), { status: 'too-new', builtFor: 21, target: 17, tooNew: 1, total: 3 });
    });

    test('uses the classes Java would pick in a multi-release JAR', async () => {
        const entries = [
            { name: 'META-INF/MANIFEST.MF', data: MANIFEST_MULTI_RELEASE },
            cls('a/A.class', 52),
            cls('META-INF/versions/21/a/A.class', 65)
        ];

        assert.deepStrictEqual(await fitOf(entries, 17), { status: 'fits', builtFor: 8, target: 17 });
        assert.deepStrictEqual(await fitOf(entries, 21), { status: 'fits', builtFor: 21, target: 21 });
    });

    test('ignores versioned classes in a JAR that is not multi-release', async () => {
        assert.deepStrictEqual(await fitOf([cls('a/A.class', 52), cls('META-INF/versions/21/a/A.class', 65)], 17), { status: 'fits', builtFor: 8, target: 17 });
    });

    test('only says what the library needs when the project has no Java version', async () => {
        assert.deepStrictEqual(await fitOf([cls('a/A.class', 55), cls('a/B.class', 52)], undefined), { status: 'not-compared', builtFor: 11 });
    });

    test('has nothing to compare in a JAR without classes', async () => {
        assert.deepStrictEqual(await fitOf([{ name: 'readme.txt', data: Buffer.from('hi') }], 17), { status: 'no-code' });
    });

    test('treats very old class files as Java 1', async () => {
        assert.deepStrictEqual(await fitOf([cls('a/A.class', 45)], 8), { status: 'fits', builtFor: 1, target: 8 });
    });
});

suite('Java fit wording', () => {
    const all = [
        describeJavaFit({ status: 'fits', builtFor: 11, target: 17 }),
        describeJavaFit({ status: 'too-new', builtFor: 21, target: 17, tooNew: 3, total: 3 }, { version: '2.9.1', builtFor: 11 }),
        describeJavaFit({ status: 'too-new', builtFor: 21, target: 17, tooNew: 1, total: 40 }),
        describeJavaFit({ status: 'not-compared', builtFor: 11 }),
        describeJavaFit({ status: 'unknown', reason: 'Maven Central could not be reached.' })
    ];

    test('says the version fits', () => {
        assert.deepStrictEqual(all[0], ['Java compatibility. Built for Java 11, your project targets Java 17, so this fits.']);
    });

    test('says the version will not work and offers the newest one that fits', () => {
        assert.deepStrictEqual(all[1], [
            'Java compatibility. This version needs Java 21 but your project targets Java 17, so it will not work there.',
            'Java compatibility. Version 2.9.1 is the newest release found that fits, built for Java 11.'
        ]);
    });

    test('says when only parts are too new and when no older release fits', () => {
        assert.deepStrictEqual(all[2], [
            'Java compatibility. Parts of this version need Java 21 but your project targets Java 17, so it may fail there. 1 of 40 class files are too new.',
            'Java compatibility. No recent older release was found that fits.'
        ]);
    });

    test('says what could not be compared and why', () => {
        assert.deepStrictEqual(all[3], ['Java compatibility. Built for Java 11. Your project does not say which Java version it uses, so this was not compared.']);
        assert.deepStrictEqual(all[4], ['Java compatibility. Could not be checked. Maven Central could not be reached.']);
    });

    test('says nothing when there was no check or no code', () => {
        assert.deepStrictEqual(describeJavaFit(undefined), []);
        assert.deepStrictEqual(describeJavaFit({ status: 'no-code' }), []);
    });

    test('avoids em dashes, semicolons and brackets', () => {
        assert.ok(!/[;\u2014\u2013()]/.test(all.flat().join(' ')));
    });
});
