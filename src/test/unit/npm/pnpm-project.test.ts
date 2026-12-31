import * as assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, suite, test } from 'mocha';
import { formatLicenseReport } from '../../../license/license-check';
import { readNpmLicenseChecks } from '../../../license/npm-license';
import type { ProjectDependencyNode } from '../../../models/project-context';
import { readNpmProjects } from '../../../npm/npm-project-reader';
import { parsePnpmLockfile } from '../../../npm/pnpm-lockfile';
import { createDependencySnippet } from '../../../recommend/dependency-snippet';
import { collectProjectDependencies } from '../../../security/project-dependencies';

const APP = { name: 'app', version: '1.0.0', dependencies: { debug: '4.3.4', ms2: 'npm:ms@2.0.0' }, devDependencies: { rimraf: '5.0.5' } };

// The shape pnpm 9 and newer write.
const APP_LOCK = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      debug:
        specifier: 4.3.4
        version: 4.3.4
      ms2:
        specifier: npm:ms@2.0.0
        version: ms@2.0.0
    devDependencies:
      rimraf:
        specifier: 5.0.5
        version: 5.0.5

packages:

  debug@4.3.4:
    resolution: {integrity: sha512-x}

  ms@2.0.0:
    resolution: {integrity: sha512-x}

  ms@2.1.2:
    resolution: {integrity: sha512-x}

  rimraf@5.0.5:
    resolution: {integrity: sha512-x}

snapshots:

  debug@4.3.4:
    dependencies:
      ms: 2.1.2

  ms@2.0.0: {}

  ms@2.1.2: {}

  rimraf@5.0.5: {}
`;

// The shape pnpm 8 writes for a project without a workspace.
const VERSION_6_LOCK = `lockfileVersion: '6.0'

dependencies:
  debug:
    specifier: 4.3.4
    version: 4.3.4
  ms2:
    specifier: npm:ms@2.0.0
    version: /ms@2.0.0

devDependencies:
  rimraf:
    specifier: 5.0.5
    version: 5.0.5

packages:

  /debug@4.3.4:
    dependencies:
      ms: 2.1.2
    dev: false

  /ms@2.0.0:
    dev: false

  /ms@2.1.2:
    dev: false

  /rimraf@5.0.5:
    dev: true
`;

function lines(node: ProjectDependencyNode | undefined, depth = 0): string[] {
    return (node?.children ?? []).flatMap((child) => [
        `${'  '.repeat(depth)}${child.artifactId}@${child.version ?? ''}${child.scope === undefined ? '' : ` ${child.scope}`}`,
        ...lines(child, depth + 1)
    ]);
}

const APP_TREE = ['debug@4.3.4', '  ms@2.1.2', 'ms@2.0.0', 'rimraf@5.0.5 dev'];

suite('pnpm project', () => {
    let root = '';

    beforeEach(async () => {
        root = await mkdtemp(path.join(tmpdir(), 'pnpm-reader-'));
    });

    afterEach(async () => {
        await rm(root, { recursive: true, force: true });
    });

    const write = async (file: string, content: object | string): Promise<void> => {
        const target = path.join(root, file);

        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, typeof content === 'string' ? content : JSON.stringify(content));
    };

    const readAll = (...files: string[]) => readNpmProjects(files.map((file) => ({ packageFile: path.join(root, file), root })));

    const readOne = async (manifest: object, lockfile: string) => {
        await write('package.json', manifest);
        await write('pnpm-lock.yaml', lockfile);

        const result = await readAll('package.json');

        assert.deepStrictEqual(result.problems, []);

        return result.projects[0];
    };

    test('reads a project with its lockfile', async () => {
        const { context, description } = await readOne(APP, APP_LOCK);

        assert.deepStrictEqual(lines(context.dependencyTree), APP_TREE);
        assert.deepStrictEqual(context.warnings, []);
        assert.deepStrictEqual(context.snippetStyle, { buildTool: 'npm', manager: 'pnpm' });
        assert.strictEqual(description[0], 'pnpm project. app 1.0.0');
    });

    test('reads the format of pnpm 8', async () => {
        const { context } = await readOne(APP, VERSION_6_LOCK);

        assert.deepStrictEqual(lines(context.dependencyTree), APP_TREE);
        assert.deepStrictEqual(context.warnings, []);
    });

    test('skips the document pnpm 11 and newer keep about pnpm itself', async () => {
        const own = `---\nlockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    packageManagerDependencies:\n      pnpm:\n        specifier: 12.0.0\n        version: 12.0.0\n\n---\n`;
        const { context } = await readOne(APP, `${own}${APP_LOCK}`.replace(/\n/g, '\r\n'));

        assert.deepStrictEqual(lines(context.dependencyTree), APP_TREE);
    });

    test('refuses old, unknown and broken lockfiles', () => {
        const problem = (text: string) => {
            const lockfile = parsePnpmLockfile(text);

            return lockfile.ok ? undefined : lockfile.problem;
        };

        assert.match(problem('lockfileVersion: 5.4\n') ?? '', /pnpm 7 or older/);
        assert.match(problem('lockfileVersion: \'10.0\'\n') ?? '', /not supported/);
        assert.match(problem('a: [') ?? '', /could not be read/);
        assert.match(problem(`a: ${'['.repeat(100_000)}`) ?? '', /could not be read/);
    });

    test('takes versions from git and patched packages and leaves out made up names', async () => {
        const manifest = { dependencies: { positive: 'github:x/positive', patched: '1.0.0', odd: '1' } };
        const url = 'https://codeload.github.com/x/positive/tar.gz/abc';
        const { context } = await readOne(manifest, `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      positive: {specifier: 'github:x/positive', version: '${url}'}
      patched: {specifier: 1.0.0, version: 1.0.0(patch_hash=abc)}
      odd: {specifier: '1', version: 1.0.0}
      '../bad': {specifier: '1', version: 1.0.0}
