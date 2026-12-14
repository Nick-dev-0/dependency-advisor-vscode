import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { SecretStore } from '../../../ai/api-key-store';

export interface RecordedRequest {
    method: string | undefined;
    url: string | undefined;
    headers: http.IncomingHttpHeaders;
    body: string;
}

export interface TestServer {
    baseUrl: string;
    requests: RecordedRequest[];
    close(): Promise<void>;
}

export type TestHandler = (request: http.IncomingMessage, response: http.ServerResponse, recorded: RecordedRequest) => void;

export async function startTestServer(handler: TestHandler): Promise<TestServer> {
    const requests: RecordedRequest[] = [];

    const server = http.createServer((request, response) => {
        const chunks: Buffer[] = [];

        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
            const recorded: RecordedRequest = {
                method: request.method,
                url: request.url,
                headers: request.headers,
                body: Buffer.concat(chunks).toString('utf8')
            };

            requests.push(recorded);
            handler(request, response, recorded);
        });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    const { port } = server.address() as AddressInfo;

    return {
        baseUrl: `http://127.0.0.1:${port}`,
        requests,
        close: async () => {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    };
}

export function replyWithJson(response: http.ServerResponse, status: number, body: unknown): void {
    const text = typeof body === 'string' ? body : JSON.stringify(body);

    response.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
    response.end(text);
}

export function completionBody(content: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 },
        ...extra
    };
}

export class InMemorySecretStore implements SecretStore {
    public readonly values = new Map<string, string>();

    public async get(key: string): Promise<string | undefined> {
        return this.values.get(key);
    }

    public async store(key: string, value: string): Promise<void> {
        this.values.set(key, value);
    }

    public async delete(key: string): Promise<void> {
        this.values.delete(key);
    }
}
