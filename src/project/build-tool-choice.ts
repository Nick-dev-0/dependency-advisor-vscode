import * as path from 'node:path';
import type { BuildTool, ProjectContext } from '../models/project-context';

export const BUILD_TOOLS: readonly BuildTool[] = ['maven', 'gradle'];

export const BUILD_TOOL_LABELS: Record<BuildTool, string> = {
    maven: 'Maven',
    gradle: 'Gradle'
};

const GRADLE_FILE_NAMES = new Set(['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', 'libs.versions.toml']);

// The build tool a file belongs to, or nothing when it is not a build file.
export function buildToolOfFile(fileName: string): BuildTool | undefined {
    const name = fileName.toLowerCase();

    if (name === 'pom.xml') {
        return 'maven';
    }

    return GRADLE_FILE_NAMES.has(name) ? 'gradle' : undefined;
}

export function isBuildTool(value: unknown): value is BuildTool {
    return typeof value === 'string' && (BUILD_TOOLS as readonly string[]).includes(value);
}

// A choice is only needed when the workspace has more than one build tool. With one, nothing is filtered.
export function resolveBuildTool(available: readonly BuildTool[], selected: BuildTool | undefined): BuildTool | undefined {
    if (available.length < 2) {
        return undefined;
    }

    return selected !== undefined && available.includes(selected) ? selected : available[0];
}

// Keeps the inspected projects of one build tool. Without a choice, all of them are kept.
export function filterProjectsByBuildTool<T extends [string, ProjectContext]>(projects: readonly T[], buildTool: BuildTool | undefined): T[] {
    return buildTool === undefined ? [...projects] : projects.filter(([, projectContext]) => projectContext.buildTool === buildTool);
}

// The project a file belongs to, which is the one in the deepest folder that holds the file.
// A project is stored under its build file, so its folder is the folder of that file.
export function findProjectOfFile<T extends [string, ProjectContext]>(projects: readonly T[], filePath: string): T | undefined {
    let best: T | undefined;
    let bestDepth = -1;

    for (const project of projects) {
        const folder = path.dirname(project[0]);
        const relative = path.relative(folder, filePath);

        if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
            continue;
        }

        const depth = folder.split(/[\\/]+/).length;

        if (depth > bestDepth) {
            best = project;
            bestDepth = depth;
        }
    }

    return best;
}
