import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { PanelController } from '../../../panel/panel-controller';
import type { PanelActions, PanelCommand, RecommendOutcome, VulnerabilityOutcome, VulnerabilityRequest } from '../../../panel/panel-controller';
import type { BuildTool } from '../../../models/project-context';
import type { AiStatusView, PanelMessage } from '../../../panel/panel-protocol';
import type { AdvisorResult } from '../../../recommend/dependency-advisor';

const STATUS: AiStatusView = { ready: true, headline: 'OpenAI, model m', details: [], setUpLabel: 'Change provider', canTest: true, canRemoveKey: true };

const RESULT: AdvisorResult = {
    kind: 'recommendations',
    summary: 'Use it.',
    recommendations: [
        { groupId: 'g', artifactId: 'first', version: '1', versionManaged: false, scope: 'compile', presence: 'not-found', reason: 'r', confidence: 'high', snippet: '<first/>' },
        { groupId: 'g', artifactId: 'second', version: '2', versionManaged: false, scope: 'compile', presence: 'not-found', reason: 'r', confidence: 'low', snippet: '<second/>' }
    ],
    considered: [],
    unverifiedSuggestions: [],
    warnings: []
};

const nextTick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

class Harness {
    public readonly posted: PanelMessage[] = [];
    public readonly commands: PanelCommand[] = [];
    public readonly questions: string[] = [];
    public readonly copied: Array<[string, string]> = [];
    public signal: AbortSignal | undefined;
    public readonly checks: VulnerabilityRequest[] = [];
    public checkSignal: AbortSignal | undefined;
    public checkImplementation: (request: VulnerabilityRequest) => Promise<VulnerabilityOutcome> = async () => ({ kind: 'result', view: { headline: 'None.', entries: [], notes: [] } });
    public buildTools: BuildTool[] = [];
    public readonly seenBuildTools: Array<BuildTool | undefined> = [];
    public statusError = false;
    public commandError = false;
    public copyError = false;
    public recommendImplementation: (signal: AbortSignal) => Promise<RecommendOutcome> = async () => ({ kind: 'result', result: RESULT, projectNote: 'note' });

    public readonly controller = new PanelController({
        readBuildTools: async () => this.buildTools,
        readStatus: async () => {
            if (this.statusError) {
                throw new Error('boom');
            }

            return STATUS;
        },
        runCommand: async (command) => {
            this.commands.push(command);

            if (this.commandError) {
                throw new Error('boom');
            }
        },
        recommend: async (question, signal, _conversation, buildTool) => {
            this.questions.push(question);
            this.seenBuildTools.push(buildTool);
            this.signal = signal;

            return await this.recommendImplementation(signal);
        },
        checkVulnerabilities: async (request, signal, buildTool) => {
            this.checks.push(request);
            this.seenBuildTools.push(buildTool);
            this.checkSignal = signal;

            return await this.checkImplementation(request);
        },
        copy: async (snippet, artifactId) => {
            if (this.copyError) {
                throw new Error('boom');
            }

            this.copied.push([snippet, artifactId]);
        }
    } satisfies PanelActions, { post: (message) => this.posted.push(message) });

    public types(): string[] {
        return this.posted.map((message) => message.type);
    }
}

