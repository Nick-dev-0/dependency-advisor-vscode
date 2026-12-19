import { ProviderError } from './chat-provider';
import type { ChatMessage, ChatProvider, ChatRequest, ChatResponse, ChatUsage } from './chat-provider';
import { classifyStatus, DEFAULT_MAX_RESPONSE_BYTES, DEFAULT_REQUEST_TIMEOUT_MS, extractErrorDetail, isJsonObject, toCount } from './openai-provider';

// The Messages API of Anthropic. Anthropic recommends sending the newest version, which no longer accepts the temperature option.
export const ANTHROPIC_API_VERSION = '2026-10-21';
export const DEFAULT_ANTHROPIC_MAX_TOKENS = 8192;

export interface AnthropicChatProviderOptions {
    id: string;
    displayName: string;
    baseUrl: string;
    model: string;
    apiKey?: string;
    timeoutMs?: number;
    maxResponseBytes?: number;
    fetchImplementation?: typeof fetch;
}

interface AnthropicMessage {
    role: 'user' | 'assistant';
    content: string;
}

// Anthropic takes the system prompt separately and wants the user and assistant turns to alternate, starting with the user.
export function toAnthropicMessages(messages: readonly ChatMessage[]): { system?: string; messages: AnthropicMessage[] } {
    const system = messages.filter((message) => message.role === 'system').map((message) => message.content).filter((content) => content !== '').join('\n\n');
    const turns: AnthropicMessage[] = [];

    for (const message of messages) {
        if (message.role === 'system') {
            continue;
        }

        const last = turns.at(-1);

        if (last !== undefined && last.role === message.role) {
            last.content = `${last.content}\n\n${message.content}`;
        } else {
            turns.push({ role: message.role, content: message.content });
        }
    }

    return { ...(system === '' ? {} : { system }), messages: turns };
}

export class AnthropicChatProvider implements ChatProvider {
    public readonly id: string;
    public readonly displayName: string;

    private readonly endpoint: string;
    private readonly host: string;
    private readonly model: string;
    private readonly apiKey: string | undefined;
    private readonly timeoutMs: number;
    private readonly maxResponseBytes: number;
    private readonly fetchImplementation: typeof fetch;

    public constructor(options: AnthropicChatProviderOptions) {
        this.id = options.id;
        this.displayName = options.displayName;
        this.endpoint = `${options.baseUrl.replace(/\/+$/, '')}/v1/messages`;
        this.host = new URL(options.baseUrl).host;
        this.model = options.model;
        this.apiKey = options.apiKey === undefined || options.apiKey === '' ? undefined : options.apiKey;
        this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
        this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
        this.fetchImplementation = options.fetchImplementation ?? fetch;
    }

    public async complete(request: ChatRequest): Promise<ChatResponse> {
        if (request.signal?.aborted) {
            throw new ProviderError('cancelled', 'The request was cancelled.');
        }

        const body = this.createBody(request);
        const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
        const signal = request.signal === undefined ? timeoutSignal : AbortSignal.any([request.signal, timeoutSignal]);

        let status: number;
        let text: string;

        try {
            const response = await this.fetchImplementation(this.endpoint, {
                method: 'POST',
                headers: this.createHeaders(),
                body: JSON.stringify(body),
                redirect: 'error',
                signal
            });

            status = response.status;
            text = await this.readLimitedText(response);
        } catch (error) {
            throw this.translateFailure(error, request.signal);
        }

        if (status < 200 || status >= 300) {
            throw this.createHttpError(status, text);
        }

        return this.parseResponse(text);
    }

    private createHeaders(): Record<string, string> {
        return {
            'content-type': 'application/json',
            accept: 'application/json',
            'anthropic-version': ANTHROPIC_API_VERSION,
            ...(this.apiKey === undefined ? {} : { 'x-api-key': this.apiKey })
        };
    }

    private createBody(request: ChatRequest): Record<string, unknown> {
        const converted = toAnthropicMessages(request.messages);

        if (converted.messages[0]?.role !== 'user') {
            throw new ProviderError('invalid-request', 'The request must start with a message from the user.');
        }

        return {
            model: this.model,
            max_tokens: request.maxOutputTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS,
            ...(converted.system === undefined ? {} : { system: converted.system }),
            messages: converted.messages,
            ...(request.jsonSchema === undefined ? {} : { output_config: { format: { type: 'json_schema', schema: request.jsonSchema.schema } } })
        };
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
                throw new ProviderError('invalid-response', `The reply from ${this.host} was larger than the allowed size.`);
            }

            text += decoder.decode(value, { stream: true });
        }

        return text + decoder.decode();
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

        return new ProviderError('network', `Could not reach ${this.host}. Check your internet connection.`, { cause: error });
    }

    private createHttpError(status: number, text: string): ProviderError {
        const { kind, summary } = classifyStatus(status);
        const detail = extractErrorDetail(text, this.apiKey);
        const overloaded = status === 529 ? ' Anthropic is overloaded right now.' : '';

        return new ProviderError(kind, `${summary} (HTTP ${status}).${detail === '' ? '' : ` ${detail}`}${overloaded}`, { status });
    }

    private parseResponse(text: string): ChatResponse {
        let data: unknown;

        try {
            data = JSON.parse(text);
        } catch {
            throw new ProviderError('invalid-response', `${this.host} replied with something that is not JSON.`);
        }

        if (!isJsonObject(data) || !Array.isArray(data.content)) {
            throw new ProviderError('invalid-response', `The reply from ${this.host} did not contain a message. Check that the address and the model are right.`);
        }

        if (data.stop_reason === 'refusal') {
            throw new ProviderError('invalid-response', 'The model declined to answer.');
        }

        const content = data.content
            .filter((block): block is Record<string, unknown> => isJsonObject(block) && block.type === 'text' && typeof block.text === 'string')
            .map((block) => block.text as string)
            .join('');

        if (content === '') {
            throw new ProviderError('invalid-response', `The reply from ${this.host} did not contain any text.`);
        }

        const usage = this.readUsage(data.usage);
        const finishReason = this.mapStopReason(data.stop_reason);

        return {
            content,
            ...(finishReason === undefined ? {} : { finishReason }),
            ...(usage === undefined ? {} : { usage })
        };
    }

    private mapStopReason(value: unknown): ChatResponse['finishReason'] {
        if (value === 'end_turn' || value === 'stop_sequence') {
            return 'stop';
        }

        if (value === 'max_tokens') {
            return 'length';
        }

        return typeof value === 'string' ? 'other' : undefined;
    }

    private readUsage(value: unknown): ChatUsage | undefined {
        if (!isJsonObject(value)) {
            return undefined;
        }

        const inputTokens = toCount(value.input_tokens);
        const outputTokens = toCount(value.output_tokens);

        if (inputTokens === undefined && outputTokens === undefined) {
            return undefined;
        }

        return {
            ...(inputTokens === undefined ? {} : { inputTokens }),
            ...(outputTokens === undefined ? {} : { outputTokens })
        };
    }
}

