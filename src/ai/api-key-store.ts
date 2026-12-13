import type { AiProviderId } from './ai-providers';

export const MAX_API_KEY_LENGTH = 512;

// The same shape as vscode.SecretStorage, so the extension can pass its secret storage in directly.
export interface SecretStore {
    get(key: string): PromiseLike<string | undefined>;
    store(key: string, value: string): PromiseLike<void>;
    delete(key: string): PromiseLike<void>;
}

export function validateApiKey(value: string): string | undefined {
    const trimmed = value.trim();

    if (trimmed === '') {
        return 'Enter an API key.';
    }

    if (trimmed.length > MAX_API_KEY_LENGTH) {
        return `An API key must be ${MAX_API_KEY_LENGTH} characters or fewer.`;
    }

    if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) {
        return 'An API key cannot contain spaces or line breaks.';
    }

    return undefined;
}

export class ApiKeyStore {
    public constructor(private readonly secrets: SecretStore) {}

    public async get(providerId: AiProviderId): Promise<string | undefined> {
        const value = await this.secrets.get(this.secretName(providerId));

        return value === undefined || value === '' ? undefined : value;
    }

    public async has(providerId: AiProviderId): Promise<boolean> {
        return await this.get(providerId) !== undefined;
    }

    public async set(providerId: AiProviderId, apiKey: string): Promise<void> {
        const problem = validateApiKey(apiKey);

        if (problem !== undefined) {
            throw new Error(problem);
        }

        await this.secrets.store(this.secretName(providerId), apiKey.trim());
    }

    public async delete(providerId: AiProviderId): Promise<void> {
        await this.secrets.delete(this.secretName(providerId));
    }

    private secretName(providerId: AiProviderId): string {
        return `dependencyAdvisor.apiKey.${providerId}`;
    }
}
