import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { DEFAULT_MAX_SUMMARY_DEPENDENCIES } from '../../../ai/project-summary';
import type { ProjectSummary } from '../../../ai/project-summary';
import { describeSummarySize, estimateTokens, MAX_SUMMARY_DEPENDENCIES_SETTING, resolveSummaryLimit } from '../../../recommend/summary-limit';

function summary(shown: number, omitted = 0): ProjectSummary {
    return {
        buildTool: 'maven',
        project: 'org.example:demo',
        importedBoms: [],
        javaConfiguration: 'unknown',
        managedDependencyCount: 0,
        dependencies: Array.from({ length: shown }, (_value, index) => ({ coordinate: `g:a${index}`, scope: 'compile', versionManaged: false })),
        omittedDependencyCount: omitted
    };
}

suite('Summary limit setting', () => {
    test('uses the default when the setting is missing or not a number', () => {
        assert.strictEqual(resolveSummaryLimit(undefined), DEFAULT_MAX_SUMMARY_DEPENDENCIES);
        assert.strictEqual(resolveSummaryLimit(null), DEFAULT_MAX_SUMMARY_DEPENDENCIES);
        assert.strictEqual(resolveSummaryLimit('20'), DEFAULT_MAX_SUMMARY_DEPENDENCIES);
        assert.strictEqual(resolveSummaryLimit(Number.NaN), DEFAULT_MAX_SUMMARY_DEPENDENCIES);
        assert.strictEqual(resolveSummaryLimit(Number.POSITIVE_INFINITY), DEFAULT_MAX_SUMMARY_DEPENDENCIES);
    });

    test('keeps a valid number', () => {
        assert.strictEqual(resolveSummaryLimit(25), 25);
        assert.strictEqual(resolveSummaryLimit(0), 0);
        assert.strictEqual(resolveSummaryLimit(MAX_SUMMARY_DEPENDENCIES_SETTING), MAX_SUMMARY_DEPENDENCIES_SETTING);
    });

    test('rounds a fraction down', () => {
        assert.strictEqual(resolveSummaryLimit(12.9), 12);
    });

    test('keeps the number inside the allowed range', () => {
        assert.strictEqual(resolveSummaryLimit(-5), 0);
        assert.strictEqual(resolveSummaryLimit(MAX_SUMMARY_DEPENDENCIES_SETTING + 1), MAX_SUMMARY_DEPENDENCIES_SETTING);
        assert.strictEqual(resolveSummaryLimit(1_000_000), MAX_SUMMARY_DEPENDENCIES_SETTING);
    });
});

suite('Token estimate', () => {
    test('counts about one token for every four characters, rounded to ten', () => {
        assert.strictEqual(estimateTokens('x'.repeat(400)), 100);
        assert.strictEqual(estimateTokens('x'.repeat(1000)), 250);
        assert.strictEqual(estimateTokens('x'.repeat(1010)), 250);
        assert.strictEqual(estimateTokens('x'.repeat(1030)), 260);
    });

    test('never reports less than ten', () => {
        assert.strictEqual(estimateTokens(''), 10);
        assert.strictEqual(estimateTokens('abc'), 10);
    });
});

suite('Summary size note', () => {
    test('says how many dependencies the model sees and what that costs', () => {
        assert.strictEqual(describeSummarySize(summary(23), 'x'.repeat(2000)), 'The model sees 23 of 23 direct dependencies, about 500 tokens per request.');
    });

    test('says when dependencies are left out and where to change it', () => {
        const note = describeSummarySize(summary(20, 15), 'x'.repeat(400));

        assert.strictEqual(note, 'The model sees 20 of 35 direct dependencies, about 100 tokens per request. Run the Open AI Settings command to include more.');
    });

    test('keeps punctuation that reads as machine written out of the note', () => {
        const note = describeSummarySize(summary(20, 15), 'x'.repeat(400));

        assert.ok(!/[:;()]|\w-\w| - /.test(note));
    });
});
