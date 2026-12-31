import type { ProjectContext } from '../models/project-context';
import { withoutIgnored } from './ignored-findings';
import type { IgnoredFinding } from './ignored-findings';
import { collectProjectDependencies } from './project-dependencies';
import type { ProjectDependencies } from './project-dependencies';
import { coordinateKey } from './vulnerability-check';
import type { VulnerabilityReport } from './vulnerability-check';
import type { OsvCoordinate } from './osv-client';
import type { CheckedProject } from './vulnerability-display';

export interface ProjectToCheck {
    // How the project is named in the results.
    name: string;
    buildFile: string;
    context: ProjectContext;
    project: ProjectDependencies;
}

// Names the folder as well when two projects share a name.
export function listProjects(contexts: ReadonlyMap<string, ProjectContext>, folderOf: (buildFile: string) => string): ProjectToCheck[] {
    const names = [...contexts.values()].map((context) => context.project.name);

    return [...contexts].map(([buildFile, context]) => {
        const { name } = context.project;
        const shared = names.filter((other) => other === name).length > 1;

        return { name: shared ? `${name} in ${folderOf(buildFile)}` : name, buildFile, context, project: collectProjectDependencies(context) };
    });
}

// Every library version of all the projects, each one once.
export function uniqueCoordinates(projects: readonly ProjectToCheck[]): OsvCoordinate[] {
    return [...new Map(projects.flatMap(({ project }) => project.dependencies).map((ref) => [coordinateKey(ref), ref])).values()];
}

// The part of the report that belongs to one project, with what is ignored there taken out.
export function reportForProject(
    report: VulnerabilityReport,
    project: ProjectDependencies,
    shared: readonly IgnoredFinding[],
    own: readonly IgnoredFinding[]
): Pick<CheckedProject, 'report' | 'ignored' | 'shared'> {
    const wanted = new Set(project.dependencies.map(coordinateKey));
    const found = { checks: report.checks.filter((check) => wanted.has(coordinateKey(check.coordinate))) };
    // The shared file goes first, so that a finding ignored in both places is counted for the file.
    const afterShared = withoutIgnored(found, shared);
    const afterOwn = withoutIgnored(afterShared.report, own);
    // Named so that the same finding in two projects is counted once.
    const removed = (before: VulnerabilityReport, after: VulnerabilityReport): string[] => before.checks.flatMap((check, index) => {
        const left = after.checks[index];

        if (check.status !== 'checked' || left.status !== 'checked') {
            return [];
        }

        const kept = new Set(left.vulnerabilities.map((info) => info.id));

        return check.vulnerabilities.filter((info) => !kept.has(info.id)).map((info) => `${coordinateKey(check.coordinate)} ${info.id}`);
    });

    return { report: afterOwn.report, shared: removed(found, afterShared.report), ignored: removed(afterShared.report, afterOwn.report) };
}
