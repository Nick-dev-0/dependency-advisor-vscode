import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { ApiKeyStore } from '../../../ai/api-key-store';
import { checkAiConnection } from '../../../ai/connection-check';
import { InMemorySecretStore } from './test-http-server';

function createKeys(openAiKey?: string): ApiKeyStore {
    const secrets = new InMemorySecretStore();

    if (openAiKey !== undefined) {
        secrets.values.set('dependencyAdvisor.apiKey.openai', openAiKey);
    }

    return new ApiKeyStore(secrets);
}

function jsonResponse(status: number, body: unknown): typeof fetch {
    return (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;
}

function createClock(...values: number[]): () => number {
    let index = 0;

    return () => values[Math.min(index++, values.length - 1)];
}

const settings = { provider: 'openai', model: 'gpt-4o-mini' };

suite('AI connection check', () => {
    test('reports a working connection with its duration and token use', async () => {
        const result = await checkAiConnection({
            settings,
            keys: createKeys('sk-abc'),
            now: createClock(1000, 1842),
            providerOptions: {
                fetchImplementation: jsonResponse(200, {
                    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
                    usage: { prompt_tokens: 9, completion_tokens: 2 }
                })
            }
        });

        assert.deepStrictEqual(result, {
            ok: true,
            cancelled: false,
            message: 'Connected to OpenAI using the model gpt-4o-mini. The reply took 842 ms. It used 9 input and 2 output tokens.'
        });
    });

    test('leaves the token use out when the server does not report it', async () => {
        const result = await checkAiConnection({
            settings,
            keys: createKeys('sk-abc'),
            now: createClock(0, 50),
            providerOptions: { fetchImplementation: jsonResponse(200, { choices: [{ message: { content: 'ok' } }] }) }
        });

        assert.ok(result.ok);
        assert.strictEqual(result.message, 'Connected to OpenAI using the model gpt-4o-mini. The reply took 50 ms.');
    });

    test('leaves the token use out when only part of it is reported', async () => {
        const result = await checkAiConnection({
            settings,
            keys: createKeys('sk-abc'),
            now: createClock(0, 10),
            providerOptions: { fetchImplementation: jsonResponse(200, { choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 9 } }) }
        });

        assert.strictEqual(result.message, 'Connected to OpenAI using the model gpt-4o-mini. The reply took 10 ms.');
    });

    test('treats a reply with no text as a working connection when the server answered correctly', async () => {
        const result = await checkAiConnection({
            settings,
            keys: createKeys('sk-abc'),
            providerOptions: { fetchImplementation: jsonResponse(200, { choices: [{ message: { content: '' }, finish_reason: 'length' }] }) }
        });

        assert.ok(result.ok);
    });

    test('explains a rejected key', async () => {
        const result = await checkAiConnection({
            settings,
            keys: createKeys('sk-bad'),
            providerOptions: { fetchImplementation: jsonResponse(401, { error: { message: 'Incorrect API key provided.' } }) }
        });

        assert.strictEqual(result.ok, false);
        assert.strictEqual(result.cancelled, false);
        assert.ok(result.message.includes('HTTP 401'));
        assert.ok(result.message.includes('Set Up AI Provider'));
    });

    test('explains an unreachable server', async () => {
        const result = await checkAiConnection({
            settings,
            keys: createKeys('sk-abc'),
            providerOptions: { fetchImplementation: (async () => { throw new TypeError('fetch failed'); }) as typeof fetch }
        });

        assert.strictEqual(result.ok, false);
        assert.ok(result.message.includes('Could not reach api.openai.com'));
    });

    test('says what is missing before contacting the server', async () => {
        let calls = 0;
        const fetchImplementation = (async () => {
            calls++;
            return new Response('{}');
        }) as typeof fetch;

        const result = await checkAiConnection({ settings, keys: createKeys(), providerOptions: { fetchImplementation } });

        assert.strictEqual(result.ok, false);
        assert.strictEqual(result.message, 'No API key is stored for OpenAI. Run Set Up AI Provider to add one.');
        assert.strictEqual(calls, 0);
    });

    test('flags a cancelled test so that it is not shown as a failure', async () => {
        const controller = new AbortController();
        controller.abort();

        const result = await checkAiConnection(
            { settings, keys: createKeys('sk-abc'), providerOptions: { fetchImplementation: jsonResponse(200, {}) } },
            controller.signal
        );

        assert.strictEqual(result.ok, false);
        assert.strictEqual(result.cancelled, true);
    });

    test('sends a small request without the key in the body', async () => {
        const bodies: string[] = [];
        const fetchImplementation = (async (_input: string | URL | Request, init?: RequestInit) => {
            bodies.push(String(init?.body));
            return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
        }) as typeof fetch;

        await checkAiConnection({ settings, keys: createKeys('sk-secret-key'), providerOptions: { fetchImplementation } });

        assert.strictEqual(bodies.length, 1);
        assert.ok(!bodies[0].includes('sk-secret-key'));
        assert.deepStrictEqual(JSON.parse(bodies[0]), {
            model: 'gpt-4o-mini',
            messages: [{ role: 'user', content: 'Reply with the word ok.' }],
            max_completion_tokens: 256
        });
    });
});
