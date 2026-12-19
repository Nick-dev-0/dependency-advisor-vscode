import { ProviderError } from './chat-provider';
import type { ChatProvider, ChatRequest, ChatResponse, ChatUsage, ProviderErrorKind } from './chat-provider';

export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 4_000_000;

const MAX_ERROR_DETAIL_CHARACTERS = 300;

// OpenAI accepts a few options only under newer names, so servers that merely imitate the API get the classic ones.
export type OpenAiDialect = 'openai' | 'compatible';

export interface OpenAiChatProviderOptions {
    id: string;
    displayName: string;
    baseUrl: string;
    model: string;
    apiKey?: string;
    dialect: OpenAiDialect;
    reasoningEffort?: string;
    timeoutMs?: number;
    maxResponseBytes?: number;
    fetchImplementation?: typeof fetch;
}

type JsonObject = Record<string, unknown>;

export function isJsonObject(value: unknown): value is JsonObject {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function toCount(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function redactSecrets(text: string, apiKey?: string): string {
    let redacted = text;

    if (apiKey !== undefined && apiKey.length >= 4) {
        redacted = redacted.split(apiKey).join('[hidden]');
    }

    return redacted
        .replace(/\bsk-[A-Za-z0-9_*-]{4,}/g, '[hidden]')
        .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [hidden]');
}

export function cleanDetail(text: string, apiKey: string | undefined): string {
    const singleLine = redactSecrets(text, apiKey).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();

    return singleLine.length > MAX_ERROR_DETAIL_CHARACTERS ? `${singleLine.slice(0, MAX_ERROR_DETAIL_CHARACTERS - 3)}...` : singleLine;
}

export function extractErrorDetail(body: string, apiKey: string | undefined): string {
    try {
        const parsed: unknown = JSON.parse(body);

        if (isJsonObject(parsed)) {
            const error = parsed.error;

            if (isJsonObject(error) && typeof error.message === 'string') {
                return cleanDetail(error.message, apiKey);
            }

            if (typeof error === 'string') {
                return cleanDetail(error, apiKey);
            }

            if (typeof parsed.message === 'string') {
                return cleanDetail(parsed.message, apiKey);
            }
        }
    } catch {
        // The body is not JSON, so its text is used as it is.
    }

    return cleanDetail(body, apiKey);
}

export function classifyStatus(status: number): { kind: ProviderErrorKind; summary: string } {
    if (status === 401 || status === 403) {
        return { kind: 'authentication', summary: 'The provider rejected the API key' };
    }

    if (status === 429) {
        return { kind: 'rate-limit', summary: 'The provider is limiting requests' };
    }

    if (status >= 500) {
        return { kind: 'server', summary: 'The provider had a server problem' };
    }

    return { kind: 'invalid-request', summary: 'The provider did not accept the request' };
}

function mapFinishReason(value: unknown): ChatResponse['finishReason'] {
    if (value === 'stop' || value === 'length') {
        return value;
    }

    return typeof value === 'string' ? 'other' : undefined;
}

function sanitizeSchemaName(name: string): string {
    const cleaned = name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);

    return cleaned === '' ? 'response' : cleaned;
}

export class OpenAiChatProvider implements ChatProvider {
    public readonly id: string;
    public readonly displayName: string;

    private readonly endpoint: string;
    private readonly host: string;
    private readonly model: string;
    private readonly apiKey: string | undefined;
    private readonly dialect: OpenAiDialect;
    private readonly reasoningEffort: string | undefined;
    private readonly timeoutMs: number;
    private readonly maxResponseBytes: number;
    private readonly fetchImplementation: typeof fetch;

    public constructor(options: OpenAiChatProviderOptions) {
        this.id = options.id;
        this.displayName = options.displayName;
        this.endpoint = `${options.baseUrl.replace(/\/+$/, '')}/chat/completions`;
        this.host = new URL(options.baseUrl).host;
        this.model = options.model;
        this.apiKey = options.apiKey === undefined || options.apiKey === '' ? undefined : options.apiKey;
        this.dialect = options.dialect;
        this.reasoningEffort = options.reasoningEffort === undefined || options.reasoningEffort === '' ? undefined : options.reasoningEffort;
        this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
        this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
        this.fetchImplementation = options.fetchImplementation ?? fetch;
    }

    public async complete(request: ChatRequest): Promise<ChatResponse> {
        if (request.signal?.aborted) {
            throw new ProviderError('cancelled', 'The request was cancelled.');
        }

        const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
        const signal = request.signal === undefined ? timeoutSignal : AbortSignal.any([request.signal, timeoutSignal]);

        let status: number;
        let body: string;

        try {
            const response = await this.fetchImplementation(this.endpoint, {
                method: 'POST',
                headers: this.createHeaders(),
                body: JSON.stringify(this.createBody(request)),
                redirect: 'error',
                signal
            });

            status = response.status;
            body = await this.readLimitedText(response);
        } catch (error) {
            throw this.translateFailure(error, request.signal);
        }

        if (status < 200 || status >= 300) {
            throw this.createHttpError(status, body);
        }

        return this.parseResponse(body);
    }

    private createHeaders(): Record<string, string> {
        return {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            ...(this.apiKey === undefined ? {} : { Authorization: `Bearer ${this.apiKey}` })
        };
    }

    private createBody(request: ChatRequest): JsonObject {
        const body: JsonObject = {
            model: this.model,
            messages: request.messages.map((message) => ({ role: message.role, content: message.content }))
        };

        if (request.temperature !== undefined) {
            body.temperature = request.temperature;
        }

        if (this.reasoningEffort !== undefined) {
            body.reasoning_effort = this.reasoningEffort;
        }

        if (request.maxOutputTokens !== undefined) {
            body[this.dialect === 'openai' ? 'max_completion_tokens' : 'max_tokens'] = request.maxOutputTokens;
        }

        if (request.jsonSchema !== undefined) {
            body.response_format = {
                type: 'json_schema',
                json_schema: {
                    name: sanitizeSchemaName(request.jsonSchema.name),
                    schema: request.jsonSchema.schema,
                    ...(this.dialect === 'openai' ? { strict: true } : {})
                }
            };
        }

        return body;
    }

    private async readLimitedText(response: Response): Promise<string> {
        if (response.body === null) {
            return '';
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let received = 0;
        let text = '';

        for (;;) {
            const { done, value } = await reader.read();

            if (done) {
                break;
            }

            received += value.byteLength;

            if (received > this.maxResponseBytes) {
                await reader.cancel();
                throw this.createOversizedError();
            }

            text += decoder.decode(value, { stream: true });
        }

        return text + decoder.decode();
    }

    private createOversizedError(): ProviderError {
        return new ProviderError('invalid-response', `The reply from ${this.host} was larger than the allowed size.`);
    }

    private translateFailure(error: unknown, userSignal: AbortSignal | undefined): ProviderError {
        if (error instanceof ProviderError) {
            return error;
        }

        if (userSignal?.aborted) {
            return new ProviderError('cancelled', 'The request was cancelled.', { cause: error });
        }

        if (error instanceof Error && error.name === 'TimeoutError') {
            return new ProviderError('network', `${this.host} did not answer within ${Number((this.timeoutMs / 1000).toFixed(1))} seconds.`, { cause: error });
        }

        return new ProviderError('network', `Could not reach ${this.host}. Check the server address and your internet connection.`, { cause: error });
    }

    private createHttpError(status: number, body: string): ProviderError {
        const { kind, summary } = classifyStatus(status);
        const detail = extractErrorDetail(body, this.apiKey);
        const effortHint = kind === 'invalid-request' && this.reasoningEffort !== undefined && /reason/i.test(detail)
            ? ' If this model does not support a reasoning effort, clear the reasoning effort setting.'
            : '';

        return new ProviderError(kind, `${summary} (HTTP ${status}).${detail === '' ? '' : ` ${detail}`}${effortHint}`, { status });
    }

    private parseResponse(body: string): ChatResponse {
        let data: unknown;

        try {
            data = JSON.parse(body);
        } catch {
            throw new ProviderError('invalid-response', `${this.host} replied with something that is not JSON.`);
        }

        const choices = isJsonObject(data) ? data.choices : undefined;
        const choice: unknown = Array.isArray(choices) ? choices[0] : undefined;

        if (!isJsonObject(choice) || !isJsonObject(choice.message)) {
            throw new ProviderError('invalid-response', `The reply from ${this.host} did not contain a message. Check that the server supports the OpenAI chat API.`);
        }

        const { content, refusal } = choice.message;

        if (typeof refusal === 'string' && refusal !== '') {
            throw new ProviderError('invalid-response', `The model declined to answer. ${cleanDetail(refusal, this.apiKey)}`.trim());
        }

        if (typeof content !== 'string') {
            throw new ProviderError('invalid-response', `The reply from ${this.host} did not contain any text.`);
        }

        const usageData = isJsonObject(data) ? data.usage : undefined;
        const usage = this.readUsage(usageData);
        const finishReason = mapFinishReason(choice.finish_reason);

        return {
            content,
            ...(finishReason === undefined ? {} : { finishReason }),
            ...(usage === undefined ? {} : { usage })
        };
    }

    private readUsage(value: unknown): ChatUsage | undefined {
        if (!isJsonObject(value)) {
            return undefined;
        }

        const inputTokens = toCount(value.prompt_tokens);
        const outputTokens = toCount(value.completion_tokens);

        if (inputTokens === undefined && outputTokens === undefined) {
            return undefined;
        }

        return {
            ...(inputTokens === undefined ? {} : { inputTokens }),
            ...(outputTokens === undefined ? {} : { outputTokens })
        };
    }
}
