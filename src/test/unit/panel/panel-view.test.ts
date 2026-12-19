import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import type { AdvisorResult, Recommendation } from '../../../recommend/dependency-advisor';
import { createAiStatusView, createResultView } from '../../../panel/panel-view';

function recommendation(overrides: Partial<Recommendation> = {}): Recommendation {
    return {
        groupId: 'org.apache.commons',
        artifactId: 'commons-csv',
        version: '1.12.0',
        versionManaged: false,
        scope: 'compile',
        presence: 'not-found',
        lastReleased: '2024-08-02',
        monthsSinceRelease: 5,
        versionCount: 25,
        reason: 'Small and focused.',
        confidence: 'high',
        snippet: '<dependency>\n</dependency>',
        ...overrides
    };
}

suite('AI status view', () => {
    test('asks for a first setup when nothing is configured', () => {
        const view = createAiStatusView({ settings: {}, hasStoredKey: false });

        assert.strictEqual(view.ready, false);
        assert.strictEqual(view.headline, 'The AI provider is not set up yet.');
        assert.strictEqual(view.setUpLabel, 'Set up');
        assert.strictEqual(view.canTest, false);
        assert.strictEqual(view.canRemoveKey, false);
    });

    test('lists the problems when the settings are wrong', () => {
        const view = createAiStatusView({ settings: { provider: 'openai-compatible', model: 'llama3', baseUrl: 'not a url' }, hasStoredKey: false });

        assert.strictEqual(view.ready, false);
        assert.strictEqual(view.headline, 'The AI settings need attention.');
        assert.strictEqual(view.setUpLabel, 'Fix the setup');
        assert.ok(view.details.length > 0);
    });

    test('is ready when OpenAI has a model and a stored key', () => {
        const view = createAiStatusView({ settings: { provider: 'openai', model: 'gpt-x' }, hasStoredKey: true });

        assert.deepStrictEqual(view, {
            ready: true,
            headline: 'OpenAI, model gpt-x',
            details: ['An API key is stored on this computer.', 'Requests go straight to api.openai.com.'],
            setUpLabel: 'Change provider',
            canTest: true,
            canRemoveKey: true
        });
    });

    test('is not ready when OpenAI has no key and offers to add one', () => {
        const view = createAiStatusView({ settings: { provider: 'openai', model: 'gpt-x' }, hasStoredKey: false });

        assert.strictEqual(view.ready, false);
        assert.strictEqual(view.headline, 'OpenAI, model gpt-x');
        assert.deepStrictEqual(view.details, ['No API key is stored yet.', 'Requests go straight to api.openai.com.']);
        assert.strictEqual(view.setUpLabel, 'Add the API key');
        assert.strictEqual(view.canTest, false);
        assert.strictEqual(view.canRemoveKey, false);
    });

    test('is ready for a local server without a key and says it stays on this computer', () => {
        const view = createAiStatusView({ settings: { provider: 'openai-compatible', model: 'llama3', baseUrl: 'http://localhost:11434/v1' }, hasStoredKey: false });

        assert.strictEqual(view.ready, true);
        assert.ok(view.details.includes('This server does not need an API key.'));
        assert.ok(view.details.some((line) => line.includes('which is on your own computer')));
        assert.strictEqual(view.canTest, true);
    });

    test('mentions a stored key for a server that does not require one', () => {
        const view = createAiStatusView({ settings: { provider: 'openai-compatible', model: 'm', baseUrl: 'https://openrouter.ai/api/v1' }, hasStoredKey: true });

        assert.ok(view.details.includes('An API key is stored on this computer.'));
        assert.strictEqual(view.canRemoveKey, true);
    });

    test('lets a stored key be removed even when the settings are broken', () => {
        assert.strictEqual(createAiStatusView({ settings: { provider: 'nope', model: 'x' }, hasStoredKey: true }).canRemoveKey, true);
    });

    test('keeps colons and dashes out of the sentences', () => {
        const views = [
            createAiStatusView({ settings: {}, hasStoredKey: false }),
            createAiStatusView({ settings: { provider: 'openai', model: 'gpt-x' }, hasStoredKey: false }),
            createAiStatusView({ settings: { provider: 'openai-compatible', model: 'm', baseUrl: 'http://localhost/v1' }, hasStoredKey: false })
        ];
        const sentences = views.flatMap((view) => [view.setUpLabel, ...view.details]).concat(views[0].headline);

        assert.ok(sentences.every((sentence) => !/[:;]| - /.test(sentence)), sentences.join('|'));
    });
});

