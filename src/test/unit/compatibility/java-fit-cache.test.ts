import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import type { StateStore } from '../../../ai/ai-consent';
import { JAVA_FIT_CACHE_KEY, JAVA_FIT_CACHE_TTL_MS, JavaFitCache, readStoredFit } from '../../../compatibility/java-fit-cache';

class State implements StateStore {
    public readonly values = new Map<string, unknown>();

    public get<T>(key: string, defaultValue: T): T {
        return this.values.has(key) ? this.values.get(key) as T : defaultValue;
    }

    public async update(key: string, value: unknown): Promise<void> {
        this.values.set(key, value);
    }
}

suite('Java fit cache', () => {
    test('remembers an answer', async () => {
        const cache = new JavaFitCache(new State(), () => 1000);

        await cache.set('a', { status: 'too-new', builtFor: 21, target: 17, tooNew: 2, total: 5 });

        assert.deepStrictEqual(cache.get('a'), { status: 'too-new', builtFor: 21, target: 17, tooNew: 2, total: 5 });
        assert.strictEqual(cache.get('b'), undefined);
    });

    test('does not keep a failed check, because it says nothing about the release', async () => {
        const state = new State();

        await new JavaFitCache(state).set('a', { status: 'unknown', reason: 'x' });

        assert.strictEqual(state.values.has(JAVA_FIT_CACHE_KEY), false);
    });

    test('forgets an answer after thirty days', async () => {
        const state = new State();
        let now = 1000;
        const cache = new JavaFitCache(state, () => now);

        await cache.set('a', { status: 'fits', builtFor: 8, target: 17 });
        now += JAVA_FIT_CACHE_TTL_MS;
        assert.ok(cache.get('a') !== undefined);
        now += 1;
        assert.strictEqual(cache.get('a'), undefined);
    });

    test('keeps the newest answers when there are too many', async () => {
        let now = 1;
        const cache = new JavaFitCache(new State(), () => now, JAVA_FIT_CACHE_TTL_MS, 2);

        for (const key of ['a', 'b', 'c']) {
            now++;
            await cache.set(key, { status: 'no-code' });
        }

        assert.deepStrictEqual(['a', 'b', 'c'].map((key) => cache.get(key) !== undefined), [false, true, true]);
    });

    test('ignores stored data that was tampered with', () => {
        const state = new State();
        state.values.set(JAVA_FIT_CACHE_KEY, {
            odd: { at: 1, fit: { status: 'fits', builtFor: 'x', target: 17 } },
            future: { at: 99999, fit: { status: 'no-code' } },
            fine: { at: 1, fit: { status: 'no-code' } },
            __proto__: { at: 1, fit: { status: 'no-code' } }
        });
        const cache = new JavaFitCache(state, () => 10);

        assert.strictEqual(cache.get('odd'), undefined);
        assert.strictEqual(cache.get('future'), undefined);
        assert.deepStrictEqual(cache.get('fine'), { status: 'no-code' });
        assert.strictEqual(new JavaFitCache(new State()).get('toString'), undefined);
    });

    test('survives a stored value that is not an object', () => {
        const state = new State();
        state.values.set(JAVA_FIT_CACHE_KEY, 'nonsense');

        assert.strictEqual(new JavaFitCache(state).get('a'), undefined);
    });

    test('checks every field of a stored answer', () => {
        assert.strictEqual(readStoredFit({ status: 'too-new', builtFor: 21, target: 17, tooNew: 9, total: 3 }), undefined);
        assert.strictEqual(readStoredFit({ status: 'too-new', builtFor: 21, target: 17, tooNew: 1, total: 0 }), undefined);
        assert.strictEqual(readStoredFit({ status: 'fits', builtFor: 0, target: 17 }), undefined);
        assert.strictEqual(readStoredFit({ status: 'fits', builtFor: 8, target: 1000 }), undefined);
        assert.strictEqual(readStoredFit({ status: 'unknown', reason: 'x' }), undefined);
        assert.strictEqual(readStoredFit(null), undefined);
    });
});
