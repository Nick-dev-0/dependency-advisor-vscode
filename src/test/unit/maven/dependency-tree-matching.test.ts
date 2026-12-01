import * as assert from 'node:assert/strict';
import type { MavenDependency, MavenDependencyTreeNode } from '../../../models/maven';
import { findResolvedDirectDependency } from '../../../maven/dependency-tree';

function createResolvedDependency(overrides: Partial<MavenDependencyTreeNode> = {}): MavenDependencyTreeNode {
    return {
        groupId: 'org.example',
        artifactId: 'example-library',
        version: '2.0.0',
        type: 'jar',
        scope: 'compile',
        ...overrides
    };
}

function createDependencyTree(children?: MavenDependencyTreeNode[]): MavenDependencyTreeNode {
    const root: MavenDependencyTreeNode = {
        groupId: 'com.example',
        artifactId: 'demo-app',
        version: '1.0.0'
    };

    if (children) {
        root.children = children;
    }

    return root;
}

suite('Maven Resolved Direct Dependency Matching', () => {
    test('matches a dependency using its groupId and artifactId', () => {
        const resolvedDependency = createResolvedDependency();
        const dependencyTree = createDependencyTree([resolvedDependency]);

        const declaredDependency: MavenDependency = {
            groupId: 'org.example',
            artifactId: 'example-library'
        };

        const result = findResolvedDirectDependency(declaredDependency, dependencyTree);

        assert.strictEqual(result, resolvedDependency);
    });

    test('matches a dependency when its version is not declared', () => {
        const resolvedDependency = createResolvedDependency({
            version: '2.0.0'
        });

        const dependencyTree = createDependencyTree([resolvedDependency]);

        const declaredDependency: MavenDependency = {
            groupId: 'org.example',
            artifactId: 'example-library'
        };

        const result = findResolvedDirectDependency(declaredDependency, dependencyTree);

        assert.strictEqual(result?.version, '2.0.0');
    });

    test('matches a dependency when its declared version differs from the resolved version', () => {
        const resolvedDependency = createResolvedDependency({
            version: '2.0.0'
        });

        const dependencyTree = createDependencyTree([resolvedDependency]);

        const declaredDependency: MavenDependency = {
            groupId: 'org.example',
            artifactId: 'example-library',
            version: '1.0.0'
        };

        const result = findResolvedDirectDependency(declaredDependency, dependencyTree);

        assert.strictEqual(result, resolvedDependency);
        assert.equal(result?.version, '2.0.0');
    });

    test('uses Maven default values for missing dependency type and classifier', () => {
        const resolvedDependency: MavenDependencyTreeNode = {
            groupId: 'org.example',
            artifactId: 'example-library',
            version: '2.0.0',
            type: 'jar',
            scope: 'compile'
        };

        const dependencyTree = createDependencyTree([resolvedDependency]);

        const declaredDependency: MavenDependency = {
            groupId: 'org.example',
            artifactId: 'example-library'
        };

        const result = findResolvedDirectDependency(declaredDependency, dependencyTree);

        assert.strictEqual(result, resolvedDependency);
    });

    test('matches dependencies using their explicit type and classifier', () => {
        const resolvedDependency = createResolvedDependency({
            type: 'test-jar',
            classifier: 'tests'
        });

        const dependencyTree = createDependencyTree([resolvedDependency]);

        const declaredDependency: MavenDependency = {
            groupId: 'org.example',
            artifactId: 'example-library',
            type: 'test-jar',
            classifier: 'tests'
        };

        const result = findResolvedDirectDependency(declaredDependency, dependencyTree);

        assert.strictEqual(result, resolvedDependency);
    });

    test('does not match dependencies with different types', () => {
        const resolvedDependency = createResolvedDependency({
            type: 'jar'
        });

        const dependencyTree = createDependencyTree([resolvedDependency]);

        const declaredDependency: MavenDependency = {
            groupId: 'org.example',
            artifactId: 'example-library',
            type: 'pom'
        };

        const result = findResolvedDirectDependency(declaredDependency, dependencyTree);

        assert.equal(result, undefined);
    });

    test('does not match dependencies with different classifiers', () => {
        const resolvedDependency = createResolvedDependency({
            classifier: 'tests'
        });

        const dependencyTree = createDependencyTree([resolvedDependency]);

        const declaredDependency: MavenDependency = {
            groupId: 'org.example',
            artifactId: 'example-library',
            classifier: 'sources'
        };

        const result = findResolvedDirectDependency(declaredDependency, dependencyTree);

        assert.equal(result, undefined);
    });

    test('does not use dependency scope as part of the matching identity', () => {
        const resolvedDependency = createResolvedDependency({
            scope: 'compile'
        });

        const dependencyTree = createDependencyTree([resolvedDependency]);

        const declaredDependency: MavenDependency = {
            groupId: 'org.example',
            artifactId: 'example-library',
            scope: 'test'
        };

        const result = findResolvedDirectDependency(declaredDependency, dependencyTree);

        assert.strictEqual(result, resolvedDependency);
    });

    test('does not match a dependency that appears only as a transitive dependency', () => {
        const transitiveDependency = createResolvedDependency();

        const directDependency = createResolvedDependency({
            groupId: 'org.example',
            artifactId: 'parent-library',
            children: [transitiveDependency]
        });

        const dependencyTree = createDependencyTree([directDependency]);

        const declaredDependency: MavenDependency = {
            groupId: 'org.example',
            artifactId: 'example-library'
        };

        const result = findResolvedDirectDependency(declaredDependency, dependencyTree);

        assert.equal(result, undefined);
    });

    test('returns undefined when the dependency tree has no direct dependencies', () => {
        const declaredDependency: MavenDependency = {
            groupId: 'org.example',
            artifactId: 'example-library'
        };

        const emptyDependencyTree = createDependencyTree([]);
        const dependencyTreeWithoutChildren = createDependencyTree();

        assert.equal(findResolvedDirectDependency(declaredDependency, emptyDependencyTree), undefined);

        assert.equal(findResolvedDirectDependency(declaredDependency, dependencyTreeWithoutChildren), undefined);
    });
});