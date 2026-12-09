import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import type { MavenDependency, MavenManagedDependency, MavenProject } from '../../../models/maven';
import { createMavenProjectContext } from '../../../maven/maven-project-context';

function createProject(dependencies: MavenDependency[] = [], managedDependencies: MavenManagedDependency[] = []): MavenProject {
    return {
        modelVersion: '4.0.0',
        groupId: 'org.example',
        artifactId: 'demo',
        version: '1.0.0',
        dependencies,
        managedDependencies
    };
}

suite('Maven project context', () => {
    test('creates a context using the original POM when no Effective POM is available', () => {
        const originalProject = createProject([{ groupId: 'org.example', artifactId: 'library' }]);

        const context = createMavenProjectContext(originalProject);

        assert.strictEqual(context.originalProject, originalProject);
        assert.strictEqual(context.effectiveProject, undefined);
        assert.strictEqual(context.dependencyTree, undefined);
        assert.strictEqual(context.dependencyAnalysisSource, 'original-pom');
        assert.strictEqual(context.analyzedDependencies[0].versionSelection.source, 'unresolved');
    });

    test('uses managed dependencies from the Effective POM when available', () => {
        const originalProject = createProject([{ groupId: 'org.example', artifactId: 'library' }]);
        const effectiveProject = createProject([], [{ groupId: 'org.example', artifactId: 'library', version: '2.0.0' }]);

        const context = createMavenProjectContext(originalProject, effectiveProject);

        assert.strictEqual(context.dependencyAnalysisSource, 'effective-pom');
        assert.strictEqual(context.analyzedDependencies[0].versionSelection.version, '2.0.0');
        assert.strictEqual(context.analyzedDependencies[0].versionSelection.source, 'managed');
    });

    test('uses the effective dependency version when the original version is a property reference', () => {
        const originalProject = createProject([{ groupId: 'org.example', artifactId: 'library', version: '${library.version}' }]);
        const effectiveProject = createProject([{ groupId: 'org.example', artifactId: 'library', version: '2.0.0' }]);

        const context = createMavenProjectContext(originalProject, effectiveProject);

        assert.strictEqual(context.analyzedDependencies[0].declaredDependency.version, '2.0.0');
        assert.strictEqual(context.analyzedDependencies[0].versionSelection.version, '2.0.0');
        assert.strictEqual(context.analyzedDependencies[0].versionSelection.source, 'declared');
    });

    test('uses Java compatibility settings from the Effective POM when available', () => {
        const originalProject = createProject();
        originalProject.javaCompatibility = {
            properties: {
                release: '17'
            }
        };

        const effectiveProject = createProject();
        effectiveProject.javaCompatibility = {
            compilerPlugin: {
                release: '21'
            }
        };

        const context = createMavenProjectContext(originalProject, effectiveProject);

        assert.deepStrictEqual(context.javaCompatibilityAnalysis, {
            settings: {
                compilerPlugin: {
                    release: '21'
                }
            },
            source: 'effective-pom'
        });
    });

    test('falls back to original POM Java compatibility settings when the Effective POM has none', () => {
        const originalProject = createProject();
        originalProject.javaCompatibility = {
            properties: {
                release: '17'
            }
        };

        const effectiveProject = createProject();

        const context = createMavenProjectContext(originalProject, effectiveProject);

        assert.deepStrictEqual(context.javaCompatibilityAnalysis, {
            settings: {
                properties: {
                    release: '17'
                }
            },
            source: 'original-pom'
        });
    });

    test('reports Java compatibility as unavailable when neither POM contains compiler settings', () => {
        const originalProject = createProject();
        const effectiveProject = createProject();

        const context = createMavenProjectContext(originalProject, effectiveProject);

        assert.deepStrictEqual(context.javaCompatibilityAnalysis, {
            source: 'unavailable'
        });
    });
});