import * as assert from 'node:assert/strict';
import type { ProjectContext } from '../../../models/project-context';
import { listProjects, reportForProject, uniqueCoordinates } from '../../../security/check-all-projects';
import type { VulnerabilityReport } from '../../../security/vulnerability-check';
import { createWorkspaceView, formatVulnerabilityLines } from '../../../security/vulnerability-display';

function context(name: string, ...artifacts: string[]): ProjectContext {
    return {
        buildTool: 'npm',
        project: { name },
        importedPlatforms: [],
        declaredDependencies: [],
        knownDirectDependencies: [],
        dependencyTree: { groupId: '', artifactId: '', children: artifacts.map((artifactId) => ({ groupId: '', artifactId, version: '1.0.0' })) },
        managedVersions: new Map(),
        managedDependencyCount: 0,
        javaConfiguration: 'unavailable',
        warnings: [],
        snippetStyle: { buildTool: 'npm' }
    };
}

function report(vulnerable: Record<string, string[]>, ...names: string[]): VulnerabilityReport {
    return {
        checks: names.map((artifactId) => ({
            status: 'checked' as const,
            coordinate: { groupId: '', artifactId, version: '1.0.0' },
            vulnerabilities: (vulnerable[artifactId] ?? []).map((id) => ({ id, fixedIn: [] })),
            truncated: false,
            detailsMissing: 0,
            fromCache: false
        }))
    };
}

suite('Check all projects', () => {
    const projects = listProjects(new Map([
        ['/w/a/package.json', context('web', 'lodash', 'left-pad')],
        ['/w/b/package.json', context('web', 'lodash')],
        ['/w/c/package.json', context('tools', 'ms')]
    ]), (buildFile) => buildFile.split('/')[2]);
    const found = report({ lodash: ['GHSA-1', 'GHSA-2'] }, 'lodash', 'left-pad', 'ms');

    test('asks about each library once and names the folder of projects that share a name', () => {
        assert.deepEqual(uniqueCoordinates(projects).map((coordinate) => coordinate.artifactId), ['lodash', 'left-pad', 'ms']);
        assert.deepEqual(projects.map((project) => project.name), ['web in a', 'web in b', 'tools']);
    });

    test('groups the findings by project and counts shared libraries and ignored findings once', () => {
        const own = [{ groupId: '', artifactId: 'lodash', id: 'GHSA-2' }];
        const view = createWorkspaceView(projects.map(({ name, project }) => ({ name, project, ...reportForProject(found, project, [], own) })));

        assert.equal(view.headline, 'Checked 3 projects with 3 different dependencies. 1 has known vulnerabilities.');
        assert.deepEqual(view.entries.map((entry) => [entry.group, entry.title, entry.items.length]), [['web in a', 'lodash 1.0.0', 1], ['web in b', 'lodash 1.0.0', 1]]);
        assert.ok(view.notes.includes('No known vulnerabilities were found in tools.'));
        assert.ok(view.notes.some((note) => note.startsWith('1 finding you ignored is not shown.')));
        assert.ok(formatVulnerabilityLines('All projects', view).includes('Project web in b'));
    });

    test('keeps what only one project ignores in the other one', () => {
        const shared = [{ groupId: '', artifactId: 'lodash', id: 'GHSA-1' }];
        const first = reportForProject(found, projects[0].project, shared, []);
        const second = reportForProject(found, projects[1].project, [], []);

        assert.equal(first.shared.length, 1);
        assert.equal(second.shared.length, 0);
        assert.equal(second.report.checks[0].status === 'checked' && second.report.checks[0].vulnerabilities.length, 2);
    });
});
