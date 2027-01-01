import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import type { CheckedLicense } from '../../../license/license-check';
import { knownLicenses, rememberLicenses } from '../../../license/license-store';

function memory() {
    const values = new Map<string, unknown>();

    return {
        values,
        get: <T>(key: string, defaultValue: T): T => (values.get(key) as T | undefined) ?? defaultValue,
        update: async (key: string, value: unknown): Promise<void> => { values.set(key, value); }
    };
}

const ref = (artifactId: string) => ({ groupId: 'org.example', artifactId, version: '1.0.0', direct: true });
const checked = (artifactId: string, licenses: string[], failed = false): CheckedLicense => ({ ref: ref(artifactId), licenses, failed });

suite('license store', () => {
    test('keeps the licenses that were named, across checks', async () => {
        const state = memory();

        await rememberLicenses(state, [checked('one', ['MIT']), checked('unnamed', ['non-standard']), checked('down', [], true)]);
        await rememberLicenses(state, [checked('two', ['Apache-2.0']), checked('one', [], true)]);

        assert.deepStrictEqual([...knownLicenses(state, ['one', 'two', 'unnamed', 'down'].map(ref))],
            [['org.example:one@1.0.0', ['MIT']], ['org.example:two@1.0.0', ['Apache-2.0']]]);
    });

    test('ignores stored data that is not what it should be', () => {
        const state = memory();

        state.values.set('dependencyAdvisor.knownLicenses', { 'org.example:one@1.0.0': 'MIT', 'org.example:two@1.0.0': [1] });
        assert.strictEqual(knownLicenses(state, [ref('one'), ref('two')]).size, 0);

        state.values.set('dependencyAdvisor.knownLicenses', 'broken');
        assert.strictEqual(knownLicenses(state, [ref('one')]).size, 0);
    });
});
