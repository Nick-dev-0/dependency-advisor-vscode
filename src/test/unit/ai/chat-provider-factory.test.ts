import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { ApiKeyStore } from '../../../ai/api-key-store';
import { createChatProvider, prepareChatProvider } from '../../../ai/chat-provider-factory';
import { resolveAiConnection } from '../../../ai/ai-connection';
import { InMemorySecretStore } from './test-http-server';

interface Captured {
    url: string;
    headers: Record<string, string>;
    body: Record<string, unknown>;
}

function createRecordingFetch(): { fetchImplementation: typeof fetch; captured: Captured[] } {
    const captured: Captured[] = [];

    const fetchImplementation = (async (input: string | URL | Request, init?: RequestInit) => {
        captured.push({
            url: String(input),
            headers: init?.headers as Record<string, string>,
            body: JSON.parse(String(init?.body)) as Record<string, unknown>
        });

        return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }), { status: 200 });
    }) as typeof fetch;

    return { fetchImplementation, captured };
}

function createKeys(values: Record<string, string> = {}): ApiKeyStore {
    const secrets = new InMemorySecretStore();

    for (const [name, value] of Object.entries(values)) {
        secrets.values.set(name, value);
    }

    return new ApiKeyStore(secrets);
}

suite('Chat provider factory', () => {
    test('creates an OpenAI provider that uses the fixed OpenAI address and the key', async () => {
        const { fetchImplementation, captured } = createRecordingFetch();
        const resolved = resolveAiConnection({ provider: 'openai', model: 'gpt-4o-mini' });
        assert.ok(resolved.ok);

        const provider = createChatProvider(resolved.connection, 'sk-abc', { fetchImplementation });
        await provider.complete({ messages: [{ role: 'user', content: 'Hi' }], maxOutputTokens: 50 });

        assert.strictEqual(provider.id, 'openai');
        assert.strictEqual(provider.displayName, 'OpenAI');
        assert.strictEqual(captured[0].url, 'https://api.openai.com/v1/chat/completions');
        assert.strictEqual(captured[0].headers.Authorization, 'Bearer sk-abc');
        assert.strictEqual(captured[0].body.max_completion_tokens, 50);
    });

    test('creates a compatible provider that uses the saved address and classic options', async () => {
        const { fetchImplementation, captured } = createRecordingFetch();
        const resolved = resolveAiConnection({ provider: 'openai-compatible', model: 'llama3.1:8b', baseUrl: 'http://localhost:11434/v1' });
        assert.ok(resolved.ok);

        const provider = createChatProvider(resolved.connection, undefined, { fetchImplementation });
        await provider.complete({ messages: [{ role: 'user', content: 'Hi' }], maxOutputTokens: 50 });

        assert.strictEqual(captured[0].url, 'http://localhost:11434/v1/chat/completions');
        assert.strictEqual(captured[0].headers.Authorization, undefined);
        assert.strictEqual(captured[0].body.max_tokens, 50);
        assert.strictEqual(captured[0].body.model, 'llama3.1:8b');
    });
});

