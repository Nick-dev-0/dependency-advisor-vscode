import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { ProviderError } from '../../../ai/chat-provider';
import { StructuredOutputError } from '../../../ai/structured-output';
import { createRecommendationQuickPickData, describeAdvisorError, describeConsidered, describePresence, describeRelease, formatResultForOutput, formatUsage } from '../../../commands/recommendation-display';
import { AdvisorError } from '../../../recommend/dependency-advisor';
import type { AdvisorResult, Recommendation } from '../../../recommend/dependency-advisor';

function recommendation(overrides: Partial<Recommendation> = {}): Recommendation {
    return {
        groupId: 'org.apache.commons',
        artifactId: 'commons-csv',
        version: '1.12.0',
        versionManaged: false,
        scope: 'compile',
        presence: 'not-found',
        reason: 'Small and well maintained.',
        confidence: 'high',
        snippet: '<dependency>\n    <groupId>org.apache.commons</groupId>\n</dependency>',
        ...overrides
    };
}

suite('Recommendation display', () => {
    test('describes each kind of presence', () => {
        assert.strictEqual(describePresence(recommendation({ presence: 'not-found' })), 'not in the project');
        assert.strictEqual(describePresence(recommendation({ presence: 'direct', presentVersion: '1.0' })), 'already a direct dependency at 1.0');
        assert.strictEqual(describePresence(recommendation({ presence: 'direct' })), 'already a direct dependency');
        assert.strictEqual(describePresence(recommendation({ presence: 'transitive', transitiveVia: 'a:b' })), 'already included through a:b');
        assert.strictEqual(describePresence(recommendation({ presence: 'transitive' })), 'already a transitive dependency');
        assert.strictEqual(describePresence(recommendation({ presence: 'unknown' })), 'presence in the project is unknown');
    });

    test('describes the last release when it is known', () => {
        assert.strictEqual(describeRelease(recommendation({ lastReleased: '2024-08-02', monthsSinceRelease: 5, versionCount: 25 })), 'Last release 2024-08-02 (5 months ago), 25 releases');
        assert.strictEqual(describeRelease(recommendation({ lastReleased: '2024-08-02' })), 'Last release 2024-08-02');
        assert.strictEqual(describeRelease(recommendation()), undefined);
    });

    test('builds the pick list entry', () => {
        assert.deepStrictEqual(createRecommendationQuickPickData(recommendation()), {
            label: 'org.apache.commons:commons-csv',
            description: '1.12.0, not in the project',
            detail: 'Small and well maintained.'
        });
    });

    test('shows managed versions and downsides in the pick list entry', () => {
        const data = createRecommendationQuickPickData(recommendation({ versionManaged: true, tradeoffs: 'Larger jar.' }));

        assert.strictEqual(data.description, '1.12.0 (managed), not in the project');
        assert.strictEqual(data.detail, 'Small and well maintained. Downside. Larger jar.');
    });

    test('formats token use', () => {
        assert.strictEqual(formatUsage({ inputTokens: 400, outputTokens: 70 }), 'Token use: 400 input, 70 output');
        assert.strictEqual(formatUsage({ inputTokens: 400 }), 'Token use: 400 input, 0 output');
        assert.strictEqual(formatUsage({ outputTokens: 5 }), 'Token use: 0 input, 5 output');
        assert.strictEqual(formatUsage({}), undefined);
        assert.strictEqual(formatUsage(undefined), undefined);
    });

    test('writes recommendations to the output with their facts and snippet', () => {
        const result: AdvisorResult = {
            kind: 'recommendations',
            summary: 'Use commons-csv.',
            recommendations: [recommendation({ tradeoffs: 'No streaming.', lastReleased: '2024-08-02', monthsSinceRelease: 5, versionCount: 25 })],
            considered: [
                { groupId: 'org.apache.commons', artifactId: 'commons-csv', version: '1.12.0', recommended: true },
                { groupId: 'com.opencsv', artifactId: 'opencsv', version: '5.9', recommended: false },
                { groupId: 'net.sf.supercsv', artifactId: 'super-csv', version: '2.4.0', recommended: false }
            ],
            unverifiedSuggestions: ['org.made.up:csv', 'org.fake:parser'],
            warnings: ['The dependency tree was not available.'],
            usage: { inputTokens: 400, outputTokens: 70 }
        };

        assert.deepStrictEqual(formatResultForOutput('parse csv', result), [
            'Recommend Dependencies',
            'Request: parse csv',
            'Summary. Use commons-csv.',
            '',
            '1. org.apache.commons:commons-csv 1.12.0 (high confidence)',
            '   Why. Small and well maintained.',
            '   Downside. No streaming.',
            '   Project. not in the project',
            '   Version. latest stable release',
            '   Last release 2024-08-02 (5 months ago), 25 releases',
            '   <dependency>',
            '       <groupId>org.apache.commons</groupId>',
            '   </dependency>',
            '',
            'Considered 3 artifacts from Maven Central.',
            'Not recommended. com.opencsv:opencsv 5.9, net.sf.supercsv:super-csv 2.4.0',
            'Not found on Maven Central. org.made.up:csv, org.fake:parser',
            'Warning. The dependency tree was not available.',
            'Token use: 400 input, 70 output'
        ]);
    });

    test('says when the version is managed by the project', () => {
        const lines = formatResultForOutput('q', { kind: 'recommendations', summary: 's', recommendations: [recommendation({ versionManaged: true })], considered: [], unverifiedSuggestions: [], warnings: [] });

        assert.ok(lines.includes('   Version. managed by the project'));
    });

    test('writes clarifications and empty results to the output', () => {
        assert.deepStrictEqual(formatResultForOutput('files', { kind: 'clarification', message: 'What kind of files?' }), [
            'Recommend Dependencies',
            'Request: files',
            'The model needs more detail. What kind of files?'
        ]);
        assert.deepStrictEqual(formatResultForOutput('zzz', { kind: 'no-candidates', message: 'Nothing found.', unverifiedSuggestions: ['org.made.up:csv'], warnings: ['Search failed.'] }), [
            'Recommend Dependencies',
            'Request: zzz',
            'Nothing found.',
            'Not found on Maven Central. org.made.up:csv',
            'Warning. Search failed.'
        ]);
        assert.deepStrictEqual(formatResultForOutput('zzz', { kind: 'no-candidates', message: 'Nothing found.', unverifiedSuggestions: [], warnings: [] }), [
            'Recommend Dependencies',
            'Request: zzz',
            'Nothing found.'
        ]);
    });

    test('adds the project summary note after the request when one is given', () => {
        const lines = formatResultForOutput('files', { kind: 'clarification', message: 'What kind of files?' }, 'The model sees 3 of 3 direct dependencies, about 40 tokens per request.');

        assert.deepStrictEqual(lines, [
            'Recommend Dependencies',
            'Request: files',
            'Project summary. The model sees 3 of 3 direct dependencies, about 40 tokens per request.',
            'The model needs more detail. What kind of files?'
        ]);
    });

    test('says how many artifacts were considered', () => {
        const entry = { groupId: 'a', artifactId: 'b', version: '1', recommended: false };

        assert.strictEqual(describeConsidered([entry]), 'Considered 1 artifact from Maven Central.');
        assert.strictEqual(describeConsidered([entry, entry, entry]), 'Considered 3 artifacts from Maven Central.');
    });

    test('leaves the not recommended line out when everything considered was recommended', () => {
        const lines = formatResultForOutput('q', {
            kind: 'recommendations',
            summary: 's',
            recommendations: [recommendation()],
            considered: [{ groupId: 'a', artifactId: 'b', version: '1', recommended: true }],
            unverifiedSuggestions: [],
            warnings: []
        });

        assert.ok(lines.includes('Considered 1 artifact from Maven Central.'));
        assert.ok(!lines.some((line) => line.startsWith('Not recommended.') || line.startsWith('Not found on Maven Central.')));
    });

    test('describes errors in plain sentences', () => {
        assert.strictEqual(describeAdvisorError(new AdvisorError('Describe what you need.')), 'Describe what you need.');
        assert.ok(describeAdvisorError(new StructuredOutputError(2, ['bad'])).includes('did not give an answer that could be used'));
        assert.ok(describeAdvisorError(new ProviderError('authentication', 'Rejected.')).startsWith('Rejected. '));
        assert.strictEqual(describeAdvisorError(new Error('boom')), 'Something went wrong. boom');
        assert.strictEqual(describeAdvisorError('text'), 'Something went wrong.');
    });

    test('keeps colons out of the sentences shown to the user', () => {
        const texts = [
            describeAdvisorError(new StructuredOutputError(2, ['bad'])),
            describeAdvisorError(new Error('boom')),
            createRecommendationQuickPickData(recommendation({ tradeoffs: 'Heavy.' })).detail,
            describePresence(recommendation({ presence: 'transitive', transitiveVia: 'plain' }))
        ];

        for (const text of texts) {
            assert.ok(!text.includes(':'), text);
        }
    });
});
