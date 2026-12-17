import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { Conversation } from '../../../recommend/conversation';
import type { AdvisorResult, Recommendation } from '../../../recommend/dependency-advisor';

const asked = (message: string): AdvisorResult => ({ kind: 'clarification', message });
const ranked = (recommendations: Recommendation[], summary = 'Summary.'): AdvisorResult => ({ kind: 'recommendations', summary, recommendations, considered: [], unverifiedSuggestions: [], warnings: [] });

suite('Conversation', () => {
    const start = (): Conversation => {
        const conversation = new Conversation();

        conversation.historyFor('g:demo');

        return conversation;
    };

    test('starts empty', () => {
        assert.strictEqual(start().isEmpty, true);
    });

    test('remembers a question from the model', () => {
        const conversation = start();

        conversation.record('i want to test', asked('Unit or integration?'));

        assert.deepStrictEqual(conversation.historyFor('g:demo'), [{ question: 'i want to test', reply: 'Unit or integration?' }]);
        assert.strictEqual(conversation.isEmpty, false);
    });

    test('remembers a search that found nothing', () => {
        const conversation = start();

        conversation.record('x', { kind: 'no-candidates', message: 'Nothing found.', unverifiedSuggestions: [], warnings: [] });

        assert.deepStrictEqual(conversation.historyFor('g:demo'), [{ question: 'x', reply: 'Nothing found.' }]);
    });

    test('remembers a ranking that picked nothing', () => {
        const conversation = start();

        conversation.record('x', ranked([], 'None of these fit.'));

        assert.deepStrictEqual(conversation.historyFor('g:demo'), [{ question: 'x', reply: 'None of these fit.' }]);
    });

    test('remembers that the project already covered the request', () => {
        const conversation = start();

        conversation.record('testing', { kind: 'covered', artifacts: [{ groupId: 'org.junit.jupiter', artifactId: 'junit-jupiter', presence: 'transitive' }], note: 'JUnit runs tests.' });

        assert.deepStrictEqual(conversation.historyFor('g:demo'), [{ question: 'testing', reply: 'The project already covers this with org.junit.jupiter:junit-jupiter. JUnit runs tests.' }]);
    });

    test('forgets everything once there is a recommendation', () => {
        const conversation = start();

        conversation.record('a', asked('?'));
        conversation.record('b', ranked([{ groupId: 'g', artifactId: 'a', version: '1', versionManaged: false, scope: 'compile', presence: 'not-found', reason: 'r', confidence: 'high', snippet: '' }]));

        assert.strictEqual(conversation.isEmpty, true);
    });

    test('keeps only the last three exchanges', () => {
        const conversation = start();

        for (const question of ['a', 'b', 'c', 'd']) {
            conversation.record(question, asked('?'));
        }

        assert.deepStrictEqual(conversation.historyFor('g:demo').map((exchange) => exchange.question), ['b', 'c', 'd']);
    });

    test('forgets everything when the project changes', () => {
        const conversation = start();

        conversation.record('a', asked('?'));

        assert.deepStrictEqual(conversation.historyFor('g:other'), []);
        assert.deepStrictEqual(conversation.historyFor('g:demo'), []);
    });

    test('forgets everything when cleared', () => {
        const conversation = start();

        conversation.record('a', asked('?'));
        conversation.clear();

        assert.strictEqual(conversation.isEmpty, true);
    });
});
