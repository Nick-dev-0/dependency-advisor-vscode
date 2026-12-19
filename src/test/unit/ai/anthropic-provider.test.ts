import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { ANTHROPIC_API_VERSION, AnthropicChatProvider, DEFAULT_ANTHROPIC_MAX_TOKENS, toAnthropicMessages } from '../../../ai/anthropic-provider';
import { isProviderError } from '../../../ai/chat-provider';
import type { ProviderErrorKind } from '../../../ai/chat-provider';

const KEY = 'sk-ant-api03-secretsecretsecret';

interface Seen {
    url?: string;
    init?: RequestInit;
    body?: Record<string, unknown>;
}

function providerFor(respond: () => Response | Promise<Response>, seen: Seen = {}, extra: { timeoutMs?: number; maxResponseBytes?: number } = {}): AnthropicChatProvider {
    return new AnthropicChatProvider({
        id: 'anthropic',
        displayName: 'Anthropic',
        baseUrl: 'https://api.anthropic.com',
        model: 'claude-sonnet-5-5',
        apiKey: KEY,
        ...extra,
        fetchImplementation: (async (url: string | URL | Request, init?: RequestInit) => {
            seen.url = String(url);
            seen.init = init;
            seen.body = JSON.parse(String(init?.body)) as Record<string, unknown>;

            return await respond();
        }) as typeof fetch
    });
}

const reply = (overrides: Record<string, unknown> = {}): Response => Response.json({
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 12, output_tokens: 3 },
    ...overrides
});

const hello = [{ role: 'user' as const, content: 'Hello' }];

async function expectError(promise: Promise<unknown>, kind: ProviderErrorKind): Promise<Error & { status?: number }> {
    try {
        await promise;
    } catch (error) {
        assert.ok(isProviderError(error), String(error));
        assert.strictEqual(error.kind, kind, error.message);

        return error;
    }

    throw new Error('Expected a failure.');
}

suite('Anthropic message conversion', () => {
    test('moves system messages to one system text', () => {
        assert.deepStrictEqual(toAnthropicMessages([
            { role: 'system', content: 'Rules.' },
            { role: 'system', content: 'More rules.' },
            { role: 'user', content: 'Hi' }
        ]), { system: 'Rules.\n\nMore rules.', messages: [{ role: 'user', content: 'Hi' }] });
    });

    test('has no system text when there is none', () => {
        assert.deepStrictEqual(toAnthropicMessages(hello), { messages: [{ role: 'user', content: 'Hello' }] });
    });

    test('joins turns that follow each other with the same role', () => {
        assert.deepStrictEqual(toAnthropicMessages([
            { role: 'user', content: 'a' },
            { role: 'user', content: 'b' },
            { role: 'assistant', content: 'c' },
            { role: 'user', content: 'd' }
        ]).messages, [{ role: 'user', content: 'a\n\nb' }, { role: 'assistant', content: 'c' }, { role: 'user', content: 'd' }]);
    });
});

