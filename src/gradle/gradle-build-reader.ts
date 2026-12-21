import type { ProjectContext } from '../models/project-context';
import { describeGradleInspection } from './gradle-inspection-text';
import { selectGradleModules } from './gradle-module-selection';
import { createProjectContextFromGradle } from './gradle-project-context';
import { detectGradleBuildStyle, readGradleReport } from './gradle-runner';
import type { CommandRunner } from './gradle-runner';

export interface ReadGradleProject {
    // The build file of the project, which is what the project is stored under.
    buildFile: string;
    context: ProjectContext;
    // What was read, as lines for the Output channel.
    description: string[];
}

export interface ReadGradleBuild {
    projects: ReadGradleProject[];
    // Lines for the Output channel about projects that failed or were left out.
    notes: string[];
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

        projects.push({ buildFile, context, description: describeGradleInspection(module, context) });
    }

    return { projects, notes };
}
