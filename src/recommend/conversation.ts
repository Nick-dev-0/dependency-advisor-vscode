import { libraryLabel } from '../security/vulnerability-types';
import type { AdvisorResult } from './dependency-advisor';

export const MAX_REMEMBERED_EXCHANGES = 3;

// One message from the person and what was answered to it.
export interface Exchange {
    question: string;
    reply: string;
}

// The reply worth showing to the model next time, or undefined when the conversation has reached its goal.
function replyToRemember(result: AdvisorResult): string | undefined {
    switch (result.kind) {
        case 'clarification':
        case 'no-candidates':
            return result.message;
        case 'covered':
            // Kept, so that a reply such as "show me something else" still makes sense.
            return `The project already covers this with ${result.artifacts.map(libraryLabel).join(', ')}.${result.note === undefined ? '' : ` ${result.note}`}`;
        case 'recommendations':
            return result.recommendations.length > 0 ? undefined : result.summary;
    }
}

// Keeps the last few exchanges that did not end in a recommendation. Only the text is kept.
// The project summary is built again for every request, so it is not stored here.
export class Conversation {
    private exchanges: Exchange[] = [];
    private projectKey: string | undefined;

    public get isEmpty(): boolean {
        return this.exchanges.length === 0;
    }

    public historyFor(projectKey: string): readonly Exchange[] {
        if (projectKey !== this.projectKey) {
            this.clear();
            this.projectKey = projectKey;
        }

        return [...this.exchanges];
    }

    public record(question: string, result: AdvisorResult): void {
        const reply = replyToRemember(result);

        if (reply === undefined) {
            this.exchanges = [];
            return;
        }

        this.exchanges = [...this.exchanges, { question, reply }].slice(-MAX_REMEMBERED_EXCHANGES);
    }

    public clear(): void {
        this.exchanges = [];
    }
}
