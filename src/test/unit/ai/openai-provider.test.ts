import * as assert from 'node:assert/strict';
import { suite, teardown, test } from 'mocha';
import { isProviderError } from '../../../ai/chat-provider';
import type { ProviderErrorKind } from '../../../ai/chat-provider';
import { OpenAiChatProvider, redactSecrets } from '../../../ai/openai-provider';
import type { OpenAiChatProviderOptions } from '../../../ai/openai-provider';
import { completionBody, replyWithJson, startTestServer } from './test-http-server';
import type { TestHandler, TestServer } from './test-http-server';

const servers: TestServer[] = [];

async function createProvider(handler: TestHandler, overrides: Partial<OpenAiChatProviderOptions> = {}): Promise<{ provider: OpenAiChatProvider; server: TestServer }> {
    const server = await startTestServer(handler);
    servers.push(server);

    const provider = new OpenAiChatProvider({
        id: 'test',
        displayName: 'Test provider',
        baseUrl: `${server.baseUrl}/v1`,
        model: 'test-model',
        apiKey: 'sk-test-key-123456',
        dialect: 'openai',
        ...overrides
    });

    return { provider, server };
}

const userMessage = [{ role: 'user' as const, content: 'Hello' }];

async function expectProviderError(promise: Promise<unknown>, kind: ProviderErrorKind): Promise<Error & { status?: number }> {
    try {
        await promise;
    } catch (error) {
        assert.ok(isProviderError(error), `expected a ProviderError but got ${String(error)}`);
        assert.strictEqual(error.kind, kind, error.message);

        return error;
    }

    throw new assert.AssertionError({ message: `expected a ${kind} error but the request succeeded` });
}

