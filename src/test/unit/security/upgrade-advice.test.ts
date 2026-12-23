import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import type { JavaFit } from '../../../compatibility/java-fit';
import type { OsvCoordinate, OsvLookup } from '../../../security/osv-client';
import { adviseUpgrades, matchVersionKind } from '../../../security/upgrade-advice';
import type { UpgradeAdviceOptions } from '../../../security/upgrade-advice';
import { checkVulnerabilities } from '../../../security/vulnerability-check';

// Which vulnerabilities each version has, and the versions each one is fixed in.
const AFFECTED: Record<string, string[]> = {
    '1.0': ['GHSA-aaaa-aaaa-aaaa', 'GHSA-bbbb-bbbb-bbbb'],
    '1.1': ['GHSA-bbbb-bbbb-bbbb'],
    '2.0': [],
    '2.1': []
};
const FIXED: Record<string, string[]> = { 'GHSA-aaaa-aaaa-aaaa': ['1.1'], 'GHSA-bbbb-bbbb-bbbb': ['2.0'] };
const COORDINATE = { groupId: 'org.demo', artifactId: 'lib', version: '1.0' };
const KEY = 'org.demo:lib@1.0';

const OSV: OsvLookup = {
    queryBatch: async (coordinates: readonly OsvCoordinate[]) => coordinates.map((coordinate) => ({ ids: AFFECTED[coordinate.version] ?? [], truncated: false })),
    getVulnerability: async (id: string) => ({ id, withdrawn: false, fixedByPackage: { 'org.demo:lib': FIXED[id] } })
};

// Versions from 2.0 on need Java 17.
const JAVA_FIT = {
    check: async (coordinate: OsvCoordinate, target: number | undefined): Promise<JavaFit> => coordinate.version.startsWith('2') && (target ?? 0) < 17
        ? { status: 'too-new', builtFor: 17, target: target ?? 0, tooNew: 1, total: 1 }
        : { status: 'fits', builtFor: 8, target: target ?? 0 }
};

async function advise(options: UpgradeAdviceOptions, versions = ['1.0', '1.1', '2.0', '2.1', '3.0-rc1'], direct = true): Promise<string[] | undefined> {
    const report = await checkVulnerabilities(OSV, [COORDINATE]);
    const refs = [{ ...COORDINATE, direct, ...(direct ? {} : { via: 'org.demo:parent' }) }];
    const advice = await adviseUpgrades({ osv: OSV, readVersions: async () => versions, javaFit: JAVA_FIT }, report, refs, options);

    return advice.get(KEY);
}

suite('Upgrade advice', () => {
    test('suggests the lowest version that clears everything', async () => {
        assert.deepStrictEqual(await advise({ javaTarget: 17 }), [
            'Move to 2.0. OSV lists no known vulnerabilities for it.',
            'It runs on Java 17, which your project targets.',
            'This is a larger version step, so read the release notes first.'
        ]);
    });

    test('says when the fix needs a newer Java and offers the best that runs', async () => {
        assert.deepStrictEqual(await advise({ javaTarget: 8 }), [
            'Version 2.0 clears all of them but needs Java 17. Your project targets Java 8.',
            'Version 1.1 runs on Java 8 and has 1 known vulnerability instead of 2.'
        ]);
    });

    test('takes the version another project already uses', async () => {
        const lines = await advise({ javaTarget: 17, otherVersions: new Map([['org.demo:lib', ['2.1']]]) });

        assert.strictEqual(lines?.[0], 'Move to 2.1. OSV lists no known vulnerabilities for it.');
        assert.strictEqual(lines?.[1], 'Another project in your workspace already uses this version.');
    });

    test('says when nothing clears everything', async () => {
        assert.deepStrictEqual(await advise({}, ['1.0', '1.1']), [
            'No newer release found here clears all of them.',
            'Version 1.1 has 1 known vulnerability instead of 2.'
        ]);
    });

    test('says what brings in a transitive dependency', async () => {
        const lines = await advise({ javaTarget: 17 }, undefined, false);

        assert.strictEqual(lines?.at(-1), 'It comes in through org.demo:parent, so try updating that first.');
    });

    test('gives no advice when the versions cannot be read', async () => {
        const report = await checkVulnerabilities(OSV, [COORDINATE]);
        const advice = await adviseUpgrades({ osv: OSV, readVersions: async () => { throw new Error('offline'); } }, report, []);

        assert.strictEqual(advice.size, 0);
    });

    test('takes an Android fix in the kind the project uses', () => {
        assert.strictEqual(matchVersionKind('31.1-jre', '32.0.0-android'), '32.0.0-jre');
        assert.strictEqual(matchVersionKind('31.1-jre', '32.0.0'), '32.0.0');
    });
});
