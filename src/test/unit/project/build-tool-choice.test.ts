import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import type { ProjectContext } from '../../../models/project-context';
import { buildToolOfFile, filterProjectsByBuildTool, isBuildTool, resolveBuildTool } from '../../../project/build-tool-choice';
import { parseWebviewMessage } from '../../../panel/panel-protocol';
import { createMavenProjectContext } from '../maven-project-context-fixture';

const MAVEN = createMavenProjectContext({ modelVersion: '4.0.0', artifactId: 'm', dependencies: [], managedDependencies: [] });
const GRADLE: ProjectContext = { ...MAVEN, buildTool: 'gradle' };

suite('Build tool choice', () => {
    test('knows the build tools', () => {
        assert.deepStrictEqual(['maven', 'gradle', 'npm', 3, undefined].map(isBuildTool), [true, true, false, false, false]);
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
        assert.strictEqual(parseWebviewMessage({ type: 'setBuildTool', buildTool: 'npm' }), undefined);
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
