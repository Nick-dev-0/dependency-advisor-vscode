import * as assert from 'node:assert/strict';
import { afterEach, suite, test } from 'mocha';
import { AiConsent } from '../../../ai/ai-consent';
import type { StateStore } from '../../../ai/ai-consent';
import { createHealthDisclosure, ensureHealthConsent, resetHealthConsentForTests } from '../../../health/health-consent';

const memory = (): StateStore => {
    const values = new Map<string, unknown>();

    return { get: <T>(key: string, fallback: T) => (values.has(key) ? values.get(key) as T : fallback), update: async (key, value) => { values.set(key, value); } };
};

suite('Package health consent', () => {
    afterEach(() => resetHealthConsentForTests());

    test('says what is sent and where, in plain words', () => {
        const { message, detail } = createHealthDisclosure();

        assert.strictEqual(message, 'Look up package health with deps.dev?');
        assert.ok(detail.includes('api.deps.dev'));
        assert.ok(detail.includes('group, name and version'));
        assert.ok(detail.includes('Nothing else about your project is sent'));
        assert.ok(detail.includes('no AI model is involved'));
        assert.ok(!/[:;\u2014\u2013()]/.test(message + detail));
    });

    test('asks once and remembers a yes', async () => {
        const consent = new AiConsent(memory());
        let asked = 0;
        const confirm = async (): Promise<boolean> => { asked++; return true; };

        assert.strictEqual(await ensureHealthConsent(consent, confirm), true);
        assert.strictEqual(await ensureHealthConsent(consent, confirm), true);
        assert.strictEqual(asked, 1);
    });

    test('does not ask again in the same session after a no, but does not store it', async () => {
        const consent = new AiConsent(memory());
        let asked = 0;

        assert.strictEqual(await ensureHealthConsent(consent, async () => { asked++; return false; }), false);
        assert.strictEqual(await ensureHealthConsent(consent, async () => { asked++; return true; }), false);
        assert.strictEqual(asked, 1);
        assert.strictEqual(consent.has('api.deps.dev'), false);

        resetHealthConsentForTests();
        assert.strictEqual(await ensureHealthConsent(consent, async () => true), true);
    });
});