suite('Panel controller', () => {
    test('sends the status when the page is ready', async () => {
        const harness = new Harness();

        await harness.controller.handle({ type: 'ready' });

        assert.deepStrictEqual(harness.posted, [{ type: 'state', status: STATUS, busy: false, canStartOver: false, buildTools: [] }]);
    });

    test('reports a problem when the status cannot be read', async () => {
        const harness = new Harness();

        harness.statusError = true;
        await harness.controller.handle({ type: 'ready' });

        assert.deepStrictEqual(harness.posted, [{ type: 'problem', message: 'The AI status could not be read.' }]);
    });

    test('ignores messages that it does not understand', async () => {
        const harness = new Harness();

        await harness.controller.handle({ type: 'delete everything' });
        await harness.controller.handle('ready');
        await harness.controller.handle(undefined);

        assert.deepStrictEqual(harness.posted, []);
        assert.deepStrictEqual(harness.commands, []);
    });

    test('runs the setup commands and then refreshes the status', async () => {
        const harness = new Harness();

        for (const type of ['setUp', 'removeKey', 'testConnection', 'openSettings']) {
            await harness.controller.handle({ type });
        }

        assert.deepStrictEqual(harness.commands, ['setUp', 'removeKey', 'testConnection', 'openSettings']);
        assert.deepStrictEqual(harness.types(), ['state', 'state', 'state', 'state']);
    });

    test('tells the page when a command fails and still refreshes', async () => {
        const harness = new Harness();

        harness.commandError = true;
        await harness.controller.handle({ type: 'setUp' });

        assert.deepStrictEqual(harness.types(), ['problem', 'state']);
    });

    test('does not start a second command while one is running', async () => {
        const harness = new Harness();
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const controller = new PanelController({
            readStatus: async () => STATUS,
            readBuildTools: async () => [],
            runCommand: async (command) => { harness.commands.push(command); await gate; },
            recommend: async () => ({ kind: 'declined' }),
            copy: async () => undefined,
            checkVulnerabilities: async () => ({ kind: 'declined' })
        }, { post: (message) => harness.posted.push(message) });

        const first = controller.handle({ type: 'setUp' });

        await controller.handle({ type: 'removeKey' });
        release();
        await first;

        assert.deepStrictEqual(harness.commands, ['setUp']);
    });

    test('asks the model with the cleaned question and shows the result', async () => {
        const harness = new Harness();

        await harness.controller.handle({ type: 'ask', question: '  parse\n\nCSV   files ' });

        assert.deepStrictEqual(harness.questions, ['parse CSV files']);
        assert.deepStrictEqual(harness.types(), ['clearResults', 'state', 'result', 'state']);
        assert.deepStrictEqual((harness.posted[1] as { busy: boolean }).busy, true);
        assert.deepStrictEqual((harness.posted[3] as { busy: boolean }).busy, false);

        const result = harness.posted[2] as Extract<PanelMessage, { type: 'result' }>;

        assert.strictEqual(result.result.kind, 'recommendations');
    });

    test('asks for a question when the text is empty', async () => {
        const harness = new Harness();

        await harness.controller.handle({ type: 'ask', question: ' \n ' });

        assert.deepStrictEqual(harness.posted, [{ type: 'problem', message: 'Describe what you need a dependency for.' }]);
        assert.deepStrictEqual(harness.questions, []);
    });

    test('does not start a second request while one is running', async () => {
        const harness = new Harness();
        let release: () => void = () => undefined;

        harness.recommendImplementation = () => new Promise((resolve) => {
            release = () => resolve({ kind: 'declined' });
        });

        const first = harness.controller.handle({ type: 'ask', question: 'one' });

        await harness.controller.handle({ type: 'ask', question: 'two' });
        await harness.controller.handle({ type: 'setUp' });
        release();
        await first;

        assert.deepStrictEqual(harness.questions, ['one']);
        assert.deepStrictEqual(harness.commands, []);
    });

    test('allows a new request after the first one finishes', async () => {
        const harness = new Harness();

        await harness.controller.handle({ type: 'ask', question: 'one' });
        await harness.controller.handle({ type: 'ask', question: 'two' });

        assert.deepStrictEqual(harness.questions, ['one', 'two']);
    });

    test('cancels the running request', async () => {
        const harness = new Harness();
        let release: () => void = () => undefined;

        harness.recommendImplementation = (signal) => new Promise((resolve) => {
            release = () => resolve(signal.aborted ? { kind: 'cancelled' } : { kind: 'declined' });
        });

        const pending = harness.controller.handle({ type: 'ask', question: 'one' });

        await nextTick();
        await harness.controller.handle({ type: 'cancel' });
        assert.strictEqual(harness.signal?.aborted, true);
        release();
        await pending;

        assert.ok(harness.posted.some((message) => message.type === 'note' && message.message === 'The request was cancelled.'));
        assert.strictEqual((harness.posted.at(-1) as { busy: boolean }).busy, false);
    });

    test('cancel does nothing when nothing is running', async () => {
        const harness = new Harness();

        await harness.controller.handle({ type: 'cancel' });

        assert.deepStrictEqual(harness.posted, []);
    });

    test('shows problems from the outcome', async () => {
        const harness = new Harness();

        harness.recommendImplementation = async () => ({ kind: 'not-ready', message: 'No API key is stored.' });
        await harness.controller.handle({ type: 'ask', question: 'one' });
        harness.recommendImplementation = async () => ({ kind: 'failed', message: 'Maven Central could not be searched.' });
        await harness.controller.handle({ type: 'ask', question: 'two' });

        const problems = harness.posted.filter((message) => message.type === 'problem');

        assert.deepStrictEqual(problems, [
            { type: 'problem', message: 'No API key is stored.' },
            { type: 'problem', message: 'Maven Central could not be searched.' }
        ]);
    });

    test('says nothing when the person declined', async () => {
        const harness = new Harness();

        harness.recommendImplementation = async () => ({ kind: 'declined' });
        await harness.controller.handle({ type: 'ask', question: 'one' });

        assert.deepStrictEqual(harness.types(), ['clearResults', 'state', 'state']);
    });

    test('recovers when the request throws', async () => {
        const harness = new Harness();

        harness.recommendImplementation = async () => { throw new Error('boom'); };
        await harness.controller.handle({ type: 'ask', question: 'one' });

        assert.deepStrictEqual(harness.posted.filter((message) => message.type === 'problem'), [{ type: 'problem', message: 'Something went wrong. Try again.' }]);
        assert.strictEqual((harness.posted.at(-1) as { busy: boolean }).busy, false);

        await harness.controller.handle({ type: 'ask', question: 'two' });
        assert.deepStrictEqual(harness.questions, ['one', 'two']);
    });

    test('copies the snippet it stored and not text from the page', async () => {
        const harness = new Harness();

        await harness.controller.handle({ type: 'ask', question: 'one' });
        await harness.controller.handle({ type: 'copy', index: 1, snippet: '<evil/>' });
        await harness.controller.handle({ type: 'copy', index: 0 });

        assert.deepStrictEqual(harness.copied, [['<second/>', 'second'], ['<first/>', 'first']]);
    });

    test('ignores a copy request for a card that does not exist', async () => {
        const harness = new Harness();

        await harness.controller.handle({ type: 'copy', index: 0 });
        await harness.controller.handle({ type: 'ask', question: 'one' });
        const count = harness.posted.length;

        await harness.controller.handle({ type: 'copy', index: 5 });

        assert.deepStrictEqual(harness.copied, []);
        assert.strictEqual(harness.posted.length, count);
    });

    test('forgets the old cards when a new request starts', async () => {
        const harness = new Harness();

        await harness.controller.handle({ type: 'ask', question: 'one' });
        harness.recommendImplementation = async () => ({ kind: 'result', result: { kind: 'clarification', message: 'More detail?' }, projectNote: 'n' });
        await harness.controller.handle({ type: 'ask', question: 'two' });
        await harness.controller.handle({ type: 'copy', index: 0 });

        assert.deepStrictEqual(harness.copied, []);
    });

    test('tells the page when copying fails', async () => {
        const harness = new Harness();

        await harness.controller.handle({ type: 'ask', question: 'one' });
        harness.copyError = true;
        await harness.controller.handle({ type: 'copy', index: 0 });

        assert.deepStrictEqual(harness.posted.at(-1), { type: 'problem', message: 'The dependency could not be copied.' });
    });

    test('stops answering and cancels the request after it is disposed', async () => {
        const harness = new Harness();
        let release: () => void = () => undefined;

        harness.recommendImplementation = () => new Promise((resolve) => { release = () => resolve({ kind: 'declined' }); });

        const pending = harness.controller.handle({ type: 'ask', question: 'one' });

        await nextTick();
        harness.controller.dispose();
        assert.strictEqual(harness.signal?.aborted, true);
        release();
        await pending;
        const count = harness.posted.length;

        await harness.controller.handle({ type: 'ready' });
        await harness.controller.refresh();

        assert.strictEqual(harness.posted.length, count);
    });

    test('ignores every request after it is disposed', async () => {
        const harness = new Harness();

        harness.controller.dispose();

        for (const message of [{ type: 'setUp' }, { type: 'removeKey' }, { type: 'ask', question: 'one' }, { type: 'copy', index: 0 }]) {
            await harness.controller.handle(message);
        }

        assert.deepStrictEqual(harness.commands, []);
        assert.deepStrictEqual(harness.questions, []);
        assert.deepStrictEqual(harness.posted, []);
    });
});

