import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { AiConsent } from '../../../ai/ai-consent';
import type { AiDisclosure, StateStore } from '../../../ai/ai-consent';
import type { AiSettings } from '../../../ai/ai-connection';
import type { AiProviderId } from '../../../ai/ai-providers';
import { removeAiApiKey, setUpAiProvider } from '../../../ai/ai-setup';
import type { AiConfigurationStore, AiConfigurationValues, AiSetupDependencies, AiSetupUi, ApiKeyPrompt, Validator } from '../../../ai/ai-setup';
import { ApiKeyStore } from '../../../ai/api-key-store';
import type { SecretStore } from '../../../ai/api-key-store';

const CANCEL = Symbol('cancel');

type Answer<T> = T | typeof CANCEL;

interface Answers {
    provider?: Answer<AiProviderId>;
    baseUrl?: Answer<string>;
    model?: Answer<string>;
    disclosure?: boolean;
    apiKey?: Answer<string>;
    removal?: boolean;
}

class ScriptedUi implements AiSetupUi {
    public readonly calls: string[] = [];
    public readonly messages: string[] = [];
    public lastDisclosure: AiDisclosure | undefined;
    public lastKeyPrompt: ApiKeyPrompt | undefined;
    public lastKeyValidator: Validator | undefined;
    public lastBaseUrlValidator: Validator | undefined;
    public initialBaseUrl: string | undefined;
    public initialModel: string | undefined;
    public currentProviderOffered: AiProviderId | undefined;

    public constructor(private readonly answers: Answers) {}

    public async pickProvider(_providers: unknown, currentId: AiProviderId | undefined): Promise<AiProviderId | undefined> {
        this.calls.push('provider');
        this.currentProviderOffered = currentId;

        return this.answer(this.answers.provider);
    }

    public async inputBaseUrl(initialValue: string | undefined, _example: string | undefined, validate: Validator): Promise<string | undefined> {
        this.calls.push('baseUrl');
        this.initialBaseUrl = initialValue;
        this.lastBaseUrlValidator = validate;

        return this.answer(this.answers.baseUrl);
    }

    public async inputModel(initialValue: string | undefined): Promise<string | undefined> {
        this.calls.push('model');
        this.initialModel = initialValue;

        return this.answer(this.answers.model);
    }

    public async confirmDisclosure(disclosure: AiDisclosure): Promise<boolean> {
        this.calls.push('disclosure');
        this.lastDisclosure = disclosure;

        return this.answers.disclosure ?? true;
    }

    public async inputApiKey(prompt: ApiKeyPrompt, validate: Validator): Promise<string | undefined> {
        this.calls.push('apiKey');
        this.lastKeyPrompt = prompt;
        this.lastKeyValidator = validate;

        return this.answer(this.answers.apiKey);
    }

    public async confirmRemoval(): Promise<boolean> {
        this.calls.push('removal');

        return this.answers.removal ?? true;
    }

    public showInformation(message: string): void {
        this.messages.push(message);
    }

    private answer<T>(value: Answer<T> | undefined): T | undefined {
        return value === CANCEL || value === undefined ? undefined : value;
    }
}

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

class InMemoryState implements StateStore {
    public readonly values = new Map<string, unknown>();

    public get<T>(key: string, defaultValue: T): T {
        return this.values.has(key) ? this.values.get(key) as T : defaultValue;
    }

    public async update(key: string, value: unknown): Promise<void> {
        this.values.set(key, value);
    }
}

class InMemoryConfiguration implements AiConfigurationStore {
    public readonly writes: AiConfigurationValues[] = [];

    public constructor(public settings: AiSettings = {}) {}

    public read(): AiSettings {
        return { ...this.settings };
    }

    public async write(values: AiConfigurationValues): Promise<void> {
        this.writes.push(values);
        this.settings = { ...this.settings, provider: values.provider, model: values.model, ...(values.baseUrl === undefined ? {} : { baseUrl: values.baseUrl }) };
    }
}