packages:
  'positive@${url}': {version: 3.1.0, resolution: {tarball: '${url}'}}
  patched@1.0.0: {}
  odd@1.0.0: {name: 'a b'}
snapshots:
  'positive@${url}': {}
  patched@1.0.0(patch_hash=abc): {}
  odd@1.0.0: {}
`);

        assert.deepStrictEqual(lines(context.dependencyTree), ['positive@3.1.0', 'patched@1.0.0']);
    });

    test('does not take a locked runtime for a library', async () => {
        const lock = APP_LOCK.replace('    devDependencies:\n', '    devDependencies:\n      node:\n        specifier: runtime:22.0.0\n        version: runtime:22.0.0\n')
            .replace('packages:\n', "packages:\n\n  node@runtime:22.0.0: {version: 22.0.0}\n")
            .replace('snapshots:\n', 'snapshots:\n\n  node@runtime:22.0.0: {}\n');
        const { context } = await readOne(APP, lock);

        assert.deepStrictEqual(lines(context.dependencyTree), APP_TREE);
        assert.deepStrictEqual(context.warnings, []);
    });

    test('notices a package.json that changed after installing', async () => {
        const changed = await readOne({ ...APP, dependencies: { ...APP.dependencies, debug: '4.3.5' } }, APP_LOCK);
        const added = await readOne({ ...APP, dependencies: { ...APP.dependencies, extra: '1.0.0' } }, APP_LOCK);

        assert.deepStrictEqual(changed.context.warnings, ['package.json and pnpm-lock.yaml do not match. Run pnpm install, then inspect again.']);
        assert.strictEqual(added.context.warnings.length, 2);
    });

    test('allows what an override changed, and a range that is written twice', async () => {
        const manifest = { dependencies: { debug: '^4', ms2: 'npm:ms@2.0.0' }, devDependencies: { rimraf: '5.0.5' }, peerDependencies: { rimraf: '>=5' } };
        const { context } = await readOne(manifest, APP_LOCK.replace('importers:', 'overrides:\n  debug@^4: 4.3.4\n\nimporters:'));

        assert.deepStrictEqual(context.warnings, []);
    });

    test('reads workspace members and keeps the folders of the person apart from libraries', async () => {
        await write('package.json', { name: 'root', devDependencies: { ms: '2.1.3' } });
        await write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
        await write('packages/a/package.json', { name: '@w/a', dependencies: { '@w/b': 'workspace:*', lib: 'file:../../lib' } });
        await write('packages/b/package.json', { name: '@w/b', dependencies: { semver: '7.0.0' } });
        await write('lib/package.json', { name: 'lib', dependencies: { picocolors: '1.0.0' } });
        await write('pnpm-lock.yaml', `lockfileVersion: '9.0'
