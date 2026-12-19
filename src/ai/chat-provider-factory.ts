import type { AiConnection, AiSettings } from './ai-connection';
import { resolveAiConnection } from './ai-connection';
import type { ChatProvider } from './chat-provider';
import type { ApiKeyStore } from './api-key-store';
import { AnthropicChatProvider } from './anthropic-provider';
import { OpenAiChatProvider } from './openai-provider';
import type { OpenAiChatProviderOptions } from './openai-provider';

export type ChatProviderOptions = Pick<OpenAiChatProviderOptions, 'timeoutMs' | 'maxResponseBytes' | 'fetchImplementation'>;

export interface PreparedChatProvider {
    provider: ChatProvider;
    connection: AiConnection;
}

export type PrepareChatProviderResult =
    | { ok: true; prepared: PreparedChatProvider }
    | { ok: false; problems: string[] };

export function createChatProvider(connection: AiConnection, apiKey: string | undefined, options: ChatProviderOptions = {}): ChatProvider {
    if (connection.provider.id === 'anthropic') {
        return new AnthropicChatProvider({
            id: connection.provider.id,
            displayName: connection.provider.label,
            baseUrl: connection.baseUrl,
            model: connection.model,
            ...(apiKey === undefined ? {} : { apiKey }),
            ...options
        });
    }

    return new OpenAiChatProvider({
        id: connection.provider.id,
        displayName: connection.provider.label,
        baseUrl: connection.baseUrl,
        model: connection.model,
        dialect: connection.provider.id === 'openai' ? 'openai' : 'compatible',
        ...(connection.reasoningEffort === undefined ? {} : { reasoningEffort: connection.reasoningEffort }),
        ...(apiKey === undefined ? {} : { apiKey }),
        ...options
    });
}

export async function prepareChatProvider(settings: AiSettings, keys: ApiKeyStore, options: ChatProviderOptions = {}): Promise<PrepareChatProviderResult> {
    const resolved = resolveAiConnection(settings);

    if (!resolved.ok) {
        return { ok: false, problems: [...resolved.problems, 'Run Set Up AI Provider to fix these settings.'] };
    }

    const { connection } = resolved;
    const apiKey = await keys.get(connection.provider.id);

    if (apiKey === undefined && connection.provider.requiresApiKey) {
        return { ok: false, problems: [`No API key is stored for ${connection.provider.label}. Run Set Up AI Provider to add one.`] };
    }

    return { ok: true, prepared: { provider: createChatProvider(connection, apiKey, options), connection } };
}
