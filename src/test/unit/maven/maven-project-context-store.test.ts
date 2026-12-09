import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import type { MavenProjectContext } from '../../../models/maven-project-context';
import { MavenProjectContextStore } from '../../../maven/maven-project-context-store';

function createProjectContext(artifactId: string): MavenProjectContext {
    return {
        originalProject: {
            modelVersion: '4.0.0',
            groupId: 'org.example',
            artifactId,
            version: '1.0.0',
            dependencies: [],
            managedDependencies: []
        },
        analyzedDependencies: [],
        dependencyAnalysisSource: 'original-pom',
        javaCompatibilityAnalysis: { source: 'unavailable', status: 'unavailable' }
    };
}

suite('Maven project context store', () => {
    test('stores and returns Maven project contexts by POM path', () => {
        const store = new MavenProjectContextStore();
        const projectContext = createProjectContext('demo');
        const contexts = new Map([['C:\\projects\\demo\\pom.xml', projectContext]]);

        store.replace(contexts);

        assert.strictEqual(store.getAll().size, 1);
        assert.strictEqual(store.getAll().get('C:\\projects\\demo\\pom.xml'), projectContext);
    });

    test('replaces previously stored project contexts', () => {
        const store = new MavenProjectContextStore();
        const originalContext = createProjectContext('original');
        const replacementContext = createProjectContext('replacement');

        store.replace(new Map([['C:\\projects\\original\\pom.xml', originalContext]]));
        store.replace(new Map([['C:\\projects\\replacement\\pom.xml', replacementContext]]));

        assert.strictEqual(store.getAll().size, 1);
        assert.strictEqual(store.getAll().has('C:\\projects\\original\\pom.xml'), false);
        assert.strictEqual(store.getAll().get('C:\\projects\\replacement\\pom.xml'), replacementContext);
    });

    test('returns an empty map when no project contexts have been stored', () => {
        const store = new MavenProjectContextStore();

        assert.strictEqual(store.getAll().size, 0);
    });

    test('clears all stored project contexts', () => {
        const store = new MavenProjectContextStore();
        const projectContext = createProjectContext('demo');

        store.replace(new Map([
            ['C:\\projects\\demo\\pom.xml', projectContext]
        ]));

        store.clear();

        assert.strictEqual(store.getAll().size, 0);
    });
});

