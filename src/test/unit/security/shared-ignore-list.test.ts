import * as assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { withoutIgnored } from '../../../security/ignored-findings';
import { createProjectView } from '../../../security/vulnerability-display';
import { MAX_SHARED_IGNORE_BYTES, parseSharedIgnoreList, readSharedIgnoreList, SHARED_IGNORE_FILE } from '../../../security/shared-ignore-list';
import type { VulnerabilityReport } from '../../../security/vulnerability-check';

const file = (...ignore: unknown[]): string => JSON.stringify({ ignore });

async function inFolder(action: (folder: string) => Promise<void>): Promise<void> {
    const folder = await mkdtemp(path.join(os.tmpdir(), 'shared-ignore-'));

    try {
        await action(folder);
    } finally {
        await rm(folder, { recursive: true, force: true });
    }
}

suite('Shared ignore list', () => {
    test('reads Maven and npm entries and hides them', () => {
        const list = parseSharedIgnoreList('\uFEFF' + file(
            { library: 'lodash', id: 'GHSA-35jh-r3h4-6jhm', reason: 'unused' },
            { library: '@scope/name', id: 'GHSA-aaaa' },
            { library: 'org.a:b', id: 'CVE-2024-1' },
            { library: 'org.a:b', id: 'CVE-2024-1' }
        ));

        assert.deepStrictEqual(list.notes, []);
        assert.deepStrictEqual(list.findings, [
            { groupId: '', artifactId: 'lodash', id: 'GHSA-35jh-r3h4-6jhm' },
            { groupId: '', artifactId: '@scope/name', id: 'GHSA-aaaa' },
            { groupId: 'org.a', artifactId: 'b', id: 'CVE-2024-1' }
        ]);

        const report: VulnerabilityReport = { checks: [{ status: 'checked', coordinate: { groupId: '', artifactId: 'lodash', version: '4.17.15' }, vulnerabilities: [{ id: 'GHSA-35jh-r3h4-6jhm', fixedIn: [] }, { id: 'GHSA-other', fixedIn: [] }], fromCache: false, truncated: false, detailsMissing: 0 }] };

        assert.strictEqual(withoutIgnored(report, list.findings).hidden, 1);
    });

    test('skips what it cannot use and never hides a malicious package report', () => {
        const list = parseSharedIgnoreList(file(
            null,
            { library: 'lodash' },
            { library: 'a:b:c', id: 'GHSA-1' },
            { library: 'bad name', id: 'GHSA-1' },
            { library: 'lodash', id: 'not an id' },
            { library: 'evil', id: 'MAL-2024-1' },
            { library: 'ok', id: 'GHSA-1' }
        ));

        assert.deepStrictEqual(list.findings, [{ groupId: '', artifactId: 'ok', id: 'GHSA-1' }]);
        assert.deepStrictEqual(list.notes, [
            '5 entries in .dependency-advisor.json could not be used. Each one needs a library and an id.',
            '.dependency-advisor.json cannot hide a malicious package report.'
        ]);
    });

    test('uses nothing from a broken file and does not repeat its contents', () => {
        for (const [text, problem] of [['{ secret', 'not valid JSON'], ['[]', 'list called ignore'], [file(...Array.from({ length: 501 }, () => ({}))), 'more than 500']]) {
            const list = parseSharedIgnoreList(text);

            assert.deepStrictEqual(list.findings, []);
            assert.ok(list.notes[0].includes(problem) && !list.notes[0].includes('secret'));
        }
    });

    test('reads the file of a trusted folder only', () => inFolder(async (folder) => {
        assert.deepStrictEqual(await readSharedIgnoreList(folder, true), { findings: [], notes: [] });
        assert.deepStrictEqual(await readSharedIgnoreList(folder, false), { findings: [], notes: [] });

        await writeFile(path.join(folder, SHARED_IGNORE_FILE), file({ library: 'ok', id: 'GHSA-1' }));

        assert.strictEqual((await readSharedIgnoreList(folder, true)).findings.length, 1);
        assert.deepStrictEqual(await readSharedIgnoreList(folder, false), { findings: [], notes: ['.dependency-advisor.json is not used until you trust this workspace.'] });

        await writeFile(path.join(folder, SHARED_IGNORE_FILE), ' '.repeat(MAX_SHARED_IGNORE_BYTES + 1));
        assert.match((await readSharedIgnoreList(folder, true)).notes[0], /too large/);

        await rm(path.join(folder, SHARED_IGNORE_FILE));
        await mkdir(path.join(folder, SHARED_IGNORE_FILE));
        assert.match((await readSharedIgnoreList(folder, true)).notes[0], /not a file/);
    }));

    test('says how many findings the file hid', () => {
        const project = { dependencies: [], includesTransitive: true, skipped: 0 } as never;
        const view = createProjectView(project, { checks: [] }, undefined, 0, 2);

        assert.match(view.headline, /No other known vulnerabilities were found\.$/);
        assert.ok(view.notes.includes('2 findings are not shown because .dependency-advisor.json ignores them.'));
    });
});
