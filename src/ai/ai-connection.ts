import { AI_PROVIDERS, findAiProvider } from './ai-providers';
import type { AiProviderDescriptor } from './ai-providers';

export const MAX_MODEL_NAME_LENGTH = 200;

export interface AiSettings {
    provider?: string;
    model?: string;
    baseUrl?: string;
}

export interface AiConnection {
    provider: AiProviderDescriptor;
    model: string;
    baseUrl: string;
    host: string;
    isLocal: boolean;
}

export type BaseUrlResult =
    | { ok: true; baseUrl: string; host: string; isLocal: boolean }
    | { ok: false; error: string };

export type AiConnectionResult =
    | { ok: true; connection: AiConnection }
    | { ok: false; problems: string[] };

export function isLoopbackHostname(hostname: string): boolean {
    const name = hostname.toLowerCase();

    return name === 'localhost'
        || name === '[::1]'
        || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name);
}

export function parseBaseUrl(value: string): BaseUrlResult {
    const trimmed = value.trim();

    if (trimmed === '') {
        return { ok: false, error: 'Enter the address of the server.' };
    }

    let url: URL;

    try {
        url = new URL(trimmed);
    } catch {
        return { ok: false, error: 'This is not a valid address. Include the scheme, for example https://example.com/v1.' };
    }

    const isLocal = isLoopbackHostname(url.hostname);

    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocal)) {
        return {
            ok: false,
            error: 'The address must start with https://. Plain http:// is only accepted for servers on this computer, such as http://localhost:11434/v1.'
        };
    }

    if (url.username !== '' || url.password !== '') {
        return { ok: false, error: 'The address must not contain a user name or password. Use the API key field instead.' };
    }

    if (url.search !== '' || url.hash !== '') {
        return { ok: false, error: 'The address must not contain a query string or fragment.' };
    }

    return {
        ok: true,
        baseUrl: `${url.origin}${url.pathname}`.replace(/\/+$/, ''),
        host: url.host,
        isLocal
    };
}

export function validateModelName(value: string): string | undefined {
    const trimmed = value.trim();

    if (trimmed === '') {
        return 'Enter the model name.';
    }

    if (trimmed.length > MAX_MODEL_NAME_LENGTH) {
        return `The model name must be ${MAX_MODEL_NAME_LENGTH} characters or fewer.`;
    }

    if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) {
        return 'The model name cannot contain spaces or line breaks.';
    }

    return undefined;
}

export function resolveAiConnection(settings: AiSettings): AiConnectionResult {
    const problems: string[] = [];
    const provider = findAiProvider(settings.provider ?? AI_PROVIDERS[0].id);

    if (provider === undefined) {
        problems.push(`The AI provider "${settings.provider ?? ''}" is not supported.`);
    }

    const modelProblem = validateModelName(settings.model ?? '');

    if (modelProblem !== undefined) {
        problems.push(modelProblem);
    }

    const rawBaseUrl = provider?.fixedBaseUrl ?? settings.baseUrl ?? '';
    const baseUrl = provider === undefined ? undefined : parseBaseUrl(rawBaseUrl);

    if (baseUrl !== undefined && !baseUrl.ok) {
        problems.push(baseUrl.error);
    }

    if (provider === undefined || !baseUrl?.ok || modelProblem !== undefined) {
        return { ok: false, problems };
    }

    return {
        ok: true,
        connection: {
            provider,
            model: (settings.model ?? '').trim(),
            baseUrl: baseUrl.baseUrl,
            host: baseUrl.host,
            isLocal: baseUrl.isLocal
        }
    };
}