suite('Panel conversation', () => {
    const clarification: RecommendOutcome = { kind: 'result', result: { kind: 'clarification', message: 'Unit or integration?' }, projectNote: 'n' };

    function create(outcomes: RecommendOutcome[]) {
        const posted: PanelMessage[] = [];
        const histories: unknown[] = [];
        const controller = new PanelController({
            readStatus: async () => STATUS,
            readBuildTools: async () => [],
            runCommand: async () => undefined,
            recommend: async (_question, _signal, conversation) => {
                histories.push(conversation.historyFor('g:demo'));

                return outcomes.shift() as RecommendOutcome;
            },
            copy: async () => undefined,
            checkVulnerabilities: async () => ({ kind: 'declined' })
        }, { post: (message) => posted.push(message) });
        const ask = (question: string): Promise<void> => controller.handle({ type: 'ask', question });
        const canStartOver = (): boolean => {
            const last = posted[posted.length - 1];

            return last.type === 'state' && last.canStartOver;
        };

        return { posted, histories, controller, ask, canStartOver };
    }

    test('sends the earlier exchange with the reply to a question', async () => {
        const panel = create([clarification, clarification]);

        await panel.ask('i want to test');
        assert.strictEqual(panel.canStartOver(), true);
        await panel.ask('unit');

        assert.deepStrictEqual(panel.histories, [[], [{ question: 'i want to test', reply: 'Unit or integration?' }]]);
    });

    test('forgets after a recommendation', async () => {
        const panel = create([clarification, { kind: 'result', result: RESULT, projectNote: 'n' }, clarification]);

        await panel.ask('a');
        await panel.ask('b');
        assert.strictEqual(panel.canStartOver(), false);
        await panel.ask('c');

        assert.deepStrictEqual(panel.histories[2], []);
    });

    test('forgets after a cancellation', async () => {
        const panel = create([clarification, { kind: 'cancelled' }, clarification]);

        await panel.ask('a');
        await panel.ask('b');
        await panel.ask('c');

        assert.deepStrictEqual(panel.histories[2], []);
    });

    test('keeps the conversation through a failure and does not add the failure to it', async () => {
        const panel = create([clarification, { kind: 'failed', message: 'Timed out.' }, clarification]);

        await panel.ask('a');
        await panel.ask('b');
        await panel.ask('c');

        assert.deepStrictEqual(panel.histories[2], [{ question: 'a', reply: 'Unit or integration?' }]);
    });

    test('forgets and resets the page on start over', async () => {
        const panel = create([clarification, clarification]);

        await panel.ask('a');
        await panel.controller.handle({ type: 'startOver' });
        assert.ok(panel.posted.some((message) => message.type === 'reset'));
        assert.strictEqual(panel.canStartOver(), false);
        await panel.ask('b');

        assert.deepStrictEqual(panel.histories[1], []);
    });

    test('ignores start over while a request is running', async () => {
        const posted: PanelMessage[] = [];
        let finish: (outcome: RecommendOutcome) => void = () => undefined;
        const controller = new PanelController({
            readStatus: async () => STATUS,
            readBuildTools: async () => [],
            runCommand: async () => undefined,
            recommend: () => new Promise((resolve) => { finish = resolve; }),
            copy: async () => undefined,
            checkVulnerabilities: async () => ({ kind: 'declined' })
        }, { post: (message) => posted.push(message) });
        const running = controller.handle({ type: 'ask', question: 'a' });

        await nextTick();
        await controller.handle({ type: 'startOver' });
        finish(clarification);
        await running;

        assert.ok(!posted.some((message) => message.type === 'reset'));
    });
});

