import * as path from 'node:path';
import type { BuildTool, ProjectContext } from '../models/project-context';

export const BUILD_TOOLS: readonly BuildTool[] = ['maven', 'gradle', 'npm'];

export const BUILD_TOOL_LABELS: Record<BuildTool, string> = {
    maven: 'Maven',
    gradle: 'Gradle',
    npm: 'npm'
};

const GRADLE_FILE_NAMES = new Set(['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', 'libs.versions.toml']);
const NPM_FILE_NAMES = new Set(['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock']);
// Installed packages and build output hold package.json files that are not projects of the person.
const NPM_IGNORED_FOLDERS = ['node_modules', '.gradle', '.vscode-test', 'build', 'buildSrc', 'dist', 'out', 'target'];

export const NPM_IGNORED_GLOB = `**/{${NPM_IGNORED_FOLDERS.join(',')}}/**`;

// The build tool a file belongs to, or nothing when it is not a build file.
export function buildToolOfFile(fileName: string): BuildTool | undefined {
    const name = fileName.toLowerCase();

    if (name === 'pom.xml') {
        return 'maven';
    }

    if (NPM_FILE_NAMES.has(name)) {
        return 'npm';
    }

    return GRADLE_FILE_NAMES.has(name) ? 'gradle' : undefined;
}

// Like buildToolOfFile, for a path inside the workspace. npm files in ignored folders do not count.
export function buildToolOfPath(relativePath: string): BuildTool | undefined {
    const folders = relativePath.split(/[\\/]+/);
    const buildTool = buildToolOfFile(folders.pop() ?? '');

    return buildTool === 'npm' && folders.some((folder) => NPM_IGNORED_FOLDERS.includes(folder)) ? undefined : buildTool;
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
