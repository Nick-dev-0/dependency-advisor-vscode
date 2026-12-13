import { ProviderError } from './chat-provider';
import type { ChatJsonSchema, ChatMessage, ChatProvider, ChatResponse, ChatUsage } from './chat-provider';

export const DEFAULT_STRUCTURED_OUTPUT_ATTEMPTS = 2;

export type ValidationResult<T> =
    | { ok: true; value: T }
    | { ok: false; errors: string[] };

export interface StructuredRequest<T> {
    messages: ChatMessage[];
    jsonSchema: ChatJsonSchema;
    validate: (value: unknown) => ValidationResult<T>;
    maxAttempts?: number;
    maxOutputTokens?: number;
    temperature?: number;
    signal?: AbortSignal;
}

export interface StructuredResult<T> {
    value: T;
    attempts: number;
    usage?: ChatUsage;
}

export class StructuredOutputError extends Error {
    public readonly attempts: number;
    public readonly errors: string[];

    public constructor(attempts: number, errors: string[]) {
        super(`The model did not return a usable reply after ${attempts} ${attempts === 1 ? 'attempt' : 'attempts'}: ${errors.join('; ')}`);
        this.name = 'StructuredOutputError';
        this.attempts = attempts;
        this.errors = errors;
    }
}

type ParseResult =
    | { ok: true; value: unknown }
    | { ok: false };

function parseJsonReply(text: string): ParseResult {
    const trimmed = text.trim();
    const candidates = [trimmed];

    // Some models wrap the JSON in a code fence or add a sentence around it, so the outermost braces are tried last.
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');

    if (start !== -1 && end > start) {
        candidates.push(trimmed.slice(start, end + 1));
    }

    for (const candidate of candidates) {
        try {
            return { ok: true, value: JSON.parse(candidate) as unknown };
        } catch {
            continue;
        }
    }

    return { ok: false };
}

function addUsage(total: ChatUsage | undefined, usage: ChatUsage | undefined): ChatUsage | undefined {
    if (usage === undefined) {
        return total;
    }

    const combined: ChatUsage = { ...total };

    if (usage.inputTokens !== undefined) {
        combined.inputTokens = (combined.inputTokens ?? 0) + usage.inputTokens;
    }

    if (usage.outputTokens !== undefined) {
        combined.outputTokens = (combined.outputTokens ?? 0) + usage.outputTokens;
    }

    return combined;
}

function checkReply<T>(response: ChatResponse, validate: (value: unknown) => ValidationResult<T>): ValidationResult<T> {
    const parsed = parseJsonReply(response.content);

    if (!parsed.ok) {
        return {
            ok: false,
            errors: [response.finishReason === 'length' ? 'The reply was cut off before the JSON was complete.' : 'The reply was not valid JSON.']
        };
    }

    return validate(parsed.value);
}

function createRetryMessage(errors: string[]): ChatMessage {
    return {
        role: 'user',
        content: `Your previous reply could not be used:\n${errors.map((error) => `- ${error}`).join('\n')}\nReply again with only the corrected JSON object.`
    };
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
    if (signal?.aborted) {
        throw new ProviderError('cancelled', 'The request was cancelled.');
    }
}

export async function requestStructured<T>(provider: ChatProvider, request: StructuredRequest<T>): Promise<StructuredResult<T>> {
    const maxAttempts = Math.max(1, request.maxAttempts ?? DEFAULT_STRUCTURED_OUTPUT_ATTEMPTS);
    const messages = [...request.messages];
    let usage: ChatUsage | undefined;
    let lastErrors: string[] = [];

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        throwIfCancelled(request.signal);

        const response = await provider.complete({
            messages: [...messages],
            jsonSchema: request.jsonSchema,
            ...(request.maxOutputTokens === undefined ? {} : { maxOutputTokens: request.maxOutputTokens }),
            ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
            ...(request.signal === undefined ? {} : { signal: request.signal })
        });

        usage = addUsage(usage, response.usage);

        const result = checkReply(response, request.validate);

        if (result.ok) {
            return {
                value: result.value,
                attempts: attempt,
                ...(usage === undefined ? {} : { usage })
            };
        }

        lastErrors = result.errors;
        messages.push({ role: 'assistant', content: response.content }, createRetryMessage(result.errors));
    }

    throw new StructuredOutputError(maxAttempts, lastErrors);
}
