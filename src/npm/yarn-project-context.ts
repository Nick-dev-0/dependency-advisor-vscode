// Turns a Yarn 1 lockfile into the graph that the npm project context is built from.
import * as path from 'node:path';
import type { NpmManifest } from './npm-lockfile';
import { createPackageProject } from './npm-project-context';
import type { NpmProject, PackageTarget } from './npm-project-context';
import { isLocalRange, localPath } from './yarn-lockfile';
import type { YarnLockfileData, YarnPackage } from './yarn-lockfile';

export interface YarnProjectSource {
    manifest: NpmManifest;
    folderName: string;
    lockfile: YarnLockfileData;
    // The folder of this project, relative to the lockfile. Empty for the folder of the lockfile.
    projectKey: string;
    // The package.json files of the workspace folders and of the linked folders, by their relative folder.
    // The lockfile says nothing about what either of them depends on.
    members: ReadonlyMap<string, NpmManifest>;
    linked: ReadonlyMap<string, NpmManifest>;
    lockfileName: string;
    lockfileFolder: string;
}

// Keys of the graph start with what they point at.
const MEMBER = 'member:';
const PACKAGE = 'package:';
const LINK = 'link:';

// A path relative to the folder of the lockfile, written the same way however it was spelled.
export function yarnFolder(from: string, target: string): string {
    const folder = path.posix.join(from, target.replace(/\\/g, '/')).replace(/\/$/, '');

    return folder === '.' ? '' : folder;
}

export function createYarnProject(source: YarnProjectSource): NpmProject {
    const { manifest, lockfile, projectKey, members, linked } = source;
    const targets = new Map<string, PackageTarget>();
    const packages = new Map<string, YarnPackage>();
    const ownNames = new Set<string>();
    const memberNames = new Map<string, string>();
    let unreadLink = false;

    for (const [folder, { name }] of members) {
        if (name !== undefined) {
            memberNames.set(name, folder);
        }
    }

    const remember = (target: PackageTarget): PackageTarget => {
        targets.set(target.key, target);

        return target;
    };

    const manifestOf = (key: string): { folder: string; manifest: NpmManifest | undefined } | undefined => {
        if (key.startsWith(MEMBER)) {
            const folder = key.slice(MEMBER.length);

            return { folder, manifest: folder === projectKey ? manifest : members.get(folder) };
        }

        if (key.startsWith(LINK)) {
            const folder = key.slice(LINK.length);

            return { folder, manifest: linked.get(folder) };
        }

        return undefined;
    };

    // The entry for one range. Yarn rewrites the paths of some local folders, so those are also matched by folder.
    const find = (name: string, spec: string, from: string): YarnPackage | undefined => {
        const exact = lockfile.entries.get(`${name}@${spec}`);

        if (exact !== undefined || !isLocalRange(spec)) {
            return exact;
        }

        const folders = lockfile.folders.get(name) ?? [];
        const wanted = yarnFolder(from, localPath(spec));

        const match = folders.find(({ directory }) => yarnFolder('', directory ?? '') === wanted);
        // A folder that a copied folder depends on is written as a path into the cache of Yarn, which matches nothing.
        const cached = /[\\/]node_modules[\\/]/.test(spec);

        return match ?? (cached && folders.length === 1 ? folders[0] : undefined);
    };

    const follow = (name: string, found: YarnPackage): PackageTarget => {
        const version = found.version === undefined ? {} : { version: found.version };

        if (found.directory !== undefined) {
            ownNames.add(found.name);
        }

        if (found.linked) {
            const folder = yarnFolder('', found.directory ?? '');
            const own = linked.get(folder);

            unreadLink ||= own === undefined;

            return remember({ key: `${LINK}${folder}`, name, ...(own?.version === undefined ? {} : { version: own.version }) });
        }

        packages.set(`${PACKAGE}${found.id}`, found);

        return remember({ key: `${PACKAGE}${found.id}`, name: found.name, ...version });
    };

    // A workspace folder is used when no range led to a package in the lockfile.
    const followMember = (name: string): PackageTarget | undefined => {
        const folder = memberNames.get(name);

        if (folder === undefined) {
            return undefined;
        }

        ownNames.add(name);

        const version = members.get(folder)?.version;

        return remember({ key: `${MEMBER}${folder}`, name, ...(version === undefined ? {} : { version }) });
    };

    const resolve = (fromKey: string, name: string): PackageTarget | undefined => {
        const own = manifestOf(fromKey);
        const from = own?.folder ?? packages.get(fromKey)?.directory ?? '';
        // package.json can write a name twice, such as a peer dependency that is also a development one.
        const specs = own !== undefined
            ? own.manifest?.specs.get(name) ?? []
            : [packages.get(fromKey)?.dependencies.get(name)?.spec].filter((spec) => spec !== undefined);

        if (specs.length === 0) {
            return undefined;
        }

        for (const spec of specs) {
            const found = find(name, spec, from);

            if (found !== undefined) {
                return follow(name, found);
            }
        }

        return followMember(name);
    };

    const declaredOf = (key: string) => {
        const own = manifestOf(key);

        if (own !== undefined) {
            return new Map([...own.manifest?.declared ?? []].filter(([, { kind }]) => kind === 'prod' || kind === 'optional'));
        }

        return new Map([...packages.get(key)?.dependencies ?? []]
            .map(([name, { optional }]) => [name, { kind: optional ? 'optional' as const : 'prod' as const }]));
    };

    const self = `${MEMBER}${projectKey}`;
    const stale = [...manifest.declared].some(([name, { kind }]) => kind !== 'peer' && resolve(self, name) === undefined);

    const result = createPackageProject({
        manifest,
        folderName: source.folderName,
        lockfileName: source.lockfileName,
        lockfileFolder: source.lockfileFolder,
        // Yarn 1 wants to be told when a package is added to the root of a workspace.
        workspaceRoot: projectKey === '' && manifest.hasWorkspaces,
        installedFolders: [...new Set([path.join(source.lockfileFolder, projectKey), source.lockfileFolder])]
    }, {
        tool: 'yarn',
        projectKey: self,
        resolve,
        declaredOf,
        infoOf: (key) => {
            const target = targets.get(key);

            return { name: target?.name ?? '', ...(target?.version === undefined ? {} : { version: target.version }), licenses: [] };
        },
        isOutside: () => false,
        ownNames,
        stale,
        mayBeMissing: new Set()
    });

    if (unreadLink) {
        const warning = 'A linked folder could not be read. Its own dependencies were not checked.';

        result.context.warnings.push(warning);
        result.description.push(`  Note. ${warning}`);
    }

    return result;
}
