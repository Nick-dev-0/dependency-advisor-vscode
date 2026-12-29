import * as assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { formatLicenseReport, levelOfLicenses } from '../../../license/license-check';
import { npmProjectLicense, readNpmLicenseChecks } from '../../../license/npm-license';
import { readNpmProjects } from '../../../npm/npm-project-reader';
import { readNpmLicenses } from '../../../npm/npm-lockfile';
import { collectProjectDependencies } from '../../../security/project-dependencies';

suite('npm licenses', () => {
    test('reads the current and the old forms of the field', () => {
        assert.deepStrictEqual(readNpmLicenses({ license: '(MIT OR Apache-2.0)' }), ['(MIT OR Apache-2.0)']);
        assert.deepStrictEqual(readNpmLicenses({ license: { type: 'MIT' } }), ['MIT']);
        assert.deepStrictEqual(readNpmLicenses({ licenses: [{ type: 'MIT' }, { type: 'GPL-2.0' }, { url: 'x' }] }), ['MIT', 'GPL-2.0']);
        assert.deepStrictEqual(readNpmLicenses({ license: 5 }), []);
    });

    test('knows the licenses that are common on npm', () => {
        assert.deepStrictEqual(['BlueOak-1.0.0', 'Python-2.0', 'WTFPL', 'CC-BY-4.0', 'CC-BY-SA-4.0', 'UNLICENSED'].map((id) => levelOfLicenses([id])),
            ['permissive', 'permissive', 'permissive', 'permissive', undefined, undefined]);
        assert.strictEqual(npmProjectLicense(['GPL-3.0-only'])?.level, 'strong');
        assert.strictEqual(npmProjectLicense(['UNLICENSED']), undefined);
    });

    test('takes licenses from the lockfile and then from node_modules, and separates development packages', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'npm-license-'));

        try {
            const manifest = { name: 'app', license: 'MIT', dependencies: { a: '1', old: '1', gone: '1' }, devDependencies: { tool: '1' } };

            await writeFile(path.join(root, 'package.json'), JSON.stringify(manifest));
            await writeFile(path.join(root, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {
                '': manifest,
                'node_modules/a': { version: '1.0.0', license: 'GPL-3.0-only' },
                'node_modules/old': { version: '1.0.0' },
                'node_modules/gone': { version: '1.0.0' },
                'node_modules/tool': { version: '1.0.0', license: 'GPL-3.0-only' }
            } }));
            await mkdir(path.join(root, 'node_modules', 'old'), { recursive: true });
            await writeFile(path.join(root, 'node_modules', 'old', 'package.json'), '{"license":"ISC"}');

            const [{ context }] = (await readNpmProjects([{ packageFile: path.join(root, 'package.json'), root }])).projects;

            assert.ok(context.npmLicenses !== undefined);

            const refs = collectProjectDependencies(context).dependencies;
            const checked = await readNpmLicenseChecks(refs, context.npmLicenses);

            assert.deepStrictEqual(checked.map((entry) => [entry.ref.artifactId, ...entry.licenses]), [['a', 'GPL-3.0-only'], ['old', 'ISC'], ['gone'], ['tool', 'GPL-3.0-only']]);

            const report = formatLicenseReport(checked, npmProjectLicense(context.npmLicenses.project), refs.length, 'Source.').join('\n');

            assert.match(report, /share your own source\.\n {2}a 1\.0\.0\. GPL-3\.0-only\.\n/);
            assert.match(report, /conditions of their own\.\n {2}tool 1\.0\.0\. GPL-3\.0-only\. Used for development only\./);
            assert.match(report, /Unknown\. Check these yourself\.\n {2}gone 1\.0\.0\. No license found\./);
            assert.match(report, /\nSource\.\n/);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
});
