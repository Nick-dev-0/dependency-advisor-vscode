import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { describeGradleInspection } from '../../../gradle/gradle-inspection-text';
import { createProjectContextFromGradle } from '../../../gradle/gradle-project-context';
import { parseGradleReport } from '../../../gradle/gradle-report';
import type { GradleReport } from '../../../gradle/gradle-report';
import { MULTI_MODULE_GRADLE_REPORT, SAMPLE_GRADLE_REPORT } from './gradle-report-fixture';

suite('Gradle inspection text', () => {
    test('writes what was read from the project', () => {
        const report = parseGradleReport(SAMPLE_GRADLE_REPORT).modules[0];
        const lines = describeGradleInspection(report, createProjectContextFromGradle(report, { dsl: 'kotlin', versionCatalog: false }));

        assert.deepStrictEqual(lines, [
            'Gradle version: 8.14.3',
            'Project: org.lab:lab-app',
            'Java target: 11 (compatibility-configured)',
            'Declared dependencies: 5',
            'Resolved dependency tree: 4 direct dependency(ies) on the compile and runtime classpaths, 1 more for tests'
        ]);
    });

    test('adds the notes about what could not be read', () => {
        const report = parseGradleReport(SAMPLE_GRADLE_REPORT).modules[0];

        report.java = {};
        report.javaProject = false;

        const lines = describeGradleInspection(report, createProjectContextFromGradle(report, { dsl: 'groovy', versionCatalog: false }));

        assert.ok(lines.includes('Java target: unknown'));
        assert.ok(lines.some((line) => line.startsWith('Note: The root Gradle project does not use the Java plugin')));
    });

    test('names the module when the build has more than one project', () => {
        const report = parseGradleReport(MULTI_MODULE_GRADLE_REPORT).modules.find((module) => module.path === ':core') as GradleReport;
        const lines = describeGradleInspection(report, createProjectContextFromGradle(report, { dsl: 'groovy', versionCatalog: false }));

        assert.strictEqual(lines[0], 'Module: :core');
        assert.ok(lines.includes('Project: multi:core'));
    });
});
