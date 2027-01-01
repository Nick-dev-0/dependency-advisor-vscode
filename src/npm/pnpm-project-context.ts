// Turns the lockfile of pnpm into the graph that the npm project context is built from.
import * as path from 'node:path';
import type { NpmManifest } from './npm-lockfile';
import { createPackageProject } from './npm-project-context';
import type { NpmProject, PackageTarget } from './npm-project-context';
import type { PnpmImporter, PnpmLockfileData } from './pnpm-lockfile';

export interface PnpmProjectSource {
    manifest: NpmManifest;
    folderName: string;
    lockfile: PnpmLockfileData;
    // The key of this project among the importers. Empty for the folder of the lockfile.
    projectKey: string;
    // The names in the package.json files of the workspace folders, where they could be read.
    importerNames: ReadonlyMap<string, string>;
    lockfileName: string;
    lockfileFolder: string;
}

// Keys of the graph start with what they point at.
const IMPORTER = 'importer:';
const PACKAGE = 'package:';
const FOLDER = 'folder:';

// The folder a link points at, relative to the lockfile. Empty for the folder of the lockfile.
function linkedFolder(from: string, ref: string): string {
    const folder = path.posix.join(from, ref.slice('link:'.length));

    return folder === '.' ? '' : folder.replace(/\/$/, '');
}

// The project itself, or the workspace member a link points into, such as the dist folder a member publishes.
function importerOf(importers: ReadonlyMap<string, PnpmImporter>, folder: string): string | undefined {
    for (let current = folder; ; current = path.posix.dirname(current)) {
        if (importers.has(current) && (current !== '' || folder === '')) {
            return current;
        }

        if (!current.includes('/')) {
            return undefined;
        }
    }
}

// True when package.json asks for something other than what the lockfile was written from.
function isStale(manifest: NpmManifest, importer: PnpmImporter, overridden: ReadonlySet<string>): boolean {
    for (const [name, { kind, spec }] of manifest.declared) {
        // A peer dependency is only locked when pnpm installs peers, and a link can be left out by a setting.
        if (kind !== 'peer' && !overridden.has(name) && !importer.direct.has(name) && !spec.startsWith('link:')) {
            return true;
        }
    }

    return [...importer.direct].some(([name, { spec }]) => !overridden.has(name) && !(manifest.specs.get(name) ?? []).includes(spec));
}

export function createPnpmProject(source: PnpmProjectSource): NpmProject {
    const { manifest, lockfile, projectKey, importerNames } = source;
    const { importers, packages } = lockfile;
    const project = importers.get(projectKey);
    // What a key stands for. Filled in as dependencies are followed.
    const targets = new Map<string, PackageTarget>();
    const ownNames = new Set<string>();

    const remember = (target: PackageTarget): PackageTarget => {
        targets.set(target.key, target);

        return target;
    };

    const followLink = (from: string, name: string, ref: string): PackageTarget => {
        const folder = linkedFolder(from, ref);
        const member = importerOf(importers, folder);

        const target = member === undefined
            ? { key: `${FOLDER}${folder}`, name }
            : { key: `${IMPORTER}${member}`, name: importerNames.get(member) ?? name };

        ownNames.add(target.name);

        return remember(target);
    };

    const followPackage = (name: string, ref: string): PackageTarget | undefined => {
        const key = lockfile.keyOf(name, ref);
        const found = key === undefined ? undefined : packages.get(key);

        if (key === undefined || found === undefined) {
            return undefined;
        }

        // A folder that was copied in is the person's own code, like a linked one.
        if (found.directory !== undefined) {
            ownNames.add(found.name);
        }

        return remember({ key: `${PACKAGE}${key}`, name: found.name, ...(found.version === undefined ? {} : { version: found.version }) });
    };

    const resolve = (fromKey: string, name: string): PackageTarget | undefined => {
        if (fromKey.startsWith(IMPORTER)) {
            const folder = fromKey.slice(IMPORTER.length);
            const ref = importers.get(folder)?.direct.get(name)?.ref;

            // A link in a workspace folder is relative to that folder.
            return ref === undefined ? undefined
                : ref.startsWith('link:') ? followLink(folder, name, ref) : followPackage(name, ref);
        }

        const ref = packages.get(fromKey.slice(PACKAGE.length))?.dependencies.get(name)?.ref;

        // A link in a package is relative to the folder of the lockfile.
        return ref === undefined ? undefined
            : ref.startsWith('link:') ? followLink('', name, ref) : followPackage(name, ref);
    };

    const declaredOf = (key: string) => {
        if (key.startsWith(IMPORTER)) {
            const importer = importers.get(key.slice(IMPORTER.length));

            return new Map([...importer?.shipped ?? []].map((name) => [name, { kind: 'prod' as const }]));
        }

        return new Map([...packages.get(key.slice(PACKAGE.length))?.dependencies ?? []]
            .map(([name, { optional }]) => [name, { kind: optional ? 'optional' as const : 'prod' as const }]));
    };

    const result = createPackageProject({
        manifest,
        folderName: source.folderName,
        lockfileName: source.lockfileName,
        lockfileFolder: source.lockfileFolder,
        workspaceRoot: projectKey === '' && importers.size > 1,
        installedFolders: [...new Set([path.join(source.lockfileFolder, projectKey), source.lockfileFolder])]
    }, {
        tool: 'pnpm',
        projectKey: `${IMPORTER}${projectKey}`,
        resolve,
        declaredOf,
        infoOf: (key) => {
            const target = targets.get(key);

            return { name: target?.name ?? '', ...(target?.version === undefined ? {} : { version: target.version }), licenses: [] };
        },
        isOutside: () => false,
        ownNames,
        stale: project === undefined || isStale(manifest, project, lockfile.overridden),
        mayBeMissing: lockfile.overridden
    });

    if ([...targets.keys()].some((key) => key.startsWith(FOLDER))) {
        const warning = 'A linked folder is not part of the pnpm workspace. Its own dependencies were not read.';

        result.context.warnings.push(warning);
        result.description.push(`  Note. ${warning}`);
    }

    return result;
}
