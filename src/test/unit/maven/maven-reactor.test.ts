import * as assert from 'assert';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildDependencyTreeArguments } from '../../../maven/dependency-tree';
import { findMavenReactorModule, listMavenReactorArtifacts } from '../../../maven/maven-reactor';
import { buildExternalDependenciesPom, hasOwnModuleDependency } from '../../../maven/dependency-classpath';
import { collectProjectDependencies } from '../../../security/project-dependencies';
import { findDependencyInBuildFile } from '../../../security/build-file-locator';
import type { ProjectContext } from '../../../models/project-context';

const tree = {
    groupId: 'demo', artifactId: 'app', version: '1', children: [
        { groupId: 'demo', artifactId: 'core', version: '1', scope: 'compile', children: [
            { groupId: 'org.apache.commons', artifactId: 'commons-lang3', version: '3.12.0', scope: 'compile' }
        ] },
        { groupId: 'junit', artifactId: 'junit', version: '4.13.2', scope: 'test' }
    ]
};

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

    test('finds the line of a Gradle module dependency', () => {
        const text = 'dependencies {\n    implementation(project(":libs:core"))\n}';
        const wanted = { groupId: 'demo', artifactId: 'core' };

        assert.strictEqual(findDependencyInBuildFile(text, 'gradle', { ...wanted, ownModule: true })?.line, 1);
        assert.strictEqual(findDependencyInBuildFile(text, 'gradle', wanted), undefined);
    });

    test('lists the modules of a build, taking the groupId from the parent when needed', async () => {
        await writeFile(path.join(workspace, 'pom.xml'), '<project><groupId>demo</groupId><artifactId>root</artifactId><modules><module>core</module></modules></project>');
        await mkdir(path.join(workspace, 'core'));
        await writeFile(path.join(workspace, 'core', 'pom.xml'), '<project><parent><groupId>demo</groupId></parent><artifactId>core</artifactId></project>');

        assert.deepStrictEqual(await listMavenReactorArtifacts(workspace), ['demo:root', 'demo:core']);
    });

    test('writes a POM with only the outside libraries that the module ships', () => {
        const pom = buildExternalDependenciesPom(tree, ['demo:core']) ?? '';

        assert.ok(pom.includes('<artifactId>commons-lang3</artifactId><version>3.12.0</version>'));
        assert.ok(!pom.includes('<artifactId>core</artifactId>'));
        assert.ok(!pom.includes('junit'));
        assert.ok(hasOwnModuleDependency(tree, ['demo:core']));
        assert.ok(!hasOwnModuleDependency(tree, ['demo:other']));
    });

    test('checks what an own module brings in without sending the module itself', () => {
        const project = collectProjectDependencies({ ownModules: ['demo:core'], dependencyTree: tree } as unknown as ProjectContext);

        assert.deepStrictEqual(project.dependencies.filter((ref) => ref.artifactId !== 'junit'),
            [{ groupId: 'org.apache.commons', artifactId: 'commons-lang3', version: '3.12.0', scope: 'compile', direct: false, via: 'demo:core', viaOwnModule: true }]);
    });
});

