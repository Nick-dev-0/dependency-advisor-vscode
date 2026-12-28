import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import type { ProjectContext } from '../../../models/project-context';
import { buildToolOfFile, buildToolOfPath, filterProjectsByBuildTool, findProjectOfFile, isBuildTool, resolveBuildTool } from '../../../project/build-tool-choice';
import { parseWebviewMessage } from '../../../panel/panel-protocol';
import { createMavenProjectContext } from '../maven-project-context-fixture';

const MAVEN = createMavenProjectContext({ modelVersion: '4.0.0', artifactId: 'm', dependencies: [], managedDependencies: [] });
const GRADLE: ProjectContext = { ...MAVEN, buildTool: 'gradle' };

suite('Build tool choice', () => {
    test('knows the build tools', () => {
        assert.deepStrictEqual(['maven', 'gradle', 'npm', 'yarn', 3, undefined].map(isBuildTool), [true, true, true, false, false, false]);
    });

    test('needs no choice for zero or one build tool', () => {
        assert.strictEqual(resolveBuildTool([], undefined), undefined);
        assert.strictEqual(resolveBuildTool(['gradle'], 'maven'), undefined);
    });

    test('uses the selected build tool when both exist and falls back to the first', () => {
        assert.strictEqual(resolveBuildTool(['maven', 'gradle'], 'gradle'), 'gradle');
        assert.strictEqual(resolveBuildTool(['maven', 'gradle'], undefined), 'maven');
    });

    test('filters projects by build tool and keeps all without a choice', () => {
        const projects: Array<[string, ProjectContext]> = [['a/pom.xml', MAVEN], ['b/settings.gradle', GRADLE]];

        assert.deepStrictEqual(filterProjectsByBuildTool(projects, 'gradle').map(([key]) => key), ['b/settings.gradle']);
        assert.deepStrictEqual(filterProjectsByBuildTool(projects, undefined).map(([key]) => key), ['a/pom.xml', 'b/settings.gradle']);
    });
});

suite('Build tool message', () => {
    test('accepts a known build tool', () => {
        assert.deepStrictEqual(parseWebviewMessage({ type: 'setBuildTool', buildTool: 'gradle' }), { type: 'setBuildTool', buildTool: 'gradle' });
    });

    test('rejects anything else', () => {
        assert.strictEqual(parseWebviewMessage({ type: 'setBuildTool', buildTool: 'yarn' }), undefined);
        assert.strictEqual(parseWebviewMessage({ type: 'setBuildTool' }), undefined);
        assert.strictEqual(parseWebviewMessage({ type: 'setBuildTool', buildTool: { toString: 'x' } }), undefined);
    });
});

suite('Build tool of a file', () => {
    test('maps build files to their build tool', () => {
        assert.strictEqual(buildToolOfFile('pom.xml'), 'maven');
        assert.strictEqual(buildToolOfFile('build.gradle'), 'gradle');
        assert.strictEqual(buildToolOfFile('build.gradle.kts'), 'gradle');
        assert.strictEqual(buildToolOfFile('settings.gradle.kts'), 'gradle');
        assert.strictEqual(buildToolOfFile('libs.versions.toml'), 'gradle');
    });

    test('ignores the case and other files', () => {
        assert.strictEqual(buildToolOfFile('POM.XML'), 'maven');
        assert.strictEqual(buildToolOfFile('pom.xml.bak'), undefined);
        assert.strictEqual(buildToolOfFile('readme.md'), undefined);
    });
});

suite('Build tool of a path', () => {
    test('knows the npm files and skips the ones in installed or built folders', () => {
        assert.deepStrictEqual(['package.json', 'web/package-lock.json', 'npm-shrinkwrap.json'].map(buildToolOfPath), ['npm', 'npm', 'npm']);
        assert.deepStrictEqual(['node_modules/a/package.json', 'web\\dist\\package.json'].map(buildToolOfPath), [undefined, undefined]);
        assert.strictEqual(buildToolOfPath('node_modules/a/build.gradle'), 'gradle');
    });
});

suite('Project of a file', () => {
    const root = path.resolve('workspace', 'modules');
    const project = (...parts: string[]): [string, ProjectContext] => [path.join(root, ...parts, 'build.gradle'), GRADLE];
    const projects = [project('app'), project('core'), project('core', 'api'), project('util')];

    test('finds the project whose folder holds the file', () => {
        assert.strictEqual(findProjectOfFile(projects, path.join(root, 'app', 'src', 'Main.java'))?.[0], projects[0][0]);
        assert.strictEqual(findProjectOfFile(projects, path.join(root, 'util', 'build.gradle'))?.[0], projects[3][0]);
    });

    test('prefers the deepest folder when projects are nested', () => {
        assert.strictEqual(findProjectOfFile(projects, path.join(root, 'core', 'api', 'src', 'Api.java'))?.[0], projects[2][0]);
        assert.strictEqual(findProjectOfFile(projects, path.join(root, 'core', 'src', 'Core.java'))?.[0], projects[1][0]);
    });

    test('finds nothing for a file outside every project', () => {
        assert.strictEqual(findProjectOfFile(projects, path.join(root, 'docs', 'readme.md')), undefined);
        assert.strictEqual(findProjectOfFile(projects, path.join(root, 'application', 'Main.java')), undefined);
        assert.strictEqual(findProjectOfFile([], path.join(root, 'app', 'Main.java')), undefined);
    });
});
