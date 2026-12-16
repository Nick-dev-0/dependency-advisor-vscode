import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { runHedged } from '../../../recommend/hedged-request';

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitForAbort(signal: AbortSignal): Promise<never> {
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
}

suite('Hedged requests', () => {
    test('returns the first answer without starting a second attempt', async () => {
        let calls = 0;

        const result = await runHedged(async () => {
            calls++;
            return 'fast';
        }, { hedgeAfterMs: 20 });

        await sleep(40);

        assert.deepStrictEqual(result, { value: 'fast', attempts: 1 });
        assert.strictEqual(calls, 1);
    });

    test('starts a second attempt when the first one is slow and keeps the one that answers', async () => {
        const signals: AbortSignal[] = [];

        const result = await runHedged(async (signal) => {
            signals.push(signal);

            if (signals.length === 1) {
                return await waitForAbort(signal);
            }

            return 'second';
        }, { hedgeAfterMs: 10 });

        assert.deepStrictEqual(result, { value: 'second', attempts: 2 });
        assert.strictEqual(signals[0].aborted, true);
    });

    test('keeps the first attempt when it answers after the second one was started', async () => {
        let calls = 0;

        const result = await runHedged(async (signal) => {
            calls++;

            if (calls === 1) {
                await sleep(30);
                return 'first';
            }

            return await waitForAbort(signal);
        }, { hedgeAfterMs: 5 });

        assert.strictEqual(result.value, 'first');
        assert.strictEqual(result.attempts, 2);
    });

    test('retries straight away when an attempt fails', async () => {
        let calls = 0;
        const startedAt = Date.now();

        const result = await runHedged(async () => {
            calls++;

            if (calls === 1) {
                throw new Error('connection reset');
            }

            return 'again';
        }, { hedgeAfterMs: 5000 });

        assert.deepStrictEqual(result, { value: 'again', attempts: 2 });
        assert.ok(Date.now() - startedAt < 1000);
    });

    test('does not retry a failure that would only repeat', async () => {
        let calls = 0;

        await assert.rejects(runHedged(async () => {
            calls++;
            throw new Error('HTTP 429');
        }, { hedgeAfterMs: 5, shouldRetry: () => false }), /HTTP 429/);

        await sleep(30);

        assert.strictEqual(calls, 1);
    });

    test('waits for the running attempt when the other one fails for good', async () => {
        let calls = 0;

        const result = await runHedged(async () => {
            calls++;

            if (calls === 1) {
                await sleep(40);
                return 'slow but fine';
            }

            throw new Error('HTTP 429');
        }, { hedgeAfterMs: 5, shouldRetry: (error) => !(error instanceof Error && error.message.includes('429')) });

        assert.strictEqual(result.value, 'slow but fine');
    });

    test('fails with the last error when every attempt fails', async () => {
        let calls = 0;

        await assert.rejects(runHedged(async () => {
            calls++;
            throw new Error(`failure ${calls}`);
        }, { hedgeAfterMs: 5 }), /failure 2/);

        assert.strictEqual(calls, 2);
    });

    test('treats an attempt that throws at once as a failed attempt', async () => {
        let calls = 0;

        const result = await runHedged((): Promise<string> => {
            calls++;

            if (calls === 1) {
                throw new Error('thrown early');
            }

            return Promise.resolve('recovered');
        }, { hedgeAfterMs: 5 });

        assert.strictEqual(result.value, 'recovered');
    });

    test('never starts more attempts than allowed', async () => {
        let calls = 0;

        await assert.rejects(runHedged(async () => {
            calls++;
            throw new Error('nope');
        }, { hedgeAfterMs: 1, maxAttempts: 1 }));

        await sleep(20);

        assert.strictEqual(calls, 1);
    });

    test('stops and cancels the attempts when the caller cancels', async () => {
        const controller = new AbortController();
        const signals: AbortSignal[] = [];

        const pending = runHedged((signal) => {
            signals.push(signal);
            return waitForAbort(signal);
        }, { hedgeAfterMs: 5, signal: controller.signal });

        await sleep(20);
        controller.abort();

        await assert.rejects(pending);
        assert.strictEqual(signals.length, 2);
        assert.ok(signals.every((signal) => signal.aborted));
    });

    test('does not start anything when the caller has already cancelled', async () => {
        const controller = new AbortController();
        let calls = 0;

        controller.abort();

        await assert.rejects(runHedged(async () => {
            calls++;
            return 'never';
        }, { hedgeAfterMs: 5, signal: controller.signal }));

        assert.strictEqual(calls, 0);
    });
});
