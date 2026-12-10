import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import type { MavenDependency, MavenDependencyTreeNode, MavenProject } from '../../../models/maven';
import type { MavenProjectContext } from '../../../models/maven-project-context';
import { findArtifactInProjectContext } from '../../../maven/maven-project-context-lookup';

function createProject(dependencies: MavenDependency[] = []): MavenProject {
    return {
        modelVersion: '4.0.0',
        groupId: 'com.example',
        artifactId: 'demo',
        version: '1.0.0',
        dependencies,
        managedDependencies: []
    };
}

function createContext(options: { originalDependencies?: MavenDependency[]; effectiveDependencies?: MavenDependency[]; dependencyTree?: MavenDependencyTreeNode } = {}): MavenProjectContext {
    const effectiveProject = options.effectiveDependencies === undefined ? undefined : createProject(options.effectiveDependencies);

    return {
        originalProject: createProject(options.originalDependencies ?? []),
        ...(effectiveProject === undefined ? {} : { effectiveProject }),
        ...(options.dependencyTree === undefined ? {} : { dependencyTree: options.dependencyTree }),
        analyzedDependencies: [],
        dependencyAnalysisSource: effectiveProject ? 'effective-pom' : 'original-pom',
        javaCompatibilityAnalysis: { source: 'unavailable', status: 'unavailable' }
    };
}

suite('Maven project context artifact lookup', () => {
    test('identifies a dependency declared in the original POM as direct', () => {
        const projectContext = createContext({
            originalDependencies: [{ groupId: 'com.example', artifactId: 'library', version: '1.0.0' }]
        });

        const result = findArtifactInProjectContext({ groupId: 'com.example', artifactId: 'library' }, projectContext);

        assert.strictEqual(result.status, 'direct');

        if (result.status === 'direct') {
            assert.strictEqual(result.version, '1.0.0');
            assert.strictEqual(result.versionSource, 'original POM');
        }
    });

    test('identifies a dependency inherited through the Effective POM as direct', () => {
        const projectContext = createContext({
            effectiveDependencies: [{ groupId: 'com.example', artifactId: 'inherited-library', version: '2.0.0' }]
        });

        const result = findArtifactInProjectContext({ groupId: 'com.example', artifactId: 'inherited-library' }, projectContext);

        assert.strictEqual(result.status, 'direct');

        if (result.status === 'direct') {
            assert.strictEqual(result.version, '2.0.0');
            assert.strictEqual(result.versionSource, 'effective POM');
        }
    });

    test('identifies a resolved direct dependency before checking transitive occurrences', () => {
        const dependencyTree: MavenDependencyTreeNode = {
            groupId: 'com.example',
            artifactId: 'demo',
            children: [
                {
                    groupId: 'com.example',
                    artifactId: 'library',
                    version: '3.0.0'
                },
                {
                    groupId: 'com.example',
                    artifactId: 'another-library',
                    children: [
                        {
                            groupId: 'com.example',
                            artifactId: 'library',
                            version: '2.0.0'
                        }
                    ]
                }
            ]
        };

        const projectContext = createContext({ dependencyTree });
        const result = findArtifactInProjectContext({ groupId: 'com.example', artifactId: 'library' }, projectContext);

        assert.strictEqual(result.status, 'direct');

        if (result.status === 'direct') {
            assert.strictEqual(result.version, '3.0.0');
            assert.strictEqual(result.versionSource, 'resolved dependency tree');
        }
    });

    test('identifies a transitive dependency and returns its dependency path', () => {
        const dependencyTree: MavenDependencyTreeNode = {
            groupId: 'com.example',
            artifactId: 'demo',
            children: [
                {
                    groupId: 'com.example',
                    artifactId: 'direct-library',
                    version: '1.0.0',
                    children: [
                        {
                            groupId: 'com.example',
                            artifactId: 'transitive-library',
                            version: '2.0.0'
                        }
                    ]
                }
            ]
        };

        const projectContext = createContext({ dependencyTree });
        const result = findArtifactInProjectContext({ groupId: 'com.example', artifactId: 'transitive-library' }, projectContext);

        assert.strictEqual(result.status, 'transitive');

        if (result.status === 'transitive') {
            assert.strictEqual(result.paths.length, 1);
            assert.deepStrictEqual(result.paths[0].dependencyPath.map((dependency) => dependency.artifactId), ['direct-library', 'transitive-library']);
        }
    });

    test('identifies multiple transitive paths when an artifact occurs through multiple branches', () => {
        const dependencyTree: MavenDependencyTreeNode = {
            groupId: 'com.example',
            artifactId: 'demo',
            children: [
                {
                    groupId: 'com.example',
                    artifactId: 'first-direct-library',
                    children: [{ groupId: 'com.example', artifactId: 'shared-library' }]
                },
                {
                    groupId: 'com.example',
                    artifactId: 'second-direct-library',
                    children: [{ groupId: 'com.example', artifactId: 'shared-library' }]
                }
            ]
        };

        const projectContext = createContext({ dependencyTree });
        const result = findArtifactInProjectContext({ groupId: 'com.example', artifactId: 'shared-library' }, projectContext);

        assert.strictEqual(result.status, 'transitive');

        if (result.status === 'transitive') {
            assert.strictEqual(result.paths.length, 2);
        }
    });

    test('reports not-found when the artifact does not appear in an available dependency tree', () => {
        const dependencyTree: MavenDependencyTreeNode = {
            groupId: 'com.example',
            artifactId: 'demo',
            children: [{ groupId: 'com.example', artifactId: 'direct-library' }]
        };

        const projectContext = createContext({ dependencyTree });
        const result = findArtifactInProjectContext({ groupId: 'com.example', artifactId: 'missing-library' }, projectContext);

        assert.deepStrictEqual(result, { status: 'not-found' });
    });

    test('reports unknown when the artifact is not directly declared and the dependency tree is unavailable', () => {
        const projectContext = createContext();
        const result = findArtifactInProjectContext({ groupId: 'com.example', artifactId: 'unknown-library' }, projectContext);

        assert.deepStrictEqual(result, { status: 'unknown' });
    });
});