import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { createProjectSummary, formatProjectSummary } from '../../../ai/project-summary';
import type { ProjectContext } from '../../../models/project-context';
import { buildCandidateFacts } from '../../../recommend/candidate-facts';
import { formatCandidate } from '../../../recommend/recommendation-prompts';
import { createMavenProjectContext } from '../maven-project-context-fixture';

const BASE = createMavenProjectContext({ modelVersion: '4.0.0', artifactId: 'util', dependencies: [], managedDependencies: [] });
const CONTEXT: ProjectContext = { ...BASE, buildTool: 'gradle', siblingDependencies: [{ groupId: 'org.junit.jupiter', artifactId: 'junit-jupiter', version: '5.10.0', modules: ['app', 'core'] }] };
const CANDIDATE = { groupId: 'org.junit.jupiter', artifactId: 'junit-jupiter', version: '6.1.3' };

suite('Consistency between modules', () => {
    test('offers a library at the version the other modules use', () => {
        const [facts] = buildCandidateFacts([CANDIDATE], CONTEXT, 0);

        assert.strictEqual(facts.version, '5.10.0');
        assert.strictEqual(facts.newestVersion, '6.1.3');
        assert.ok(formatCandidate(facts).includes('used by other modules of this build (app, core)'));
    });

    test('keeps the version the project manages and ignores other libraries', () => {
        const managed = { ...CONTEXT, managedVersions: new Map([['org.junit.jupiter:junit-jupiter', '5.11.0']]) };

        assert.strictEqual(buildCandidateFacts([CANDIDATE], managed, 0)[0].version, '5.11.0');
        assert.strictEqual(buildCandidateFacts([{ ...CANDIDATE, artifactId: 'other' }], CONTEXT, 0)[0].usedByModules, undefined);
    });

    test('lists the libraries of other modules in the summary', () => {
        const text = formatProjectSummary(createProjectSummary(CONTEXT));

        assert.ok(text.includes('Used by other modules of this build:\n- org.junit.jupiter:junit-jupiter 5.10.0 (app, core)'));
        assert.ok(!formatProjectSummary(createProjectSummary(BASE)).includes('other modules'));
    });
});
