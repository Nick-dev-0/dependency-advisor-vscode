import * as assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, suite, test } from 'mocha';
import { hasNpmDependencies, readNpmProjects } from '../../../npm/npm-project-reader';

const APP = { name: 'app', dependencies: { ms: '2.1.3' } };

function lock(packages: Record<string, object>): object {
    return { lockfileVersion: 3, packages };
}

const APP_LOCK = lock({ '': APP, 'node_modules/ms': { version: '2.1.3' } });

suite('npm project reader', () => {
    let root = '';

    beforeEach(async () => {
        root = await mkdtemp(path.join(tmpdir(), 'npm-reader-'));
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

    test('reads a project with its lockfile', async () => {
        await write('package.json', APP);
        await write('package-lock.json', APP_LOCK);

        const result = await readAll('package.json');

        assert.deepStrictEqual(result.projects.map((project) => project.context.project.name), ['app']);
        assert.deepStrictEqual(result.problems, []);
    });

    test('prefers npm-shrinkwrap.json', async () => {
        await write('package.json', APP);
        await write('package-lock.json', APP_LOCK);
        await write('npm-shrinkwrap.json', lock({ '': APP, 'node_modules/ms': { version: '2.0.0' } }));

        const [project] = (await readAll('package.json')).projects;

        assert.strictEqual(project.context.knownDirectDependencies[0].version, '2.0.0');
    });

    test('reads workspace members from the lockfile of the root and leaves out a root that only groups them', async () => {
        const rootManifest = { name: 'root', workspaces: ['packages/*'] };
        const member = { name: 'a', dependencies: { ms: '2.1.3' } };

        await write('package.json', rootManifest);
        await write('packages/a/package.json', member);
        await write('package-lock.json', lock({ '': rootManifest, 'packages/a': member, 'node_modules/ms': { version: '2.1.3' } }));

        const result = await readAll('package.json', 'packages/a/package.json');

        assert.deepStrictEqual(result.projects.map((project) => [project.context.project.name, project.context.knownDirectDependencies[0].version]), [['a', '2.1.3']]);
        assert.deepStrictEqual(result.problems, []);
    });

    test('asks for npm install once, in the folder that declares the workspaces', async () => {
        await write('package.json', { workspaces: ['packages/*'], devDependencies: { ms: '1' } });
        await write('packages/a/package.json', APP);

        const result = await readAll('package.json', 'packages/a/package.json');

        assert.deepStrictEqual(result.projects, []);
        assert.deepStrictEqual(result.problems.map((problem) => [problem.file, problem.needsInstall]), [[path.join(root, 'package.json'), true]]);
    });

    test('says when the lockfile of the workspace does not list a new member', async () => {
        const rootManifest = { workspaces: ['packages/*'] };

        await write('package.json', rootManifest);
        await write('packages/new/package.json', APP);
        await write('package-lock.json', lock({ '': rootManifest }));

        const [problem] = (await readAll('packages/new/package.json')).problems;

        assert.match(problem.message, /does not list this folder yet/);
        assert.strictEqual(problem.file, path.join(root, 'packages', 'new', 'package.json'));
    });

    test('says nothing about a package.json without dependencies and no lockfile', async () => {
        await write('package.json', { scripts: { build: 'x' } });

        assert.deepStrictEqual(await readAll('package.json'), { projects: [], problems: [], notes: [] });
        assert.strictEqual(await hasNpmDependencies([path.join(root, 'package.json')]), false);
    });

    test('asks for yarn install next to a Yarn lockfile that does not cover the folder', async () => {
        await write('yarn.lock', '# yarn lockfile v1');
        await write('web/package.json', APP);

        const result = await readAll('web/package.json');

        assert.deepStrictEqual(result.problems.map((problem) => [problem.message, problem.needsInstall, problem.tool]),
            [['There is no yarn.lock. Run yarn install in this folder, then inspect again.', true, 'yarn']]);
    });

    test('reports an old lockfile and a broken package.json', async () => {
        await write('old/package.json', APP);
        await write('old/package-lock.json', { lockfileVersion: 1 });
        await write('broken/package.json', '{');

        const result = await readAll('old/package.json', 'broken/package.json');

        assert.deepStrictEqual(result.problems.map((problem) => problem.message.slice(0, 30)), ['package.json could not be read', 'The lockfile was written by np']);
    });

    test('does not look above the workspace folder', async () => {
        await write('package-lock.json', APP_LOCK);
        await write('inner/package.json', APP);

        const result = await readNpmProjects([{ packageFile: path.join(root, 'inner', 'package.json'), root: path.join(root, 'inner') }]);

        assert.strictEqual(result.problems[0].needsInstall, true);
    });
});
