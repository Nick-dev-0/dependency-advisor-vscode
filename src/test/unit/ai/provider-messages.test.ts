import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { ProviderError } from '../../../ai/chat-provider';
import type { ProviderErrorKind } from '../../../ai/chat-provider';
import { describeProviderError } from '../../../ai/provider-messages';

suite('Provider error messages', () => {
    const kindsWithHints: ProviderErrorKind[] = ['authentication', 'rate-limit', 'network', 'server', 'invalid-request', 'invalid-response'];

    for (const kind of kindsWithHints) {
        test(`adds a hint to ${kind} errors`, () => {
            const message = describeProviderError(new ProviderError(kind, 'Something failed.'));

            assert.ok(message.startsWith('Something failed. '));
            assert.ok(message.length > 'Something failed. '.length);
        });
    }

    test('adds nothing to cancelled and unknown errors', () => {
        assert.strictEqual(describeProviderError(new ProviderError('cancelled', 'The request was cancelled.')), 'The request was cancelled.');
        assert.strictEqual(describeProviderError(new ProviderError('unknown', 'Odd.')), 'Odd.');
    });

    test('tells the user how to fix a rejected key', () => {
        assert.ok(describeProviderError(new ProviderError('authentication', 'Rejected.')).includes('Set Up AI Provider'));
    });

    test('describes other errors without hiding their message', () => {
        assert.strictEqual(describeProviderError(new Error('boom')), 'An unexpected error stopped the request. boom');
        assert.strictEqual(describeProviderError('text'), 'An unexpected error stopped the request.');
    });

    test('uses plain sentences without colons or dashes', () => {
        for (const kind of kindsWithHints) {
            const message = describeProviderError(new ProviderError(kind, 'Something failed.'));

            assert.ok(!/[:–—]|\s-\s/.test(message), message);
        }
    });
});
