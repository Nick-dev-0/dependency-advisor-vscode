import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { ProviderError } from '../../../ai/chat-provider';
import { StructuredOutputError } from '../../../ai/structured-output';
import { createRecommendationQuickPickData, describeAdvisorError, describeConsidered, describeSearch, describeTimings, formatRunStartedForOutput, describePresence, describeRelease, describeSlowRequests, formatResultForOutput, formatUsage } from '../../../commands/recommendation-display';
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

    test('describes how the version fits the Java version of the project', () => {
        const lines = formatResultForOutput('q', { kind: 'recommendations', summary: 's', recommendations: [recommendation({ javaFit: { status: 'too-new', builtFor: 21, target: 17, tooNew: 2, total: 2 }, fittingVersion: { version: '1.9', builtFor: 8 } })], considered: [], unverifiedSuggestions: [], warnings: [] });

        assert.ok(lines.includes('   Java compatibility'));
        assert.ok(lines.includes('      This version needs Java 21 but your project targets Java 17, so it will not work there.'));
        assert.ok(lines.includes('      Version 1.9 is the newest release found that fits, built for Java 8.'));
        assert.ok(!formatResultForOutput('q', { kind: 'recommendations', summary: 's', recommendations: [recommendation()], considered: [], unverifiedSuggestions: [], warnings: [] }).some((line) => line.includes('Java compatibility')));
    });

    test('describes the package health in the output', () => {
        const lines = formatResultForOutput('q', { kind: 'recommendations', summary: 's', recommendations: [recommendation({ health: { status: 'found', health: { licenses: ['MIT'], deprecated: false, repository: 'github.com/o/n' } } })], considered: [], unverifiedSuggestions: [], warnings: [] });

        assert.ok(lines.includes('   Package info'));
        assert.ok(lines.includes('      License MIT'));
    });

    test('describes the last release when it is known', () => {
        assert.strictEqual(describeRelease(recommendation({ lastReleased: '2024-08-02', monthsSinceRelease: 5, versionCount: 25 })), 'Last release 2024-08-02 (5 months ago), 25 releases');
        assert.strictEqual(describeRelease(recommendation({ lastReleased: '2024-08-02' })), 'Last release 2024-08-02');
        assert.strictEqual(describeRelease(recommendation({ lastReleased: '2026-11-10', monthsSinceRelease: 1 })), 'Last release 2026-11-10 (1 month ago)');
        assert.strictEqual(describeRelease(recommendation()), undefined);
    });

    test('names the newest release when it differs from the version shown', () => {
        assert.strictEqual(
            describeRelease(recommendation({ newestVersion: '1.4.0', lastReleased: '2026-12-09', monthsSinceRelease: 0, versionCount: 99 })),
            'Newest release 1.4.0 on 2026-12-09 (less than a month ago), 99 releases'
        );
        assert.strictEqual(describeRelease(recommendation({ newestVersion: '1.4.0' })), 'Newest release 1.4.0');
    });

    test('describes slow requests', () => {
        assert.deepStrictEqual(describeSlowRequests([
            { label: 'Search for "embedded database"', ms: 31200, attempts: 2, failed: false },
            { label: 'Metadata of g:a', ms: 4100, attempts: 1, failed: false },
            { label: 'Lookup of g:b', ms: 62000, failed: true }
        ]), [
            'Slow request. Search for "embedded database" took 31.2 s and a second attempt was needed.',
            'Slow request. Metadata of g:a took 4.1 s.',
            'Slow request. Lookup of g:b took 62.0 s and failed.'
        ]);
        assert.deepStrictEqual(describeSlowRequests(undefined), []);
    });

    test('writes slow requests to the output before the time taken', () => {
        const slowRequests = [{ label: 'Metadata of g:a', ms: 4100, attempts: 2, failed: false }];
        const found: AdvisorResult = {
            kind: 'recommendations', summary: 'Use it.', recommendations: [recommendation()], considered: [], unverifiedSuggestions: [],
            warnings: ['A warning.'], slowRequests, timings: { planMs: 1000, totalMs: 5000 }
        };
        const empty: AdvisorResult = {
            kind: 'no-candidates', message: 'Nothing.', unverifiedSuggestions: [], warnings: [], slowRequests, timings: { planMs: 1000, totalMs: 5000 }
        };

        for (const result of [found, empty]) {
            const lines = formatResultForOutput('q', result);
            const slow = lines.indexOf('Slow request. Metadata of g:a took 4.1 s and a second attempt was needed.');

            assert.ok(slow > 0);
            assert.ok(lines[slow + 1].startsWith('Time taken.'));
        }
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

    test('does not call a version that the build already uses the latest one', () => {
        const versionLine = (versionOrigin: 'other-modules' | 'catalog'): string | undefined =>
            formatResultForOutput('q', { kind: 'recommendations', summary: 's', recommendations: [recommendation({ versionOrigin })], considered: [], unverifiedSuggestions: [], warnings: [] })
                .find((line) => line.startsWith('   Version.'));

        assert.strictEqual(versionLine('other-modules'), '   Version. same as your other modules');
        assert.strictEqual(versionLine('catalog'), '   Version. from your version catalog');
    });

    test('writes what the project already has to the output', () => {
        assert.deepStrictEqual(formatResultForOutput('testing', { kind: 'covered', note: 'JUnit runs tests.', artifacts: [{ groupId: 'org.junit.jupiter', artifactId: 'junit-jupiter', presence: 'transitive', transitiveVia: 'org.web:starter' }] }).slice(2), [
            'You can already do this with what your project has.',
            'JUnit runs tests.',
            '   org.junit.jupiter:junit-jupiter, already included through org.web:starter'
        ]);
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

suite('Search and timing lines', () => {
    test('describes the search terms and the artifacts the model suggested', () => {
        assert.deepStrictEqual(describeSearch({ terms: ['sqlite', 'h2 database'], suggested: ['org.xerial:sqlite-jdbc', 'com.h2database:h2'] }), [
            'Search terms. sqlite, h2 database',
            'Suggested by the model. org.xerial:sqlite-jdbc, com.h2database:h2'
        ]);
    });

    test('leaves out the half that is empty and says nothing when there is nothing', () => {
        assert.deepStrictEqual(describeSearch({ terms: ['sqlite'], suggested: [] }), ['Search terms. sqlite']);
        assert.deepStrictEqual(describeSearch({ terms: [], suggested: ['a:b'] }), ['Suggested by the model. a:b']);
        assert.deepStrictEqual(describeSearch({ terms: [], suggested: [] }), []);
        assert.deepStrictEqual(describeSearch(undefined), []);
    });

    test('describes how long each step took in seconds', () => {
        assert.strictEqual(describeTimings({ planMs: 2140, searchMs: 3449, rankMs: 4051, totalMs: 9640 }), 'Time taken. 9.6 s in total, 2.1 s planning, 3.4 s on Maven Central, 4.1 s ranking');
        assert.strictEqual(describeTimings({ planMs: 0, totalMs: 0 }), 'Time taken. 0.0 s in total, 0.0 s planning');
        assert.strictEqual(describeTimings(undefined), undefined);
    });

    test('writes the search and the time to the output, in a fixed order', () => {
        const lines = formatResultForOutput('q', {
            kind: 'recommendations',
            summary: 's',
            recommendations: [recommendation()],
            considered: [{ groupId: 'a', artifactId: 'b', version: '1', recommended: true }],
            unverifiedSuggestions: ['x:y'],
            searched: { terms: ['t1'], suggested: ['a:b'] },
            warnings: ['w'],
            timings: { planMs: 1000, searchMs: 2000, rankMs: 3000, totalMs: 6000 },
            usage: { inputTokens: 5, outputTokens: 6 }
        });
        const tail = lines.slice(lines.indexOf('Considered 1 artifact from Maven Central.'));

        assert.deepStrictEqual(tail, [
            'Considered 1 artifact from Maven Central.',
            'Not found on Maven Central. x:y',
            'Search terms. t1',
            'Suggested by the model. a:b',
            'Warning. w',
            'Time taken. 6.0 s in total, 1.0 s planning, 2.0 s on Maven Central, 3.0 s ranking',
            'Token use: 5 input, 6 output'
        ]);
    });

    test('writes the search for an empty result and the time for a clarification', () => {
        const empty = formatResultForOutput('q', { kind: 'no-candidates', message: 'None.', unverifiedSuggestions: [], searched: { terms: ['t'], suggested: [] }, warnings: [], timings: { planMs: 1, searchMs: 2, totalMs: 3 } });
        const clarification = formatResultForOutput('q', { kind: 'clarification', message: 'More?', timings: { planMs: 1000, totalMs: 1000 } });

        assert.deepStrictEqual(empty.slice(2), ['None.', 'Search terms. t', 'Time taken. 0.0 s in total, 0.0 s planning, 0.0 s on Maven Central']);
        assert.deepStrictEqual(clarification.slice(2), ['The model needs more detail. More?', 'Time taken. 1.0 s in total, 1.0 s planning']);
    });

    test('tells the Output channel that a request can take a minute', () => {
        const lines = formatRunStartedForOutput('parse CSV files');

        assert.deepStrictEqual(lines, ['', 'Recommend Dependencies is working on "parse CSV files". This can take up to a minute, and the results will appear here when it finishes.']);
        assert.ok(!/[:;]| - /.test(lines[1]));
    });
});
});