suite('Preparing a chat provider', () => {
    test('reads the stored key for the configured provider', async () => {
        const { fetchImplementation, captured } = createRecordingFetch();
        const keys = createKeys({ 'dependencyAdvisor.apiKey.openai': 'sk-stored', 'dependencyAdvisor.apiKey.openai-compatible': 'sk-other' });

        const result = await prepareChatProvider({ provider: 'openai', model: 'gpt-4o-mini' }, keys, { fetchImplementation });

        assert.ok(result.ok);
        assert.strictEqual(result.prepared.connection.model, 'gpt-4o-mini');

        await result.prepared.provider.complete({ messages: [{ role: 'user', content: 'Hi' }] });

        assert.strictEqual(captured[0].headers.Authorization, 'Bearer sk-stored');
    });

    test('asks for a key when OpenAI has none', async () => {
        const result = await prepareChatProvider({ provider: 'openai', model: 'gpt-4o-mini' }, createKeys());

        assert.ok(!result.ok);
        assert.deepStrictEqual(result.problems, ['No API key is stored for OpenAI. Run Set Up AI Provider to add one.']);
    });

    test('works without a key for a compatible server', async () => {
        const result = await prepareChatProvider({ provider: 'openai-compatible', model: 'llama3.1:8b', baseUrl: 'http://localhost:11434/v1' }, createKeys());

        assert.ok(result.ok);
    });

    test('lists problems with the settings and points to the setup command', async () => {
        const result = await prepareChatProvider({ provider: 'openai-compatible' }, createKeys());

        assert.ok(!result.ok);
        assert.strictEqual(result.problems.length, 3);
        assert.strictEqual(result.problems[2], 'Run Set Up AI Provider to fix these settings.');
    });

    test('does not read any key when the settings are invalid', async () => {
        let reads = 0;
        const keys = new ApiKeyStore({
            get: async () => {
                reads++;
                return 'sk-abc';
            },
            store: async () => undefined,
            delete: async () => undefined
        });

        await prepareChatProvider({ provider: 'unknown', model: 'x' }, keys);

        assert.strictEqual(reads, 0);
    });

    test('sends the reasoning effort only when it is set', async () => {
        const { fetchImplementation, captured } = createRecordingFetch();
        const withEffort = resolveAiConnection({ provider: 'openai', model: 'm', reasoningEffort: 'low' });
        const without = resolveAiConnection({ provider: 'openai', model: 'm' });
        assert.ok(withEffort.ok && without.ok);

        await createChatProvider(withEffort.connection, 'sk-abc', { fetchImplementation }).complete({ messages: [{ role: 'user', content: 'Hi' }] });
        await createChatProvider(without.connection, 'sk-abc', { fetchImplementation }).complete({ messages: [{ role: 'user', content: 'Hi' }] });

        assert.strictEqual(captured[0].body.reasoning_effort, 'low');
        assert.ok(!('reasoning_effort' in captured[1].body));
    });
});

suite('Chat provider factory for Anthropic', () => {
    test('talks to the Anthropic messages endpoint with the stored key', async () => {
        const captured: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
        const fetchImplementation = (async (input: string | URL | Request, init?: RequestInit) => {
            captured.push({ url: String(input), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) as Record<string, unknown> });

            return Response.json({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
        }) as typeof fetch;
        const prepared = await prepareChatProvider({ provider: 'anthropic', model: 'claude-sonnet-5-5', reasoningEffort: 'high' }, createKeys({ 'dependencyAdvisor.apiKey.anthropic': 'sk-ant-key-123456' }), { fetchImplementation });

        assert.ok(prepared.ok);
        assert.strictEqual(prepared.prepared.provider.displayName, 'Anthropic');
        assert.strictEqual((await prepared.prepared.provider.complete({ messages: [{ role: 'user', content: 'hi' }] })).content, 'ok');
        assert.strictEqual(captured[0].url, 'https://api.anthropic.com/v1/messages');
        assert.strictEqual(captured[0].headers['x-api-key'], 'sk-ant-key-123456');
        assert.strictEqual('reasoning_effort' in captured[0].body, false);
    });

    test('asks for a key when none is stored', async () => {
        const prepared = await prepareChatProvider({ provider: 'anthropic', model: 'claude-sonnet-5-5' }, createKeys());

        assert.ok(!prepared.ok);
        assert.deepStrictEqual(prepared.problems, ['No API key is stored for Anthropic. Run Set Up AI Provider to add one.']);
    });

    test('ignores the saved address and the reasoning effort', () => {
        const resolved = resolveAiConnection({ provider: 'anthropic', model: 'claude-sonnet-5-5', baseUrl: 'http://evil.example/v1', reasoningEffort: 'high' });

        assert.ok(resolved.ok);
        assert.strictEqual(resolved.connection.baseUrl, 'https://api.anthropic.com');
        assert.strictEqual(resolved.connection.host, 'api.anthropic.com');
        assert.strictEqual(resolved.connection.isLocal, false);
        assert.strictEqual('reasoningEffort' in resolved.connection, false);
        assert.ok(createChatProvider(resolved.connection, 'k').id === 'anthropic');
    });
});
