import { createAiDisclosure } from './ai-consent';
import type { AiConsent, AiDisclosure } from './ai-consent';
import { parseBaseUrl, validateModelName } from './ai-connection';
import type { AiSettings } from './ai-connection';
import { AI_PROVIDERS, findAiProvider } from './ai-providers';
import type { AiProviderDescriptor, AiProviderId } from './ai-providers';
import { validateApiKey } from './api-key-store';
import type { ApiKeyStore } from './api-key-store';

export type Validator = (value: string) => string | undefined;

export interface ApiKeyPrompt {
    providerLabel: string;
    required: boolean;
    hasStoredKey: boolean;
}

export interface AiSetupUi {
    pickProvider(providers: readonly AiProviderDescriptor[], currentId: AiProviderId | undefined): Promise<AiProviderId | undefined>;
    inputBaseUrl(initialValue: string | undefined, example: string | undefined, validate: Validator): Promise<string | undefined>;
    inputModel(initialValue: string | undefined, validate: Validator): Promise<string | undefined>;
    confirmDisclosure(disclosure: AiDisclosure): Promise<boolean>;
    inputApiKey(prompt: ApiKeyPrompt, validate: Validator): Promise<string | undefined>;
    confirmRemoval(providerLabel: string): Promise<boolean>;
    showInformation(message: string): void;
}

export interface AiConfigurationValues {
    provider: AiProviderId;
    model: string;
    baseUrl?: string;
}

export interface AiConfigurationStore {
    read(): AiSettings;
    write(values: AiConfigurationValues): Promise<void>;
}

export interface AiSetupDependencies {
    ui: AiSetupUi;
    configuration: AiConfigurationStore;
    keys: ApiKeyStore;
    consent: AiConsent;
}

export type AiSetupOutcome = 'saved' | 'cancelled';
export type AiKeyRemovalOutcome = 'removed' | 'none-stored' | 'cancelled';

function validateBaseUrlInput(value: string): string | undefined {
    const result = parseBaseUrl(value);

    return result.ok ? undefined : result.error;
}

export async function setUpAiProvider(dependencies: AiSetupDependencies): Promise<AiSetupOutcome> {
    const { ui, configuration, keys, consent } = dependencies;
    const current = configuration.read();
    const currentProvider = findAiProvider(current.provider);

    const providerId = await ui.pickProvider(AI_PROVIDERS, currentProvider?.id);
    const provider = findAiProvider(providerId);

    if (provider === undefined) {
        return 'cancelled';
    }

    // Values saved earlier are only offered again when the same provider is being set up.
    const isSameProvider = currentProvider?.id === provider.id;
    let baseUrlInput = provider.fixedBaseUrl;

    if (baseUrlInput === undefined) {
        baseUrlInput = await ui.inputBaseUrl(isSameProvider ? current.baseUrl : undefined, provider.baseUrlExample, validateBaseUrlInput);

        if (baseUrlInput === undefined) {
            return 'cancelled';
        }
    }

    const model = await ui.inputModel(isSameProvider ? current.model : undefined, validateModelName);

    if (model === undefined) {
        return 'cancelled';
    }

    const baseUrl = parseBaseUrl(baseUrlInput);

    if (!baseUrl.ok) {
        throw new Error(baseUrl.error);
    }

    const needsConsent = !consent.has(baseUrl.host);

    if (needsConsent) {
        const accepted = await ui.confirmDisclosure(createAiDisclosure({
            host: baseUrl.host,
            isLocal: baseUrl.isLocal,
            apiKeyRequired: provider.requiresApiKey
        }));

        if (!accepted) {
            return 'cancelled';
        }
    }

    const hasStoredKey = await keys.has(provider.id);
    const apiKey = await ui.inputApiKey(
        { providerLabel: provider.label, required: provider.requiresApiKey, hasStoredKey },
        (value) => {
            if (value.trim() === '') {
                return provider.requiresApiKey && !hasStoredKey ? 'Enter an API key.' : undefined;
            }

            return validateApiKey(value);
        }
    );

    if (apiKey === undefined) {
        return 'cancelled';
    }

    if (apiKey.trim() !== '') {
        await keys.set(provider.id, apiKey);
    }

    await configuration.write({
        provider: provider.id,
        model: model.trim(),
        ...(provider.fixedBaseUrl === undefined ? { baseUrl: baseUrl.baseUrl } : {})
    });

    if (needsConsent) {
        await consent.grant(baseUrl.host);
    }

    ui.showInformation(`The AI provider is set to ${provider.label} with the model ${model.trim()}.`);

    return 'saved';
}

export async function removeAiApiKey(dependencies: Pick<AiSetupDependencies, 'ui' | 'configuration' | 'keys'>): Promise<AiKeyRemovalOutcome> {
    const { ui, configuration, keys } = dependencies;
    const provider = findAiProvider(configuration.read().provider ?? AI_PROVIDERS[0].id);

    if (provider === undefined || !await keys.has(provider.id)) {
        ui.showInformation('There is no stored API key to remove.');

        return 'none-stored';
    }

    if (!await ui.confirmRemoval(provider.label)) {
        return 'cancelled';
    }

    await keys.delete(provider.id);
    ui.showInformation(`The stored API key for ${provider.label} was removed.`);

    return 'removed';
}
