import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { MAX_PANEL_CARDS, MAX_PANEL_QUESTION_INPUT_LENGTH, parseWebviewMessage } from '../../../panel/panel-protocol';

suite('Panel messages from the page', () => {
    test('accepts the messages that carry no data', () => {
        for (const type of ['ready', 'setUp', 'removeKey', 'testConnection', 'openSettings', 'cancel', 'startOver', 'checkProject']) {
            assert.deepStrictEqual(parseWebviewMessage({ type }), { type });
        }
    });

    test('drops extra fields from a simple message', () => {
        assert.deepStrictEqual(parseWebviewMessage({ type: 'setUp', command: 'rm -rf', extra: 1 }), { type: 'setUp' });
    });

    test('accepts a question', () => {
        assert.deepStrictEqual(parseWebviewMessage({ type: 'ask', question: 'parse csv', other: true }), { type: 'ask', question: 'parse csv' });
    });

    test('rejects a question that is not text or is far too long', () => {
        assert.strictEqual(parseWebviewMessage({ type: 'ask' }), undefined);
        assert.strictEqual(parseWebviewMessage({ type: 'ask', question: 5 }), undefined);
        assert.strictEqual(parseWebviewMessage({ type: 'ask', question: 'x'.repeat(MAX_PANEL_QUESTION_INPUT_LENGTH + 1) }), undefined);
        assert.deepStrictEqual(parseWebviewMessage({ type: 'ask', question: 'x'.repeat(MAX_PANEL_QUESTION_INPUT_LENGTH) }), { type: 'ask', question: 'x'.repeat(MAX_PANEL_QUESTION_INPUT_LENGTH) });
    });

    test('accepts a copy request for a valid card number', () => {
        assert.deepStrictEqual(parseWebviewMessage({ type: 'copy', index: 0 }), { type: 'copy', index: 0 });
        assert.deepStrictEqual(parseWebviewMessage({ type: 'copy', index: MAX_PANEL_CARDS - 1 }), { type: 'copy', index: MAX_PANEL_CARDS - 1 });
    });

    test('rejects a copy request with a card number that makes no sense', () => {
        for (const index of [-1, MAX_PANEL_CARDS, 1.5, Number.NaN, '1', null, undefined]) {
            assert.strictEqual(parseWebviewMessage({ type: 'copy', index }), undefined, String(index));
        }
    });

    test('accepts a vulnerability check for a valid card number only', () => {
        assert.deepStrictEqual(parseWebviewMessage({ type: 'checkCard', index: 2, groupId: 'evil' }), { type: 'checkCard', index: 2 });

        for (const index of [-1, MAX_PANEL_CARDS, 1.5, '1', null, undefined]) {
            assert.strictEqual(parseWebviewMessage({ type: 'checkCard', index }), undefined, String(index));
        }
    });

    test('rejects anything that is not a known message', () => {
        for (const value of [undefined, null, 'ready', 5, [], [{ type: 'ready' }], {}, { type: 'unknown' }, { type: 5 }, { type: 'runCommand' }]) {
            assert.strictEqual(parseWebviewMessage(value), undefined, JSON.stringify(value));
        }
    });
});
