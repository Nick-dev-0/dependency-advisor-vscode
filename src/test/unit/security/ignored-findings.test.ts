import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import type { StateStore } from '../../../ai/ai-consent';
import { IgnoredFindings, withoutIgnored } from '../../../security/ignored-findings';
import type { VulnerabilityReport } from '../../../security/vulnerability-check';
import { createProjectView } from '../../../security/vulnerability-display';

const FINDING = { groupId: 'org.demo', artifactId: 'lib', id: 'GHSA-aaaa-aaaa-aaaa' };
const COORDINATE = { groupId: 'org.demo', artifactId: 'lib', version: '1.0' };
const REPORT: VulnerabilityReport = {
    checks: [{ status: 'checked', coordinate: COORDINATE, vulnerabilities: [{ id: FINDING.id, fixedIn: [] }], truncated: false, detailsMissing: 0, fromCache: false }]
};

function memory(): StateStore {
    const values = new Map<string, unknown>();

    return {
        get: <T>(key: string, fallback: T): T => values.has(key) ? values.get(key) as T : fallback,
        update: async (key, value) => { values.set(key, value); }
    };
}

suite('Ignored findings', () => {
    test('remembers a finding once and can show it again', async () => {
        const ignored = new IgnoredFindings(memory());

        await ignored.add([FINDING, FINDING]);
        assert.deepStrictEqual(ignored.list(), [FINDING]);

        await ignored.remove([FINDING]);
        assert.deepStrictEqual(ignored.list(), []);
    });

    test('takes ignored findings out and does not claim there were none', () => {
        const { report, hidden } = withoutIgnored(REPORT, [FINDING]);
        const view = createProjectView({ dependencies: [{ ...COORDINATE, direct: true }], includesTransitive: true, skipped: 0 }, report, undefined, hidden);

        assert.strictEqual(hidden, 1);
        assert.deepStrictEqual(view.entries, []);
        assert.strictEqual(view.headline, 'Checked 1 dependency. No other known vulnerabilities were found.');
        assert.ok(view.notes.includes('1 finding you ignored is not shown. Run Show Ignored Vulnerabilities to bring it back.'));
    });

    test('only ignores a finding for the library it was ignored for', () => {
        assert.strictEqual(withoutIgnored(REPORT, [{ ...FINDING, artifactId: 'other' }]).hidden, 0);
    });
});