importers:
  .:
    devDependencies:
      ms: {specifier: 2.1.3, version: 2.1.3}
  packages/a:
    dependencies:
      '@w/b': {specifier: 'workspace:*', version: 'link:../b'}
      lib: {specifier: 'file:../../lib', version: 'file:lib'}
  packages/b:
    dependencies:
      semver: {specifier: 7.0.0, version: 7.0.0}
packages:
  lib@file:lib: {resolution: {directory: lib, type: directory}, name: lib}
  ms@2.1.3: {}
  picocolors@1.0.0: {}
  semver@7.0.0: {}
snapshots:
  lib@file:lib:
    dependencies:
      picocolors: 1.0.0
  ms@2.1.3: {}
  picocolors@1.0.0: {}
  semver@7.0.0: {}
`);

        const result = await readAll('package.json', 'packages/a/package.json', 'packages/b/package.json', 'lib/package.json');
        const projects = new Map(result.projects.map((project) => [project.context.project.name, project.context]));
        const member = projects.get('@w/a');

        assert.deepStrictEqual([...projects.keys()], ['root', '@w/a', '@w/b']);
        assert.deepStrictEqual(result.problems, []);
        assert.match(result.notes.join(' '), /is a local package of another project/);
        assert.ok(member !== undefined);
        assert.deepStrictEqual(collectProjectDependencies(member).dependencies.map((ref) => ref.artifactId).sort(), ['picocolors', 'semver']);
        assert.deepStrictEqual([...member.ownModules ?? []].sort(), [':@w/b', ':lib']);
        // Only the root of a workspace needs to say that a package is meant for it.
        assert.deepStrictEqual(projects.get('root')?.snippetStyle, { buildTool: 'npm', manager: 'pnpm', workspaceRoot: true });
        assert.deepStrictEqual(member.snippetStyle, { buildTool: 'npm', manager: 'pnpm' });
    });

    test('asks for pnpm install where pnpm is used', async () => {
        await write('one/package.json', { ...APP, packageManager: 'pnpm@10.0.0' });
        await write('two/package.json', { name: 'two' });
        await write('two/pnpm-workspace.yaml', 'packages:\n  - web\n');
        await write('two/web/package.json', APP);
        await write('three/pnpm-lock.yaml', APP_LOCK);
        await write('three/example/package.json', APP);

        const result = await readAll('one/package.json', 'two/web/package.json', 'three/example/package.json');

        assert.deepStrictEqual(result.problems.map((problem) => [path.relative(root, problem.file).split(path.sep).join('/'), problem.tool, problem.message]), [
            ['one/package.json', 'pnpm', 'There is no pnpm-lock.yaml. Run pnpm install in this folder, then inspect again.'],
            ['three/example/package.json', 'pnpm', 'There is no pnpm-lock.yaml. Run pnpm install in this folder, then inspect again.'],
            ['two/package.json', 'pnpm', 'There is no pnpm-lock.yaml. Run pnpm install in this folder, then inspect again.']
        ]);
    });

    test('picks one lockfile when a folder has both', async () => {
        const npmLock = { lockfileVersion: 3, packages: { '': APP, 'node_modules/debug': { version: '4.0.0' } } };
        const version = async (manifest: object) => {
            await write('package.json', manifest);

            const result = await readAll('package.json');

            return [result.projects[0].context.declaredDependencies[0].version, result.notes[0].slice(result.notes[0].indexOf(' has both'))];
        };

        await write('package-lock.json', npmLock);
        await write('pnpm-lock.yaml', APP_LOCK);

        assert.deepStrictEqual(await version(APP), ['4.0.0', ' has both package-lock.json and pnpm-lock.yaml. package-lock.json was read.']);
        assert.deepStrictEqual(await version({ ...APP, packageManager: 'pnpm@10.0.0' }), ['4.3.4', ' has both package-lock.json and pnpm-lock.yaml. pnpm-lock.yaml was read.']);

        await write('node_modules/.modules.yaml', '{}');

        assert.strictEqual((await version(APP))[0], '4.3.4');
    });

    test('finds licenses in node_modules and sets apart what is not installed', async () => {
        const { context } = await readOne(APP, APP_LOCK);

        // The links pnpm makes. A junction needs no extra rights on Windows.
        const link = async (from: string, to: string): Promise<void> => {
            await mkdir(path.dirname(path.join(root, from)), { recursive: true });
            await symlink(path.join(root, to), path.join(root, from), 'junction');
        };

        // With the global virtual store of pnpm, packages are kept outside node_modules.
        await write('store/debug/node_modules/debug/package.json', { name: 'debug', version: '4.3.4', license: 'MIT' });
        await link('node_modules/debug', 'store/debug/node_modules/debug');
        // Folder names say nothing, and an alias is linked under its own name.
        await write('node_modules/.pnpm/a-hashed-name/node_modules/ms/package.json', { name: 'ms', version: '2.0.0', license: 'ISC' });
        await link('node_modules/ms2', 'node_modules/.pnpm/a-hashed-name/node_modules/ms');
        // Hoisted, so a real folder.
        await write('node_modules/rimraf/package.json', { name: 'rimraf', version: '5.0.5' });
        assert.ok(context.npmLicenses !== undefined);

        const checked = await readNpmLicenseChecks(collectProjectDependencies(context).dependencies, context.npmLicenses);

        assert.deepStrictEqual(checked.map((entry) => [entry.ref.artifactId, entry.ref.version, entry.licenses, entry.absent ?? false]).sort(), [
            ['debug', '4.3.4', ['MIT'], false],
            ['ms', '2.0.0', ['ISC'], false],
            ['ms', '2.1.2', [], true],
            ['rimraf', '5.0.5', [], false]
        ]);

        const report = formatLicenseReport(checked, undefined, checked.length).join('\n');

        assert.match(report, /Unknown\. Check these yourself\.\n {2}rimraf 5\.0\.5\./);
        assert.match(report, /Not installed here, so no license could be read\..*\n {2}ms 2\.1\.2\./);
        assert.match(report, /2 of 4 libraries need no attention/);

        // What debug depends on is linked next to it.
        await write('store/ms/node_modules/ms/package.json', { name: 'ms', version: '2.1.2', license: 'MIT' });
        await link('store/debug/node_modules/ms', 'store/ms/node_modules/ms');

        const again = await readNpmLicenseChecks(collectProjectDependencies(context).dependencies, context.npmLicenses);

        assert.ok(again.every((entry) => !entry.absent));
    });

    test('looks in the node_modules of a workspace member too', async () => {
        await write('package.json', { name: 'root', dependencies: { ms: '2.1.3' } });
        await write('a/package.json', { name: 'a', dependencies: { ms: '2.0.0' } });
        await write('pnpm-lock.yaml', `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      ms: {specifier: 2.1.3, version: 2.1.3}
  a:
    dependencies:
      ms: {specifier: 2.0.0, version: 2.0.0}