suite('Panel results', () => {
    test('clears the previous results before a new request runs', async () => {
        const harness = new Harness();
        let postedBeforeRequest: string[] = [];

        harness.recommendImplementation = async () => {
            postedBeforeRequest = harness.types();

            return { kind: 'cancelled' };
        };
        await harness.controller.handle({ type: 'ask', question: 'parse csv' });

        assert.ok(postedBeforeRequest.includes('clearResults'));
    });

    test('keeps the previous results when the question is empty', async () => {
        const harness = new Harness();

        await harness.controller.handle({ type: 'ask', question: '   ' });

        assert.ok(!harness.types().includes('clearResults'));
    });
});

suite('Panel vulnerability checks', () => {
    const view = { headline: 'None.', entries: [], notes: [] };
    const vulnerabilityMessages = (harness: Harness): PanelMessage[] => harness.posted.filter((message) => message.type === 'vulnerabilities');

    test('checks the version of a card that is shown and puts the answer on that card', async () => {
        const harness = new Harness();

        harness.recommendImplementation = async () => ({ kind: 'result', result: { ...RESULT, recommendations: [{ ...(RESULT as Extract<AdvisorResult, { kind: 'recommendations' }>).recommendations[1], groupId: 'org.x', version: '2.5' }] }, projectNote: 'n' });
        await harness.controller.handle({ type: 'ask', question: 'q' });
        await harness.controller.handle({ type: 'checkCard', index: 0 });

        assert.deepStrictEqual(harness.checks, [{ kind: 'artifact', groupId: 'org.x', artifactId: 'second', version: '2.5' }]);
        assert.deepStrictEqual(vulnerabilityMessages(harness), [
            { type: 'vulnerabilities', target: { kind: 'card', index: 0 }, state: 'checking' },
            { type: 'vulnerabilities', target: { kind: 'card', index: 0 }, state: 'done', view }
        ]);
    });

    test('ignores a check for a card that does not exist and never takes the coordinates from the page', async () => {
        const harness = new Harness();

        await harness.controller.handle({ type: 'checkCard', index: 0 });
        await harness.controller.handle({ type: 'checkCard', index: 0, groupId: 'evil', artifactId: 'evil', version: '9' });

        assert.deepStrictEqual(harness.checks, []);
    });

    test('checks the whole project', async () => {
        const harness = new Harness();

        await harness.controller.handle({ type: 'checkProject' });

        assert.deepStrictEqual(harness.checks, [{ kind: 'project' }]);
        assert.deepStrictEqual(vulnerabilityMessages(harness).map((message) => message.type === 'vulnerabilities' && message.state), ['checking', 'done']);
    });

    test('tells the page when the check failed or threw', async () => {
        const harness = new Harness();

        harness.checkImplementation = async () => ({ kind: 'failed', message: 'OSV could not be reached.' });
        await harness.controller.handle({ type: 'checkProject' });
        harness.checkImplementation = async () => { throw new Error('boom'); };
        await harness.controller.handle({ type: 'checkProject' });

        assert.deepStrictEqual(vulnerabilityMessages(harness).filter((message) => message.type === 'vulnerabilities' && message.state !== 'checking'), [
            { type: 'vulnerabilities', target: { kind: 'project' }, state: 'failed', message: 'OSV could not be reached.' },
            { type: 'vulnerabilities', target: { kind: 'project' }, state: 'failed', message: 'The check could not be completed.' }
        ]);
    });

    test('lets the page stop waiting when the check was declined or cancelled', async () => {
        const harness = new Harness();

        for (const kind of ['declined', 'cancelled'] as const) {
            harness.checkImplementation = async () => ({ kind });
            await harness.controller.handle({ type: 'checkProject' });
        }

        assert.deepStrictEqual(vulnerabilityMessages(harness).filter((message) => message.type === 'vulnerabilities' && message.state === 'idle').length, 2);
    });

    test('runs one check at a time and does not ask while a check runs', async () => {
        const harness = new Harness();
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => { release = resolve; });

        harness.checkImplementation = async () => { await gate; return { kind: 'result', view }; };

        const first = harness.controller.handle({ type: 'checkProject' });

        await nextTick();
        await harness.controller.handle({ type: 'checkProject' });
        await harness.controller.handle({ type: 'ask', question: 'parse csv' });
        release();
        await first;

        assert.strictEqual(harness.checks.length, 1);
        assert.deepStrictEqual(harness.questions, []);
    });

    test('does not check while a recommendation is being made', async () => {
        const harness = new Harness();
        let finish: (outcome: RecommendOutcome) => void = () => undefined;

        harness.recommendImplementation = () => new Promise((resolve) => { finish = resolve; });

        const running = harness.controller.handle({ type: 'ask', question: 'a' });

        await nextTick();
        await harness.controller.handle({ type: 'checkProject' });
        finish({ kind: 'cancelled' });
        await running;

        assert.deepStrictEqual(harness.checks, []);
    });

    test('stops a running check when the panel is closed', async () => {
        const harness = new Harness();

        harness.checkImplementation = () => new Promise(() => undefined);

        void harness.controller.handle({ type: 'checkProject' });
        await nextTick();
        harness.controller.dispose();

        assert.strictEqual(harness.checkSignal?.aborted, true);
    });
});

