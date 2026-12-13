import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { isProviderError, ProviderError } from '../../../ai/chat-provider';
import type { ChatMessage } from '../../../ai/chat-provider';
import { requestStructured, StructuredOutputError } from '../../../ai/structured-output';
import type { StructuredRequest, ValidationResult } from '../../../ai/structured-output';
import { FakeChatProvider } from './fake-chat-provider';

interface Answer {
    answer: string;
}

const jsonSchema = { name: 'answer', schema: { type: 'object' } };

function validateAnswer(value: unknown): ValidationResult<Answer> {
    if (typeof value === 'object' && value !== null && typeof (value as { answer?: unknown }).answer === 'string') {
        return { ok: true, value: value as Answer };
    }

    return { ok: false, errors: ['"answer" must be a string.'] };
}

function createRequest(overrides: Partial<StructuredRequest<Answer>> = {}): StructuredRequest<Answer> {
    return {
        messages: [{ role: 'user', content: 'Question' }],
        jsonSchema,
        validate: validateAnswer,
        ...overrides
    };
}

suite('Structured output', () => {
    test('returns the validated value from the first reply', async () => {
        const provider = new FakeChatProvider(['{"answer":"yes"}']);

        const result = await requestStructured(provider, createRequest({ maxOutputTokens: 500, temperature: 0 }));

        assert.deepStrictEqual(result, { value: { answer: 'yes' }, attempts: 1 });
        assert.deepStrictEqual(provider.requests, [{
            messages: [{ role: 'user', content: 'Question' }],
            jsonSchema,
            maxOutputTokens: 500,
            temperature: 0
        }]);
    });

    test('accepts JSON inside a code fence', async () => {
        const provider = new FakeChatProvider(['```json\n{"answer":"fenced"}\n```']);

        const result = await requestStructured(provider, createRequest());

        assert.deepStrictEqual(result.value, { answer: 'fenced' });
        assert.strictEqual(result.attempts, 1);
    });

    test('accepts JSON that has text around it', async () => {
        const provider = new FakeChatProvider(['Here is the answer: {"answer":"wrapped"} Hope that helps.']);

        const result = await requestStructured(provider, createRequest());

        assert.deepStrictEqual(result.value, { answer: 'wrapped' });
    });

    test('asks again when the reply is not valid JSON', async () => {
        const provider = new FakeChatProvider(['not json at all', '{"answer":"second"}']);

        const result = await requestStructured(provider, createRequest());

        assert.strictEqual(result.attempts, 2);
        assert.deepStrictEqual(result.value, { answer: 'second' });

        const retryMessages = provider.requests[1].messages;

        assert.strictEqual(retryMessages.length, 3);
        assert.deepStrictEqual(retryMessages[1], { role: 'assistant', content: 'not json at all' });
        assert.strictEqual(retryMessages[2].role, 'user');
        assert.ok(retryMessages[2].content.includes('The reply was not valid JSON.'));
    });

    test('lists the validation errors when it asks again', async () => {
        const provider = new FakeChatProvider(['{"answer":42}', '{"answer":"fixed"}']);

        const result = await requestStructured(provider, createRequest());

        assert.strictEqual(result.attempts, 2);
        assert.ok(provider.requests[1].messages[2].content.includes('- "answer" must be a string.'));
    });

    test('says the reply was cut off when the model ran out of tokens', async () => {
        const provider = new FakeChatProvider([{ content: '{"answer":"unfini', finishReason: 'length' }, '{"answer":"done"}']);

        await requestStructured(provider, createRequest());

        assert.ok(provider.requests[1].messages[2].content.includes('cut off'));
    });

    test('fails after the last attempt with the final validation errors', async () => {
        const provider = new FakeChatProvider(['nope', '{"answer":1}']);

        await assert.rejects(
            requestStructured(provider, createRequest()),
            (error: unknown) => error instanceof StructuredOutputError
                && error.attempts === 2
                && error.errors.length === 1
                && error.errors[0] === '"answer" must be a string.'
        );
        assert.strictEqual(provider.requests.length, 2);
    });

    test('does not ask again when only one attempt is allowed', async () => {
        const provider = new FakeChatProvider(['nope']);

        await assert.rejects(requestStructured(provider, createRequest({ maxAttempts: 1 })), StructuredOutputError);
        assert.strictEqual(provider.requests.length, 1);
    });

    test('treats a limit below one as a single attempt', async () => {
        const provider = new FakeChatProvider(['nope']);

        await assert.rejects(requestStructured(provider, createRequest({ maxAttempts: 0 })), StructuredOutputError);
        assert.strictEqual(provider.requests.length, 1);
    });

    test('passes provider errors through without asking again', async () => {
        const error = new ProviderError('rate-limit', 'Too many requests.', { status: 429 });
        const provider = new FakeChatProvider([error, '{"answer":"unused"}']);

        await assert.rejects(requestStructured(provider, createRequest()), (thrown: unknown) => thrown === error);
        assert.strictEqual(provider.requests.length, 1);
    });

    test('adds up token usage across attempts', async () => {
        const provider = new FakeChatProvider([
            { content: 'bad', usage: { inputTokens: 100, outputTokens: 10 } },
            { content: '{"answer":"ok"}', usage: { inputTokens: 140, outputTokens: 20 } }
        ]);

        const result = await requestStructured(provider, createRequest());

        assert.deepStrictEqual(result.usage, { inputTokens: 240, outputTokens: 30 });
    });

    test('leaves usage out when the provider does not report it', async () => {
        const provider = new FakeChatProvider(['{"answer":"ok"}']);

        const result = await requestStructured(provider, createRequest());

        assert.ok(!('usage' in result));
    });

    test('does not change the messages it was given', async () => {
        const messages: ChatMessage[] = [{ role: 'system', content: 'Rules' }, { role: 'user', content: 'Question' }];
        const provider = new FakeChatProvider(['bad', '{"answer":"ok"}']);

        await requestStructured(provider, createRequest({ messages }));

        assert.deepStrictEqual(messages, [{ role: 'system', content: 'Rules' }, { role: 'user', content: 'Question' }]);
    });

    test('gives the provider its own copy of the messages for each attempt', async () => {
        let firstAttemptMessages: ChatMessage[] = [];
        const provider = new FakeChatProvider([
            (request) => {
                firstAttemptMessages = request.messages;
                return 'bad';
            },
            '{"answer":"ok"}'
        ]);

        await requestStructured(provider, createRequest());

        assert.strictEqual(firstAttemptMessages.length, 1);
    });

    test('does not call the provider when the request is already cancelled', async () => {
        const controller = new AbortController();
        controller.abort();
        const provider = new FakeChatProvider(['{"answer":"unused"}']);

        await assert.rejects(
            requestStructured(provider, createRequest({ signal: controller.signal })),
            (error: unknown) => isProviderError(error) && error.kind === 'cancelled'
        );
        assert.strictEqual(provider.requests.length, 0);
    });

    test('stops before asking again when the request is cancelled in between', async () => {
        const controller = new AbortController();
        const provider = new FakeChatProvider([
            () => {
                controller.abort();
                return 'not json';
            },
            '{"answer":"unused"}'
        ]);

        await assert.rejects(
            requestStructured(provider, createRequest({ signal: controller.signal })),
            (error: unknown) => isProviderError(error) && error.kind === 'cancelled'
        );
        assert.strictEqual(provider.requests.length, 1);
    });
});

suite('Provider error', () => {
    test('keeps its kind, status and cause', () => {
        const cause = new Error('socket closed');
        const error = new ProviderError('network', 'Could not reach the provider.', { status: 503, cause });

        assert.ok(error instanceof Error);
        assert.ok(isProviderError(error));
        assert.strictEqual(error.name, 'ProviderError');
        assert.strictEqual(error.kind, 'network');
        assert.strictEqual(error.status, 503);
        assert.strictEqual(error.cause, cause);
    });

    test('has no status or cause unless one is given', () => {
        const error = new ProviderError('unknown', 'Something failed.');

        assert.strictEqual(error.status, undefined);
        assert.strictEqual(error.cause, undefined);
        assert.ok(!isProviderError(new Error('plain')));
    });
});
