import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { XMLParser } from 'fast-xml-parser';

// A module of a multi module build, seen from the top parent POM that lists it.
export interface MavenReactorModule {
    rootDirectory: string;
    // The module folder relative to rootDirectory, with forward slashes, as Maven's -pl option takes it.
    modulePath: string;
}

const xmlParser = new XMLParser({ processEntities: false, parseTagValue: false });

// The project element of a POM, or nothing when the file is missing or cannot be read.
async function readPom(directory: string) {
    try {
        return xmlParser.parse(await readFile(path.join(directory, 'pom.xml'), 'utf8'))?.project;
    } catch {
        return undefined;
    }
}

async function readModuleDirectories(directory: string): Promise<string[]> {
    const modules: unknown = (await readPom(directory))?.modules?.module;

    if (modules === undefined) {
        return [];
    }

    return (Array.isArray(modules) ? modules : [modules])
        .filter((module): module is string => typeof module === 'string' && module.trim().length > 0)
        .map((module) => {
            const resolved = path.resolve(directory, module.trim());

            return resolved.endsWith('.xml') ? path.dirname(resolved) : resolved;
        });
}

// Looks upwards, never above the workspace folder, for the parent POMs that list this folder as a module.
export async function findMavenReactorModule(moduleDirectory: string, workspaceDirectory: string): Promise<MavenReactorModule | undefined> {
    const top = path.resolve(workspaceDirectory);
    const start = path.resolve(moduleDirectory);
    let listed = start;
    let current = start;

    while (current !== top && path.dirname(current) !== current) {
        current = path.dirname(current);

        if ((await readModuleDirectories(current)).includes(listed)) {
            listed = current;
        }
    }

    return listed === start ? undefined : { rootDirectory: listed, modulePath: path.relative(listed, start).split(path.sep).join('/') };
}

// The groupId:artifactId of every POM of the build that starts in this folder.
export async function listMavenReactorArtifacts(rootDirectory: string): Promise<string[]> {
    const artifacts: string[] = [];
    const pending = [path.resolve(rootDirectory)];
    const seen = new Set<string>();

    for (let directory = pending.pop(); directory !== undefined; directory = pending.pop()) {
        if (seen.has(directory)) {
            continue;
        }

        seen.add(directory);
        const pom = await readPom(directory);
        const groupId: unknown = pom?.groupId ?? pom?.parent?.groupId;

        if (typeof groupId === 'string' && typeof pom?.artifactId === 'string') {
            artifacts.push(`${groupId}:${pom.artifactId}`);
        }

        pending.push(...await readModuleDirectories(directory));
    }

    return artifacts;
}
