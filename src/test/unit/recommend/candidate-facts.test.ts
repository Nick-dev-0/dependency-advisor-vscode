import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { createMavenProjectContext } from '../maven-project-context-fixture';
import type { MavenDependency, MavenDependencyTreeNode, MavenManagedDependency, MavenProject } from '../../../models/maven';
import { buildCandidateFacts } from '../../../recommend/candidate-facts';
import type { RetrievedCandidate } from '../../../recommend/candidate-retrieval';

const NOW = Date.UTC(2025, 0, 15);

function createProject(dependencies: MavenDependency[] = [], managedDependencies: MavenManagedDependency[] = []): MavenProject {
    return { modelVersion: '4.0.0', groupId: 'org.example', artifactId: 'demo', version: '1.0.0', dependencies, managedDependencies };
}

function node(groupId: string, artifactId: string, version: string, children: MavenDependencyTreeNode[] = []): MavenDependencyTreeNode {
    return { groupId, artifactId, version, type: 'jar', scope: 'compile', ...(children.length === 0 ? {} : { children }) };
}

function candidate(artifactId: string, version = '1.0.0', extra: Partial<RetrievedCandidate> = {}): RetrievedCandidate {
    return { groupId: 'org.lib', artifactId, version, ...extra };
}

suite('Candidate facts', () => {
    test('numbers the candidates in order', () => {
        const facts = buildCandidateFacts([candidate('a'), candidate('b'), candidate('c')], createMavenProjectContext(createProject()), NOW);

        assert.deepStrictEqual(facts.map((entry) => entry.id), ['c1', 'c2', 'c3']);
    });

    test('reports a candidate that is not in the project when the tree is available', () => {
        const context = createMavenProjectContext(createProject(), undefined, node('org.example', 'demo', '1.0.0'));

        const [facts] = buildCandidateFacts([candidate('a')], context, NOW);

        assert.strictEqual(facts.presence, 'not-found');
        assert.strictEqual(facts.versionManaged, false);
        assert.strictEqual(facts.version, '1.0.0');
    });

    test('reports unknown presence when there is no dependency tree', () => {
        const [facts] = buildCandidateFacts([candidate('a')], createMavenProjectContext(createProject()), NOW);

        assert.strictEqual(facts.presence, 'unknown');
    });

    test('reports a direct dependency with its version', () => {
        const project = createProject([{ groupId: 'org.lib', artifactId: 'a', version: '0.9.0' }]);

        const [facts] = buildCandidateFacts([candidate('a', '1.0.0')], createMavenProjectContext(project), NOW);

        assert.strictEqual(facts.presence, 'direct');
        assert.strictEqual(facts.presentVersion, '0.9.0');
        assert.strictEqual(facts.version, '1.0.0');
    });

    test('reports a transitive dependency and the dependency that brings it in', () => {
        const project = createProject([{ groupId: 'org.web', artifactId: 'starter', version: '1.0.0' }]);
        const tree = node('org.example', 'demo', '1.0.0', [node('org.web', 'starter', '1.0.0', [node('org.lib', 'a', '2.0.0')])]);

        const [facts] = buildCandidateFacts([candidate('a')], createMavenProjectContext(project, undefined, tree), NOW);

        assert.strictEqual(facts.presence, 'transitive');
        assert.strictEqual(facts.transitiveVia, 'org.web:starter');
    });

    test('uses the version that the project manages instead of the latest one', () => {
        const effective = createProject([], [{ groupId: 'org.lib', artifactId: 'a', version: '2.15.0' }]);

        const [facts] = buildCandidateFacts([candidate('a', '2.18.0')], createMavenProjectContext(createProject(), effective), NOW);

        assert.strictEqual(facts.versionManaged, true);
        assert.strictEqual(facts.version, '2.15.0');
    });

    test('names the newest release when the project manages a different version', () => {
        const project = createProject([], [{ groupId: 'org.lib', artifactId: 'a', version: '3.1.0' }]);

        const [facts] = buildCandidateFacts([candidate('a', '3.2.0')], createMavenProjectContext(project), NOW);

        assert.strictEqual(facts.newestVersion, '3.2.0');
    });

    test('does not repeat the version when the managed version is the newest', () => {
        const project = createProject([], [{ groupId: 'org.lib', artifactId: 'a', version: '3.2.0' }]);

        const [managed] = buildCandidateFacts([candidate('a', '3.2.0')], createMavenProjectContext(project), NOW);
        const [unmanaged] = buildCandidateFacts([candidate('a', '3.2.0')], createMavenProjectContext(createProject()), NOW);

        assert.ok(!('newestVersion' in managed));
        assert.ok(!('newestVersion' in unmanaged));
    });

    test('says where an older version that the build already uses comes from', () => {
        const context = createMavenProjectContext(createProject());
        const catalogLibraries = new Map([['org.lib:a', { accessor: 'a', version: '3.0.0' }]]);
        const siblingDependencies = [{ groupId: 'org.lib', artifactId: 'a', version: '3.1.0', modules: ['core'] }];

        const [fromCatalog] = buildCandidateFacts([candidate('a', '3.2.0')], { ...context, catalogLibraries }, NOW);
        const [fromModules] = buildCandidateFacts([candidate('a', '3.2.0')], { ...context, catalogLibraries, siblingDependencies }, NOW);

        assert.strictEqual(fromCatalog.versionOrigin, 'catalog');
        assert.strictEqual(fromModules.versionOrigin, 'other-modules');
    });

    test('falls back to the original POM for managed versions when there is no effective POM', () => {
        const project = createProject([], [{ groupId: 'org.lib', artifactId: 'a', version: '3.1.0' }]);

        const [facts] = buildCandidateFacts([candidate('a', '3.2.0')], createMavenProjectContext(project), NOW);

        assert.strictEqual(facts.versionManaged, true);
        assert.strictEqual(facts.version, '3.1.0');
    });

    test('ignores managed entries that are unresolved, have no version or are other kinds of artifact', () => {
        const effective = createProject([], [
            { groupId: 'org.lib', artifactId: 'a', version: '${a.version}' },
            { groupId: 'org.lib', artifactId: 'b' },
            { groupId: 'org.lib', artifactId: 'c', version: '1.0.0', classifier: 'tests' },
            { groupId: 'org.lib', artifactId: 'd', version: '1.0.0', type: 'pom' }
        ]);

        const facts = buildCandidateFacts(
            [candidate('a', '9.0.0'), candidate('b', '9.0.0'), candidate('c', '9.0.0'), candidate('d', '9.0.0')],
            createMavenProjectContext(createProject(), effective),
            NOW
        );

        assert.deepStrictEqual(facts.map((entry) => [entry.versionManaged, entry.version]), [
            [false, '9.0.0'], [false, '9.0.0'], [false, '9.0.0'], [false, '9.0.0']
        ]);
    });

    test('works out when the artifact was last released', () => {
        const [facts] = buildCandidateFacts(
            [candidate('a', '1.0.0', { timestamp: Date.UTC(2024, 0, 15), versionCount: 31 })],
            createMavenProjectContext(createProject()),
            NOW
        );

        assert.strictEqual(facts.lastReleased, '2024-01-15');
        assert.strictEqual(facts.monthsSinceRelease, 12);
        assert.strictEqual(facts.versionCount, 31);
    });

    test('counts months by their average length', () => {
        const day = 24 * 60 * 60 * 1000;
        const [facts] = buildCandidateFacts([candidate('a', '1.0.0', { timestamp: NOW - 360 * day })], createMavenProjectContext(createProject()), NOW);

        assert.strictEqual(facts.monthsSinceRelease, 11);
    });

    test('never reports a negative age', () => {
        const [facts] = buildCandidateFacts([candidate('a', '1.0.0', { timestamp: NOW + 100000 })], createMavenProjectContext(createProject()), NOW);

        assert.strictEqual(facts.monthsSinceRelease, 0);
    });

    test('leaves out release facts that Maven Central did not provide', () => {
        const [facts] = buildCandidateFacts([candidate('a')], createMavenProjectContext(createProject()), NOW);

        assert.ok(!('lastReleased' in facts));
        assert.ok(!('monthsSinceRelease' in facts));
        assert.ok(!('versionCount' in facts));
    });
});
