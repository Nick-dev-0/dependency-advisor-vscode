import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import type { MavenDependency, MavenManagedDependency, MavenProject } from '../../../models/maven';
import { createMavenProjectContext, getMavenJavaBytecodeTargetVersion } from '../../../maven/maven-project-context';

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
        assert.deepStrictEqual(context.javaCompatibilityAnalysis, { source: 'unavailable', status: 'unavailable' });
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
        originalProject.javaCompatibility = { properties: { release: '17' } };

        const effectiveProject = createProject();
        effectiveProject.javaCompatibility = { compilerPlugin: { release: '21' } };

        const context = createMavenProjectContext(originalProject, effectiveProject);

        assert.deepStrictEqual(context.javaCompatibilityAnalysis, { settings: { compilerPlugin: { release: '21' } }, source: 'effective-pom', status: 'release-configured', configuredRelease: '21' });
    });

    test('falls back to original POM Java compatibility settings when the Effective POM has none', () => {
        const originalProject = createProject();
        originalProject.javaCompatibility = { properties: { release: '17' } };

        const effectiveProject = createProject();

        const context = createMavenProjectContext(originalProject, effectiveProject);

        assert.deepStrictEqual(context.javaCompatibilityAnalysis, { settings: { properties: { release: '17' } }, source: 'original-pom', status: 'release-configured', configuredRelease: '17' });
    });

    test('reports Java compatibility as unavailable when neither POM contains compiler settings', () => {
        const originalProject = createProject();
        const effectiveProject = createProject();

        const context = createMavenProjectContext(originalProject, effectiveProject);

        assert.deepStrictEqual(context.javaCompatibilityAnalysis, { source: 'unavailable', status: 'unavailable' });
    });

    test('recognizes matching source and target settings', () => {
        const originalProject = createProject();
        originalProject.javaCompatibility = { compilerPlugin: { source: '17', target: '17' } };

        const context = createMavenProjectContext(originalProject);

        assert.deepStrictEqual(context.javaCompatibilityAnalysis, { settings: { compilerPlugin: { source: '17', target: '17' } }, source: 'original-pom', status: 'source-and-target-configured', configuredSource: '17', configuredTarget: '17' });
    });

    test('reports partial configuration when only the source setting is present', () => {
        const originalProject = createProject();
        originalProject.javaCompatibility = { properties: { source: '17' } };

        const context = createMavenProjectContext(originalProject);

        assert.deepStrictEqual(context.javaCompatibilityAnalysis, { settings: { properties: { source: '17' } }, source: 'original-pom', status: 'partial-configuration', configuredSource: '17' });
    });

    test('detects conflicting source and target versions', () => {
        const originalProject = createProject();
        originalProject.javaCompatibility = { compilerPlugin: { source: '17', target: '11' } };

        const context = createMavenProjectContext(originalProject);

        assert.deepStrictEqual(context.javaCompatibilityAnalysis, { settings: { compilerPlugin: { source: '17', target: '11' } }, source: 'original-pom', status: 'conflicting-configuration', configuredSource: '17', configuredTarget: '11' });
    });

    test('detects conflicting release values from different configuration locations', () => {
        const originalProject = createProject();
        originalProject.javaCompatibility = { properties: { release: '17' }, compilerPlugin: { release: '21' } };

        const context = createMavenProjectContext(originalProject);

        assert.deepStrictEqual(context.javaCompatibilityAnalysis, { settings: { properties: { release: '17' }, compilerPlugin: { release: '21' } }, source: 'original-pom', status: 'conflicting-configuration' });
    });

    test('detects release settings combined with source or target settings', () => {
        const originalProject = createProject();
        originalProject.javaCompatibility = { compilerPlugin: { release: '17', source: '17', target: '17' } };

        const context = createMavenProjectContext(originalProject);

        assert.deepStrictEqual(context.javaCompatibilityAnalysis, { settings: { compilerPlugin: { release: '17', source: '17', target: '17' } }, source: 'original-pom', status: 'conflicting-configuration', configuredRelease: '17', configuredSource: '17', configuredTarget: '17' });
    });

    test('reports unresolved Java property references', () => {
        const originalProject = createProject();
        originalProject.javaCompatibility = { properties: { release: '${java.version}' } };

        const context = createMavenProjectContext(originalProject);

        assert.deepStrictEqual(context.javaCompatibilityAnalysis, { settings: { properties: { release: '${java.version}' } }, source: 'original-pom', status: 'unresolved-configuration', configuredRelease: '${java.version}' });
    });

    test('identifies Java settings found only in plugin management', () => {
        const originalProject = createProject();
        originalProject.javaCompatibility = { compilerPluginManagement: { release: '17' } };

        const context = createMavenProjectContext(originalProject);

        assert.deepStrictEqual(context.javaCompatibilityAnalysis, { settings: { compilerPluginManagement: { release: '17' } }, source: 'original-pom', status: 'plugin-management-only', configuredRelease: '17' });
    });

    test('uses the configured Java release as the bytecode target', () => {
        const targetVersion = getMavenJavaBytecodeTargetVersion({
            source: 'effective-pom',
            status: 'release-configured',
            configuredRelease: '25'
        });

        assert.strictEqual(targetVersion, 25);
    });

    test('uses the configured target when only the target is available', () => {
        const targetVersion = getMavenJavaBytecodeTargetVersion({
            source: 'original-pom',
            status: 'partial-configuration',
            configuredTarget: '17'
        });

        assert.strictEqual(targetVersion, 17);
    });

    test('does not use inactive or ambiguous Java compiler configuration as a target', () => {
        const statuses = [
            'plugin-management-only',
            'conflicting-configuration',
            'unresolved-configuration',
            'unavailable'
        ] as const;

        for (const status of statuses) {
            const targetVersion = getMavenJavaBytecodeTargetVersion({
                source: 'original-pom',
                status,
                configuredRelease: '${java.version}',
                configuredTarget: '21'
            });

            assert.strictEqual(targetVersion, undefined);
        }
    });
});