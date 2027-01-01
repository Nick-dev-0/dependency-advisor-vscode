import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import * as path from 'node:path';
import type { NpmLicenses } from '../models/project-context';
import { MAX_MANIFEST_BYTES, readNpmLicenses } from '../npm/npm-lockfile';
import type { ProjectDependencyRef } from '../security/project-dependencies';
import { levelOfLicenses } from './license-check';
import type { CheckedLicense, ProjectLicense } from './license-check';
import { readArchivedManifests } from '../npm/yarn-cache';

const MAX_PACKAGES_READ = 100_000;

// The folder comes from the lockfile, so it must stay inside the folder of the lockfile.
function installedManifest(root: string, folder: string): string | undefined {
    const parts = folder.split('/');

    return parts.every((part) => part !== '' && part !== '..' && part !== '.' && !/[\\:]/.test(part))
        ? path.join(root, ...parts, 'package.json')
        : undefined;
}

async function readManifestFields(file: string): Promise<Record<string, unknown> | undefined> {
    try {
        const details = await stat(file);

        if (!details.isFile() || details.size > MAX_MANIFEST_BYTES) {
            return undefined;
        }

        const source: unknown = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));

        return typeof source === 'object' && source !== null ? source as Record<string, unknown> : undefined;
    } catch {
        // It is not installed, or cannot be read.
        return undefined;
    }
}

async function readInstalledLicenses(root: string, folder: string): Promise<string[]> {
    const file = installedManifest(root, folder);
    const source = file === undefined ? undefined : await readManifestFields(file);

    return source === undefined ? [] : readNpmLicenses(source);
}

interface Installed {
    // By name@version.
    licenses: Map<string, string[]>;
    packages: Set<string>;
}

// The folders of the packages in a node_modules folder. Scoped packages are one level further in.
async function packageFolders(modules: string): Promise<string[]> {
    const list = async (directory: string): Promise<string[]> => {
        try {
            return (await readdir(directory, { withFileTypes: true }))
                .filter((entry) => !entry.name.startsWith('.') && (entry.isDirectory() || entry.isSymbolicLink()))
                .map((entry) => path.join(directory, entry.name));
        } catch {
            return [];
        }
    };
    const found = await list(modules);

    return (await Promise.all(found.map((folder) => path.basename(folder).startsWith('@') ? list(folder) : [folder]))).flat();
}

// The node_modules folder a package sits in, where pnpm puts what that package depends on.
function modulesHolding(folder: string): string | undefined {
    const parent = path.dirname(folder);
    const holder = path.basename(parent).startsWith('@') ? path.dirname(parent) : parent;

    return path.basename(holder) === 'node_modules' ? holder : undefined;
}

// The lockfiles of pnpm and Yarn do not say where a package is installed, so each installed
// package.json is asked who it is. The links are followed from the project to what it depends on,
// which also works when pnpm keeps the packages outside the project. The wanted packages are keyed by name@version.
async function searchInstalledLicenses(folders: readonly string[], wanted: ReadonlySet<string>): Promise<Installed> {
    const licenses = new Map<string, string[]>();
    const packages = new Set<string>();
    // Folders that were read or listed already. Many links lead to the same place.
    const seen = new Set<string>();
    const listed = new Set<string>();
    const queue = folders.map((folder) => path.join(folder, 'node_modules'));
    let read = 0;

    for (let index = 0; index < queue.length && read < MAX_PACKAGES_READ && licenses.size < wanted.size; index++) {
        if (listed.has(queue[index])) {
            continue;
        }

        listed.add(queue[index]);

        for (const linked of await packageFolders(queue[index])) {
            let folder: string;

            try {
                folder = await realpath(linked);
            } catch {
                continue;
            }

            if (seen.has(folder) || read >= MAX_PACKAGES_READ) {
                continue;
            }

            seen.add(folder);
            read++;

            const source = await readManifestFields(path.join(folder, 'package.json'));
            const id = `${String(source?.name)}@${String(source?.version)}`;

            if (source !== undefined && wanted.has(id)) {
                packages.add(id);

                const found = readNpmLicenses(source);

                if (found.length > 0) {
                    licenses.set(id, found);
                }
            }

            const holder = modulesHolding(folder);

            queue.push(path.join(folder, 'node_modules'), ...(holder === undefined ? [] : [holder]));
        }
    }

    return { licenses, packages };
}

// Nothing is sent anywhere. The licenses come from the lockfile and, where it has none, from the installed package.
export async function readNpmLicenseChecks(refs: readonly ProjectDependencyRef[], declared: NpmLicenses): Promise<CheckedLicense[]> {
    const checked: CheckedLicense[] = [];
    const searched = declared.installedFolders !== undefined
        ? await searchInstalledLicenses(declared.installedFolders, new Set(refs.map((ref) => `${ref.artifactId}@${ref.version}`)))
        : undefined;

    if (searched !== undefined && declared.archiveFolders !== undefined) {
        const missing = refs.flatMap(({ artifactId, version }) =>
            version === undefined || searched.packages.has(`${artifactId}@${version}`) ? [] : [{ name: artifactId, version }]);

        for (const [id, manifest] of await readArchivedManifests(declared.archiveFolders, missing)) {
            const found = readNpmLicenses(manifest);

            searched.packages.add(id);

            if (found.length > 0) {
                searched.licenses.set(id, found);
            }
        }
    }

    for (const ref of refs) {
        const id = `${ref.artifactId}@${ref.version}`;
        const known = declared.packages.get(id);
        const licenses = searched !== undefined ? searched.licenses.get(id) ?? []
            : known === undefined ? []
                : known.licenses.length > 0 ? [...known.licenses] : await readInstalledLicenses(declared.root, known.folder);
        const level = levelOfLicenses(licenses);

        const absent = searched !== undefined && !searched.packages.has(id);

        checked.push({ ref, licenses, ...(level === undefined ? {} : { level }), ...(absent ? { absent } : {}), failed: false });
    }

    return checked;
}

// Used when the project has no license file.
export function npmProjectLicense(licenses: readonly string[]): ProjectLicense | undefined {
    const level = levelOfLicenses(licenses);

    return level === undefined ? undefined : { name: licenses.join(', '), level, ids: [...licenses] };
}
