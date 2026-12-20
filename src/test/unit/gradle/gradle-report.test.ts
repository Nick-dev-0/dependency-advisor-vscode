import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { GradleReportError, parseGradleReport } from '../../../gradle/gradle-report';
import { SAMPLE_GRADLE_REPORT } from './gradle-report-fixture';

function mutated(change: (report: Record<string, unknown>) => void): string {
    const report = JSON.parse(SAMPLE_GRADLE_REPORT) as Record<string, unknown>;

    change(report);

    return JSON.stringify(report);
}

suite('Gradle report', () => {
    test('reads the output of the init script', () => {
        const report = parseGradleReport(SAMPLE_GRADLE_REPORT);

        assert.strictEqual(report.gradleVersion, '8.14.3');
        assert.strictEqual(report.project.name, 'lab-app');
        assert.strictEqual(report.javaProject, true);
        assert.strictEqual(report.declared.length, 6);
        assert.strictEqual(report.graphs.runtimeClasspath.available, true);
        assert.deepStrictEqual(report.java, { sourceCompatibility: '11', targetCompatibility: '11' });
    });

    test('rejects text that is not JSON', () => {
        assert.throws(() => parseGradleReport('BUILD SUCCESSFUL'), GradleReportError);
    });

    test('rejects a report with another schema version', () => {
        assert.throws(() => parseGradleReport(mutated((report) => { report.schema = 2; })), /unexpected format/);
    });

    test('rejects a dependency without a version', () => {
        const text = mutated((report) => {
            const graphs = report.graphs as { runtimeClasspath: { children: Array<Record<string, unknown>> } };

            delete graphs.runtimeClasspath.children[0].version;
        });

        assert.throws(() => parseGradleReport(text), GradleReportError);
    });

    test('rejects very long text values', () => {
        assert.throws(() => parseGradleReport(mutated((report) => { (report.project as Record<string, unknown>).name = 'x'.repeat(5000); })), GradleReportError);
    });

    test('rejects a tree that is nested too deeply', () => {
        let node: Record<string, unknown> = { group: 'g', name: 'leaf', version: '1' };

        for (let depth = 0; depth < 100; depth++) {
            node = { group: 'g', name: `n${depth}`, version: '1', children: [node] };
        }

        assert.throws(() => parseGradleReport(mutated((report) => { (report.graphs as Record<string, unknown>).runtimeClasspath = { available: true, children: [node] }; })), /larger than expected/);
    });

    test('treats a graph that is missing as not available', () => {
        const report = parseGradleReport(mutated((value) => { delete (value.graphs as Record<string, unknown>).testRuntimeClasspath; }));

        assert.deepStrictEqual(report.graphs.testRuntimeClasspath, { available: false });
    });

    test('keeps the error message of a graph that failed', () => {
        const report = parseGradleReport(mutated((value) => { (value.graphs as Record<string, unknown>).runtimeClasspath = { available: true, error: 'Cannot find a Java installation' }; }));

        assert.strictEqual(report.graphs.runtimeClasspath.error, 'Cannot find a Java installation');
    });
});
