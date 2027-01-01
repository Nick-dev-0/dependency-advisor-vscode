// Finds the folders that a Yarn lockfile leaves out: the workspace folders and the linked ones.
// Only package.json files below the folder of the lockfile are read.
import { readdir, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import type { NpmManifest } from './npm-lockfile';
import type { YarnLockfileData } from './yarn-lockfile';
import { yarnFolder } from './yarn-project-context';

const MAX_PATTERNS = 50;
const MAX_DEPTH = 6;
const MAX_WILDCARDS = 3;
const MAX_LISTED = 2_000;

type ReadManifest = (packageFile: string) => Promise<NpmManifest | undefined>;

function isInside(folder: string): boolean {
    return folder !== '..' && !folder.startsWith('../') && !path.posix.isAbsolute(folder) && !path.isAbsolute(folder);
}

// A folder in the project can be a link to somewhere else, so the real place of the file is what counts.
async function staysInside(root: string, file: string): Promise<boolean> {
    try {
        const relative = path.relative(await realpath(root), await realpath(file));

        return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    } catch {
        return false;
    }
}

function segmentMatcher(segment: string): RegExp {
    return new RegExp(`^${segment.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*+/g, '.*').replace(/\?/g, '.')}$`);
}

// The folders a workspace pattern such as packages/* stands for. Links and node_modules are not walked into.
async function matchingFolders(root: string, pattern: string, budget: { left: number }): Promise<string[]> {
    const children = async (folder: string): Promise<string[]> => {
        if (budget.left <= 0) {
            return [];
        }

        budget.left--;

        try {
            return (await readdir(path.join(root, folder), { withFileTypes: true }))
                .filter((entry) => entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.'))
                .map((entry) => yarnFolder(folder, entry.name));
        } catch {
            return [];
        }
    };

    const below = async (folder: string, depth: number): Promise<string[]> => depth >= MAX_DEPTH
        ? [folder]
        : [folder, ...(await Promise.all((await children(folder)).map((child) => below(child, depth + 1)))).flat()];

    let folders = [''];

    for (const segment of yarnFolder('', pattern).split('/').slice(0, MAX_DEPTH)) {
        const next: string[] = [];

        for (const folder of folders) {
            if (segment === '**') {
                next.push(...await below(folder, 0));
            } else if ((segment.match(/[*?]/g)?.length ?? 0) > MAX_WILDCARDS) {
                // Matching many wildcards can take very long, and no real pattern has them.
                continue;
            } else if (/[*?]/.test(segment)) {
                const matcher = segmentMatcher(segment);

                next.push(...(await children(folder)).filter((child) => matcher.test(path.posix.basename(child))));
            } else {
                next.push(yarnFolder(folder, segment));
            }
        }

        folders = [...new Set(next)];
    }

    return folders.filter((folder) => folder !== '' && isInside(folder));
}

// The package.json files of folders below the root, by folder. One that leads outside it is not read.
export async function readFolderManifests(root: string, folders: Iterable<string>, readManifest: ReadManifest, maxFolders: number): Promise<Map<string, NpmManifest>> {
    const manifests = new Map<string, NpmManifest>();

    for (const folder of [...new Set(folders)].filter(isInside).slice(0, maxFolders)) {
        const file = path.join(root, folder, 'package.json');
        const manifest = await staysInside(root, file) ? await readManifest(file) : undefined;

        if (manifest !== undefined) {
            manifests.set(folder, manifest);
        }
    }

    return manifests;
}

export async function readYarnFolders(
    root: string,
    lockfile: YarnLockfileData,
    readManifest: ReadManifest,
    maxFolders: number
): Promise<{ members: Map<string, NpmManifest>; linked: Map<string, NpmManifest> }> {
    const read = (folders: Iterable<string>) => readFolderManifests(root, folders, readManifest, maxFolders);

    const patterns = (await readManifest(path.join(root, 'package.json')))?.workspacePatterns ?? [];
    const budget = { left: MAX_LISTED };
    const matched: string[] = [];

    for (const pattern of patterns.slice(0, MAX_PATTERNS)) {
        matched.push(...await matchingFolders(root, pattern, budget));
    }

    const links = [...lockfile.folders.values()].flat()
        .filter((found) => found.linked)
        .map((found) => yarnFolder('', found.directory ?? ''))
        .filter((folder) => folder !== '' && isInside(folder));

    return { members: await read(matched), linked: await read(links) };
}
