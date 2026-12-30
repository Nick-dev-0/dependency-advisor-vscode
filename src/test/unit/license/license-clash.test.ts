import * as assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { detectProjectLicense, formatLicenseReport, sortLicenses } from '../../../license/license-check';
import type { CheckedLicense, ProjectLicense } from '../../../license/license-check';
import { findLicenseClash } from '../../../license/license-clash';
import { npmProjectLicense } from '../../../license/npm-license';
import { readProjectLicense } from '../../../license/project-license';

const gpl2 = 'GNU GENERAL PUBLIC LICENSE\n   Version 2, June 1991';

const checked = (artifactId: string, license: string, scope?: string): CheckedLicense => ({
    ref: { groupId: '', artifactId, version: '1.0.0', direct: true, ...(scope === undefined ? {} : { scope }) },
    licenses: [license],
    level: /^GPL/.test(license) ? 'strong' : /^EPL/.test(license) ? 'weak' : 'permissive',
    failed: false
});

async function inFolder(action: (folder: string) => Promise<void>): Promise<void> {
    const folder = await mkdtemp(path.join(os.tmpdir(), 'project-license-'));

    try {
        await action(folder);
    } finally {
        await rm(folder, { recursive: true, force: true });
    }
}

const pom = (name: string): string => `<project><licenses><license><name>${name}</name></license></licenses></project>`;

suite('License clashes', () => {
    test('knows the pairs that cannot be combined', () => {
        const clash = (project: string[], dependency: string): boolean => findLicenseClash(project, [dependency]) !== undefined;

        for (const [project, dependency] of [
            ['GPL-2.0-only', 'Apache-2.0'], ['GPL-2.0', 'GPL-3.0-only'], ['GPL-2.0', 'LGPL-3.0-or-later'],
            ['GPL-3.0-only', 'GPL-2.0-only'], ['AGPL-3.0', 'EPL-2.0'], ['GPL-2.0-or-later', 'CDDL-1.0'], ['GPL-3.0', 'MPL-1.1']
        ]) {
            assert.ok(clash([project], dependency), `${project} ${dependency}`);
        }

        for (const [project, dependency] of [
            ['GPL-2.0-or-later', 'Apache-2.0'], ['GPL-3.0', 'Apache-2.0'], ['GPL-3.0', 'GPL-2.0-or-later'], ['GPL-3.0', 'MPL-2.0'],
            ['GPL-2.0', 'GPL-2.0-with-classpath-exception'], ['MIT', 'EPL-2.0'], ['GPL-2.0', 'MIT OR Apache-2.0']
        ]) {
            assert.ok(!clash([project], dependency), `${project} ${dependency}`);
        }
    });

    test('stays quiet when there may be a way around', () => {
        assert.strictEqual(findLicenseClash(['MIT', 'GPL-2.0'], ['Apache-2.0']), undefined);
        assert.strictEqual(findLicenseClash([], ['Apache-2.0']), undefined);
        assert.strictEqual(findLicenseClash(['GPL-3.0'], ['CDDL-1.0', 'GPL-2.0-with-classpath-exception']), undefined);
        assert.strictEqual(findLicenseClash(['GPL-3.0'], []), undefined);
        assert.ok(findLicenseClash(['GPL-2.0'], ['(EPL-2.0 AND MIT)']));
    });

    test('lists a clash once and leaves development tools out of it', () => {
        const project = npmProjectLicense(['GPL-2.0-only']);
        const libraries = [checked('a', 'Apache-2.0'), checked('tool', 'Apache-2.0', 'dev'), checked('b', 'EPL-2.0'), checked('c', 'MIT')];
        const sorted = sortLicenses(libraries, project);

        assert.deepStrictEqual(sorted.clashes.map(({ entry }) => entry.ref.artifactId), ['a', 'b']);
        assert.deepStrictEqual(sorted.look, []);

        const report = formatLicenseReport(libraries, project, 4).join('\n');

        assert.match(report, /Can clash with your license\.\n {2}a 1\.0\.0\. Apache-2\.0\. Apache-2\.0 does not usually combine with GPL 2\./);
        assert.match(report, /2 of 4 libraries need no attention/);
    });

    test('reads the GPL version from a license file', () => {
        assert.deepStrictEqual(detectProjectLicense(gpl2)?.ids, ['GPL-2.0']);
        assert.deepStrictEqual(detectProjectLicense('GNU GENERAL PUBLIC LICENSE')?.ids, []);
        assert.deepStrictEqual(detectProjectLicense('MIT License')?.ids, []);
    });

    test('reads the license a POM declares, up to the workspace folder', () => inFolder(async (folder) => {
        const module = path.join(folder, 'module');
        const buildFile = path.join(module, 'pom.xml');
        const read = (): Promise<ProjectLicense | undefined> => readProjectLicense(buildFile, folder);

        await mkdir(module);
        await writeFile(buildFile, '<project/>');
        assert.strictEqual(await read(), undefined);

        await writeFile(path.join(folder, 'pom.xml'), pom('GNU General Public License, version 2'));
        assert.deepStrictEqual((await read())?.ids, ['GPL-2.0']);

        await writeFile(buildFile, pom('GNU General Public License v2.0 or later'));
        assert.deepStrictEqual((await read())?.ids, ['GPL-2.0-or-later']);

        await writeFile(buildFile, pom('The Apache Software License, Version 2.0'));
        assert.deepStrictEqual((await read())?.ids, ['Apache-2.0']);

        await writeFile(buildFile, pom('Our own terms'));
        assert.strictEqual(await read(), undefined);
    }));

    test('prefers the license file and takes the exact GPL from what is declared', () => inFolder(async (folder) => {
        const buildFile = path.join(folder, 'package.json');

        await writeFile(path.join(folder, 'LICENSE'), gpl2);

        assert.deepStrictEqual((await readProjectLicense(buildFile, folder, npmProjectLicense(['GPL-2.0-or-later'])))?.ids, ['GPL-2.0-or-later']);
        // npm init writes ISC by default, which says less than the file.
        assert.strictEqual((await readProjectLicense(buildFile, folder, npmProjectLicense(['ISC'])))?.name, 'GPL');
    }));
});
