import * as assert from 'node:assert/strict';
import type { MavenDependencyTreeNode } from '../../../models/maven';
import { collectTransitiveDependencyPaths, findTransitiveDependencyPaths } from '../../../maven/dependency-tree';

function createDependency(artifactId: string, children?: MavenDependencyTreeNode[]): MavenDependencyTreeNode {
    return {
        groupId: 'com.example',
        artifactId,
        version: '1.0.0',
        type: 'jar',
        scope: 'compile',
        ...(children === undefined ? {} : { children })
    };
}

suite('Maven Transitive Dependency Analysis', () => {
    test('collects a dependency one level below the direct dependency', () => {
        const transitiveDependency = createDependency('transitive-library');
        const directDependency = createDependency('direct-library', [transitiveDependency]);

        const result = collectTransitiveDependencyPaths(directDependency);

        assert.equal(result.length, 1);
        assert.deepStrictEqual(result[0].dependencyPath, [directDependency, transitiveDependency]);
    });

    test('collects dependencies across multiple nested levels', () => {
        const deepestDependency = createDependency('deepest-library');
        const intermediateDependency = createDependency('intermediate-library', [deepestDependency]);
        const directDependency = createDependency('direct-library', [intermediateDependency]);

        const result = collectTransitiveDependencyPaths(directDependency);

        assert.equal(result.length, 2);

        assert.deepStrictEqual(result[0].dependencyPath, [directDependency, intermediateDependency]);

        assert.deepStrictEqual(result[1].dependencyPath, [directDependency, intermediateDependency, deepestDependency]);
    });

    test('collects dependencies from multiple branches without mixing their paths', () => {
        const firstBranchChild = createDependency('first-branch-child');
        const secondBranchChild = createDependency('second-branch-child');

        const firstBranch = createDependency('first-branch', [firstBranchChild]);
        const secondBranch = createDependency('second-branch', [secondBranchChild]);

        const directDependency = createDependency('direct-library', [firstBranch, secondBranch]);

        const result = collectTransitiveDependencyPaths(directDependency);

        assert.equal(result.length, 4);

        assert.deepStrictEqual(result.map((analysis) =>
            analysis.dependencyPath.map((dependency) => dependency.artifactId)
        ), [
            ['direct-library', 'first-branch'],
            ['direct-library', 'first-branch', 'first-branch-child'],
            ['direct-library', 'second-branch'],
            ['direct-library', 'second-branch', 'second-branch-child']
        ]);
    });

    test('returns an empty array when the direct dependency has no children', () => {
        const directDependency = createDependency('direct-library');

        const result = collectTransitiveDependencyPaths(directDependency);

        assert.deepStrictEqual(result, []);
    });

    test('returns an empty array when the direct dependency has an empty children array', () => {
        const directDependency = createDependency('direct-library', []);

        const result = collectTransitiveDependencyPaths(directDependency);

        assert.deepStrictEqual(result, []);
    });

    test('preserves repeated artifacts appearing under different dependency paths', () => {
        const firstOccurrence = createDependency('common-library');
        const secondOccurrence = createDependency('common-library');

        const firstBranch = createDependency('first-branch', [firstOccurrence]);
        const secondBranch = createDependency('second-branch', [secondOccurrence]);

        const directDependency = createDependency('direct-library', [firstBranch, secondBranch]);

        const result = collectTransitiveDependencyPaths(directDependency);

        const commonLibraryPaths = result.filter((analysis) =>
            analysis.dependencyPath.at(-1)?.artifactId === 'common-library'
        );

        assert.equal(commonLibraryPaths.length, 2);

        assert.deepStrictEqual(commonLibraryPaths.map((analysis) =>
            analysis.dependencyPath.map((dependency) => dependency.artifactId)
        ), [
            ['direct-library', 'first-branch', 'common-library'],
            ['direct-library', 'second-branch', 'common-library']
        ]);
    });

    test('does not modify the original dependency tree', () => {
        const deepestDependency = createDependency('deepest-library');
        const intermediateDependency = createDependency('intermediate-library', [deepestDependency]);
        const directDependency = createDependency('direct-library', [intermediateDependency]);

        const originalTree = JSON.stringify(directDependency);

        collectTransitiveDependencyPaths(directDependency);

        assert.equal(JSON.stringify(directDependency), originalTree);
    });

        test('finds a transitive dependency and returns its dependency path', () => {
        const transitiveDependency = createDependency('transitive-library');
        const directDependency = createDependency('direct-library', [transitiveDependency]);
        const dependencyTree = createDependency('demo', [directDependency]);

        const result = findTransitiveDependencyPaths({ groupId: 'com.example', artifactId: 'transitive-library' }, dependencyTree);

        assert.equal(result.length, 1);
        assert.deepStrictEqual(result[0].dependencyPath, [directDependency, transitiveDependency]);
    });

    test('finds a deeply nested transitive dependency', () => {
        const deepestDependency = createDependency('deepest-library');
        const intermediateDependency = createDependency('intermediate-library', [deepestDependency]);
        const directDependency = createDependency('direct-library', [intermediateDependency]);
        const dependencyTree = createDependency('demo', [directDependency]);

        const result = findTransitiveDependencyPaths({ groupId: 'com.example', artifactId: 'deepest-library' }, dependencyTree);

        assert.equal(result.length, 1);
        assert.deepStrictEqual(result[0].dependencyPath, [directDependency, intermediateDependency, deepestDependency]);
    });

    test('finds multiple occurrences of a transitive dependency through different paths', () => {
        const firstOccurrence = createDependency('shared-library');
        const secondOccurrence = createDependency('shared-library');

        const firstDirectDependency = createDependency('direct-library-one', [firstOccurrence]);
        const secondDirectDependency = createDependency('direct-library-two', [secondOccurrence]);
        const dependencyTree = createDependency('demo', [firstDirectDependency, secondDirectDependency]);

        const result = findTransitiveDependencyPaths({ groupId: 'com.example', artifactId: 'shared-library' }, dependencyTree);

        assert.equal(result.length, 2);
        assert.deepStrictEqual(result.map((analysis) =>
            analysis.dependencyPath.map((dependency) => dependency.artifactId)
        ), [
            ['direct-library-one', 'shared-library'],
            ['direct-library-two', 'shared-library']
        ]);
    });

    test('does not classify a direct dependency as transitive', () => {
        const directDependency = createDependency('direct-library');
        const dependencyTree = createDependency('demo', [directDependency]);

        const result = findTransitiveDependencyPaths({ groupId: 'com.example', artifactId: 'direct-library' }, dependencyTree);

        assert.deepStrictEqual(result, []);
    });

    test('returns an empty array when the artifact is not present in the dependency tree', () => {
        const directDependency = createDependency('direct-library');
        const dependencyTree = createDependency('demo', [directDependency]);

        const result = findTransitiveDependencyPaths({ groupId: 'com.example', artifactId: 'missing-library' }, dependencyTree);

        assert.deepStrictEqual(result, []);
    });
});