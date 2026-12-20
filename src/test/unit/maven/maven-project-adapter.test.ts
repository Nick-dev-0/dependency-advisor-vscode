import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import type { MavenManagedDependency, MavenProject } from '../../../models/maven';
import { createMavenProjectContext } from '../maven-project-context-fixture';

function createProject(managedDependencies: MavenManagedDependency[] = []): MavenProject {
    return {
        modelVersion: '4.0.0',
        groupId: 'org.example',
        artifactId: 'demo',
        version: '1.0.0',
        dependencies: [],
        managedDependencies
    };
}

suite('Maven project adapter', () => {
    test('marks the project as Maven with the POM style snippet', () => {
        const context = createMavenProjectContext(createProject());

        assert.strictEqual(context.buildTool, 'maven');
        assert.deepStrictEqual(context.snippetStyle, { buildTool: 'maven' });
    });

    test('keeps only managed versions that are fully resolved jars', () => {
        const context = createMavenProjectContext(createProject([
            { groupId: 'g', artifactId: 'plain', version: '1.0' },
            { groupId: 'g', artifactId: 'unresolved', version: '${lib.version}' },
            { groupId: 'g', artifactId: 'bom', version: '2.0', type: 'pom', scope: 'import' },
            { groupId: 'g', artifactId: 'classified', version: '3.0', classifier: 'tests' }
        ]));

        assert.deepStrictEqual([...context.managedVersions.entries()], [['g:plain', '1.0']]);
        assert.strictEqual(context.managedDependencyCount, 4);
    });

    test('uses the first matching managed entry even when it has no usable version', () => {
        const context = createMavenProjectContext(createProject([
            { groupId: 'g', artifactId: 'lib', version: '${missing}' },
            { groupId: 'g', artifactId: 'lib', version: '1.0' }
        ]));

        assert.strictEqual(context.managedVersions.has('g:lib'), false);
    });

    test('lists imported BOMs as platforms', () => {
        const context = createMavenProjectContext(createProject([
            { groupId: 'org.bom', artifactId: 'platform-bom', version: '5.0.0', type: 'pom', scope: 'import' }
        ]));

        assert.deepStrictEqual(context.importedPlatforms, [{ groupId: 'org.bom', artifactId: 'platform-bom', version: '5.0.0' }]);
    });

    test('says what was missing when the effective POM and the tree are not available', () => {
        const context = createMavenProjectContext(createProject());

        assert.strictEqual(context.warnings.length, 2);
        assert.ok(context.warnings[0].includes('effective POM'));
        assert.ok(context.warnings[1].includes('dependency tree'));
    });

    test('has no warnings when both are available', () => {
        const project = createProject();
        const context = createMavenProjectContext(project, project, { groupId: 'org.example', artifactId: 'demo', version: '1.0.0', children: [] });

        assert.deepStrictEqual(context.warnings, []);
    });

    test('does not report a version that still has a property reference', () => {
        const project = createProject();

        project.dependencies = [{ groupId: 'g', artifactId: 'lib', version: '${lib.version}' }];

        const context = createMavenProjectContext(project);

        assert.strictEqual(context.knownDirectDependencies.find((dependency) => dependency.artifactId === 'lib')?.version, undefined);
        assert.strictEqual(context.declaredDependencies.find((dependency) => dependency.artifactId === 'lib')?.version, undefined);
    });

    test('prefers a resolved version over an unresolved one from another source', () => {
        const original = createProject();
        const effective = createProject();

        original.dependencies = [{ groupId: 'g', artifactId: 'lib', version: '${lib.version}' }];
        effective.dependencies = [{ groupId: 'g', artifactId: 'lib', version: '2.3.0' }];

        const direct = createMavenProjectContext(original, effective).knownDirectDependencies.find((dependency) => dependency.artifactId === 'lib');

        assert.strictEqual(direct?.version, '2.3.0');
    });
});
