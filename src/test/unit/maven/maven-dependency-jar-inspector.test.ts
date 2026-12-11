import * as assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { inspectMavenDependencyJars } from '../../../maven/maven-dependency-jar-inspector';
import type { MavenResolvedArtifact } from '../../../models/maven';

suite('Maven dependency JAR inspector', () => {
    test('returns an empty summary when no artifact paths are provided', async () => {
        const summary = await inspectMavenDependencyJars([]);

        assert.strictEqual(summary.totalJars, 0);
        assert.strictEqual(summary.inspectedJars, 0);
        assert.strictEqual(summary.failedJars, 0);
        assert.strictEqual(summary.totalClassFiles, 0);
        assert.strictEqual(summary.totalBaseClassFiles, 0);
        assert.strictEqual(summary.totalInvalidClassEntries, 0);
        assert.strictEqual(summary.multiReleaseJars, 0);
        assert.deepStrictEqual(summary.inspections, []);
        assert.ok(Number.isFinite(summary.durationMs));
        assert.ok(summary.durationMs >= 0);
    });

    test('ignores artifact paths that are not JAR files', async () => {
        const summary = await inspectMavenDependencyJars([
            'C:\\repository\\library.pom',
            'C:\\repository\\library.zip',
            'C:\\repository\\metadata.xml'
        ]);

        assert.strictEqual(summary.totalJars, 0);
        assert.strictEqual(summary.inspectedJars, 0);
        assert.strictEqual(summary.failedJars, 0);
    });

    test('removes duplicate JAR paths and records inspection failures', async () => {
        const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'dependency-advisor-jar-test-'));
        const jarPath = path.join(temporaryDirectory, 'invalid.jar');

        try {
            await writeFile(jarPath, 'This is not a valid JAR archive.');

            const summary = await inspectMavenDependencyJars([jarPath, jarPath]);

            assert.strictEqual(summary.totalJars, 1);
            assert.strictEqual(summary.inspectedJars, 0);
            assert.strictEqual(summary.failedJars, 1);
            assert.strictEqual(summary.inspections.length, 1);
            assert.strictEqual(summary.inspections[0].jarPath, jarPath);
            assert.strictEqual(typeof summary.inspections[0].error, 'string');
        } finally {
            await rm(temporaryDirectory, { recursive: true, force: true });
        }
    });

    test('continues inspecting other JARs when an individual archive fails', async () => {
        const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'dependency-advisor-jar-test-'));
        const firstJarPath = path.join(temporaryDirectory, 'first.jar');
        const secondJarPath = path.join(temporaryDirectory, 'second.jar');

        try {
            await writeFile(firstJarPath, 'Invalid first archive.');
            await writeFile(secondJarPath, 'Invalid second archive.');

            const summary = await inspectMavenDependencyJars([firstJarPath, secondJarPath]);

            assert.strictEqual(summary.totalJars, 2);
            assert.strictEqual(summary.inspectedJars, 0);
            assert.strictEqual(summary.failedJars, 2);
            assert.deepStrictEqual(summary.inspections.map((inspection) => inspection.jarPath), [firstJarPath, secondJarPath]);
            assert.ok(summary.inspections.every((inspection) => inspection.error !== undefined));
        } finally {
            await rm(temporaryDirectory, { recursive: true, force: true });
        }
    });

    test('reports progress when a JAR is successfully inspected', async () => {
        const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'dependency-advisor-jar-test-'));
        const jarPath = path.join(temporaryDirectory, 'empty.jar');

        try {
            const emptyZip = Buffer.alloc(22);

            emptyZip.writeUInt32LE(0x06054b50, 0);

            await writeFile(jarPath, emptyZip);

            const progressUpdates: Array<{
                completedJars: number;
                totalJars: number;
                failedJars: number;
            }> = [];

            const summary = await inspectMavenDependencyJars([jarPath], {
                onProgress: (progress) => {
                    progressUpdates.push(progress);
                }
            });

            assert.strictEqual(summary.totalJars, 1);
            assert.strictEqual(summary.inspectedJars, 1);
            assert.strictEqual(summary.failedJars, 0);

            assert.deepStrictEqual(progressUpdates, [
                {
                    completedJars: 1,
                    totalJars: 1,
                    failedJars: 0
                }
            ]);
        } finally {
            await rm(temporaryDirectory, { recursive: true, force: true });
        }
    });

    test('reports progress for every completed JAR, including failed inspections', async () => {
        const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'dependency-advisor-jar-test-'));
        const firstJarPath = path.join(temporaryDirectory, 'first.jar');
        const secondJarPath = path.join(temporaryDirectory, 'second.jar');

        try {
            await writeFile(firstJarPath, 'Invalid first archive.');
            await writeFile(secondJarPath, 'Invalid second archive.');

            const progressUpdates: Array<{
                completedJars: number;
                totalJars: number;
                failedJars: number;
            }> = [];

            const summary = await inspectMavenDependencyJars(
                [firstJarPath, secondJarPath],
                {
                    maxConcurrency: 2,
                    onProgress: (progress) => {
                        progressUpdates.push(progress);
                    }
                }
            );

            assert.strictEqual(summary.totalJars, 2);
            assert.strictEqual(summary.inspectedJars, 0);
            assert.strictEqual(summary.failedJars, 2);

            assert.deepStrictEqual(
                progressUpdates.map((progress) => progress.completedJars),
                [1, 2]
            );

            assert.ok(progressUpdates.every((progress) => progress.totalJars === 2));

            assert.deepStrictEqual(
                progressUpdates.map((progress) => progress.failedJars),
                [1, 2]
            );
        } finally {
            await rm(temporaryDirectory, { recursive: true, force: true });
        }
    });

    test('rejects an invalid maximum concurrency value', async () => {
        await assert.rejects(
            () => inspectMavenDependencyJars([], { maxConcurrency: 0 }),
            RangeError
        );
    });

    test('rejects an invalid target Java version', async () => {
        await assert.rejects(
            () => inspectMavenDependencyJars([], { targetJavaVersion: 0 }),
            RangeError
        );
    });

    test('attaches Maven coordinates to a JAR inspection using its resolved file path', async () => {
        const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'dependency-advisor-jar-test-'));
        const jarPath = path.join(temporaryDirectory, 'library-1.0.jar');

        try {
            await writeFile(jarPath, 'Invalid JAR fixture.');

            const artifact: MavenResolvedArtifact = {
                groupId: 'org.example',
                artifactId: 'library',
                type: 'jar',
                version: '1.0',
                scope: 'compile',
                filePath: jarPath
            };

            const summary = await inspectMavenDependencyJars([jarPath], { resolvedArtifacts: [artifact] });

            assert.strictEqual(summary.inspections[0].artifact, artifact);
            assert.strictEqual(summary.failedJars, 1);
        } finally {
            await rm(temporaryDirectory, { recursive: true, force: true });
        }
    });
});