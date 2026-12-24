import * as assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { suite, suiteSetup, suiteTeardown, test } from 'mocha';
import { readGradleBuild } from '../../../gradle/gradle-build-reader';
import { describeGradleJarCompatibility } from '../../../gradle/gradle-jar-compatibility';
import { createClassFile, createStoredZip } from '../../unit/maven/test-jars';
import { GradleExecutionError, readGradleReport } from '../../../gradle/gradle-runner';
import { collectProjectDependencies } from '../../../security/project-dependencies';
import type { ProjectContext } from '../../../models/project-context';

// These tests run a real Gradle against small projects whose dependencies come from a local folder, so they need no network.
// Set DEPENDENCY_ADVISOR_GRADLE to the path of a gradle or gradlew executable to run them. Otherwise they are skipped.
const GRADLE = process.env.DEPENDENCY_ADVISOR_GRADLE;
const gradleSuite = GRADLE ? suite : suite.skip;

interface TestPom {
    artifactId: string;
    version?: string;
    packaging?: string;
    dependencies?: Array<{ artifactId: string; scope?: string }>;
    managed?: Array<{ artifactId: string; version: string }>;
}

function pomText(pom: TestPom): string {
    const dependencies = (pom.dependencies ?? []).map((dependency) =>
        `<dependency><groupId>org.demo</groupId><artifactId>${dependency.artifactId}</artifactId><version>1.0</version>${dependency.scope ? `<scope>${dependency.scope}</scope>` : ''}</dependency>`
    ).join('');
    const managed = (pom.managed ?? []).map((dependency) =>
        `<dependency><groupId>org.demo</groupId><artifactId>${dependency.artifactId}</artifactId><version>${dependency.version}</version></dependency>`
    ).join('');

    return `<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion>`
        + `<groupId>org.demo</groupId><artifactId>${pom.artifactId}</artifactId><version>${pom.version ?? '1.0'}</version><packaging>${pom.packaging ?? 'jar'}</packaging>`
        + (dependencies ? `<dependencies>${dependencies}</dependencies>` : '')
        + (managed ? `<dependencyManagement><dependencies>${managed}</dependencies></dependencyManagement>` : '')
        + `</project>`;
}

const REPOSITORY_POMS: TestPom[] = [
    { artifactId: 'core' },
    { artifactId: 'utils' },
    { artifactId: 'extra', version: '2.0' },
    { artifactId: 'rt' },
    { artifactId: 'testkit' },
    { artifactId: 'mock' },
    { artifactId: 'lib-a', dependencies: [{ artifactId: 'core' }, { artifactId: 'utils', scope: 'runtime' }] },
    { artifactId: 'demo-bom', packaging: 'pom', managed: [{ artifactId: 'core', version: '1.0' }, { artifactId: 'extra', version: '2.0' }] }
];

const BUILD_SCRIPT = (repository: string): string => `
plugins { id 'java-library' }
repositories { maven { url = uri('${repository}') } }
java {
    sourceCompatibility = JavaVersion.VERSION_11
    targetCompatibility = JavaVersion.VERSION_11
}
dependencies {
    implementation platform('org.demo:demo-bom:1.0')
    implementation 'org.demo:lib-a:1.0'
    implementation 'org.demo:core'
    compileOnly 'org.demo:extra:2.0'
    runtimeOnly 'org.demo:rt:1.0'
    testImplementation 'org.demo:testkit:1.0'
    testCompileOnly 'org.demo:mock:1.0'
}
`;

