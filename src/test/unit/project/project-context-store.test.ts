import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import type { ProjectContext } from '../../../models/project-context';
import { createMavenProjectContext } from '../maven-project-context-fixture';
import { ProjectContextStore } from '../../../project/project-context-store';

function createProjectContext(artifactId: string): ProjectContext {
    return createMavenProjectContext({
        modelVersion: '4.0.0',
        groupId: 'org.example',
        artifactId,
        version: '1.0.0',
        dependencies: [],
        managedDependencies: []
    });
}

suite('Project context store', () => {
    test('stores and returns Maven project contexts by POM path', () => {
        const store = new ProjectContextStore();
        const projectContext = createProjectContext('demo');
        const contexts = new Map([['C:\\projects\\demo\\pom.xml', projectContext]]);

        store.replace(contexts);

        assert.strictEqual(store.getAll().size, 1);
        assert.strictEqual(store.getAll().get('C:\\projects\\demo\\pom.xml'), projectContext);
    });

    test('replaces previously stored project contexts', () => {
        const store = new ProjectContextStore();
        const originalContext = createProjectContext('original');
        const replacementContext = createProjectContext('replacement');

        store.replace(new Map([['C:\\projects\\original\\pom.xml', originalContext]]));
        store.replace(new Map([['C:\\projects\\replacement\\pom.xml', replacementContext]]));

        assert.strictEqual(store.getAll().size, 1);
        assert.strictEqual(store.getAll().has('C:\\projects\\original\\pom.xml'), false);
        assert.strictEqual(store.getAll().get('C:\\projects\\replacement\\pom.xml'), replacementContext);
    });

    test('returns an empty map when no project contexts have been stored', () => {
        const store = new ProjectContextStore();

        assert.strictEqual(store.getAll().size, 0);
    });

    test('clears all stored project contexts', () => {
        const store = new ProjectContextStore();
        const projectContext = createProjectContext('demo');

        store.replace(new Map([
            ['C:\\projects\\demo\\pom.xml', projectContext]
        ]));

        store.clear();

        assert.strictEqual(store.getAll().size, 0);
    });
});


suite('Project context store build tools', () => {
    test('adds a project without removing the others', () => {
        const store = new ProjectContextStore();

        store.replace(new Map([['a', createProjectContext('one')]]));
        store.add('b', createProjectContext('two'));

        assert.deepStrictEqual([...store.getAll().keys()], ['a', 'b']);
    });

    test('lists the build tools in a fixed order', () => {
        const store = new ProjectContextStore();
        const gradle = { ...createProjectContext('g'), buildTool: 'gradle' as const };

        assert.deepStrictEqual(store.getBuildTools(), []);

        store.add('g', gradle);
        assert.deepStrictEqual(store.getBuildTools(), ['gradle']);

        store.add('m', createProjectContext('m'));
        assert.deepStrictEqual(store.getBuildTools(), ['maven', 'gradle']);
    });

    suite('per build tool', () => {
        function gradleContext(): ProjectContext {
            return { ...createProjectContext('gradle-app'), buildTool: 'gradle' };
        }

        test('replaces the projects of one build tool and keeps the others', () => {
            const store = new ProjectContextStore();
            const maven = createProjectContext('maven-app');
            const gradle = gradleContext();
            const newGradle = gradleContext();

            store.replace(new Map([['C:\\m\\pom.xml', maven]]));
            store.add('C:\\g\\build.gradle', gradle);
            store.replaceBuildTool('gradle', new Map([['C:\\g2\\build.gradle', newGradle]]));

            assert.deepStrictEqual([...store.getAll().keys()], ['C:\\m\\pom.xml', 'C:\\g2\\build.gradle']);
            assert.strictEqual(store.getAll().get('C:\\m\\pom.xml'), maven);
        });

        test('clears the projects of one build tool and keeps the others', () => {
            const store = new ProjectContextStore();

            store.add('C:\\m\\pom.xml', createProjectContext('maven-app'));
            store.add('C:\\g\\build.gradle', gradleContext());
            store.clearBuildTool('maven');

            assert.deepStrictEqual(store.getBuildTools(), ['gradle']);
            assert.deepStrictEqual([...store.getAll().keys()], ['C:\\g\\build.gradle']);
        });
    });
});
