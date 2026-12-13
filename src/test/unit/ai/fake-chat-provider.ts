import type { ChatProvider, ChatRequest, ChatResponse } from '../../../ai/chat-provider';

export type FakeReply = string | ChatResponse | Error | ((request: ChatRequest) => string | ChatResponse);

export class FakeChatProvider implements ChatProvider {
    public readonly id = 'fake';
    public readonly displayName = 'Fake provider';
    public readonly requests: ChatRequest[] = [];

    private readonly replies: FakeReply[];

    public constructor(replies: FakeReply[]) {
        this.replies = [...replies];
    }

    public async complete(request: ChatRequest): Promise<ChatResponse> {
        // An AbortSignal cannot be cloned, so it is left out of the recorded copy.
        const { signal: _signal, ...recordable } = request;

        this.requests.push(structuredClone(recordable));

        const reply = this.replies.shift();

        if (reply === undefined) {
            throw new Error('FakeChatProvider has no more replies.');
        }

        if (reply instanceof Error) {
            throw reply;
        }

        const resolved = typeof reply === 'function' ? reply(request) : reply;

        return typeof resolved === 'string' ? { content: resolved } : resolved;
    }
}
