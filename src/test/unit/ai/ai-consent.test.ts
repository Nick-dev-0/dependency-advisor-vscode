import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { AiConsent, createAiDisclosure, REPOSITORY_URL } from '../../../ai/ai-consent';
import type { StateStore } from '../../../ai/ai-consent';

class InMemoryState implements StateStore {
    public readonly values = new Map<string, unknown>();

    public get<T>(key: string, defaultValue: T): T {
        return this.values.has(key) ? this.values.get(key) as T : defaultValue;
    }

    public async update(key: string, value: unknown): Promise<void> {
        this.values.set(key, value);
    }
}

suite('AI disclosure', () => {
    test('explains where the key is stored and where the data goes', () => {
        const disclosure = createAiDisclosure({ host: 'api.openai.com', isLocal: false, apiKeyRequired: true });

        assert.strictEqual(disclosure.message, [
            'Your API key is stored encrypted on this computer through VS Code.',
            'Dependency Advisor has no server, so your question and a short summary of your project go straight from your computer to api.openai.com.'
        ].join(' '));
    });

    test('mentions that the code can be read', () => {
        const disclosure = createAiDisclosure({ host: 'api.openai.com', isLocal: false, apiKeyRequired: true });

        assert.ok(disclosure.detail.includes('source code is available'));
        assert.ok(disclosure.detail.includes('PolyForm Noncommercial License'));
        assert.strictEqual(disclosure.repositoryUrl, REPOSITORY_URL);
    });

    test('says the key is optional when the server may not need one', () => {
        const disclosure = createAiDisclosure({ host: 'openrouter.ai', isLocal: false, apiKeyRequired: false });

        assert.ok(disclosure.message.startsWith('If you add an API key, it is stored encrypted'));
    });

    test('says the data stays on this computer for a local server', () => {
        const disclosure = createAiDisclosure({ host: 'localhost:11434', isLocal: true, apiKeyRequired: false });

        assert.ok(disclosure.message.includes('localhost:11434'));
        assert.ok(disclosure.message.includes('That address is on your own computer'));
        assert.ok(!disclosure.message.includes('has no server'));
    });

    test('uses plain sentences without colons, dashes or brackets', () => {
        for (const isLocal of [true, false]) {
            for (const apiKeyRequired of [true, false]) {
                const disclosure = createAiDisclosure({ host: 'example.com', isLocal, apiKeyRequired });

                for (const text of [disclosure.message, disclosure.detail]) {
                    assert.ok(!/[:()\u2013\u2014]|\s-\s|\w-\w/.test(text), text);
                }
            }
        }
    });
});

suite('AI consent', () => {
    test('has no consent until it is granted', () => {
        assert.strictEqual(new AiConsent(new InMemoryState()).has('api.openai.com'), false);
    });

    test('remembers a granted host regardless of letter case', async () => {
        const consent = new AiConsent(new InMemoryState());

        await consent.grant('API.OpenAI.com');

        assert.strictEqual(consent.has('api.openai.com'), true);
        assert.strictEqual(consent.has('API.OPENAI.COM'), true);
        assert.strictEqual(consent.has('openrouter.ai'), false);
    });

    test('does not store the same host twice', async () => {
        const state = new InMemoryState();
        const consent = new AiConsent(state);

        await consent.grant('api.openai.com');
        await consent.grant('api.openai.com');
        await consent.grant('openrouter.ai');

        assert.deepStrictEqual(state.values.get('dependencyAdvisor.ai.consentedHosts'), ['api.openai.com', 'openrouter.ai']);
    });

    test('ignores stored values that are not a list of text', async () => {
        const state = new InMemoryState();
        state.values.set('dependencyAdvisor.ai.consentedHosts', 'api.openai.com');
        const consent = new AiConsent(state);

        assert.strictEqual(consent.has('api.openai.com'), false);

        state.values.set('dependencyAdvisor.ai.consentedHosts', ['api.openai.com', 42, null]);

        assert.strictEqual(consent.has('api.openai.com'), true);

        await consent.grant('openrouter.ai');

        assert.deepStrictEqual(state.values.get('dependencyAdvisor.ai.consentedHosts'), ['api.openai.com', 'openrouter.ai']);
    });
});
