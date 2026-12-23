import * as assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { suite, suiteSetup, suiteTeardown, test } from 'mocha';
import { describeGradleJarCompatibility } from '../../../gradle/gradle-jar-compatibility';
import type { GradleArtifact } from '../../../gradle/gradle-report';
import { createClassFile, createStoredZip } from '../maven/test-jars';

suite('Gradle JAR compatibility', () => {
    let root: string;
    let artifacts: GradleArtifact[];

    suiteSetup(async () => {
        root = await mkdtemp(path.join(tmpdir(), 'gradle-jars-'));

        // Class file version 55 is Java 11 and 61 is Java 17.
        artifacts = await Promise.all([['old', 55], ['new', 61]].map(async ([name, major]) => {
            const file = path.join(root, `${name}-1.0.jar`);

            await writeFile(file, createStoredZip([{ name: 'a/A.class', data: createClassFile(major as number) }]));

            return { group: 'org.demo', name: name as string, version: '1.0', file };
        }));
    });

    suiteTeardown(async () => {
        await rm(root, { recursive: true, force: true });
    });

    test('names the JARs built for a newer Java than the project', async () => {
        const lines = await describeGradleJarCompatibility(artifacts, 11);

        assert.ok(lines.includes('Dependency JARs checked: 2'));
        assert.ok(lines.includes('JARs with bytecode above target: 1'));
        assert.ok(lines.includes('org.demo:new:1.0: 1 class file(s) above target.'));
        assert.ok(!lines.some((line) => line.includes('org.demo:old')));
    });

    test('reuses the cache the second time', async () => {
        const cacheDirectory = path.join(root, 'cache');

        await describeGradleJarCompatibility(artifacts, 17, { cacheDirectory });
        const lines = await describeGradleJarCompatibility(artifacts, 17, { cacheDirectory });

        assert.ok(lines.includes('JAR inspection cache: 2 reused, 0 inspected.'));
        assert.ok(lines.includes('JARs with bytecode above target: 0'));
    });

    test('says when the target may only be the JDK of Gradle', async () => {
        const lines = await describeGradleJarCompatibility(artifacts, 17, { targetMayBeGradleJdk: true });

        assert.ok(lines.includes('Comparison target: Java 17, which may only be the JDK that runs Gradle'));
    });

    test('marks a JAR that only the tests use and lists it last', async () => {
        const [old, newer] = artifacts;
        const lines = await describeGradleJarCompatibility([{ ...newer, testOnly: true }, { ...old, name: 'main' }], 8);
        const listed = lines.filter((line) => line.includes('class file(s)'));

        assert.deepStrictEqual(listed, [
            'org.demo:main:1.0: 1 class file(s) above target.',
            'org.demo:new:1.0: 1 class file(s) above target, used by tests only.'
        ]);
    });

    test('says why nothing was compared', async () => {
        assert.match((await describeGradleJarCompatibility(artifacts, undefined))[0], /Java target is unknown/);
        assert.match((await describeGradleJarCompatibility([], 11))[0], /no dependency JARs/);
    });

    test('counts a JAR that cannot be read and goes on', async () => {
        const missing = { group: 'org.demo', name: 'gone', version: '1.0', file: path.join(root, 'gone.jar') };
        const lines = await describeGradleJarCompatibility([...artifacts, missing], 17);

        assert.ok(lines.includes('Dependency JARs checked: 2, 1 could not be read'));
    });
});
