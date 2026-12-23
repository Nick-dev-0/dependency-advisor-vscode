import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { GradleReportError, parseGradleReport } from '../../../gradle/gradle-report';
import type { GradleReport } from '../../../gradle/gradle-report';
import { MULTI_MODULE_GRADLE_REPORT, SAMPLE_GRADLE_REPORT } from './gradle-report-fixture';

// Changes the first project of the sample report, which is the only one.
function mutated(change: (module: Record<string, unknown>) => void): string {
    const report = JSON.parse(SAMPLE_GRADLE_REPORT) as { modules: Array<Record<string, unknown>> };

    change(report.modules[0]);

    return JSON.stringify(report);
}

function moduleOf(content: string): GradleReport {
    return parseGradleReport(content).modules[0];
}

function mutatedBuild(change: (report: Record<string, unknown>) => void): string {
    const report = JSON.parse(SAMPLE_GRADLE_REPORT) as Record<string, unknown>;

    change(report);

    return JSON.stringify(report);
}

suite('Gradle report', () => {
    test('reads the output of the init script', () => {
        const report = moduleOf(SAMPLE_GRADLE_REPORT);

        assert.strictEqual(report.gradleVersion, '8.14.3');
        assert.strictEqual(report.project.name, 'lab-app');
        assert.strictEqual(report.javaProject, true);
        assert.strictEqual(report.declared.length, 6);
        assert.strictEqual(report.graphs.runtimeClasspath.available, true);
        assert.deepStrictEqual(report.java, { gradleJdk: 21, sourceCompatibility: '11', targetCompatibility: '11' });
    });

    test('rejects text that is not JSON', () => {
        assert.throws(() => parseGradleReport('BUILD SUCCESSFUL'), GradleReportError);
    });

    test('rejects a report with another schema version', () => {
        assert.throws(() => parseGradleReport(mutatedBuild((report) => { report.schema = 1; })), /unexpected format/);
    });

    test('rejects a dependency without a version', () => {
        const text = mutated((report) => {
            const graphs = report.graphs as { runtimeClasspath: { children: Array<Record<string, unknown>> } };

            delete graphs.runtimeClasspath.children[0].version;
        });

        assert.throws(() => parseGradleReport(text), GradleReportError);
    });

    test('rejects very long text values', () => {
        assert.throws(() => moduleOf(mutated((report) => { (report.project as Record<string, unknown>).name = 'x'.repeat(5000); })), GradleReportError);
    });

    test('rejects a tree that is nested too deeply', () => {
        let node: Record<string, unknown> = { group: 'g', name: 'leaf', version: '1' };

        for (let depth = 0; depth < 100; depth++) {
            node = { group: 'g', name: `n${depth}`, version: '1', children: [node] };
        }

        assert.throws(() => moduleOf(mutated((report) => { (report.graphs as Record<string, unknown>).runtimeClasspath = { available: true, children: [node] }; })), /larger than expected/);
    });

    test('treats a graph that is missing as not available', () => {
        const report = moduleOf(mutated((value) => { delete (value.graphs as Record<string, unknown>).testRuntimeClasspath; }));

        assert.deepStrictEqual(report.graphs.testRuntimeClasspath, { available: false });
    });

    test('keeps the error message of a graph that failed', () => {
        const report = moduleOf(mutated((value) => { (value.graphs as Record<string, unknown>).runtimeClasspath = { available: true, error: 'Cannot find a Java installation' }; }));

        assert.strictEqual(report.graphs.runtimeClasspath.error, 'Cannot find a Java installation');
    });

    test('shortens a long error message instead of rejecting the report', () => {
        const report = moduleOf(mutated((value) => { (value.graphs as Record<string, unknown>).runtimeClasspath = { available: true, error: 'x'.repeat(900) }; }));
        const error = report.graphs.runtimeClasspath.error as string;

        assert.strictEqual(error.length, 300);
        assert.ok(error.endsWith('…'));
        assert.strictEqual(report.graphs.compileClasspath.available, true);
    });

    test('gives each graph its own budget of entries', () => {
        const wide = (count: number): Array<Record<string, unknown>> => Array.from({ length: count }, (_, index) => ({ group: 'g', name: `n${index}`, version: '1' }));
        const report = moduleOf(mutated((value) => {
            const graphs = value.graphs as Record<string, unknown>;

            graphs.compileClasspath = { available: true, children: wide(12_000) };
            graphs.runtimeClasspath = { available: true, children: wide(12_000) };
        }));

        assert.strictEqual(report.graphs.compileClasspath.children?.length, 12_000);
        assert.strictEqual(report.graphs.runtimeClasspath.children?.length, 12_000);
    });

    test('still rejects a single graph that is too large', () => {
        const children = Array.from({ length: 20_001 }, (_, index) => ({ group: 'g', name: `n${index}`, version: '1' }));

        assert.throws(() => moduleOf(mutated((value) => { (value.graphs as Record<string, unknown>).compileClasspath = { available: true, children }; })), /larger than expected/);
    });

    test('keeps the Java version of Gradle when it is given', () => {
        assert.strictEqual(moduleOf(SAMPLE_GRADLE_REPORT).java.gradleJdk, 21);
        assert.throws(() => moduleOf(mutated((value) => { (value.java as Record<string, unknown>).gradleJdk = 'x'; })), GradleReportError);
    });

    test('reads every project of a build with modules', () => {
        const report = parseGradleReport(MULTI_MODULE_GRADLE_REPORT);

        assert.deepStrictEqual(report.modules.map((module) => module.path), [':', ':app', ':core', ':util']);
        assert.deepStrictEqual(report.modules.map((module) => module.javaProject), [false, true, true, true]);
        assert.strictEqual(report.modules[0].buildFile, undefined);
        assert.ok(report.modules[1].buildFile?.endsWith('build.gradle'));
        assert.strictEqual(report.rootDirectory, '/work/multi');
        assert.deepStrictEqual(report.failed, []);
    });

    test('keeps the projects that were read when another one failed', () => {
        const report = parseGradleReport(mutatedBuild((value) => {
            (value.modules as unknown[]).push({ path: ':broken', directory: '/work/lab-app/broken', error: 'x'.repeat(900) });
        }));

        assert.strictEqual(report.modules.length, 1);
        assert.strictEqual(report.failed[0].path, ':broken');
        assert.strictEqual(report.failed[0].message.length, 300);
    });

    test('rejects a project without a folder and one with a path that is too long', () => {
        assert.throws(() => moduleOf(mutated((module) => { delete module.directory; })), GradleReportError);
        assert.throws(() => moduleOf(mutated((module) => { module.buildFile = `/${'x'.repeat(2000)}`; })), GradleReportError);
    });

    test('rejects a report with too many projects', () => {
        const text = mutatedBuild((value) => {
            const first = (value.modules as Array<Record<string, unknown>>)[0];

            value.modules = Array.from({ length: 201 }, (_, index) => ({ ...first, path: `:m${index}` }));
        });

        assert.throws(() => parseGradleReport(text), /unexpected format/);
    });

    test('drops catalog entries with an alias that could not be written in a build file', () => {
        const report = parseGradleReport(mutatedBuild((value) => {
            value.catalog = [{ alias: 'junit.jupiter', group: 'g', name: 'a', version: '1' }, { alias: 'x); evil(', group: 'g', name: 'b' }];
        }));

        assert.deepStrictEqual(report.catalog, [{ alias: 'junit.jupiter', group: 'g', name: 'a', version: '1' }]);
    });

    test('keeps only JAR files with a full path', () => {
        const entry = { group: 'g', name: 'a', version: '1' };
        const module = moduleOf(mutated((value) => {
            value.artifacts = [{ ...entry, file: '/cache/a-1.jar' }, { ...entry, file: 'relative/a.jar' }, { ...entry, file: '/cache/a-1.pom' }];
        }));

        assert.deepStrictEqual(module.artifacts.map((artifact) => artifact.file), ['/cache/a-1.jar']);
    });
});