packages:
  ms@2.0.0: {}
  ms@2.1.3: {}
snapshots:
  ms@2.0.0: {}
  ms@2.1.3: {}
`);
        // A hoisted install puts the version that does not fit at the top into the member.
        await write('node_modules/ms/package.json', { name: 'ms', version: '2.1.3', license: 'MIT' });
        await write('a/node_modules/ms/package.json', { name: 'ms', version: '2.0.0', license: 'ISC' });

        const [{ context }] = (await readAll('a/package.json')).projects;

        assert.ok(context.npmLicenses !== undefined);

        const checked = await readNpmLicenseChecks(collectProjectDependencies(context).dependencies, context.npmLicenses);

        assert.deepStrictEqual(checked.map((entry) => entry.licenses), [['ISC']]);
    });

    test('writes the pnpm command for a recommendation', () => {
        const command = (style: { workspaceRoot?: boolean }, scope: 'compile' | 'test') =>
            createDependencySnippet('', 'zod', '3.0.0', scope, { buildTool: 'npm', manager: 'pnpm', ...style });

        assert.strictEqual(command({}, 'compile'), 'pnpm add zod@3.0.0');
        assert.strictEqual(command({ workspaceRoot: true }, 'test'), 'pnpm add -w -D zod@3.0.0');
    });
});
