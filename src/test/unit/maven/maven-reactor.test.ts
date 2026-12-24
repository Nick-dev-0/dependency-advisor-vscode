import * as assert from 'assert';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildDependencyTreeArguments } from '../../../maven/dependency-tree';
import { findMavenReactorModule } from '../../../maven/maven-reactor';

suite('Maven multi module builds', () => {
    let workspace: string;

    async function writePom(folder: string, modules: string[] = []): Promise<void> {
        const directory = path.join(workspace, folder);
        const list = modules.length === 0 ? '' : `<modules>${modules.map((module) => `<module>${module}</module>`).join('')}</modules>`;

        await mkdir(directory, { recursive: true });
        await writeFile(path.join(directory, 'pom.xml'), `<project>${list}</project>`);
    }

    setup(async () => {
        workspace = await mkdtemp(path.join(os.tmpdir(), 'reactor-test-'));
    });

    teardown(async () => {
        await rm(workspace, { recursive: true, force: true });
    });

    test('finds the parent POM that lists a module', async () => {
        await writePom('.', ['core', 'app']);
        await writePom('app');

        assert.deepStrictEqual(await findMavenReactorModule(path.join(workspace, 'app'), workspace), { rootDirectory: workspace, modulePath: 'app' });
    });

    test('goes up through nested parents, also when a folder between them has no POM', async () => {
        await writePom('.', ['services']);
        await writePom('services', ['java/api/pom.xml']);
        await writePom('services/java/api');

        assert.deepStrictEqual(await findMavenReactorModule(path.join(workspace, 'services', 'java', 'api'), workspace),
            { rootDirectory: workspace, modulePath: 'services/java/api' });
    });

    test('leaves a POM alone when no parent lists it', async () => {
        await writePom('.', ['core']);
        await writePom('other');

        assert.strictEqual(await findMavenReactorModule(path.join(workspace, 'other'), workspace), undefined);
        assert.strictEqual(await findMavenReactorModule(workspace, workspace), undefined);
    });

    test('never looks above the workspace folder', async () => {
        await writePom('.', ['app']);
        await writePom('app');

        assert.strictEqual(await findMavenReactorModule(path.join(workspace, 'app'), path.join(workspace, 'app')), undefined);
    });

    test('builds a module with the modules it needs and a single POM on its own', () => {
        const module = buildDependencyTreeArguments('tree.json', { rootDirectory: workspace, modulePath: 'app' });

        assert.deepStrictEqual(module.slice(0, 3), ['-pl', 'app', '-am']);
        assert.ok(!module.includes('-N'));
        assert.strictEqual(buildDependencyTreeArguments('tree.json')[0], '-N');
    });
});