suite('Panel controller build tool choice', () => {
    test('offers no choice when the workspace uses one build tool', async () => {
        const harness = new Harness();

        harness.buildTools = ['gradle'];
        await harness.controller.handle({ type: 'ready' });

        assert.deepStrictEqual(harness.posted, [{ type: 'state', status: STATUS, busy: false, canStartOver: false, buildTools: [] }]);
    });

    test('offers the choice and starts with Maven when the workspace uses both', async () => {
        const harness = new Harness();

        harness.buildTools = ['maven', 'gradle'];
        await harness.controller.handle({ type: 'ready' });

        assert.deepStrictEqual(harness.posted, [{ type: 'state', status: STATUS, busy: false, canStartOver: false, buildTools: ['maven', 'gradle'], buildTool: 'maven' }]);
    });

    test('uses the chosen build tool for questions and project checks', async () => {
        const harness = new Harness();

        harness.buildTools = ['maven', 'gradle'];
        await harness.controller.handle({ type: 'ready' });
        await harness.controller.handle({ type: 'setBuildTool', buildTool: 'gradle' });
        await harness.controller.handle({ type: 'ask', question: 'parse csv' });
        await harness.controller.handle({ type: 'checkProject' });

        assert.deepStrictEqual(harness.seenBuildTools, ['gradle', 'gradle']);

        const lastState = harness.posted.filter((message) => message.type === 'state').pop();

        assert.ok(lastState?.type === 'state' && lastState.buildTool === 'gradle');
    });

    test('passes no build tool when there is nothing to choose', async () => {
        const harness = new Harness();

        harness.buildTools = ['maven'];
        await harness.controller.handle({ type: 'ready' });
        await harness.controller.handle({ type: 'ask', question: 'parse csv' });

        assert.deepStrictEqual(harness.seenBuildTools, [undefined]);
    });

    test('clears the results when the build tool changes', async () => {
        const harness = new Harness();

        harness.buildTools = ['maven', 'gradle'];
        await harness.controller.handle({ type: 'ready' });
        await harness.controller.handle({ type: 'ask', question: 'parse csv' });
        harness.posted.length = 0;
        await harness.controller.handle({ type: 'setBuildTool', buildTool: 'gradle' });
        await harness.controller.handle({ type: 'copy', index: 0 });

        assert.deepStrictEqual(harness.types(), ['reset', 'state']);
        assert.deepStrictEqual(harness.copied, []);

        const last = harness.posted[1];

        assert.ok(last.type === 'state' && !last.canStartOver);
    });

    test('keeps everything when the same build tool is chosen again', async () => {
        const harness = new Harness();

        harness.buildTools = ['maven', 'gradle'];
        await harness.controller.handle({ type: 'ready' });
        await harness.controller.handle({ type: 'ask', question: 'parse csv' });
        harness.posted.length = 0;
        await harness.controller.handle({ type: 'setBuildTool', buildTool: 'maven' });

        assert.deepStrictEqual(harness.types(), ['state']);
    });

    test('ignores a build tool the workspace does not use', async () => {
        const harness = new Harness();

        harness.buildTools = ['maven', 'gradle'];
        await harness.controller.handle({ type: 'ready' });
        harness.posted.length = 0;
        await harness.controller.handle({ type: 'setBuildTool', buildTool: 'npm' });

        assert.deepStrictEqual(harness.posted, []);
    });

    test('shows no choice when the files could not be checked', async () => {
        const harness = new Harness();

        harness.buildTools = ['maven', 'gradle'];

        const failing = new PanelController({
            readStatus: async () => STATUS,
            readBuildTools: async () => { throw new Error('boom'); },
            runCommand: async () => undefined,
            recommend: async () => ({ kind: 'declined' }),
            copy: async () => undefined,
            checkVulnerabilities: async () => ({ kind: 'declined' })
        } satisfies PanelActions, { post: (message) => harness.posted.push(message) });

        await failing.handle({ type: 'ready' });

        assert.deepStrictEqual(harness.posted, [{ type: 'state', status: STATUS, busy: false, canStartOver: false, buildTools: [] }]);
    });
});

