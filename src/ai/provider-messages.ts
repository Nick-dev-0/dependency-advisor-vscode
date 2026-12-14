import { isProviderError } from './chat-provider';
import type { ProviderErrorKind } from './chat-provider';

const HINTS: Record<ProviderErrorKind, string | undefined> = {
    authentication: 'Check the API key, or enter a new one with Set Up AI Provider.',
    'rate-limit': 'Wait a moment and try again, or check the limits and credit on your provider account.',
    network: 'Check your internet connection and the server address.',
    server: 'This is a problem on the provider side, so try again later.',
    'invalid-request': 'Check the model name and the server address.',
    'invalid-response': 'The server replied in a way Dependency Advisor does not understand.',
    cancelled: undefined,
    unknown: undefined
};

export function describeProviderError(error: unknown): string {
    if (!isProviderError(error)) {
        return error instanceof Error ? `An unexpected error stopped the request. ${error.message}` : 'An unexpected error stopped the request.';
    }

    const hint = HINTS[error.kind];

    return hint === undefined ? error.message : `${error.message} ${hint}`;
}
