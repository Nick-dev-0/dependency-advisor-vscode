import type { AiSettings } from './ai-connection';
import type { ApiKeyStore } from './api-key-store';
import { isProviderError } from './chat-provider';
import { prepareChatProvider } from './chat-provider-factory';
import type { ChatProviderOptions } from './chat-provider-factory';
import { describeProviderError } from './provider-messages';

// Reasoning models spend part of this budget on thinking, so it is generous even though the reply is one word.
const CHECK_MAX_OUTPUT_TOKENS = 256;

export interface ConnectionCheckDependencies {
    settings: AiSettings;
    keys: ApiKeyStore;
    providerOptions?: ChatProviderOptions;
    now?: () => number;
}

export interface ConnectionCheckResult {
    ok: boolean;
    cancelled: boolean;
    message: string;
}

export async function checkAiConnection(dependencies: ConnectionCheckDependencies, signal?: AbortSignal): Promise<ConnectionCheckResult> {
    const now = dependencies.now ?? Date.now;
    const prepared = await prepareChatProvider(dependencies.settings, dependencies.keys, dependencies.providerOptions);

    if (!prepared.ok) {
        return { ok: false, cancelled: false, message: prepared.problems.join(' ') };
    }

    const { provider, connection } = prepared.prepared;
    const startedAt = now();

    try {
        const response = await provider.complete({
            messages: [{ role: 'user', content: 'Reply with the word ok.' }],
            maxOutputTokens: CHECK_MAX_OUTPUT_TOKENS,
            ...(signal === undefined ? {} : { signal })
        });

        const duration = Math.max(0, Math.round(now() - startedAt));
        const usage = response.usage;
        const usageText = usage?.inputTokens !== undefined && usage.outputTokens !== undefined
            ? ` It used ${usage.inputTokens} input and ${usage.outputTokens} output tokens.`
            : '';

        return {
            ok: true,
            cancelled: false,
            message: `Connected to ${connection.provider.label} using the model ${connection.model}. The reply took ${duration} ms.${usageText}`
        };
    } catch (error) {
        return {
            ok: false,
            cancelled: isProviderError(error) && error.kind === 'cancelled',
            message: describeProviderError(error)
        };
    }
}
