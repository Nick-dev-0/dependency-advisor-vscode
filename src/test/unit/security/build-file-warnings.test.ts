import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { findingKeys, warningsOutOfDate } from '../../../security/build-file-warnings';
import type { VulnerabilityReport } from '../../../security/vulnerability-check';
import type { VulnerabilityInfo } from '../../../security/vulnerability-types';

const coordinate = { groupId: 'g', artifactId: 'a', version: '1.0.0' };
const report = (...ids: string[]): VulnerabilityReport => ({
    checks: [{ status: 'checked', coordinate, vulnerabilities: ids.map((id) => ({ id }) as VulnerabilityInfo), truncated: false, detailsMissing: 0, fromCache: false }]
});

suite('warnings on build files', () => {
    test('are made again when the findings change', () => {
        const shown = findingKeys(report('A'));

        assert.strictEqual(warningsOutOfDate(shown, report('A')), false);
        assert.strictEqual(warningsOutOfDate(shown, report('A', 'B')), true);
        assert.strictEqual(warningsOutOfDate(shown, report()), true);
        assert.strictEqual(warningsOutOfDate(findingKeys(report()), report('A')), true);
    });

    test('are kept when a newer check has gaps', () => {
        const gaps: VulnerabilityReport = { checks: [{ status: 'unknown', coordinate, reason: 'OSV could not be reached.' }] };

        assert.strictEqual(warningsOutOfDate(findingKeys(report('A')), gaps), false);
    });
});
