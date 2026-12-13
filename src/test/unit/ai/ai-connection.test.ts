import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { MAX_MODEL_NAME_LENGTH, parseBaseUrl, resolveAiConnection, validateModelName } from '../../../ai/ai-connection';

suite('AI base URL', () => {
    test('accepts an https address and removes trailing slashes', () => {
        assert.deepStrictEqual(parseBaseUrl(' https://api.example.com/v1/ '), {
            ok: true,
            baseUrl: 'https://api.example.com/v1',
            host: 'api.example.com',
            isLocal: false
        });
    });

    test('keeps the port in the host and removes the root slash', () => {
        assert.deepStrictEqual(parseBaseUrl('https://example.com:8443/'), {
            ok: true,
            baseUrl: 'https://example.com:8443',
            host: 'example.com:8443',
            isLocal: false
        });
    });

    test('accepts http for servers on this computer', () => {
        for (const address of ['http://localhost:11434/v1', 'http://127.0.0.1:1234/v1', 'http://127.1.2.3/v1', 'http://[::1]:8080/v1', 'http://LOCALHOST/v1']) {
            const result = parseBaseUrl(address);

            assert.ok(result.ok, address);
            assert.ok(result.isLocal, address);
        }
    });

    test('rejects http for other servers', () => {
        for (const address of ['http://example.com/v1', 'http://192.168.1.20:11434/v1', 'http://localhost.example.com/v1', 'http://127.example.com/v1', 'http://10.0.0.1/v1']) {
            const result = parseBaseUrl(address);

            assert.ok(!result.ok, address);
        }
    });

    test('marks https servers on this computer as local', () => {
        const result = parseBaseUrl('https://localhost:8443/v1');

        assert.ok(result.ok && result.isLocal);
    });

    test('rejects other schemes', () => {
        assert.ok(!parseBaseUrl('ftp://example.com/v1').ok);
        assert.ok(!parseBaseUrl('file:///etc/passwd').ok);
    });

    test('rejects addresses that contain credentials, a query string or a fragment', () => {
        assert.ok(!parseBaseUrl('https://user:secret@example.com/v1').ok);
        assert.ok(!parseBaseUrl('https://user@example.com/v1').ok);
        assert.ok(!parseBaseUrl('https://example.com/v1?key=abc').ok);
        assert.ok(!parseBaseUrl('https://example.com/v1#section').ok);
    });

    test('rejects empty and malformed addresses with a message', () => {
        const empty = parseBaseUrl('   ');
        const malformed = parseBaseUrl('example.com/v1');

        assert.ok(!empty.ok && empty.error.length > 0);
        assert.ok(!malformed.ok && malformed.error.includes('scheme'));
    });
});

suite('AI model name', () => {
    test('accepts a normal model name', () => {
        assert.strictEqual(validateModelName('gpt-4o-mini'), undefined);
        assert.strictEqual(validateModelName('llama3.1:8b'), undefined);
        assert.strictEqual(validateModelName('  meta-llama/llama-3  '), undefined);
    });

    test('rejects empty names, spaces and control characters', () => {
        assert.notStrictEqual(validateModelName(''), undefined);
        assert.notStrictEqual(validateModelName('   '), undefined);
        assert.notStrictEqual(validateModelName('two words'), undefined);
        assert.notStrictEqual(validateModelName('line\nbreak'), undefined);
    });

    test('rejects names that are too long', () => {
        assert.strictEqual(validateModelName('m'.repeat(MAX_MODEL_NAME_LENGTH)), undefined);
        assert.notStrictEqual(validateModelName('m'.repeat(MAX_MODEL_NAME_LENGTH + 1)), undefined);
    });
});

suite('AI connection', () => {
    test('uses the fixed address of the OpenAI provider and ignores the saved address', () => {
        const result = resolveAiConnection({ provider: 'openai', model: ' gpt-4o-mini ', baseUrl: 'https://attacker.example.com/v1' });

        assert.ok(result.ok);
        assert.strictEqual(result.connection.baseUrl, 'https://api.openai.com/v1');
        assert.strictEqual(result.connection.host, 'api.openai.com');
        assert.strictEqual(result.connection.model, 'gpt-4o-mini');
        assert.strictEqual(result.connection.isLocal, false);
        assert.strictEqual(result.connection.provider.id, 'openai');
    });

    test('defaults to the OpenAI provider', () => {
        const result = resolveAiConnection({ model: 'gpt-4o-mini' });

        assert.ok(result.ok);
        assert.strictEqual(result.connection.provider.id, 'openai');
    });

    test('uses the saved address for an OpenAI-compatible server', () => {
        const result = resolveAiConnection({ provider: 'openai-compatible', model: 'llama3.1:8b', baseUrl: 'http://localhost:11434/v1/' });

        assert.ok(result.ok);
        assert.strictEqual(result.connection.baseUrl, 'http://localhost:11434/v1');
        assert.strictEqual(result.connection.isLocal, true);
    });

    test('reports a missing address for an OpenAI-compatible server', () => {
        const result = resolveAiConnection({ provider: 'openai-compatible', model: 'llama3.1:8b' });

        assert.ok(!result.ok);
        assert.strictEqual(result.problems.length, 1);
    });

    test('reports an unsupported provider', () => {
        const result = resolveAiConnection({ provider: 'unknown', model: 'model' });

        assert.ok(!result.ok);
        assert.deepStrictEqual(result.problems, ['The AI provider "unknown" is not supported.']);
    });

    test('reports every problem at once', () => {
        const result = resolveAiConnection({ provider: 'openai-compatible', model: '', baseUrl: 'http://example.com' });

        assert.ok(!result.ok);
        assert.strictEqual(result.problems.length, 2);
    });
});
