import type { ProjectContext, SiblingDependency } from '../models/project-context';
import { compareVersions } from '../recommend/version-utils';
import { describeGradleInspection } from './gradle-inspection-text';
import { selectGradleModules } from './gradle-module-selection';
import { createProjectContextFromGradle } from './gradle-project-context';
import { detectGradleBuildStyle, readGradleReport } from './gradle-runner';
import type { CommandRunner } from './gradle-runner';
import type { GradleArtifact } from './gradle-report';

export interface ReadGradleProject {
    // The build file of the project, which is what the project is stored under.
    buildFile: string;
    context: ProjectContext;
    artifacts: GradleArtifact[];
    // What was read, as lines for the Output channel.
    description: string[];
}

export interface ReadGradleBuild {
    projects: ReadGradleProject[];
    // Lines for the Output channel about projects that failed or were left out.
    notes: string[];
}

// Gives every project the libraries the other projects of the build declare and it does not.
// When the others use different versions of a library, the newest of them is taken.
function addSiblingDependencies(projects: ReadGradleProject[]): void {
    for (const project of projects) {
        const own = new Set(project.context.declaredDependencies.map((dependency) => `${dependency.groupId}:${dependency.artifactId}`));
        const siblings = new Map<string, SiblingDependency>();

        for (const other of projects) {
            if (other === project) {
                continue;
            }

            for (const { groupId, artifactId, version } of other.context.declaredDependencies) {
                const key = `${groupId}:${artifactId}`;

                if (version === undefined || own.has(key)) {
                    continue;
                }

                const existing = siblings.get(key);
                const modules = [...new Set([...(existing?.modules ?? []), other.context.project.name])];
                const newest = existing === undefined || compareVersions(version, existing.version) > 0 ? version : existing.version;

                siblings.set(key, { groupId, artifactId, version: newest, modules });
            }
        }

        if (siblings.size > 0) {
            project.context.siblingDependencies = [...siblings.values()];
        }
    }
}

// Reads a whole Gradle build with one Gradle run and turns each project with the Java plugin into a project context.
export async function readGradleBuild(wrapper: string, buildDirectory: string, run?: CommandRunner): Promise<ReadGradleBuild> {
    const report = await readGradleReport(wrapper, buildDirectory, run);
    const selection = await selectGradleModules(report, buildDirectory);
    const notes = [
        ...report.failed.map((failure) => `Gradle project ${failure.path} could not be read. ${failure.message}`),
        ...selection.skipped
    ];

    if (selection.selected.length === 0) {
        notes.push('No Gradle project with the Java plugin was found in this build.');
    }

    const projects: ReadGradleProject[] = [];

    for (const { module, buildFile, directory } of selection.selected) {
        const context = createProjectContextFromGradle(module, await detectGradleBuildStyle(directory, buildDirectory));

        projects.push({ buildFile, context, artifacts: module.artifacts, description: describeGradleInspection(module, context) });
    }

    addSiblingDependencies(projects);

    if (report.catalog.length > 0) {
        const libraries = new Map(report.catalog.map((library) => [`${library.group}:${library.name}`, {
            accessor: library.alias.replace(/[-_]/g, '.'),
            ...(library.version === undefined ? {} : { version: library.version })
        }]));

        for (const project of projects) {
            project.context.catalogLibraries = libraries;
        }
    }

    return { projects, notes };
}
