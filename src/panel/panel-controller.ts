import type { BuildTool } from '../models/project-context';
import { resolveBuildTool } from '../project/build-tool-choice';
import type { IgnoredFinding } from '../security/ignored-findings';
import type { AdvisorResult } from '../recommend/dependency-advisor';
import { Conversation } from '../recommend/conversation';
import { normalizeQuestion } from '../recommend/recommendation-prompts';
import type { VulnerabilityView } from '../security/vulnerability-display';
import type { AiStatusView, LicenseUpdate, PanelMessage, VulnerabilityTarget, VulnerabilityUpdate } from './panel-protocol';
import type { LicenseView } from '../license/license-check';
import { parseWebviewMessage } from './panel-protocol';
import { createResultView } from './panel-view';

export type PanelCommand = 'setUp' | 'removeKey' | 'testConnection' | 'openSettings';

export type RecommendOutcome =
    | { kind: 'result'; result: AdvisorResult; projectNote: string }
    | { kind: 'not-ready'; message: string }
    | { kind: 'declined' }
    | { kind: 'cancelled' }
    | { kind: 'failed'; message: string };

export type VulnerabilityRequest = { kind: 'artifact'; groupId: string; artifactId: string; version: string } | { kind: 'project'; sameProject?: boolean } | { kind: 'all-projects' };

export type VulnerabilityOutcome =
    | { kind: 'result'; view: VulnerabilityView }
    | { kind: 'declined' }
    | { kind: 'cancelled' }
    | { kind: 'failed'; message: string };

export type LicenseOutcome =
    | { kind: 'result'; view: LicenseView }
    | { kind: 'declined' }
    | { kind: 'cancelled' }
    | { kind: 'failed'; message: string };

export interface PanelActions {
    readStatus(): Promise<AiStatusView>;
    // The build tools the workspace uses, found from its files without running anything.
    readBuildTools(): Promise<BuildTool[]>;
    runCommand(command: PanelCommand): Promise<void>;
    recommend(question: string, signal: AbortSignal, conversation: Conversation, buildTool: BuildTool | undefined): Promise<RecommendOutcome>;
    copy(snippet: string, artifactId: string): Promise<void>;
    ignoreFinding?(finding: IgnoredFinding): Promise<void>;
    checkLicenses?(signal: AbortSignal, buildTool: BuildTool | undefined): Promise<LicenseOutcome>;
    checkVulnerabilities(request: VulnerabilityRequest, signal: AbortSignal, buildTool: BuildTool | undefined): Promise<VulnerabilityOutcome>;
}

export interface PanelHost {
    post(message: PanelMessage): void;
}

const EMPTY_QUESTION_MESSAGE = 'Describe what you need a dependency for.';
const UNEXPECTED_FAILURE_MESSAGE = 'Something went wrong. Try again.';

interface CopyTarget {
    snippet: string;
    groupId: string;
    artifactId: string;
    version: string;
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
    // What the items of the last project check stand for, by entry and item.
    private projectFindings: IgnoredFinding[][] = [];
    // Whether the shown findings came from a check of all projects, so that it is the one repeated.
    private checkedAll = false;
    private disposed = false;
    private checking = false;
    private checkAbortController: AbortController | undefined;
    private readonly conversation = new Conversation();
    private buildTools: BuildTool[] = [];
    private selectedBuildTool: BuildTool | undefined;
    // A build file was added or deleted while the panel was working, so the build tools are read once it is done.
    private buildToolsStale = false;

    public constructor(private readonly actions: PanelActions, private readonly host: PanelHost) {}

    public async handle(raw: unknown): Promise<void> {
        const message = parseWebviewMessage(raw);

        if (message === undefined || this.disposed) {
            return;
        }

        switch (message.type) {
            case 'ready':
                await this.loadBuildTools();
                await this.refresh();
                return;
            case 'setBuildTool':
                await this.setBuildTool(message.buildTool);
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
            case 'checkCard': {
                const target = this.copyTargets[message.index];

                if (target !== undefined) {
                    await this.check({ kind: 'card', index: message.index }, { kind: 'artifact', groupId: target.groupId, artifactId: target.artifactId, version: target.version });
                }

                return;
            }
            case 'checkProject':
                await this.check({ kind: 'project' }, { kind: 'project' });
                return;
            case 'checkAllProjects':
                await this.check({ kind: 'project' }, { kind: 'all-projects' });
                return;
            case 'checkLicenses':
                await this.checkLicenses();
                return;
            case 'ignoreFinding':
                await this.ignoreFinding(this.projectFindings[message.entry]?.[message.item]);
                return;
        }
    }

    public async refresh(): Promise<void> {
        if (this.disposed) {
            return;
        }

        try {
            const buildTool = resolveBuildTool(this.buildTools, this.selectedBuildTool);

            this.host.post({
                type: 'state',
                status: await this.actions.readStatus(),
                busy: this.busy,
                canStartOver: !this.conversation.isEmpty,
                buildTools: this.buildTools.length > 1 ? this.buildTools : [],
                ...(buildTool === undefined ? {} : { buildTool })
            });
        } catch {
            this.host.post({ type: 'problem', message: 'The AI status could not be read.' });
        }
    }

    // A build file was added or deleted, so the workspace may use other build tools than before.
    public async buildFilesChanged(): Promise<void> {
        if (this.disposed) {
            return;
        }

        if (this.busy || this.checking || this.commandRunning) {
            this.buildToolsStale = true;
            return;
        }

        await this.reloadBuildTools();
    }