suite('Result view', () => {
    const considered = [
        { groupId: 'org.apache.commons', artifactId: 'commons-csv', version: '1.12.0', recommended: true },
        { groupId: 'com.opencsv', artifactId: 'opencsv', version: '5.9', recommended: false }
    ];

    test('names the newest release on the card when the project manages an older version', () => {
        const result: AdvisorResult = {
            kind: 'recommendations',
            summary: 'Use it.',
            recommendations: [recommendation({ versionManaged: true, version: '3.53.4.0', newestVersion: '3.55.0.0', lastReleased: '2026-12-09', monthsSinceRelease: 0, versionCount: 99 })],
            considered,
            unverifiedSuggestions: [],
            warnings: []
        };

        const view = createResultView(result);

        assert.ok(view.kind === 'recommendations');
        assert.strictEqual(view.cards[0].versionLine, '3.53.4.0 managed by the project');
        assert.ok(view.cards[0].facts.includes('Newest release 3.55.0.0 on 2026-12-09 (less than a month ago), 99 releases'));
    });

    test('puts the Java compatibility on the card', () => {
        const result: AdvisorResult = {
            kind: 'recommendations',
            summary: 'Use it.',
            recommendations: [recommendation({ javaFit: { status: 'fits', builtFor: 11, target: 17 } })],
            considered,
            unverifiedSuggestions: [],
            warnings: []
        };

        const view = createResultView(result);

        assert.ok(view.kind === 'recommendations');
        assert.deepStrictEqual(view.cards[0].details, [{ lines: ['Scope compile'] }, { heading: 'Java compatibility', lines: ['Built for Java 11, your project targets Java 17, so this fits.'] }]);
        assert.ok(!view.cards[0].facts.some((fact) => fact.includes('Java')));
    });

    test('puts the package health on the card', () => {
        const view = createResultView({ kind: 'recommendations', summary: 's', recommendations: [recommendation({ health: { status: 'none' } })], considered, unverifiedSuggestions: [], warnings: [] });

        assert.ok(view.kind === 'recommendations');
        assert.deepStrictEqual(view.cards[0].details.at(-1), { heading: 'Package info', lines: ['deps.dev has no information about this version.'] });
    });

    test('builds a card for every recommendation', () => {
        const result: AdvisorResult = {
            kind: 'recommendations',
            summary: 'Use commons-csv.',
            recommendations: [recommendation({ tradeoffs: 'No bean mapping.' }), recommendation({ artifactId: 'second', versionManaged: true, presence: 'direct', presentVersion: '1.0', scope: 'test', confidence: 'low', lastReleased: undefined as unknown as string })],
            considered,
            unverifiedSuggestions: ['org.made.up:csv'],
            warnings: ['The dependency tree was not available.'],
            usage: { inputTokens: 400, outputTokens: 70 }
        };

        const view = createResultView(result, 'The model sees 3 of 3 direct dependencies, about 40 tokens per request.');

        assert.ok(view.kind === 'recommendations');
        assert.strictEqual(view.summary, 'Use commons-csv.');
        assert.deepStrictEqual(view.cards[0], {
            index: 0,
            title: 'org.apache.commons:commons-csv',
            confidence: 'high confidence',
            versionLine: '1.12.0 latest stable release',
            facts: ['not in the project', 'Last release 2024-08-02 (5 months ago), 25 releases'],
            details: [{ lines: ['Scope compile'] }],
            reason: 'Small and focused.',
            tradeoffs: 'No bean mapping.',
            snippet: '<dependency>\n</dependency>'
        });
        assert.strictEqual(view.cards[1].index, 1);
        assert.strictEqual(view.cards[1].versionLine, '1.12.0 managed by the project');
        assert.strictEqual(view.cards[1].confidence, 'low confidence');
        assert.ok(!('tradeoffs' in view.cards[1]));
        assert.deepStrictEqual(view.cards[1].facts, ['already a direct dependency at 1.0']);
        assert.deepStrictEqual(view.cards[1].details, [{ lines: ['Scope test'] }]);
        assert.strictEqual(view.considered, 'Considered 2 artifacts from Maven Central.');
        assert.strictEqual(view.notRecommended, 'com.opencsv:opencsv 5.9');
        assert.strictEqual(view.notFound, 'org.made.up:csv');
        assert.deepStrictEqual(view.warnings, ['The dependency tree was not available.']);
        assert.strictEqual(view.projectNote, 'The model sees 3 of 3 direct dependencies, about 40 tokens per request.');
        assert.strictEqual(view.usage, 'Token use: 400 input, 70 output');
    });

    test('leaves out the lines that have nothing to say', () => {
        const view = createResultView({
            kind: 'recommendations',
            summary: 's',
            recommendations: [recommendation()],
            considered: [considered[0]],
            unverifiedSuggestions: [],
            warnings: []
        });

        assert.ok(view.kind === 'recommendations');
        assert.strictEqual(view.considered, 'Considered 1 artifact from Maven Central.');
        assert.ok(!('notRecommended' in view));
        assert.ok(!('notFound' in view));
        assert.ok(!('projectNote' in view));
        assert.ok(!('usage' in view));
    });

    test('shows what the project already has', () => {
        assert.deepStrictEqual(createResultView({
            kind: 'covered',
            note: 'JUnit runs tests.',
            artifacts: [
                { groupId: 'org.junit.jupiter', artifactId: 'junit-jupiter', presence: 'transitive', transitiveVia: 'org.web:starter' },
                { groupId: 'g', artifactId: 'direct', presence: 'direct', presentVersion: '2.0' }
            ]
        }), {
            kind: 'covered',
            headline: 'You can already do this with what your project has.',
            note: 'JUnit runs tests.',
            items: ['org.junit.jupiter:junit-jupiter, already included through org.web:starter', 'g:direct, already a direct dependency at 2.0'],
            alternativesQuestion: 'Show me other libraries I could use for this instead'
        });
    });

    test('shows a clarification', () => {
        assert.deepStrictEqual(createResultView({ kind: 'clarification', message: 'What kind of files?', usage: { inputTokens: 9, outputTokens: 1 } }, 'note'), {
            kind: 'clarification',
            message: 'What kind of files?',
            projectNote: 'note',
            usage: 'Token use: 9 input, 1 output'
        });
    });

    test('shows an empty search with the suggestions that were not found', () => {
        assert.deepStrictEqual(createResultView({ kind: 'no-candidates', message: 'Nothing found.', unverifiedSuggestions: ['a:b'], warnings: ['w'] }), {
            kind: 'no-candidates',
            message: 'Nothing found.',
            notFound: 'a:b',
            warnings: ['w']
        });
        assert.ok(!('notFound' in createResultView({ kind: 'no-candidates', message: 'x', unverifiedSuggestions: [], warnings: [] })));
    });

suite('Result view details', () => {
    const base = { summary: 's', recommendations: [], considered: [], unverifiedSuggestions: [], warnings: [] };

    test('puts no comma between the version and how it was chosen', () => {
        const view = createResultView({ ...base, kind: 'recommendations', recommendations: [recommendation(), recommendation({ versionManaged: true })] });

        assert.ok(view.kind === 'recommendations');
        assert.ok(view.cards.every((card) => !card.versionLine.includes(',')));
    });

    test('shows what was searched and how long each step took', () => {
        const view = createResultView({
            ...base,
            kind: 'recommendations',
            searched: { terms: ['sqlite', 'embedded database'], suggested: ['org.xerial:sqlite-jdbc'] },
            timings: { planMs: 2100, searchMs: 3400, rankMs: 4000, totalMs: 9500 }
        });

        assert.ok(view.kind === 'recommendations');
        assert.deepStrictEqual(view.searched, ['Search terms. sqlite, embedded database', 'Suggested by the model. org.xerial:sqlite-jdbc']);
        assert.strictEqual(view.timing, 'Time taken. 9.5 s in total, 2.1 s planning, 3.4 s on Maven Central, 4.0 s ranking');
    });

    test('shows the time for a clarification and for an empty search', () => {
        const clarification = createResultView({ kind: 'clarification', message: 'More?', timings: { planMs: 1500, totalMs: 1500 } });
        const empty = createResultView({ kind: 'no-candidates', message: 'None.', unverifiedSuggestions: [], warnings: [], searched: { terms: ['x1'], suggested: [] }, timings: { planMs: 1000, searchMs: 500, totalMs: 1500 } });

        assert.ok(clarification.kind === 'clarification');
        assert.strictEqual(clarification.timing, 'Time taken. 1.5 s in total, 1.5 s planning');
        assert.ok(empty.kind === 'no-candidates');
        assert.deepStrictEqual(empty.searched, ['Search terms. x1']);
        assert.strictEqual(empty.timing, 'Time taken. 1.5 s in total, 1.0 s planning, 0.5 s on Maven Central');
    });

    test('leaves the lines out when nothing was searched or timed', () => {
        const view = createResultView({ ...base, kind: 'recommendations', searched: { terms: [], suggested: [] } });

        assert.ok(view.kind === 'recommendations');
        assert.ok(!('searched' in view));
        assert.ok(!('timing' in view));
    });
});

suite('AI status view reasoning effort', () => {
    test('mentions the reasoning effort only when it is set', () => {
        const withEffort = createAiStatusView({ settings: { provider: 'openai', model: 'm', reasoningEffort: 'Low' }, hasStoredKey: true });
        const without = createAiStatusView({ settings: { provider: 'openai', model: 'm' }, hasStoredKey: true });

        assert.ok(withEffort.details.includes('Reasoning effort is set to low.'));
        assert.ok(!without.details.some((line) => line.includes('Reasoning effort')));
    });
});
});