interface Harness {
    ui: ScriptedUi;
    configuration: InMemoryConfiguration;
    secrets: InMemorySecrets;
    state: InMemoryState;
    dependencies: AiSetupDependencies;
}

function createHarness(answers: Answers, settings: AiSettings = {}): Harness {
    const ui = new ScriptedUi(answers);
    const configuration = new InMemoryConfiguration(settings);
    const secrets = new InMemorySecrets();
    const state = new InMemoryState();

    return {
        ui,
        configuration,
        secrets,
        state,
        dependencies: { ui, configuration, keys: new ApiKeyStore(secrets), consent: new AiConsent(state) }
    };
}

function assertNothingChanged(harness: Harness): void {
    assert.deepStrictEqual(harness.configuration.writes, []);
    assert.strictEqual(harness.secrets.values.size, 0);
    assert.strictEqual(harness.state.values.size, 0);
}

suite('AI provider setup', () => {
    test('saves the OpenAI provider, model and key and records consent', async () => {
        const harness = createHarness({ provider: 'openai', model: ' gpt-4o-mini ', apiKey: ' sk-abc ' });

        const outcome = await setUpAiProvider(harness.dependencies);

        assert.strictEqual(outcome, 'saved');
        assert.deepStrictEqual(harness.ui.calls, ['provider', 'model', 'disclosure', 'apiKey']);
        assert.deepStrictEqual(harness.configuration.writes, [{ provider: 'openai', model: 'gpt-4o-mini' }]);
        assert.deepStrictEqual([...harness.secrets.values], [['dependencyAdvisor.apiKey.openai', 'sk-abc']]);
        assert.strictEqual(new AiConsent(harness.state).has('api.openai.com'), true);
        assert.deepStrictEqual(harness.ui.messages, ['The AI provider is set to OpenAI with the model gpt-4o-mini.']);
        assert.strictEqual(harness.ui.lastDisclosure?.message.includes('to api.openai.com.'), true);
        assert.deepStrictEqual(harness.ui.lastKeyPrompt, { providerLabel: 'OpenAI', required: true, hasStoredKey: false });
    });

    test('saves an OpenAI-compatible server with a cleaned up address and no key', async () => {
        const harness = createHarness({ provider: 'openai-compatible', baseUrl: 'http://localhost:11434/v1/', model: 'llama3.1:8b', apiKey: '' });

        const outcome = await setUpAiProvider(harness.dependencies);

        assert.strictEqual(outcome, 'saved');
        assert.deepStrictEqual(harness.ui.calls, ['provider', 'baseUrl', 'model', 'disclosure', 'apiKey']);
        assert.deepStrictEqual(harness.configuration.writes, [{ provider: 'openai-compatible', model: 'llama3.1:8b', baseUrl: 'http://localhost:11434/v1' }]);
        assert.strictEqual(harness.secrets.values.size, 0);
        assert.strictEqual(new AiConsent(harness.state).has('localhost:11434'), true);
        assert.ok(harness.ui.lastDisclosure?.message.includes('That address is on your own computer'));
        assert.deepStrictEqual(harness.ui.lastKeyPrompt, { providerLabel: 'OpenAI-compatible server', required: false, hasStoredKey: false });
    });

    test('stores the key of an OpenAI-compatible server when one is entered', async () => {
        const harness = createHarness({ provider: 'openai-compatible', baseUrl: 'https://openrouter.ai/api/v1', model: 'some/model', apiKey: 'sk-or-1' });

        await setUpAiProvider(harness.dependencies);

        assert.deepStrictEqual([...harness.secrets.values], [['dependencyAdvisor.apiKey.openai-compatible', 'sk-or-1']]);
    });

    test('does not ask for the disclosure again for a host that was accepted before', async () => {
        const harness = createHarness({ provider: 'openai', model: 'gpt-4o-mini', apiKey: 'sk-abc' });
        await new AiConsent(harness.state).grant('api.openai.com');

        await setUpAiProvider(harness.dependencies);

        assert.deepStrictEqual(harness.ui.calls, ['provider', 'model', 'apiKey']);
    });

    test('changes nothing when the first step is cancelled', async () => {
        const harness = createHarness({ provider: CANCEL });

        assert.strictEqual(await setUpAiProvider(harness.dependencies), 'cancelled');
        assert.deepStrictEqual(harness.ui.calls, ['provider']);
        assertNothingChanged(harness);
    });

    test('changes nothing when the address is cancelled', async () => {
        const harness = createHarness({ provider: 'openai-compatible', baseUrl: CANCEL, model: 'model', apiKey: 'sk-abc' });

        assert.strictEqual(await setUpAiProvider(harness.dependencies), 'cancelled');
        assert.deepStrictEqual(harness.ui.calls, ['provider', 'baseUrl']);
        assertNothingChanged(harness);
    });

    test('changes nothing when the model is cancelled', async () => {
        const harness = createHarness({ provider: 'openai', model: CANCEL, apiKey: 'sk-abc' });

        assert.strictEqual(await setUpAiProvider(harness.dependencies), 'cancelled');
        assert.deepStrictEqual(harness.ui.calls, ['provider', 'model']);
        assertNothingChanged(harness);
    });

    test('changes nothing when the disclosure is declined', async () => {
        const harness = createHarness({ provider: 'openai', model: 'gpt-4o-mini', disclosure: false, apiKey: 'sk-abc' });

        assert.strictEqual(await setUpAiProvider(harness.dependencies), 'cancelled');
        assert.deepStrictEqual(harness.ui.calls, ['provider', 'model', 'disclosure']);
        assertNothingChanged(harness);
    });

    test('changes nothing when the key is cancelled', async () => {
        const harness = createHarness({ provider: 'openai', model: 'gpt-4o-mini', apiKey: CANCEL });

        assert.strictEqual(await setUpAiProvider(harness.dependencies), 'cancelled');
        assert.deepStrictEqual(harness.ui.calls, ['provider', 'model', 'disclosure', 'apiKey']);
        assertNothingChanged(harness);
    });

    test('requires a key for OpenAI when none is stored', async () => {
        const fresh = createHarness({ provider: 'openai', model: 'gpt-4o-mini', apiKey: 'sk-abc' });

        await setUpAiProvider(fresh.dependencies);

        assert.strictEqual(fresh.ui.lastKeyValidator?.(''), 'Enter an API key.');
        assert.strictEqual(fresh.ui.lastKeyValidator?.('sk abc') !== undefined, true);
        assert.strictEqual(fresh.ui.lastKeyValidator?.('sk-abc'), undefined);
    });

    test('allows an empty key for OpenAI when one is already stored and keeps it', async () => {
        const harness = createHarness({ provider: 'openai', model: 'gpt-4o-mini', apiKey: '' });
        harness.secrets.values.set('dependencyAdvisor.apiKey.openai', 'sk-existing');

        const outcome = await setUpAiProvider(harness.dependencies);

        assert.strictEqual(outcome, 'saved');
        assert.strictEqual(harness.ui.lastKeyPrompt?.hasStoredKey, true);
        assert.strictEqual(harness.ui.lastKeyValidator?.(''), undefined);
        assert.strictEqual(harness.secrets.values.get('dependencyAdvisor.apiKey.openai'), 'sk-existing');
    });

    test('allows an empty key for an OpenAI-compatible server', async () => {
        const harness = createHarness({ provider: 'openai-compatible', baseUrl: 'http://localhost:1234/v1', model: 'model', apiKey: '' });

        await setUpAiProvider(harness.dependencies);

        assert.strictEqual(harness.ui.lastKeyValidator?.(''), undefined);
    });

    test('validates the address that is typed in', async () => {
        const harness = createHarness({ provider: 'openai-compatible', baseUrl: 'http://localhost:1234/v1', model: 'model', apiKey: '' });

        await setUpAiProvider(harness.dependencies);

        assert.strictEqual(harness.ui.lastBaseUrlValidator?.('http://localhost:1234/v1'), undefined);
        assert.notStrictEqual(harness.ui.lastBaseUrlValidator?.('http://example.com/v1'), undefined);
    });

    test('offers the saved values again only for the same provider', async () => {
        const settings: AiSettings = { provider: 'openai-compatible', model: 'llama3.1:8b', baseUrl: 'http://localhost:11434/v1' };

        const same = createHarness({ provider: 'openai-compatible', baseUrl: 'http://localhost:11434/v1', model: 'llama3.1:8b', apiKey: '' }, settings);
        await setUpAiProvider(same.dependencies);

        assert.strictEqual(same.ui.currentProviderOffered, 'openai-compatible');
        assert.strictEqual(same.ui.initialBaseUrl, 'http://localhost:11434/v1');
        assert.strictEqual(same.ui.initialModel, 'llama3.1:8b');

        const different = createHarness({ provider: 'openai', model: 'gpt-4o-mini', apiKey: 'sk-abc' }, settings);
        await setUpAiProvider(different.dependencies);

        assert.strictEqual(different.ui.initialModel, undefined);
    });

    test('does not overwrite the saved address when switching to OpenAI', async () => {
        const harness = createHarness({ provider: 'openai', model: 'gpt-4o-mini', apiKey: 'sk-abc' }, { provider: 'openai-compatible', model: 'llama3.1:8b', baseUrl: 'http://localhost:11434/v1' });

        await setUpAiProvider(harness.dependencies);

        assert.strictEqual(harness.configuration.settings.baseUrl, 'http://localhost:11434/v1');
    });

    test('passes a failure to save the settings on to the caller', async () => {
        const harness = createHarness({ provider: 'openai', model: 'gpt-4o-mini', apiKey: 'sk-abc' });
        harness.configuration.write = async () => {
            throw new Error('settings are read only');
        };

        await assert.rejects(setUpAiProvider(harness.dependencies), /settings are read only/);
        assert.strictEqual(new AiConsent(harness.state).has('api.openai.com'), false);
        assert.strictEqual(harness.ui.messages.length, 0);
    });
});

