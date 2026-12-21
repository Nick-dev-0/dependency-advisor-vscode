import { realpath } from 'node:fs/promises';
import * as path from 'node:path';
import type { GradleBuildReport, GradleReport } from './gradle-report';

export interface SelectedGradleModule {
    module: GradleReport;
    // The build file of the module, which is what the project is stored under. It lies in the folder VS Code found.
    buildFile: string;
    directory: string;
}

export interface GradleModuleSelection {
    selected: SelectedGradleModule[];
    // One line for each project that was left out and why, for the Output channel.
    skipped: string[];
}

async function resolved(file: string): Promise<string> {
    try {
        return await realpath(file);
    } catch {
        return file;
    }
}

function relativeInside(folder: string, file: string): string | undefined {
    const relative = path.relative(folder, file);

    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : undefined;
}

/**
 * Chooses the projects of a build that can be inspected. The report comes from Gradle, so a path in it
 * is only used when it lies inside the folder of the build. Gradle reports real paths, so both sides are
 * compared as real paths and the project is stored under the folder VS Code found.
 * Projects without the Java plugin, such as an aggregating root, are left out as long as another project has it.
 */
export async function selectGradleModules(report: GradleBuildReport, buildDirectory: string): Promise<GradleModuleSelection> {
    const skipped: string[] = [];
    const usable: SelectedGradleModule[] = [];
    const realBuildDirectory = await resolved(buildDirectory);

    for (const module of report.modules) {
        if (module.buildFile === undefined) {
            // A root that only groups the modules usually has no build file, so it is not worth a line.
            if (module.path !== ':') {
                skipped.push(`Project ${module.path} was skipped because it has no build file.`);
            }

            continue;
        }

        const relativeFile = relativeInside(realBuildDirectory, await resolved(module.buildFile));
        const relativeDirectory = path.relative(realBuildDirectory, await resolved(module.directory));

        if (relativeFile === undefined || relativeDirectory.startsWith('..') || path.isAbsolute(relativeDirectory)) {
            skipped.push(`Project ${module.path} was skipped because it is outside the build folder.`);
            continue;
        }

        usable.push({ module, buildFile: path.join(buildDirectory, relativeFile), directory: path.join(buildDirectory, relativeDirectory) });
    }

    const withJava = usable.filter((entry) => entry.module.javaProject);

    if (withJava.length === 0) {
        // Nothing uses the Java plugin. The root project is still shown so the person is told why nothing was read.
        const root = usable.find((entry) => entry.module.path === ':');

        return { selected: root === undefined ? [] : [root], skipped };
    }

    for (const entry of usable.filter((candidate) => !candidate.module.javaProject)) {
        skipped.push(`Project ${entry.module.path} was skipped because it does not use the Java plugin.`);
    }

    return { selected: withJava, skipped };
}
