import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { ApiKeyStore, MAX_API_KEY_LENGTH, validateApiKey } from '../../../ai/api-key-store';
import type { SecretStore } from '../../../ai/api-key-store';

class InMemorySecrets implements SecretStore {
    public readonly values = new Map<string, string>();

    public async get(key: string): Promise<string | undefined> {
        return this.values.get(key);
    }

    public async store(key: string, value: string): Promise<void> {
        this.values.set(key, value);
    }

    public async delete(key: string): Promise<void> {
        this.values.delete(key);
    }
}

suite('API key validation', () => {
    test('accepts a normal key', () => {
        assert.strictEqual(validateApiKey('sk-proj-abc123_DEF'), undefined);
        assert.strictEqual(validateApiKey('  sk-abc  '), undefined);
    });

    test('rejects empty keys', () => {
        assert.notStrictEqual(validateApiKey(''), undefined);
        assert.notStrictEqual(validateApiKey('   '), undefined);
    });

    test('rejects keys with spaces or line breaks inside', () => {
        assert.notStrictEqual(validateApiKey('sk abc'), undefined);
        assert.notStrictEqual(validateApiKey('sk-abc\ndef'), undefined);
        assert.notStrictEqual(validateApiKey('sk-abc\u0000'), undefined);
    });

    test('rejects keys that are too long', () => {
        assert.strictEqual(validateApiKey('k'.repeat(MAX_API_KEY_LENGTH)), undefined);
        assert.notStrictEqual(validateApiKey('k'.repeat(MAX_API_KEY_LENGTH + 1)), undefined);
    });

    test('does not repeat the key in its messages', () => {
        const message = validateApiKey('secret value with spaces');

        assert.ok(message !== undefined && !message.includes('secret'));
    });
});

suite('API key store', () => {
    test('stores a trimmed key under a name for its provider', async () => {
        const secrets = new InMemorySecrets();
        const store = new ApiKeyStore(secrets);

        await store.set('openai', '  sk-abc  ');

        assert.deepStrictEqual([...secrets.values], [['dependencyAdvisor.apiKey.openai', 'sk-abc']]);
        assert.strictEqual(await store.get('openai'), 'sk-abc');
        assert.strictEqual(await store.has('openai'), true);
    });

    test('keeps a separate key for each provider', async () => {
        const store = new ApiKeyStore(new InMemorySecrets());

        await store.set('openai', 'sk-one');
        await store.set('openai-compatible', 'sk-two');
        await store.delete('openai');

        assert.strictEqual(await store.get('openai'), undefined);
        assert.strictEqual(await store.get('openai-compatible'), 'sk-two');
    });

    test('replaces an existing key', async () => {
        const store = new ApiKeyStore(new InMemorySecrets());

        await store.set('openai', 'sk-old');
        await store.set('openai', 'sk-new');

        assert.strictEqual(await store.get('openai'), 'sk-new');
    });

    test('rejects an invalid key without storing anything', async () => {
        const secrets = new InMemorySecrets();
        const store = new ApiKeyStore(secrets);

        await assert.rejects(store.set('openai', 'not valid'), /cannot contain spaces/);
        await assert.rejects(store.set('openai', ''), /Enter an API key/);

        assert.strictEqual(secrets.values.size, 0);
    });

    test('reports no key when nothing is stored or the stored value is empty', async () => {
        const secrets = new InMemorySecrets();
        const store = new ApiKeyStore(secrets);

        assert.strictEqual(await store.get('openai'), undefined);
        assert.strictEqual(await store.has('openai'), false);

        secrets.values.set('dependencyAdvisor.apiKey.openai', '');

        assert.strictEqual(await store.get('openai'), undefined);
        assert.strictEqual(await store.has('openai'), false);
    });

    test('does nothing when deleting a key that is not stored', async () => {
        const store = new ApiKeyStore(new InMemorySecrets());

        await store.delete('openai');

        assert.strictEqual(await store.has('openai'), false);
    });
});