gradleSuite('Gradle integration', () => {
    let root: string;
    let repository: string;

    suiteSetup(async () => {
        root = await mkdtemp(path.join(tmpdir(), 'gradle-integration-'));
        repository = path.join(root, 'repo');

        for (const pom of REPOSITORY_POMS) {
            const version = pom.version ?? '1.0';
            const folder = path.join(repository, 'org', 'demo', pom.artifactId, version);

            await mkdir(folder, { recursive: true });
            await writeFile(path.join(folder, `${pom.artifactId}-${version}.pom`), pomText(pom));

            if (pom.packaging !== 'pom') {
                await writeFile(path.join(folder, `${pom.artifactId}-${version}.jar`), createStoredZip([{ name: 'demo/Demo.class', data: createClassFile(61) }]));
            }
        }
    });

    suiteTeardown(async () => {
        await rm(root, { recursive: true, force: true });
    });

    async function createProject(name: string, files: Record<string, string>): Promise<string> {
        const folder = path.join(root, name);

        await mkdir(folder, { recursive: true });

        for (const [file, content] of Object.entries(files)) {
            await mkdir(path.dirname(path.join(folder, file)), { recursive: true });
            await writeFile(path.join(folder, file), content);
        }

        return folder;
    }

    async function inspectAll(folder: string): Promise<ProjectContext[]> {
        return (await readGradleBuild(GRADLE as string, folder)).projects.map((project) => project.context);
    }

    async function inspect(folder: string): Promise<ProjectContext> {
        return (await inspectAll(folder))[0];
    }

    const repositoryUri = (): string => repository.replace(/\\/g, '/').replace(/^([A-Za-z]):/, '/$1:');

    function treeNode(context: ProjectContext, artifactId: string): { version?: string; scope?: string; children?: Array<{ artifactId: string; scope?: string }> } | undefined {
        return context.dependencyTree?.children?.find((node) => node.artifactId === artifactId);
    }

    test('reads a project with a settings file', async () => {
        const folder = await createProject('with-settings', {
            'settings.gradle': "rootProject.name = 'with-settings'\n",
            'build.gradle': BUILD_SCRIPT(`file://${repositoryUri()}`)
        });

        const context = await inspect(folder);

        assert.strictEqual(context.buildTool, 'gradle');
        assert.deepStrictEqual(context.warnings, []);
        assert.strictEqual(context.javaTargetVersion, 11);
        assert.deepStrictEqual(context.snippetStyle, { buildTool: 'gradle', dsl: 'groovy', versionCatalog: false });
        assert.ok(context.importedPlatforms.some((platform) => platform.artifactId === 'demo-bom'));
        assert.strictEqual(context.managedVersions.get('org.demo:extra'), '2.0');
        assert.strictEqual(context.managedVersions.get('org.demo:core'), '1.0');
    });

    test('puts compile and runtime dependencies in the tree and keeps test ones out', async () => {
        const folder = await createProject('tree', {
            'settings.gradle': "rootProject.name = 'tree'\n",
            'build.gradle': BUILD_SCRIPT(`file://${repositoryUri()}`)
        });

        const context = await inspect(folder);
        const libraryA = treeNode(context, 'lib-a');

        assert.strictEqual(libraryA?.version, '1.0');
        assert.strictEqual(libraryA?.scope, 'compile');
        assert.ok(libraryA?.children?.some((child) => child.artifactId === 'core'));
        assert.ok(libraryA?.children?.some((child) => child.artifactId === 'utils'));
        assert.strictEqual(treeNode(context, 'rt')?.scope, 'runtime');
        assert.strictEqual(treeNode(context, 'testkit')?.scope, 'test');
        assert.strictEqual(treeNode(context, 'mock')?.scope, 'test');
        assert.strictEqual(treeNode(context, 'demo-bom'), undefined);

        const known = (artifactId: string) => context.knownDirectDependencies.find((dependency) => dependency.artifactId === artifactId);

        assert.strictEqual(known('testkit')?.version, '1.0');
        assert.strictEqual(known('extra')?.version, '2.0');
        assert.strictEqual(context.declaredDependencies.find((dependency) => dependency.artifactId === 'core')?.versionManaged, true);
        assert.strictEqual(context.declaredDependencies.find((dependency) => dependency.artifactId === 'extra')?.scope, 'provided');
        assert.strictEqual(context.declaredDependencies.find((dependency) => dependency.artifactId === 'testkit')?.scope, 'test');
    });

    test('reads a project that has no settings file', async () => {
        const folder = await createProject('standalone', {
            'build.gradle': BUILD_SCRIPT(`file://${repositoryUri()}`)
        });

        const context = await inspect(folder);

        assert.strictEqual(treeNode(context, 'lib-a')?.version, '1.0');
    });

    test('keeps the report and adds a warning when a dependency cannot be resolved', async () => {
        const folder = await createProject('unresolved', {
            'settings.gradle': "rootProject.name = 'unresolved'\n",
            'build.gradle': BUILD_SCRIPT(`file://${repositoryUri()}`).replace("implementation 'org.demo:core'", "implementation 'org.demo:missing:9.9'")
        });

        const context = await inspect(folder);

        assert.ok(context.warnings.length > 0);
        assert.ok(context.declaredDependencies.some((dependency) => dependency.artifactId === 'missing'));
    });

    test('reports a build script that fails with the reason Gradle gave', async () => {
        const folder = await createProject('broken', {
            'settings.gradle': "rootProject.name = 'broken'\n",
            'build.gradle': "throw new GradleException('this build is broken on purpose')\n"
        });

        await assert.rejects(
            () => readGradleReport(GRADLE as string, folder),
            (error: unknown) => error instanceof GradleExecutionError && /broken on purpose/.test(error.message)
        );
    });

    test('reads every module of a build and keeps the modules apart', async () => {
        const repo = `file://${repositoryUri()}`;
        const module = (dependencies: string): string => `plugins { id 'java-library' }\nrepositories { maven { url = uri('${repo}') } }\ndependencies {\n${dependencies}\n}\n`;
        const folder = await createProject('modules', {
            'settings.gradle': "rootProject.name = 'modules'\ninclude 'app', 'core', 'util'\n",
            'gradle/libs.versions.toml': '[libraries]\nlib-a = { module = "org.demo:lib-a", version = "1.0" }\n'
        });

        for (const [name, dependencies] of Object.entries({
            app: "implementation project(':core')\nimplementation project(':util')\nimplementation 'org.demo:rt:1.0'\ntestImplementation 'org.demo:testkit:1.0'",
            core: "implementation 'org.demo:lib-a:1.0'"
        })) {
            await mkdir(path.join(folder, name), { recursive: true });
            await writeFile(path.join(folder, name, 'build.gradle'), module(dependencies));
        }

        // One module is written in Kotlin, to see that the style is read for each module.
        await mkdir(path.join(folder, 'util'), { recursive: true });
        await writeFile(path.join(folder, 'util', 'build.gradle.kts'), `plugins { id("java-library") }\nrepositories { maven { url = uri("${repo}") } }\ndependencies { implementation("org.demo:testkit:1.0") }\n`);

        const contexts = await inspectAll(folder);
        const byName = new Map(contexts.map((context) => [context.project.name, context]));
        const names = (context: ProjectContext | undefined): string[] => (context?.dependencyTree?.children ?? []).map((node) => node.artifactId).sort();

        // The root has no Java plugin, so it is left out.
        assert.deepStrictEqual([...byName.keys()].sort(), ['app', 'core', 'util']);
        // The other modules stay in the tree, so what they bring in is checked with this one.
        assert.deepStrictEqual(names(byName.get('app')), ['core', 'rt', 'testkit', 'util']);
        assert.deepStrictEqual([...byName.get('app')?.ownModules ?? []].sort(), ['modules:core', 'modules:util']);
        const checked = collectProjectDependencies(byName.get('app') as ProjectContext).dependencies;
        assert.strictEqual(checked.find((dependency) => dependency.artifactId === 'lib-a')?.via, 'modules:core');
        assert.ok(!checked.some((dependency) => dependency.artifactId === 'core' && dependency.groupId === 'modules'));
        assert.deepStrictEqual(byName.get('app')?.catalogLibraries?.get('org.demo:lib-a'), { accessor: 'lib.a', version: '1.0' });
        assert.deepStrictEqual(byName.get('app')?.siblingDependencies?.find((dependency) => dependency.artifactId === 'lib-a')?.modules, ['core']);
        assert.deepStrictEqual(names(byName.get('core')), ['lib-a']);
        assert.deepStrictEqual(names(byName.get('util')), ['testkit']);
        assert.deepStrictEqual(byName.get('app')?.declaredDependencies.map((dependency) => dependency.artifactId).sort(), ['rt', 'testkit']);
        assert.deepStrictEqual(byName.get('app')?.warnings, []);
        // The catalog is at the root of the build and the build file of each module decides the language.
        assert.deepStrictEqual(byName.get('app')?.snippetStyle, { buildTool: 'gradle', dsl: 'groovy', versionCatalog: true });
        assert.deepStrictEqual(byName.get('util')?.snippetStyle, { buildTool: 'gradle', dsl: 'kotlin', versionCatalog: true });
    });

    test('finds the dependency JARs of a module and compares them with its Java version', async () => {
        const folder = await createProject('jars', {
            'settings.gradle': "rootProject.name = 'jars'\n",
            'build.gradle': BUILD_SCRIPT(`file://${repositoryUri()}`)
        });
        const [project] = (await readGradleBuild(GRADLE as string, folder)).projects;
        const names = project.artifacts.map((artifact) => artifact.name).sort();

        assert.deepStrictEqual(names, ['core', 'extra', 'lib-a', 'mock', 'rt', 'testkit', 'utils']);
        assert.deepStrictEqual(project.artifacts.filter((artifact) => artifact.testOnly).map((artifact) => artifact.name).sort(), ['mock', 'testkit']);

        // The JARs are built for Java 17 and the project targets Java 11.
        const lines = await describeGradleJarCompatibility(project.artifacts, project.context.javaTargetVersion);

        assert.ok(lines.includes('JARs with bytecode above target: 7'));
    });
});
