import * as path from 'node:path';

export interface GradleBuildLocation {
    // The folder Gradle is run in.
    directory: string;
    // The file that shows the build, a settings file or for a standalone project the build file.
    file: string;
}

function normalize(directory: string): string {
    const resolved = path.resolve(directory);

    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInside(directory: string, parent: string): boolean {
    const relative = path.relative(parent, directory);

    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

// A settings file marks the root of a build. A build file alone is a build of its own, unless it sits
// in a folder below a settings file, where it belongs to that build as a subproject.
export function selectGradleBuilds(settingsFiles: readonly string[], buildFiles: readonly string[]): GradleBuildLocation[] {
    const builds = new Map<string, GradleBuildLocation>();

    for (const file of [...settingsFiles].sort()) {
        const key = normalize(path.dirname(file));

        if (!builds.has(key)) {
            builds.set(key, { directory: path.dirname(file), file });
        }
    }

    const settingsRoots = [...builds.keys()];

    for (const file of [...buildFiles].sort()) {
        const key = normalize(path.dirname(file));

        if (!builds.has(key) && !settingsRoots.some((root) => isInside(key, root))) {
            builds.set(key, { directory: path.dirname(file), file });
        }
    }

    return [...builds.values()];
}