suite('Anthropic provider', () => {
    test('sends the request to the messages endpoint with the key and version headers', async () => {
        const seen: Seen = {};

        await providerFor(() => reply(), seen).complete({ messages: [{ role: 'system', content: 'Be brief.' }, ...hello] });

        assert.strictEqual(seen.url, 'https://api.anthropic.com/v1/messages');
        assert.strictEqual(seen.init?.method, 'POST');
        assert.strictEqual(seen.init?.redirect, 'error');

        const headers = seen.init?.headers as Record<string, string>;

        assert.strictEqual(headers['x-api-key'], KEY);
        assert.strictEqual(headers['anthropic-version'], ANTHROPIC_API_VERSION);
        assert.strictEqual(headers.authorization, undefined);
        assert.deepStrictEqual(seen.body, { model: 'claude-sonnet-5-5', max_tokens: DEFAULT_ANTHROPIC_MAX_TOKENS, system: 'Be brief.', messages: [{ role: 'user', content: 'Hello' }] });
    });

    test('uses the requested output limit and never sends a temperature', async () => {
        const seen: Seen = {};

        await providerFor(() => reply(), seen).complete({ messages: hello, maxOutputTokens: 500, temperature: 0.2 });

        assert.strictEqual(seen.body?.max_tokens, 500);
        assert.strictEqual('temperature' in (seen.body ?? {}), false);
    });

    test('asks for structured output with the schema', async () => {
        const seen: Seen = {};
        const schema = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: false };

        await providerFor(() => reply(), seen).complete({ messages: hello, jsonSchema: { name: 'thing', schema } });

        assert.deepStrictEqual(seen.body?.output_config, { format: { type: 'json_schema', schema } });
    });

    test('returns the text, the finish reason and the token use', async () => {
        const response = await providerFor(() => reply({ content: [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: '{"a":' }, { type: 'text', text: '1}' }] })).complete({ messages: hello });

        assert.deepStrictEqual(response, { content: '{"a":1}', finishReason: 'stop', usage: { inputTokens: 12, outputTokens: 3 } });
    });

    test('maps the stop reasons', async () => {
        assert.strictEqual((await providerFor(() => reply({ stop_reason: 'max_tokens' })).complete({ messages: hello })).finishReason, 'length');
        assert.strictEqual((await providerFor(() => reply({ stop_reason: 'stop_sequence' })).complete({ messages: hello })).finishReason, 'stop');
        assert.strictEqual((await providerFor(() => reply({ stop_reason: 'pause_turn' })).complete({ messages: hello })).finishReason, 'other');
        assert.strictEqual((await providerFor(() => reply({ stop_reason: null })).complete({ messages: hello })).finishReason, undefined);
    });

    test('leaves out the usage when it is missing', async () => {
        assert.strictEqual((await providerFor(() => reply({ usage: undefined })).complete({ messages: hello })).usage, undefined);
    });

    test('says when the model declined', async () => {
        const error = await expectError(providerFor(() => reply({ stop_reason: 'refusal', content: [] })).complete({ messages: hello }), 'invalid-response');

        assert.strictEqual(error.message, 'The model declined to answer.');
    });

    test('rejects replies without text or in an unexpected shape', async () => {
        await expectError(providerFor(() => reply({ content: [{ type: 'thinking', thinking: 'x' }] })).complete({ messages: hello }), 'invalid-response');
        await expectError(providerFor(() => reply({ content: 'text' })).complete({ messages: hello }), 'invalid-response');
        await expectError(providerFor(() => new Response('<html>')).complete({ messages: hello }), 'invalid-response');
    });

    test('refuses a conversation that does not start with the user', async () => {
        const seen: Seen = {};

        await expectError(providerFor(() => reply(), seen).complete({ messages: [{ role: 'assistant', content: 'Hi' }] }), 'invalid-request');
        assert.strictEqual(seen.url, undefined);
    });

    test('classifies HTTP errors and hides the key', async () => {
        const failure = (status: number, type: string, message: string) => () => Response.json({ type: 'error', error: { type, message } }, { status });

        const auth = await expectError(providerFor(failure(401, 'authentication_error', `invalid x-api-key ${KEY}`)).complete({ messages: hello }), 'authentication');

        assert.strictEqual(auth.status, 401);
        assert.ok(!auth.message.includes(KEY));
        assert.ok(auth.message.includes('invalid x-api-key [hidden]'));
        await expectError(providerFor(failure(403, 'permission_error', 'no')).complete({ messages: hello }), 'authentication');
        await expectError(providerFor(failure(429, 'rate_limit_error', 'slow')).complete({ messages: hello }), 'rate-limit');
        await expectError(providerFor(failure(404, 'not_found_error', 'model: nope')).complete({ messages: hello }), 'invalid-request');
        await expectError(providerFor(failure(413, 'request_too_large', 'big')).complete({ messages: hello }), 'invalid-request');
        await expectError(providerFor(failure(500, 'api_error', 'oops')).complete({ messages: hello }), 'server');

        const overloaded = await expectError(providerFor(failure(529, 'overloaded_error', 'Overloaded')).complete({ messages: hello }), 'server');

        assert.ok(overloaded.message.includes('Anthropic is overloaded right now.'));
    });

    test('refuses an answer that is too big', async () => {
        await expectError(providerFor(() => new Response('x'.repeat(5000)), {}, { maxResponseBytes: 100 }).complete({ messages: hello }), 'invalid-response');
    });

    test('says when it cannot be reached, is too slow or was cancelled', async () => {
        const offline = new AnthropicChatProvider({ id: 'a', displayName: 'A', baseUrl: 'https://api.anthropic.com', model: 'm', fetchImplementation: (async () => { throw new TypeError('fetch failed'); }) as typeof fetch });

        assert.strictEqual((await expectError(offline.complete({ messages: hello }), 'network')).message, 'Could not reach api.anthropic.com. Check your internet connection.');

        const hang = ((_url: string | URL | Request, init?: RequestInit) => new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)))) as typeof fetch;
        const slow = new AnthropicChatProvider({ id: 'a', displayName: 'A', baseUrl: 'https://api.anthropic.com', model: 'm', timeoutMs: 30, fetchImplementation: hang });

        assert.ok((await expectError(slow.complete({ messages: hello }), 'network')).message.includes('did not answer within'));

        const controller = new AbortController();
        const pending = new AnthropicChatProvider({ id: 'a', displayName: 'A', baseUrl: 'https://api.anthropic.com', model: 'm', fetchImplementation: hang }).complete({ messages: hello, signal: controller.signal });

        controller.abort();
        await expectError(pending, 'cancelled');
        await expectError(providerFor(() => reply()).complete({ messages: hello, signal: AbortSignal.abort() }), 'cancelled');
    });
});