    public dispose(): void {
        this.disposed = true;
        this.abortController?.abort();
        this.checkAbortController?.abort();
    }

    private async loadBuildTools(): Promise<void> {
        try {
            this.buildTools = await this.actions.readBuildTools();
        } catch {
            this.buildTools = [];
        }
    }

    // The build tool in use, which is the only one when the workspace has one.
    private currentBuildTool(): BuildTool | undefined {
        return resolveBuildTool(this.buildTools, this.selectedBuildTool) ?? this.buildTools[0];
    }

    private async reloadBuildTools(): Promise<void> {
        this.buildToolsStale = false;

        const before = this.currentBuildTool();

        await this.loadBuildTools();

        // The results belong to the project of the build tool that was used, so they go when that tool is no longer the one in use.
        if (before !== undefined && this.currentBuildTool() !== before) {
            this.conversation.clear();
            this.copyTargets = [];
            this.host.post({ type: 'reset' });
        }

        await this.refresh();
    }

    // Shows the state again after work, and reads the build tools first when files changed meanwhile.
    private async finishWork(): Promise<void> {
        if (this.buildToolsStale && !this.disposed) {
            await this.reloadBuildTools();
            return;
        }

        await this.refresh();
    }

    // The results and the conversation belong to one project, so they are cleared when the build tool changes.
    private async setBuildTool(buildTool: BuildTool): Promise<void> {
        if (this.busy || this.checking || this.commandRunning || !this.buildTools.includes(buildTool)) {
            return;
        }

        if (resolveBuildTool(this.buildTools, this.selectedBuildTool) !== buildTool) {
            this.selectedBuildTool = buildTool;
            this.conversation.clear();
            this.copyTargets = [];
            this.host.post({ type: 'reset' });
        }

        await this.refresh();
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

        await this.finishWork();
    }

    // The check is repeated afterwards, so the list and the advice match what is left. Cached answers make it quick.
    private async ignoreFinding(finding: IgnoredFinding | undefined): Promise<void> {
        if (finding === undefined || this.actions.ignoreFinding === undefined || this.busy || this.checking || this.commandRunning) {
            return;
        }

        this.projectFindings = [];
        await this.actions.ignoreFinding(finding);
        await this.check({ kind: 'project' }, this.checkedAll ? { kind: 'all-projects' } : { kind: 'project', sameProject: true });
    }

    private async check(target: VulnerabilityTarget, request: VulnerabilityRequest): Promise<void> {
        if (this.busy || this.checking || this.commandRunning) {
            return;
        }

        this.checking = true;

        const controller = new AbortController();
        const post = (update: VulnerabilityUpdate): void => this.host.post({ type: 'vulnerabilities', target, ...update });

        this.checkAbortController = controller;
        post({ state: 'checking' });

        try {
            const outcome = await this.actions.checkVulnerabilities(request, controller.signal, resolveBuildTool(this.buildTools, this.selectedBuildTool));

            if (outcome.kind === 'result') {
                if (target.kind === 'project') {
                    this.checkedAll = request.kind === 'all-projects';
                    this.projectFindings = outcome.view.entries.map(({ library, items }) => library === undefined ? [] : items.map(({ id }) => ({ ...library, id })));
                }

                post({ state: 'done', view: outcome.view });
            } else if (outcome.kind === 'failed') {
                post({ state: 'failed', message: outcome.message });
            } else {
                post({ state: 'idle' });
            }
        } catch {
            post({ state: 'failed', message: 'The check could not be completed.' });
        } finally {
            this.checking = false;
            this.checkAbortController = undefined;
        }

        if (this.buildToolsStale) {
            await this.reloadBuildTools();
        }
    }

    // Shares the flag of the vulnerability check, so only one of the two runs at a time.
    private async checkLicenses(): Promise<void> {
        if (this.actions.checkLicenses === undefined || this.busy || this.checking || this.commandRunning) {
            return;
        }

        this.checking = true;

        const controller = new AbortController();
        const post = (update: LicenseUpdate): void => this.host.post({ type: 'licenses', ...update });

        this.checkAbortController = controller;
        post({ state: 'checking' });

        try {
            const outcome = await this.actions.checkLicenses(controller.signal, resolveBuildTool(this.buildTools, this.selectedBuildTool));

            if (outcome.kind === 'result') {
                post({ state: 'done', view: outcome.view });
            } else if (outcome.kind === 'failed') {
                post({ state: 'failed', message: outcome.message });
            } else {
                post({ state: 'idle' });
            }
        } catch {
            post({ state: 'failed', message: 'The check could not be completed.' });
        } finally {
            this.checking = false;
            this.checkAbortController = undefined;
        }

        if (this.buildToolsStale) {
            await this.reloadBuildTools();
        }
    }

    private async ask(rawQuestion: string): Promise<void> {
        if (this.busy || this.checking) {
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
            const outcome = await this.actions.recommend(question, controller.signal, this.conversation, resolveBuildTool(this.buildTools, this.selectedBuildTool));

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

        await this.finishWork();
    }

    private show(outcome: RecommendOutcome): void {
        switch (outcome.kind) {
            case 'result':
                if (outcome.result.kind === 'recommendations') {
                    this.copyTargets = outcome.result.recommendations.map((recommendation) => ({
                        snippet: recommendation.snippet,
                        groupId: recommendation.groupId,
                        artifactId: recommendation.artifactId,
                        version: recommendation.version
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