suite('Panel controller build files changing', () => {
    test('offers the choice once a second build tool appears and keeps the results', async () => {
        const harness = new Harness();

        harness.buildTools = ['maven'];
        await harness.controller.handle({ type: 'ready' });
        await harness.controller.handle({ type: 'ask', question: 'parse csv' });
        harness.posted.length = 0;
        harness.buildTools = ['maven', 'gradle'];
        await harness.controller.buildFilesChanged();
        await harness.controller.handle({ type: 'copy', index: 0 });

        const [state] = harness.posted;

        assert.deepStrictEqual(harness.types(), ['state']);
        assert.ok(state.type === 'state' && state.buildTools.join() === 'maven,gradle' && state.buildTool === 'maven');
        assert.strictEqual(harness.copied.length, 1);
    });

    test('takes the choice away when only one build tool is left', async () => {
        const harness = new Harness();

        harness.buildTools = ['maven', 'gradle'];
        await harness.controller.handle({ type: 'ready' });
        harness.posted.length = 0;
        harness.buildTools = ['maven'];
        await harness.controller.buildFilesChanged();

        assert.deepStrictEqual(harness.posted, [{ type: 'state', status: STATUS, busy: false, canStartOver: false, buildTools: [] }]);
    });

    test('clears the results when the build tool in use is gone', async () => {
        const harness = new Harness();

        harness.buildTools = ['maven', 'gradle'];
        await harness.controller.handle({ type: 'ready' });
        await harness.controller.handle({ type: 'setBuildTool', buildTool: 'gradle' });
        await harness.controller.handle({ type: 'ask', question: 'parse csv' });
        harness.posted.length = 0;
        harness.buildTools = ['maven'];
        await harness.controller.buildFilesChanged();
        await harness.controller.handle({ type: 'copy', index: 0 });

        assert.deepStrictEqual(harness.types(), ['reset', 'state']);
        assert.deepStrictEqual(harness.copied, []);
    });

    test('clears the results when the only build tool is replaced by another', async () => {
        const harness = new Harness();

        harness.buildTools = ['gradle'];
        await harness.controller.handle({ type: 'ready' });
        harness.posted.length = 0;
        harness.buildTools = ['maven'];
        await harness.controller.buildFilesChanged();

        assert.deepStrictEqual(harness.types(), ['reset', 'state']);
    });

    test('goes back to the chosen build tool when it returns', async () => {
        const harness = new Harness();

        harness.buildTools = ['maven', 'gradle'];
        await harness.controller.handle({ type: 'ready' });
        await harness.controller.handle({ type: 'setBuildTool', buildTool: 'gradle' });
        harness.buildTools = ['maven'];
        await harness.controller.buildFilesChanged();
        harness.buildTools = ['maven', 'gradle'];
        await harness.controller.buildFilesChanged();

        const last = harness.posted.filter((message) => message.type === 'state').pop();

        assert.ok(last?.type === 'state' && last.buildTool === 'gradle');
    });

    test('waits for a running request before it reads the build tools', async () => {
        const harness = new Harness();
        let release: () => void = () => undefined;

        harness.buildTools = ['maven'];
        await harness.controller.handle({ type: 'ready' });
        harness.recommendImplementation = () => new Promise((resolve) => {
            release = () => resolve({ kind: 'declined' });
        });

        const pending = harness.controller.handle({ type: 'ask', question: 'one' });

        await nextTick();
        harness.buildTools = ['maven', 'gradle'];
        harness.posted.length = 0;
        await harness.controller.buildFilesChanged();

        assert.deepStrictEqual(harness.types(), []);

        release();
        await pending;

        const last = harness.posted.filter((message) => message.type === 'state').pop();

        assert.ok(last?.type === 'state' && last.buildTools.length === 2 && !last.busy);
    });

    test('does nothing after the panel was disposed', async () => {
        const harness = new Harness();

        harness.buildTools = ['maven'];
        await harness.controller.handle({ type: 'ready' });
        harness.controller.dispose();
        harness.posted.length = 0;
        harness.buildTools = ['maven', 'gradle'];
        await harness.controller.buildFilesChanged();

        assert.deepStrictEqual(harness.types(), []);
    });
});

