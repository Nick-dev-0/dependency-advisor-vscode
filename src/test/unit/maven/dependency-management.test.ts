import * as assert from 'assert';
import { analyzeMavenDependencies, findManagedDependency, selectDependencyVersion } from '../../../maven/dependency-management';
import type { MavenDependency, MavenDependencyTreeNode, MavenManagedDependency } from '../../../models/maven';

suite('Maven Dependency Management', () => {
    test('finds a matching managed dependency', () => {
        const dependency: MavenDependency = {
            groupId: 'com.example',
            artifactId: 'example-library'
        };

        const managedDependencies: MavenManagedDependency[] = [
            {
                groupId: 'com.example',
                artifactId: 'example-library',
                version: '2.3.0'
            }
        ];

        const match = findManagedDependency(dependency, managedDependencies);

        assert.deepStrictEqual(match, managedDependencies[0]);
    });

    test('does not match a dependency with a different groupId', () => {
        const dependency: MavenDependency = {
            groupId: 'com.openai',
            artifactId: 'openai-java'
        };

        const managedDependencies: MavenManagedDependency[] = [
            {
                groupId: 'com.example',
                artifactId: 'openai-java',
                version: '4.94.0'
            }
        ];

        const match = findManagedDependency(dependency, managedDependencies);

        assert.strictEqual(match, undefined);
    });

    test('does not match a dependency with a different artifactId', () => {
        const dependency: MavenDependency = {
            groupId: 'com.openai',
            artifactId: 'openai-java'
        };

        const managedDependencies: MavenManagedDependency[] = [
            {
                groupId: 'com.openai',
                artifactId: 'another-library',
                version: '4.94.0'
            }
        ];

        const match = findManagedDependency(dependency, managedDependencies);

        assert.strictEqual(match, undefined);
        });

    test('does not match a dependency with a different type', () => {
        const dependency: MavenDependency = {
            groupId: 'com.example',
            artifactId: 'example-library'
        };

        const managedDependencies: MavenManagedDependency[] = [
            {
                groupId: 'com.example',
                artifactId: 'example-library',
                version: '2.3.0',
                type: 'pom'
            }
        ];

        const match = findManagedDependency(dependency, managedDependencies);

        assert.strictEqual(match, undefined);
    });

    test('does not match a dependency with a different classifier', () => {
        const dependency: MavenDependency = {
            groupId: 'com.example',
            artifactId: 'example-library'
        };

        const managedDependencies: MavenManagedDependency[] = [
            {
                groupId: 'com.example',
                artifactId: 'example-library',
                version: '2.3.0',
                classifier: 'sources'
            }
        ];

        const match = findManagedDependency(dependency, managedDependencies);

        assert.strictEqual(match, undefined);
    });

    test('matches dependencies using Maven default type and classifier', () => {
        const dependency: MavenDependency = {
            groupId: 'com.example',
            artifactId: 'example-library'
        };

        const managedDependencies: MavenManagedDependency[] = [
            {
                groupId: 'com.example',
                artifactId: 'example-library',
                version: '2.3.0',
                type: 'jar',
                classifier: ''
            }
        ];

        const match = findManagedDependency(dependency, managedDependencies);

        assert.deepStrictEqual(match, managedDependencies[0]);
    });

    test('matches explicit Maven defaults against omitted managed values', () => {
        const dependency: MavenDependency = {
            groupId: 'com.example',
            artifactId: 'example-library',
            type: 'jar',
            classifier: ''
        };

        const managedDependencies: MavenManagedDependency[] = [
            {
                groupId: 'com.example',
                artifactId: 'example-library',
                version: '2.3.0'
            }
        ];

        const match = findManagedDependency(dependency, managedDependencies);

        assert.deepStrictEqual(match, managedDependencies[0]);
    });

    test('uses the declared version when one is provided', () => {
        const dependency: MavenDependency = {
            groupId: 'com.example',
            artifactId: 'example-library',
            version: '4.0.0'
        };

        const managedDependencies: MavenManagedDependency[] = [
            {
                groupId: 'com.example',
                artifactId: 'example-library',
                version: '5.0.0'
            }
        ];

        const selection = selectDependencyVersion(dependency, managedDependencies);

        assert.deepStrictEqual(selection, {
            version: '4.0.0',
            source: 'declared'
        });
    });
    
    test('uses the managed version when no version is declared', () => {
        const dependency: MavenDependency = {
            groupId: 'com.example',
            artifactId: 'example-library'
        };

        const managedDependencies: MavenManagedDependency[] = [
            {
                groupId: 'com.example',
                artifactId: 'example-library',
                version: '5.0.0'
            }
        ];

        const selection = selectDependencyVersion(dependency, managedDependencies);

        assert.deepStrictEqual(selection, {
            version: '5.0.0',
            source: 'managed'
        });
    });

    test('returns unresolved when no matching managed dependency exists', () => {
        const dependency: MavenDependency = {
            groupId: 'com.example',
            artifactId: 'example-library'
        };

        const selection = selectDependencyVersion(dependency, []);

        assert.deepStrictEqual(selection, {
            version: undefined,
            source: 'unresolved'
        });
    });

    test('returns unresolved when the managed dependency has no version', () => {
        const dependency: MavenDependency = {
            groupId: 'com.example',
            artifactId: 'example-library'
        };

        const managedDependencies: MavenManagedDependency[] = [
            {
                groupId: 'com.example',
                artifactId: 'example-library'
            }
        ];

        const selection = selectDependencyVersion(dependency, managedDependencies);

        assert.deepStrictEqual(selection, {
            version: undefined,
            source: 'unresolved'
        });
    });
    
    test('enriches declared dependencies with version information', () => {
        const dependencies: MavenDependency[] = [
            {
                groupId: 'com.example',
                artifactId: 'managed-library'
            },
            {
                groupId: 'com.example',
                artifactId: 'explicit-library',
                version: '1.5.0'
            },
            {
                groupId: 'com.example',
                artifactId: 'unresolved-library'
            }
        ];

        const managedDependencies: MavenManagedDependency[] = [
            {
                groupId: 'com.example',
                artifactId: 'managed-library',
                version: '2.3.0'
            },
            {
                groupId: 'com.example',
                artifactId: 'explicit-library',
                version: '3.0.0'
            }
        ];

        const analyzedDependencies = analyzeMavenDependencies(dependencies,managedDependencies);

        assert.deepStrictEqual(analyzedDependencies, [
            {
                declaredDependency: dependencies[0],
                versionSelection: {
                    version: '2.3.0',
                    source: 'managed'
                }
            },
            {
                declaredDependency: dependencies[1],
                versionSelection: {
                    version: '1.5.0',
                    source: 'declared'
                }
            },
            {
                declaredDependency: dependencies[2],
                versionSelection: {
                    version: undefined,
                    source: 'unresolved'
                }
            }
        ]);
    });

        test('enriches dependency analysis with the matching resolved dependency', () => {
        const dependencies: MavenDependency[] = [
            {
                groupId: 'com.example',
                artifactId: 'managed-library'
            }
        ];

        const managedDependencies: MavenManagedDependency[] = [
            {
                groupId: 'com.example',
                artifactId: 'managed-library',
                version: '2.3.0'
            }
        ];

        const resolvedDependency: MavenDependencyTreeNode = {
            groupId: 'com.example',
            artifactId: 'managed-library',
            version: '2.3.0',
            type: 'jar',
            scope: 'compile',
            children: []
        };

        const dependencyTree: MavenDependencyTreeNode = {
            groupId: 'com.example',
            artifactId: 'demo-app',
            version: '1.0.0',
            children: [resolvedDependency]
        };

        const analyzedDependencies = analyzeMavenDependencies(dependencies, managedDependencies, dependencyTree);

        assert.strictEqual(analyzedDependencies[0].resolvedDependency, resolvedDependency);
        assert.deepStrictEqual(analyzedDependencies[0], {
            declaredDependency: dependencies[0],
            versionSelection: {
                version: '2.3.0',
                source: 'managed'
            },
            resolvedDependency,
            transitiveDependencies: []
        });
    });

    test('preserves declared and resolved versions when they differ', () => {
        const dependencies: MavenDependency[] = [
            {
                groupId: 'com.example',
                artifactId: 'example-library',
                version: '1.1.1'
            }
        ];

        const resolvedDependency: MavenDependencyTreeNode = {
            groupId: 'com.example',
            artifactId: 'example-library',
            version: '2.0.0',
            type: 'jar',
            scope: 'compile'
        };

        const dependencyTree: MavenDependencyTreeNode = {
            groupId: 'com.example',
            artifactId: 'demo-app',
            version: '1.0.0',
            children: [resolvedDependency]
        };

        const analyzedDependencies = analyzeMavenDependencies(dependencies, [], dependencyTree);

        assert.equal(analyzedDependencies[0].declaredDependency.version, '1.1.1');
        assert.equal(analyzedDependencies[0].versionSelection.version, '1.1.1');
        assert.equal(analyzedDependencies[0].versionSelection.source, 'declared');
        assert.equal(analyzedDependencies[0].resolvedDependency?.version, '2.0.0');
    });

    test('leaves resolved dependency undefined when no matching direct dependency exists', () => {
        const dependencies: MavenDependency[] = [
            {
                groupId: 'com.example',
                artifactId: 'example-library'
            }
        ];

        const managedDependencies: MavenManagedDependency[] = [
            {
                groupId: 'com.example',
                artifactId: 'example-library',
                version: '2.3.0'
            }
        ];

        const dependencyTree: MavenDependencyTreeNode = {
            groupId: 'com.example',
            artifactId: 'demo-app',
            version: '1.0.0',
            children: [
                {
                    groupId: 'com.example',
                    artifactId: 'another-library',
                    version: '1.0.0',
                    type: 'jar',
                    scope: 'compile',
                    children: [
                        {
                            groupId: 'com.example',
                            artifactId: 'example-library',
                            version: '2.3.0',
                            type: 'jar',
                            scope: 'compile'
                        }
                    ]
                }
            ]
        };

        const analyzedDependencies = analyzeMavenDependencies(dependencies, managedDependencies, dependencyTree);

        assert.equal(analyzedDependencies[0].versionSelection.version, '2.3.0');
        assert.equal(analyzedDependencies[0].versionSelection.source, 'managed');
        assert.equal(analyzedDependencies[0].resolvedDependency, undefined);
        assert.equal(analyzedDependencies[0].transitiveDependencies, undefined);
    });

        test('enriches multiple direct dependencies with their respective transitive dependency paths', () => {
        const dependencies: MavenDependency[] = [
            {
                groupId: 'com.example',
                artifactId: 'first-library'
            },
            {
                groupId: 'com.example',
                artifactId: 'second-library'
            }
        ];

        const firstDeepestDependency: MavenDependencyTreeNode = {
            groupId: 'com.example',
            artifactId: 'shared-library',
            version: '2.0.0',
            type: 'jar',
            scope: 'compile'
        };

        const firstIntermediateDependency: MavenDependencyTreeNode = {
            groupId: 'com.example',
            artifactId: 'first-intermediate',
            version: '1.0.0',
            type: 'jar',
            scope: 'compile',
            children: [firstDeepestDependency]
        };

        const secondTransitiveDependency: MavenDependencyTreeNode = {
            groupId: 'com.example',
            artifactId: 'shared-library',
            version: '2.0.0',
            type: 'jar',
            scope: 'compile'
        };

        const firstResolvedDependency: MavenDependencyTreeNode = {
            groupId: 'com.example',
            artifactId: 'first-library',
            version: '1.0.0',
            type: 'jar',
            scope: 'compile',
            children: [firstIntermediateDependency]
        };

        const secondResolvedDependency: MavenDependencyTreeNode = {
            groupId: 'com.example',
            artifactId: 'second-library',
            version: '1.0.0',
            type: 'jar',
            scope: 'compile',
            children: [secondTransitiveDependency]
        };

        const dependencyTree: MavenDependencyTreeNode = {
            groupId: 'com.example',
            artifactId: 'demo-app',
            version: '1.0.0',
            children: [
                firstResolvedDependency,
                secondResolvedDependency
            ]
        };

        const analyzedDependencies = analyzeMavenDependencies(dependencies, [], dependencyTree);

        assert.equal(analyzedDependencies.length, 2);

        assert.strictEqual(analyzedDependencies[0].resolvedDependency, firstResolvedDependency);
        assert.strictEqual(analyzedDependencies[1].resolvedDependency, secondResolvedDependency);

        assert.deepStrictEqual(
            analyzedDependencies.map((analysis) =>
                analysis.transitiveDependencies?.map((transitiveAnalysis) =>
                    transitiveAnalysis.dependencyPath.map((dependency) => dependency.artifactId)
                )
            ),
            [
                [
                    ['first-library', 'first-intermediate'],
                    ['first-library', 'first-intermediate', 'shared-library']
                ],
                [
                    ['second-library', 'shared-library']
                ]
            ]
        );
    });
});