suite('OpenAI chat provider', () => {
    teardown(async () => {
        await Promise.all(servers.splice(0).map((server) => server.close()));
    });

    suite('requests', () => {
        test('sends the reasoning effort when one is set, for both dialects', async () => {
            for (const dialect of ['openai', 'compatible'] as const) {
                const { provider, server } = await createProvider((_request, response) => replyWithJson(response, 200, completionBody('ok')), { dialect, reasoningEffort: 'low' });

                await provider.complete({ messages: userMessage });

                assert.strictEqual((JSON.parse(server.requests[0].body) as Record<string, unknown>).reasoning_effort, 'low', dialect);
            }
        });

        test('sends no reasoning effort when it is not set or empty', async () => {
            for (const reasoningEffort of [undefined, '']) {
                const { provider, server } = await createProvider((_request, response) => replyWithJson(response, 200, completionBody('ok')), { reasoningEffort });

                await provider.complete({ messages: userMessage });

                assert.ok(!('reasoning_effort' in (JSON.parse(server.requests[0].body) as Record<string, unknown>)));
            }
        });

        test('suggests clearing the reasoning effort when the server rejects it', async () => {
            const { provider } = await createProvider((_request, response) => replyWithJson(response, 400, { error: { message: "Unsupported parameter: 'reasoning_effort' is not supported with this model." } }), { reasoningEffort: 'low' });

            const error = await expectProviderError(provider.complete({ messages: userMessage }), 'invalid-request');

            assert.ok(error.message.endsWith('If this model does not support a reasoning effort, clear the reasoning effort setting.'));
        });

        test('does not mention the reasoning effort for other rejections or when none is set', async () => {
            const rejected = await createProvider((_request, response) => replyWithJson(response, 400, { error: { message: 'model not found' } }), { reasoningEffort: 'low' });
            const notSet = await createProvider((_request, response) => replyWithJson(response, 400, { error: { message: "Unsupported parameter: 'reasoning_effort'." } }));
            const serverError = await createProvider((_request, response) => replyWithJson(response, 500, { error: { message: 'reasoning engine failed' } }), { reasoningEffort: 'low' });

            for (const { provider } of [rejected, notSet]) {
                const error = await expectProviderError(provider.complete({ messages: userMessage }), 'invalid-request');

                assert.ok(!error.message.includes('reasoning effort setting'));
            }

            const failure = await expectProviderError(serverError.provider.complete({ messages: userMessage }), 'server');

            assert.ok(!failure.message.includes('reasoning effort setting'));
        });

        test('posts the messages with the model and the API key', async () => {
            const { provider, server } = await createProvider((_request, response) => replyWithJson(response, 200, completionBody('Hi there')));

            const result = await provider.complete({ messages: [{ role: 'system', content: 'Rules' }, ...userMessage] });

            assert.deepStrictEqual(result, { content: 'Hi there', finishReason: 'stop', usage: { inputTokens: 11, outputTokens: 5 } });
            assert.strictEqual(server.requests.length, 1);
            assert.strictEqual(server.requests[0].method, 'POST');
            assert.strictEqual(server.requests[0].url, '/v1/chat/completions');
            assert.strictEqual(server.requests[0].headers.authorization, 'Bearer sk-test-key-123456');
            assert.strictEqual(server.requests[0].headers['content-type'], 'application/json');
            assert.deepStrictEqual(JSON.parse(server.requests[0].body), {
                model: 'test-model',
                messages: [{ role: 'system', content: 'Rules' }, { role: 'user', content: 'Hello' }]
            });
        });

        test('sends no authorization header without an API key', async () => {
            const { provider, server } = await createProvider(
                (_request, response) => replyWithJson(response, 200, completionBody('ok')),
                { apiKey: undefined }
            );

            await provider.complete({ messages: userMessage });

            assert.strictEqual(server.requests[0].headers.authorization, undefined);
        });

        test('treats an empty API key as no key', async () => {
            const { provider, server } = await createProvider(
                (_request, response) => replyWithJson(response, 200, completionBody('ok')),
                { apiKey: '' }
            );

            await provider.complete({ messages: userMessage });

            assert.strictEqual(server.requests[0].headers.authorization, undefined);
        });

        test('uses the newer option names and strict schemas for OpenAI', async () => {
            const { provider, server } = await createProvider((_request, response) => replyWithJson(response, 200, completionBody('{}')));

            await provider.complete({
                messages: userMessage,
                temperature: 0.2,
                maxOutputTokens: 300,
                jsonSchema: { name: 'recommendations', schema: { type: 'object' } }
            });

            assert.deepStrictEqual(JSON.parse(server.requests[0].body), {
                model: 'test-model',
                messages: [{ role: 'user', content: 'Hello' }],
                temperature: 0.2,
                max_completion_tokens: 300,
                response_format: {
                    type: 'json_schema',
                    json_schema: { name: 'recommendations', schema: { type: 'object' }, strict: true }
                }
            });
        });

        test('uses the classic option names without strict mode for compatible servers', async () => {
            const { provider, server } = await createProvider(
                (_request, response) => replyWithJson(response, 200, completionBody('{}')),
                { dialect: 'compatible' }
            );

            await provider.complete({
                messages: userMessage,
                maxOutputTokens: 300,
                jsonSchema: { name: 'recommendations', schema: { type: 'object' } }
            });

            assert.deepStrictEqual(JSON.parse(server.requests[0].body), {
                model: 'test-model',
                messages: [{ role: 'user', content: 'Hello' }],
                max_tokens: 300,
                response_format: {
                    type: 'json_schema',
                    json_schema: { name: 'recommendations', schema: { type: 'object' } }
                }
            });
        });

        test('replaces characters in the schema name that OpenAI does not accept', async () => {
            const { provider, server } = await createProvider((_request, response) => replyWithJson(response, 200, completionBody('{}')));

            await provider.complete({ messages: userMessage, jsonSchema: { name: 'my schema: v1', schema: {} } });

            assert.strictEqual(JSON.parse(server.requests[0].body).response_format.json_schema.name, 'my_schema__v1');
        });

        test('sends only the role and content of each message', async () => {
            const { provider, server } = await createProvider((_request, response) => replyWithJson(response, 200, completionBody('ok')));
            const message = { role: 'user' as const, content: 'Hello', extra: 'not sent' };

            await provider.complete({ messages: [message] });

            assert.deepStrictEqual(JSON.parse(server.requests[0].body).messages, [{ role: 'user', content: 'Hello' }]);
        });

        test('accepts a base URL that ends with a slash', async () => {
            const server = await startTestServer((_request, response) => replyWithJson(response, 200, completionBody('ok')));
            servers.push(server);
            const provider = new OpenAiChatProvider({ id: 't', displayName: 'T', baseUrl: `${server.baseUrl}/v1/`, model: 'm', dialect: 'compatible' });

            await provider.complete({ messages: userMessage });

            assert.strictEqual(server.requests[0].url, '/v1/chat/completions');
        });
    });

    suite('replies', () => {
        test('reports finish reasons and leaves usage out when the server sends none', async () => {
            const { provider } = await createProvider((_request, response) => replyWithJson(response, 200, {
                choices: [{ message: { content: 'cut' }, finish_reason: 'length' }]
            }));

            assert.deepStrictEqual(await provider.complete({ messages: userMessage }), { content: 'cut', finishReason: 'length' });
        });

        test('reports other finish reasons as other', async () => {
            const { provider } = await createProvider((_request, response) => replyWithJson(response, 200, {
                choices: [{ message: { content: '' }, finish_reason: 'content_filter' }]
            }));

            assert.deepStrictEqual(await provider.complete({ messages: userMessage }), { content: '', finishReason: 'other' });
        });

        test('keeps partial usage and ignores values that are not counts', async () => {
            const { provider } = await createProvider((_request, response) => replyWithJson(response, 200, {
                choices: [{ message: { content: 'ok' } }],
                usage: { prompt_tokens: 7, completion_tokens: 'many' }
            }));

            assert.deepStrictEqual(await provider.complete({ messages: userMessage }), { content: 'ok', usage: { inputTokens: 7 } });
        });

        test('ignores token counts that are negative', async () => {
            const { provider } = await createProvider((_request, response) => replyWithJson(response, 200, {
                choices: [{ message: { content: 'ok' } }],
                usage: { prompt_tokens: -1, completion_tokens: -5 }
            }));

            assert.deepStrictEqual(await provider.complete({ messages: userMessage }), { content: 'ok' });
        });

        test('rejects a reply that is not JSON', async () => {
            const { provider } = await createProvider((_request, response) => replyWithJson(response, 200, '<html>proxy page</html>'));

            const error = await expectProviderError(provider.complete({ messages: userMessage }), 'invalid-response');

            assert.ok(error.message.includes('not JSON'));
        });

        test('rejects a reply without a message', async () => {
            const { provider } = await createProvider((_request, response) => replyWithJson(response, 200, { choices: [] }));

            const error = await expectProviderError(provider.complete({ messages: userMessage }), 'invalid-response');

            assert.ok(error.message.includes('OpenAI chat API'));
        });

        test('rejects a reply without text', async () => {
            const { provider } = await createProvider((_request, response) => replyWithJson(response, 200, {
                choices: [{ message: { content: null } }]
            }));

            await expectProviderError(provider.complete({ messages: userMessage }), 'invalid-response');
        });

        test('reports a refusal from the model', async () => {
            const { provider } = await createProvider((_request, response) => replyWithJson(response, 200, {
                choices: [{ message: { content: null, refusal: 'I cannot help with that.' } }]
            }));

            const error = await expectProviderError(provider.complete({ messages: userMessage }), 'invalid-response');

            assert.ok(error.message.includes('declined to answer'));
            assert.ok(error.message.includes('I cannot help with that.'));
        });
    });

    suite('errors', () => {
        const cases: Array<[number, ProviderErrorKind]> = [
            [401, 'authentication'],
            [403, 'authentication'],
            [429, 'rate-limit'],
            [500, 'server'],
            [503, 'server'],
            [400, 'invalid-request'],
            [404, 'invalid-request'],
            [422, 'invalid-request']
        ];

        for (const [status, kind] of cases) {
            test(`reports HTTP ${status} as ${kind}`, async () => {
                const { provider } = await createProvider((_request, response) => replyWithJson(response, status, { error: { message: 'Something specific happened.' } }));

                const error = await expectProviderError(provider.complete({ messages: userMessage }), kind);

                assert.strictEqual(error.status, status);
                assert.ok(error.message.includes(`HTTP ${status}`));
                assert.ok(error.message.includes('Something specific happened.'));
            });
        }

        test('uses the text of a body that is not JSON', async () => {
            const { provider } = await createProvider((_request, response) => replyWithJson(response, 502, 'Bad gateway from the proxy'));

            const error = await expectProviderError(provider.complete({ messages: userMessage }), 'server');

            assert.ok(error.message.endsWith('Bad gateway from the proxy'));
        });

        test('understands errors that carry a plain message', async () => {
            const { provider } = await createProvider((_request, response) => replyWithJson(response, 400, { error: 'model not found' }));

            const error = await expectProviderError(provider.complete({ messages: userMessage }), 'invalid-request');

            assert.ok(error.message.endsWith('model not found'));
        });

        test('understands errors that put the message at the top level', async () => {
            const { provider } = await createProvider((_request, response) => replyWithJson(response, 503, { message: 'The model is still loading.' }));

            const error = await expectProviderError(provider.complete({ messages: userMessage }), 'server');

            assert.strictEqual(error.message, 'The provider had a server problem (HTTP 503). The model is still loading.');
        });

        test('works without any detail in the body', async () => {
            const { provider } = await createProvider((_request, response) => replyWithJson(response, 401, ''));

            const error = await expectProviderError(provider.complete({ messages: userMessage }), 'authentication');

            assert.strictEqual(error.message, 'The provider rejected the API key (HTTP 401).');
        });

        test('never repeats the API key from the server reply', async () => {
            const { provider } = await createProvider((_request, response) => replyWithJson(response, 401, {
                error: { message: 'Incorrect API key provided: sk-test-key-123456. Also seen as sk-proj-abcdefgh1234****wxyz.' }
            }));

            const error = await expectProviderError(provider.complete({ messages: userMessage }), 'authentication');

            assert.ok(!error.message.includes('sk-test-key-123456'));
            assert.ok(!error.message.includes('abcdefgh1234'));
            assert.ok(error.message.includes('[hidden]'));
        });

        test('shortens long details and puts them on one line', async () => {
            const { provider } = await createProvider((_request, response) => replyWithJson(response, 400, {
                error: { message: `first line\n\nsecond line ${'x'.repeat(1000)}` }
            }));

            const error = await expectProviderError(provider.complete({ messages: userMessage }), 'invalid-request');

            assert.ok(!error.message.includes('\n'));
            assert.ok(error.message.includes('first line second line'));
            assert.ok(error.message.endsWith('...'));
            assert.ok(error.message.length < 400);
        });

        test('removes control characters from the details', async () => {
            const { provider } = await createProvider((_request, response) => replyWithJson(response, 400, {
                error: { message: 'bad\u001b[31m red\u0007 text' }
            }));

            const error = await expectProviderError(provider.complete({ messages: userMessage }), 'invalid-request');

            assert.ok(error.message.endsWith('bad [31m red text'), error.message);
        });

        test('treats any reply outside the 2xx range as a rejected request', async () => {
            const { provider } = await createProvider((_request, response) => {
                response.writeHead(300);
                response.end();
            });

            const error = await expectProviderError(provider.complete({ messages: userMessage }), 'invalid-request');

            assert.strictEqual(error.status, 300);
        });

        test('reports an unreachable server as a network error with the host', async () => {
            const server = await startTestServer(() => undefined);
            const baseUrl = `${server.baseUrl}/v1`;
            await server.close();
            const provider = new OpenAiChatProvider({ id: 't', displayName: 'T', baseUrl, model: 'm', dialect: 'compatible' });

            const error = await expectProviderError(provider.complete({ messages: userMessage }), 'network');

            assert.ok(error.message.includes(new URL(baseUrl).host));
            assert.notStrictEqual(error.cause, undefined);
        });

        test('reports a server that does not answer in time', async () => {
            const { provider } = await createProvider(() => undefined, { timeoutMs: 150 });

            const error = await expectProviderError(provider.complete({ messages: userMessage }), 'network');

            assert.ok(error.message.includes('did not answer within 0.2 seconds') || error.message.includes('did not answer within 0.1 seconds'), error.message);
        });

        test('does not follow redirects', async () => {
            const target = await startTestServer((_request, response) => replyWithJson(response, 200, completionBody('should not be reached')));
            servers.push(target);
            const { provider } = await createProvider((_request, response) => {
                response.writeHead(302, { Location: `${target.baseUrl}/v1/chat/completions` });
                response.end();
            });

            await expectProviderError(provider.complete({ messages: userMessage }), 'network');

            assert.strictEqual(target.requests.length, 0);
        });
    });

    suite('cancelling', () => {
        test('stops waiting when the request is cancelled', async () => {
            const controller = new AbortController();
            const { provider, server } = await createProvider(() => {
                setTimeout(() => controller.abort(), 20);
            });

            await expectProviderError(provider.complete({ messages: userMessage, signal: controller.signal }), 'cancelled');
            assert.strictEqual(server.requests.length, 1);
        });

        test('does not contact the server when the request is already cancelled', async () => {
            const controller = new AbortController();
            controller.abort();
            const { provider, server } = await createProvider((_request, response) => replyWithJson(response, 200, completionBody('ok')));

            await expectProviderError(provider.complete({ messages: userMessage, signal: controller.signal }), 'cancelled');
            assert.strictEqual(server.requests.length, 0);
        });
    });

    suite('reply size', () => {
        test('rejects a reply that is larger than the limit and declares its size', async () => {
            const { provider } = await createProvider(
                (_request, response) => replyWithJson(response, 200, completionBody('x'.repeat(2000))),
                { maxResponseBytes: 500 }
            );

            const error = await expectProviderError(provider.complete({ messages: userMessage }), 'invalid-response');

            assert.ok(error.message.includes('larger than the allowed size'));
        });

        test('rejects a reply that is larger than the limit and arrives in chunks', async () => {
            const { provider } = await createProvider((_request, response) => {
                response.writeHead(200, { 'Content-Type': 'application/json' });
                response.write('x'.repeat(400));
                response.write('x'.repeat(400));
                response.end();
            }, { maxResponseBytes: 500 });

            await expectProviderError(provider.complete({ messages: userMessage }), 'invalid-response');
        });

        test('accepts a reply that fits the limit', async () => {
            const body = JSON.stringify(completionBody('ok'));
            const { provider } = await createProvider((_request, response) => replyWithJson(response, 200, body), { maxResponseBytes: Buffer.byteLength(body) });

            assert.strictEqual((await provider.complete({ messages: userMessage })).content, 'ok');
        });

        test('decodes multi byte characters that are split between chunks', async () => {
            const body = Buffer.from(JSON.stringify(completionBody('café ☃')), 'utf8');
            const { provider } = await createProvider((_request, response) => {
                response.writeHead(200, { 'Content-Type': 'application/json' });
                const split = body.indexOf(Buffer.from('é', 'utf8')) + 1;
                response.write(body.subarray(0, split));
                setTimeout(() => response.end(body.subarray(split)), 10);
            });

            assert.strictEqual((await provider.complete({ messages: userMessage })).content, 'café ☃');
        });
    });
});

suite('Secret redaction', () => {
    test('hides the exact key and anything shaped like a key', () => {
        const text = 'key sk-abc123456789 and my-own-secret-value and Bearer abcdefghijklmnop';

        assert.strictEqual(redactSecrets(text, 'my-own-secret-value'), 'key [hidden] and [hidden] and Bearer [hidden]');
    });

    test('does not hide very short keys, which would match ordinary words', () => {
        assert.strictEqual(redactSecrets('the abc key', 'abc'), 'the abc key');
    });

    test('leaves ordinary text alone', () => {
        assert.strictEqual(redactSecrets('The model does not exist.'), 'The model does not exist.');
    });
});
