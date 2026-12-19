export type AiProviderId = 'openai' | 'anthropic' | 'openai-compatible';

export interface AiProviderDescriptor {
    id: AiProviderId;
    label: string;
    description: string;
    requiresApiKey: boolean;
    fixedBaseUrl?: string;
    baseUrlExample?: string;
    // The provider has no reasoning effort option, so the setting is left out of its requests.
    ignoresReasoningEffort?: boolean;
}

export const AI_PROVIDERS: readonly AiProviderDescriptor[] = [
    {
        id: 'openai',
        label: 'OpenAI',
        description: 'Uses the OpenAI API with your own API key.',
        requiresApiKey: true,
        fixedBaseUrl: 'https://api.openai.com/v1'
    },
    {
        id: 'anthropic',
        label: 'Anthropic',
        description: 'Uses the Anthropic API with your own API key to run Claude models.',
        requiresApiKey: true,
        fixedBaseUrl: 'https://api.anthropic.com',
        ignoresReasoningEffort: true
    },
    {
        id: 'openai-compatible',
        label: 'OpenAI-compatible server',
        description: 'Any service or local server that follows the OpenAI API, such as Ollama, LM Studio or OpenRouter.',
        requiresApiKey: false,
        baseUrlExample: 'http://localhost:11434/v1'
    }
];

export function findAiProvider(id: string | undefined): AiProviderDescriptor | undefined {
    return AI_PROVIDERS.find((provider) => provider.id === id);
}
