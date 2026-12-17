import type { AdvisorResult } from '../recommend/dependency-advisor';
import { Conversation } from '../recommend/conversation';
import { normalizeQuestion } from '../recommend/recommendation-prompts';
import type { AiStatusView, PanelMessage } from './panel-protocol';
import { parseWebviewMessage } from './panel-protocol';
import { createResultView } from './panel-view';

export type PanelCommand = 'setUp' | 'removeKey' | 'testConnection' | 'openSettings';

export type RecommendOutcome =
    | { kind: 'result'; result: AdvisorResult; projectNote: string }
    | { kind: 'not-ready'; message: string }
    | { kind: 'declined' }
    | { kind: 'cancelled' }
    | { kind: 'failed'; message: string };

export interface PanelActions {
    readStatus(): Promise<AiStatusView>;
    runCommand(command: PanelCommand): Promise<void>;
    recommend(question: string, signal: AbortSignal, conversation: Conversation): Promise<RecommendOutcome>;
    copy(snippet: string, artifactId: string): Promise<void>;
}

export interface PanelHost {
    post(message: PanelMessage): void;
}

const EMPTY_QUESTION_MESSAGE = 'Describe what you need a dependency for.';
const UNEXPECTED_FAILURE_MESSAGE = 'Something went wrong. Try again.';

interface CopyTarget {
    snippet: string;
    artifactId: string;
}

/**
 * Holds the panel's behaviour without touching VS Code, so it can be tested on its own.
 * The page only ever asks for things by a small number. Text that goes to the clipboard
 * is always taken from the results stored here, never from the page.
 */
export class PanelController {
    private busy = false;
    private commandRunning = false;
    private abortController: AbortController | undefined;
    private copyTargets: CopyTarget[] = [];
    private disposed = false;
    private readonly conversation = new Conversation();

    public constructor(private readonly actions: PanelActions, private readonly host: PanelHost) {}

    public async handle(raw: unknown): Promise<void> {
        const message = parseWebviewMessage(raw);

        if (message === undefined || this.disposed) {
            return;
        }

        switch (message.type) {
            case 'ready':
                await this.refresh();
                return;
            case 'setUp':
            case 'removeKey':
            case 'testConnection':
            case 'openSettings':
                await this.runCommand(message.type);
                return;
            case 'ask':
                await this.ask(message.question);
                return;
            case 'cancel':
                this.abortController?.abort();
                return;
            case 'startOver':
                await this.startOver();
                return;
            case 'copy':
                await this.copy(message.index);
                return;
        }
    }

    public async refresh(): Promise<void> {
        if (this.disposed) {
            return;
        }

        try {
            this.host.post({ type: 'state', status: await this.actions.readStatus(), busy: this.busy, canStartOver: !this.conversation.isEmpty });
        } catch {
            this.host.post({ type: 'problem', message: 'The AI status could not be read.' });
        }
    }

    public dispose(): void {
        this.disposed = true;
        this.abortController?.abort();
    }

    private async startOver(): Promise<void> {
        if (this.busy) {
            return;
        }

        this.conversation.clear();
        this.copyTargets = [];
        this.host.post({ type: 'reset' });
        await this.refresh();
    }

    private async runCommand(command: PanelCommand): Promise<void> {
        if (this.commandRunning || this.busy) {
            return;
        }

        this.commandRunning = true;

        try {
            await this.actions.runCommand(command);
        } catch {
            this.host.post({ type: 'problem', message: UNEXPECTED_FAILURE_MESSAGE });
        } finally {
            this.commandRunning = false;
        }

        await this.refresh();
    }

    private async ask(rawQuestion: string): Promise<void> {
        if (this.busy) {
            return;
        }

        const question = normalizeQuestion(rawQuestion);

        if (question === '') {
            this.host.post({ type: 'problem', message: EMPTY_QUESTION_MESSAGE });
            return;
        }

        this.busy = true;
        this.copyTargets = [];
        // The old cards go away together with their copy targets, so no button is left that does nothing.
        this.host.post({ type: 'clearResults' });

        const controller = new AbortController();

        this.abortController = controller;
        await this.refresh();

        try {
            const outcome = await this.actions.recommend(question, controller.signal, this.conversation);

            // Failures are not recorded, because they say nothing about what the person needs.
            if (outcome.kind === 'result') {
                this.conversation.record(question, outcome.result);
            } else if (outcome.kind === 'cancelled') {
                this.conversation.clear();
            }

            this.show(outcome);
        } catch {
            this.host.post({ type: 'problem', message: UNEXPECTED_FAILURE_MESSAGE });
        } finally {
            this.busy = false;
            this.abortController = undefined;
        }

        await this.refresh();
    }

    private show(outcome: RecommendOutcome): void {
        switch (outcome.kind) {
            case 'result':
                if (outcome.result.kind === 'recommendations') {
                    this.copyTargets = outcome.result.recommendations.map((recommendation) => ({
                        snippet: recommendation.snippet,
                        artifactId: recommendation.artifactId
                    }));
                }

                this.host.post({ type: 'result', result: createResultView(outcome.result, outcome.projectNote) });
                return;
            case 'not-ready':
            case 'failed':
                this.host.post({ type: 'problem', message: outcome.message });
                return;
            case 'cancelled':
                this.host.post({ type: 'note', message: 'The request was cancelled.' });
                return;
            case 'declined':
                return;
        }
    }

    private async copy(index: number): Promise<void> {
        const target = this.copyTargets[index];

        if (target === undefined) {
            return;
        }

        try {
            await this.actions.copy(target.snippet, target.artifactId);
        } catch {
            this.host.post({ type: 'problem', message: 'The dependency could not be copied.' });
        }
    }
}
