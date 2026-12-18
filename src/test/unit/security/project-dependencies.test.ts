import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { createMavenProjectContext } from '../../../maven/maven-project-context';
import type { MavenDependencyTreeNode, MavenProject } from '../../../models/maven';
import { collectProjectDependencies } from '../../../security/project-dependencies';

const project = (dependencies: MavenProject['dependencies'] = []): MavenProject => ({
    modelVersion: '4.0.0', groupId: 'org.example', artifactId: 'demo', version: '1.0.0', dependencies, managedDependencies: [], javaCompatibility: { properties: {} }
});
const node = (artifactId: string, version: string | undefined, scope: string | undefined, children: MavenDependencyTreeNode[] = []): MavenDependencyTreeNode =>
    ({ groupId: 'g', artifactId, ...(version === undefined ? {} : { version }), ...(scope === undefined ? {} : { scope }), type: 'jar', children });
const root = (children: MavenDependencyTreeNode[]): MavenDependencyTreeNode => ({ groupId: 'org.example', artifactId: 'demo', version: '1.0.0', type: 'jar', children });

suite('Project dependencies to check', () => {
    test('takes every resolved dependency from the tree and says how each transitive one arrives', () => {
        const tree = root([node('web', '3.0.0', 'compile', [node('json', '2.1.0', 'compile', [node('deep', '1.0', 'compile')])]), node('junit', '5.0', 'test')]);

        const result = collectProjectDependencies(createMavenProjectContext(project(), undefined, tree));

        assert.strictEqual(result.includesTransitive, true);
        assert.deepStrictEqual(result.dependencies.map((entry) => [entry.artifactId, entry.direct, entry.via, entry.scope]), [
            ['web', true, undefined, 'compile'],
            ['junit', true, undefined, 'test'],
            ['json', false, 'g:web', 'compile'],
            ['deep', false, 'g:web', 'compile']
        ]);
    });

    test('lists a dependency once and prefers it as a direct one', () => {
        const tree = root([node('web', '3.0.0', 'compile', [node('lib', '1.0', 'compile')]), node('lib', '1.0', 'test')]);

        const result = collectProjectDependencies(createMavenProjectContext(project(), undefined, tree));
        const lib = result.dependencies.filter((entry) => entry.artifactId === 'lib');

        assert.strictEqual(lib.length, 1);
        assert.strictEqual(lib[0].direct, true);
        assert.strictEqual(lib[0].scope, 'test');
    });

    test('checks two versions of the same artifact separately', () => {
        const tree = root([node('a', '1.0', 'compile', [node('lib', '1.0', 'compile')]), node('b', '1.0', 'compile', [node('lib', '2.0', 'compile')])]);

        assert.strictEqual(collectProjectDependencies(createMavenProjectContext(project(), undefined, tree)).dependencies.filter((entry) => entry.artifactId === 'lib').length, 2);
    });

    test('leaves out entries without a usable version and counts them', () => {
        const tree = root([node('none', undefined, 'compile'), node('odd', '1 2', 'compile'), node('fine', '1.0', 'compile')]);

        const result = collectProjectDependencies(createMavenProjectContext(project(), undefined, tree));

        assert.deepStrictEqual(result.dependencies.map((entry) => entry.artifactId), ['fine']);
        assert.strictEqual(result.skipped, 2);
    });

    test('falls back to the declared dependencies when there is no tree and says so', () => {
        const context = createMavenProjectContext(project([{ groupId: 'g', artifactId: 'declared', version: '1.5', scope: 'runtime' }, { groupId: 'g', artifactId: 'unversioned' }]));

        const result = collectProjectDependencies(context);

        assert.strictEqual(result.includesTransitive, false);
        assert.deepStrictEqual(result.dependencies.map((entry) => [entry.artifactId, entry.version, entry.scope, entry.direct]), [['declared', '1.5', 'runtime', true]]);
        assert.strictEqual(result.skipped, 1);
    });
});
