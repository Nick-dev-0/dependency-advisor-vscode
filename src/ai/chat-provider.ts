export type ChatRole = 'system' | 'user' | 'assistant';

export interface ChatMessage {
    role: ChatRole;
    content: string;
}

export interface ChatJsonSchema {
    name: string;
    schema: Record<string, unknown>;
}

export interface ChatRequest {
    messages: ChatMessage[];
    jsonSchema?: ChatJsonSchema;
    maxOutputTokens?: number;
    temperature?: number;
    signal?: AbortSignal;
}

export interface ChatUsage {
    inputTokens?: number;
    outputTokens?: number;
}

export interface ChatResponse {
    content: string;
    finishReason?: 'stop' | 'length' | 'other';
    usage?: ChatUsage;
}

export interface ChatProvider {
    readonly id: string;
    readonly displayName: string;
    complete(request: ChatRequest): Promise<ChatResponse>;
}

export type ProviderErrorKind =
    | 'authentication'
    | 'rate-limit'
    | 'network'
    | 'server'
    | 'invalid-request'
    | 'invalid-response'
    | 'cancelled'
    | 'unknown';

export interface ProviderErrorOptions {
    status?: number;
    cause?: unknown;
}

export class ProviderError extends Error {
    public readonly kind: ProviderErrorKind;
    public readonly status?: number;

    public constructor(kind: ProviderErrorKind, message: string, options: ProviderErrorOptions = {}) {
        super(message, options.cause === undefined ? undefined : { cause: options.cause });
        this.name = 'ProviderError';
        this.kind = kind;

        if (options.status !== undefined) {
            this.status = options.status;
        }
    }
}

export function isProviderError(error: unknown): error is ProviderError {
    return error instanceof ProviderError;
}