suite('AI API key removal', () => {
    test('removes the stored key of the configured provider', async () => {
        const harness = createHarness({ removal: true }, { provider: 'openai-compatible' });
        harness.secrets.values.set('dependencyAdvisor.apiKey.openai-compatible', 'sk-one');
        harness.secrets.values.set('dependencyAdvisor.apiKey.openai', 'sk-two');

        const outcome = await removeAiApiKey(harness.dependencies);

        assert.strictEqual(outcome, 'removed');
        assert.deepStrictEqual([...harness.secrets.values], [['dependencyAdvisor.apiKey.openai', 'sk-two']]);
        assert.deepStrictEqual(harness.ui.messages, ['The stored API key for OpenAI-compatible server was removed.']);
    });

    test('uses OpenAI when no provider is configured', async () => {
        const harness = createHarness({ removal: true });
        harness.secrets.values.set('dependencyAdvisor.apiKey.openai', 'sk-one');

        assert.strictEqual(await removeAiApiKey(harness.dependencies), 'removed');
        assert.strictEqual(harness.secrets.values.size, 0);
    });

    test('keeps the key when removal is not confirmed', async () => {
        const harness = createHarness({ removal: false });
        harness.secrets.values.set('dependencyAdvisor.apiKey.openai', 'sk-one');

        assert.strictEqual(await removeAiApiKey(harness.dependencies), 'cancelled');
        assert.strictEqual(harness.secrets.values.size, 1);
        assert.deepStrictEqual(harness.ui.messages, []);
    });

    test('says so when there is no stored key', async () => {
        const harness = createHarness({ removal: true });

        assert.strictEqual(await removeAiApiKey(harness.dependencies), 'none-stored');
        assert.deepStrictEqual(harness.ui.calls, []);
        assert.deepStrictEqual(harness.ui.messages, ['There is no stored API key to remove.']);
    });

    test('says so when the configured provider is not supported', async () => {
        const harness = createHarness({ removal: true }, { provider: 'unknown' });

        assert.strictEqual(await removeAiApiKey(harness.dependencies), 'none-stored');
    });
});
