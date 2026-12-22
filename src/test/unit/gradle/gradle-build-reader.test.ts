import * as assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { suite, suiteSetup, suiteTeardown, test } from 'mocha';
import { readGradleBuild } from '../../../gradle/gradle-build-reader';
import type { CommandRunner } from '../../../gradle/gradle-runner';
import { MULTI_MODULE_GRADLE_REPORT } from './gradle-report-fixture';

suite('Gradle build reader', () => {
    let root: string;

    suiteSetup(async () => {
        root = await mkdtemp(path.join(tmpdir(), 'gradle-reader-test-'));

        await writeFile(path.join(root, 'settings.gradle'), '');
        await mkdir(path.join(root, 'gradle'), { recursive: true });
        await writeFile(path.join(root, 'gradle', 'libs.versions.toml'), '[versions]');

        for (const name of ['app', 'core', 'util']) {
            await mkdir(path.join(root, name), { recursive: true });
            await writeFile(path.join(root, name, 'build.gradle'), '');
        }
    });

    suiteTeardown(async () => {
        await rm(root, { recursive: true, force: true });
    });

    // Answers like Gradle would, with the report of a build whose folder is the temporary one.
    const gradleThatReports = (): CommandRunner => async (_executable, args) => {
        const output = args.find((argument) => argument.startsWith('-PdependencyAdvisorOutput='))?.split('=').slice(1).join('=') as string;

        await writeFile(output, MULTI_MODULE_GRADLE_REPORT.split('/work/multi').join(root.split(path.sep).join('/')));

        return { stdout: '', stderr: '' };
    };

    test('turns each project with the Java plugin into a project of its own', async () => {
        const read = await readGradleBuild('/project/gradlew', root, gradleThatReports());

        assert.deepStrictEqual(read.projects.map((project) => project.context.project.name), ['app', 'core', 'util']);
        assert.deepStrictEqual(read.projects.map((project) => project.buildFile), ['app', 'core', 'util'].map((name) => path.join(root, name, 'build.gradle')));
        assert.deepStrictEqual(read.projects.map((project) => project.context.snippetStyle), Array(3).fill({ buildTool: 'gradle', dsl: 'groovy', versionCatalog: true }));
        assert.deepStrictEqual(read.notes, []);
        assert.strictEqual(read.projects[0].description[0], 'Module: :app');
    });

    test('tells each project what the other modules use and it does not', async () => {
        const read = await readGradleBuild('/project/gradlew', root, gradleThatReports());
        const [app, core] = read.projects.map((project) => project.context);
        const names = (context: typeof app): string[] => (context.siblingDependencies ?? []).map((dependency) => dependency.artifactId).sort();
        const own = new Set(app.declaredDependencies.map((dependency) => dependency.artifactId));

        assert.ok(names(app).includes('lib-a'));
        assert.ok(names(app).every((name) => !own.has(name)));
        assert.deepStrictEqual(core.siblingDependencies?.find((dependency) => dependency.artifactId === 'rt')?.modules, ['app']);
    });

    test('says so when no project could be read', async () => {
        const nothing: CommandRunner = async (_executable, args) => {
            const output = args.find((argument) => argument.startsWith('-PdependencyAdvisorOutput='))?.split('=').slice(1).join('=') as string;
            const report = JSON.parse(MULTI_MODULE_GRADLE_REPORT) as { modules: unknown[] };

            report.modules = [{ path: ':app', directory: root, error: 'Could not resolve the build script' }];
            await writeFile(output, JSON.stringify(report));

            return { stdout: '', stderr: '' };
        };
        const read = await readGradleBuild('/project/gradlew', root, nothing);

        assert.deepStrictEqual(read.projects, []);
        assert.deepStrictEqual(read.notes, ['Gradle project :app could not be read. Could not resolve the build script', 'No Gradle project with the Java plugin was found in this build.']);
    });

    test('does not read files outside the build folder', async () => {
        const outside = path.join(path.dirname(root), 'outside-the-build');
        const hostile: CommandRunner = async (_executable, args) => {
            const output = args.find((argument) => argument.startsWith('-PdependencyAdvisorOutput='))?.split('=').slice(1).join('=') as string;
            const report = JSON.parse(MULTI_MODULE_GRADLE_REPORT) as { modules: Array<Record<string, unknown>> };

            report.modules = report.modules.filter((module) => module.path === ':app').map((module) => ({ ...module, directory: outside, buildFile: path.join(outside, 'build.gradle') }));
            await writeFile(output, JSON.stringify(report));

            return { stdout: '', stderr: '' };
        };
        const read = await readGradleBuild('/project/gradlew', root, hostile);

        assert.deepStrictEqual(read.projects, []);
        assert.ok(read.notes.includes('Project :app was skipped because it is outside the build folder.'));
    });
});
