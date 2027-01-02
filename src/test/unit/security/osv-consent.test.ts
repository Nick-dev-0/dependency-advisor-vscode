import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { AiConsent } from '../../../ai/ai-consent';
import type { StateStore } from '../../../ai/ai-consent';
import { createOsvDisclosure, ensureOsvConsent, OSV_CONSENT } from '../../../security/osv-consent';

const memory = (): StateStore => {
    const values = new Map<string, unknown>();

    return { get: <T>(key: string, fallback: T) => (values.has(key) ? values.get(key) as T : fallback), update: async (key, value) => { values.set(key, value); } };
};

suite('OSV consent', () => {
    test('says what is sent and where, in plain words', () => {
        const { message, detail } = createOsvDisclosure();

        assert.strictEqual(message, 'Check your dependencies with OSV?');
        assert.ok(detail.includes('api.osv.dev'));
        assert.ok(detail.includes('group, name and version'));
        assert.ok(detail.includes('Nothing else about your project is sent'));
        assert.ok(detail.includes('no AI model is involved'));
        assert.ok(detail.includes('only asked once'));
        assert.ok(!/[:;\u2014\u2013()]/.test(message + detail));
    });

    test('asks once and remembers the answer', async () => {
        const consent = new AiConsent(memory());
        let asked = 0;
        const confirm = async (): Promise<boolean> => { asked++; return true; };

        assert.strictEqual(await ensureOsvConsent(consent, confirm), true);
        assert.strictEqual(await ensureOsvConsent(consent, confirm), true);
        assert.strictEqual(asked, 1);
    });

    test('asks again someone who agreed before checks could run by themselves', async () => {
        const consent = new AiConsent(memory());
        let asked = 0;

        await consent.grant('api.osv.dev');

        assert.strictEqual(consent.has(OSV_CONSENT), false);
        await ensureOsvConsent(consent, async () => { asked++; return true; });
        assert.deepStrictEqual([asked, consent.has(OSV_CONSENT)], [1, true]);
    });

    test('does not remember a refusal and asks again next time', async () => {
        const consent = new AiConsent(memory());
        let asked = 0;

        assert.strictEqual(await ensureOsvConsent(consent, async () => { asked++; return false; }), false);
        assert.strictEqual(consent.has(OSV_CONSENT), false);
        assert.strictEqual(await ensureOsvConsent(consent, async () => { asked++; return true; }), true);
        assert.strictEqual(asked, 2);
    });
});
