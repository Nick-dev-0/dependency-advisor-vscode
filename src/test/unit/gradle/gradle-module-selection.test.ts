import * as assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { suite, suiteSetup, suiteTeardown, test } from 'mocha';
import { selectGradleModules } from '../../../gradle/gradle-module-selection';
import type { GradleBuildReport, GradleReport } from '../../../gradle/gradle-report';

const EMPTY_GRAPH = { available: true, children: [] };

function module(root: string, modulePath: string, options: { java?: boolean; buildFile?: string | null } = {}): GradleReport {
    const directory = modulePath === ':' ? root : path.join(root, ...modulePath.slice(1).split(':'));
    const buildFile = options.buildFile === null ? undefined : options.buildFile ?? path.join(directory, 'build.gradle');

    return {
        gradleVersion: '8.14.3',
        path: modulePath,
        directory,
        ...(buildFile === undefined ? {} : { buildFile }),
        project: { group: '', name: modulePath === ':' ? 'root' : modulePath.slice(1), version: '' },
        javaProject: options.java ?? true,
        java: {},
        declared: [],
        graphs: { compileClasspath: EMPTY_GRAPH, runtimeClasspath: EMPTY_GRAPH, testCompileClasspath: EMPTY_GRAPH, testRuntimeClasspath: EMPTY_GRAPH },
        unresolved: [],
        artifacts: []
    };
}

function build(root: string, modules: GradleReport[]): GradleBuildReport {
    return { gradleVersion: '8.14.3', rootDirectory: root, modules, failed: [], catalog: [] };
}

suite('Gradle module selection', () => {
    let root: string;

    suiteSetup(async () => {
        root = await mkdtemp(path.join(tmpdir(), 'gradle-selection-'));

        for (const name of ['app', 'core']) {
            await mkdir(path.join(root, name), { recursive: true });
            await writeFile(path.join(root, name, 'build.gradle'), '');
        }

        await writeFile(path.join(root, 'build.gradle'), '');
    });

    suiteTeardown(async () => {
        await rm(root, { recursive: true, force: true });
    });

    test('selects the projects with the Java plugin and says why the others were left out', async () => {
        const selection = await selectGradleModules(build(root, [module(root, ':', { java: false }), module(root, ':app'), module(root, ':core')]), root);

        assert.deepStrictEqual(selection.selected.map((entry) => entry.module.path), [':app', ':core']);
        assert.deepStrictEqual(selection.selected.map((entry) => entry.buildFile), [path.join(root, 'app', 'build.gradle'), path.join(root, 'core', 'build.gradle')]);
        assert.deepStrictEqual(selection.selected.map((entry) => entry.directory), [path.join(root, 'app'), path.join(root, 'core')]);
        assert.deepStrictEqual(selection.skipped, ['Project : was skipped because it does not use the Java plugin.']);
    });

    test('keeps a single project that uses the Java plugin', async () => {
        const selection = await selectGradleModules(build(root, [module(root, ':')]), root);

        assert.deepStrictEqual(selection.selected.map((entry) => entry.module.path), [':']);
        assert.deepStrictEqual(selection.skipped, []);
    });

    test('keeps the root project when no project uses the Java plugin so the reason can be shown', async () => {
        const selection = await selectGradleModules(build(root, [module(root, ':', { java: false }), module(root, ':app', { java: false })]), root);

        assert.deepStrictEqual(selection.selected.map((entry) => entry.module.path), [':']);
    });

    test('selects nothing when no project uses the Java plugin and the root has no build file', async () => {
        const selection = await selectGradleModules(build(root, [module(root, ':', { java: false, buildFile: null }), module(root, ':app', { java: false })]), root);

        assert.deepStrictEqual(selection.selected, []);
        assert.deepStrictEqual(selection.skipped, []);
    });

    test('says when a module that is not the root has no build file', async () => {
        const selection = await selectGradleModules(build(root, [module(root, ':app'), module(root, ':docs', { buildFile: null })]), root);

        assert.deepStrictEqual(selection.selected.map((entry) => entry.module.path), [':app']);
        assert.deepStrictEqual(selection.skipped, ['Project :docs was skipped because it has no build file.']);
    });

    test('leaves out a project whose files are outside the build folder', async () => {
        const outside = path.join(path.dirname(root), 'somewhere-else', 'build.gradle');
        const selection = await selectGradleModules(build(root, [module(root, ':app'), module(root, ':evil', { buildFile: outside })]), root);

        assert.deepStrictEqual(selection.selected.map((entry) => entry.module.path), [':app']);
        assert.ok(selection.skipped.includes('Project :evil was skipped because it is outside the build folder.'));
    });

    test('leaves out a project that climbs out of the folder with dots', async () => {
        const climbing = path.join(root, 'app', '..', '..', 'x', 'build.gradle');
        const selection = await selectGradleModules(build(root, [module(root, ':app'), module(root, ':evil', { buildFile: climbing })]), root);

        assert.deepStrictEqual(selection.selected.map((entry) => entry.module.path), [':app']);
    });

    test('compares real paths and stores the project under the folder that was given', async () => {
        const link = path.join(path.dirname(root), `${path.basename(root)}-link`);

        // A junction needs no extra rights on Windows. Other systems ignore the type and make a symbolic link.
        await symlink(root, link, 'junction');

        try {
            // Gradle reports the real folder while VS Code found the build through the link.
            const selection = await selectGradleModules(build(root, [module(root, ':app')]), link);

            assert.deepStrictEqual(selection.selected.map((entry) => entry.buildFile), [path.join(link, 'app', 'build.gradle')]);
            assert.deepStrictEqual(selection.selected.map((entry) => entry.directory), [path.join(link, 'app')]);
        } finally {
            await rm(link, { force: true });
        }
    });
});