suite('Panel ignoring a finding', () => {
    test('ignores the finding the number stands for and repeats the check of the same project', async () => {
        const ignored: unknown[] = [];
        const requests: VulnerabilityRequest[] = [];
        const view = { headline: 'h', notes: [], entries: [{ title: 't', library: { groupId: 'g', artifactId: 'a' }, items: [{ id: 'GHSA-aaaa-aaaa-aaaa', url: '', severity: '', fixedIn: '' }] }] };
        const controller = new PanelController({
            readStatus: async () => { throw new Error('not needed'); },
            readBuildTools: async () => [],
            runCommand: async () => undefined,
            recommend: async () => ({ kind: 'declined' }),
            copy: async () => undefined,
            checkVulnerabilities: async (request) => {
                requests.push(request);
                return { kind: 'result', view };
            },
            ignoreFinding: async (finding) => { ignored.push(finding); }
        }, { post: () => undefined });

        await controller.handle({ type: 'ignoreFinding', entry: 0, item: 0 });
        await controller.handle({ type: 'checkProject' });
        await controller.handle({ type: 'ignoreFinding', entry: 0, item: 5 });
        await controller.handle({ type: 'ignoreFinding', entry: 0, item: 0 });

        assert.deepStrictEqual(ignored, [{ groupId: 'g', artifactId: 'a', id: 'GHSA-aaaa-aaaa-aaaa' }]);
        assert.deepStrictEqual(requests, [{ kind: 'project' }, { kind: 'project', sameProject: true }]);

        // After a check of all projects, ignoring a finding repeats that check.
        requests.length = 0;
        await controller.handle({ type: 'checkAllProjects' });
        await controller.handle({ type: 'ignoreFinding', entry: 0, item: 0 });
        assert.deepStrictEqual(requests, [{ kind: 'all-projects' }, { kind: 'all-projects' }]);
    });

    test('checks licenses for the panel, one check at a time', async () => {
        const posted: PanelMessage[] = [];
        const view = { headline: 'app. 1 of 1 libraries need no attention for your project license.', projectLicense: 'p', groups: [], notes: [] };
        let calls = 0;
        let release = (): void => undefined;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const controller = new PanelController({
            readStatus: async () => { throw new Error('not needed'); },
            readBuildTools: async () => [],
            runCommand: async () => undefined,
            recommend: async () => ({ kind: 'declined' }),
            copy: async () => undefined,
            checkVulnerabilities: async () => { throw new Error('a license check is running'); },
            checkLicenses: async () => { calls++; await gate; return { kind: 'result', view }; }
        }, { post: (message) => posted.push(message) });

        const first = controller.handle({ type: 'checkLicenses' });

        await controller.handle({ type: 'checkLicenses' });
        await controller.handle({ type: 'checkProject' });
        release();
        await first;

        assert.strictEqual(calls, 1);
        assert.deepStrictEqual(posted, [{ type: 'licenses', state: 'checking' }, { type: 'licenses', state: 'done', view }]);
    });
});
