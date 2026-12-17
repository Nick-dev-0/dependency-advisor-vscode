import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { PanelController } from '../../../panel/panel-controller';
import type { PanelActions, PanelCommand, RecommendOutcome } from '../../../panel/panel-controller';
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
    public statusError = false;
    public commandError = false;
    public copyError = false;
    public recommendImplementation: (signal: AbortSignal) => Promise<RecommendOutcome> = async () => ({ kind: 'result', result: RESULT, projectNote: 'note' });

    public readonly controller = new PanelController({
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
        recommend: async (question, signal) => {
            this.questions.push(question);
            this.signal = signal;

            return await this.recommendImplementation(signal);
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

        assert.deepStrictEqual(harness.posted, [{ type: 'state', status: STATUS, busy: false, canStartOver: false }]);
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
            runCommand: async (command) => { harness.commands.push(command); await gate; },
            recommend: async () => ({ kind: 'declined' }),
            copy: async () => undefined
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
            runCommand: async () => undefined,
            recommend: async (_question, _signal, conversation) => {
                histories.push(conversation.historyFor('g:demo'));

                return outcomes.shift() as RecommendOutcome;
            },
            copy: async () => undefined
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
            runCommand: async () => undefined,
            recommend: () => new Promise((resolve) => { finish = resolve; }),
            copy: async () => undefined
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
