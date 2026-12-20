import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { describeGradleInspection } from '../../../gradle/gradle-inspection-text';
import { createProjectContextFromGradle } from '../../../gradle/gradle-project-context';
import { parseGradleReport } from '../../../gradle/gradle-report';
import { SAMPLE_GRADLE_REPORT } from './gradle-report-fixture';

suite('Gradle inspection text', () => {
    test('writes what was read from the project', () => {
        const report = parseGradleReport(SAMPLE_GRADLE_REPORT);
        const lines = describeGradleInspection(report, createProjectContextFromGradle(report, { dsl: 'kotlin', versionCatalog: false }));

        assert.deepStrictEqual(lines, [
            'Gradle version: 8.14.3',
            'Project: org.lab:lab-app',
            'Java target: 11 (compatibility-configured)',
            'Declared dependencies: 5',
            'Resolved dependency tree: 4 direct dependency(ies) on the compile and runtime classpaths'
        ]);
    });

    test('adds the notes about what could not be read', () => {
        const report = parseGradleReport(SAMPLE_GRADLE_REPORT);

        report.subprojectCount = 2;
        report.java = {};

        const lines = describeGradleInspection(report, createProjectContextFromGradle(report, { dsl: 'groovy', versionCatalog: false }));

        assert.ok(lines.includes('Java target: unknown'));
        assert.ok(lines.some((line) => line.startsWith('Note: This Gradle build has 2 subproject(s)')));
    });
});
