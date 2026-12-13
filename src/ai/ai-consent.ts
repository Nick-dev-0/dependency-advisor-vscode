export const REPOSITORY_URL = 'https://github.com/Nick-dev-0/dependency-advisor-vscode';

const CONSENTED_HOSTS_KEY = 'dependencyAdvisor.ai.consentedHosts';

// The same shape as vscode.Memento, so the extension can pass its global state in directly.
export interface StateStore {
    get<T>(key: string, defaultValue: T): T;
    update(key: string, value: unknown): PromiseLike<void>;
}

export interface AiDisclosure {
    message: string;
    detail: string;
    repositoryUrl: string;
}

export interface AiDisclosureOptions {
    host: string;
    isLocal: boolean;
    apiKeyRequired: boolean;
}

export function createAiDisclosure(options: AiDisclosureOptions): AiDisclosure {
    const project = 'a summary of your project (Java version, parent POM, declared dependencies)';
    const keySentence = options.apiKeyRequired
        ? 'Your API key is stored encrypted in your operating system\'s credential store, through VS Code. '
        : 'If you add an API key, it is stored encrypted in your operating system\'s credential store, through VS Code. ';

    const dataSentence = options.isLocal
        ? `Your question and ${project} are sent to the model server you chose at ${options.host}. That address points to your own computer, so Dependency Advisor does not send this data anywhere else.`
        : `Dependency Advisor has no server: when you ask for a recommendation, your question and ${project} are sent directly from your computer to the provider you chose (${options.host}).`;

    return {
        message: `${keySentence}${dataSentence}`,
        detail: 'Dependency Advisor is source-available under the PolyForm Noncommercial License, so you can read exactly what is sent.',
        repositoryUrl: REPOSITORY_URL
    };
}

export class AiConsent {
    public constructor(private readonly state: StateStore) {}

    public has(host: string): boolean {
        return this.read().includes(host.toLowerCase());
    }

    public async grant(host: string): Promise<void> {
        const hosts = this.read();
        const normalizedHost = host.toLowerCase();

        if (!hosts.includes(normalizedHost)) {
            await this.state.update(CONSENTED_HOSTS_KEY, [...hosts, normalizedHost]);
        }
    }

    private read(): string[] {
        const value = this.state.get<unknown>(CONSENTED_HOSTS_KEY, []);

        return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
    }
}
