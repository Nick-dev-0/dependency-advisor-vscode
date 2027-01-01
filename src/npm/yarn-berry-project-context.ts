// Turns the lockfile of Yarn 2 or newer into the graph that the npm project context is built from.
import * as path from 'node:path';
import type { NpmManifest } from './npm-lockfile';
import { createPackageProject } from './npm-project-context';
import type { NpmProject, PackageTarget } from './npm-project-context';
import type { BerryLockfileData, BerryPackage } from './yarn-berry-lockfile';
import { yarnArchiveFolders } from './yarn-cache';

export interface BerryProjectSource {
    manifest: NpmManifest;
    folderName: string;
    lockfile: BerryLockfileData;
    // The folder of this project, relative to the lockfile. Empty for the folder of the lockfile.
    projectKey: string;
    // The package.json files of the workspace folders, by their folder. The lockfile mixes their
    // development dependencies with the others, so they are needed to tell them apart.
    members: ReadonlyMap<string, NpmManifest>;
    // From the package.json next to the lockfile.
    resolutions: ReadonlyArray<readonly [string, string]>;
    lockfileName: string;
    lockfileFolder: string;
}

interface Resolution {
    // The package whose dependency is replaced, when only that one is.
    from?: { name: string; range?: string };
    name: string;
    range?: string;
    to: string;
}

const withoutNpm = (range: string): string => range.replace(/^npm:/, '');

function readPart(part: string): { name: string; range?: string } {
    const at = part.indexOf('@', 1);

    return at < 0 ? { name: part } : { name: part.slice(0, at), range: withoutNpm(part.slice(at + 1)) };
}

// Written as name, name@range or parent/name, where either name can have a scope. The narrowest come first.
function readResolutions(resolutions: BerryProjectSource['resolutions']): Resolution[] {
    const found = resolutions.flatMap(([pattern, to]): Resolution[] => {
        const parts = /^(?:((?:@[^/]+\/)?[^/@]+(?:@[^/]+)?)\/)?((?:@[^/]+\/)?[^/@]+(?:@.+)?)$/.exec(pattern);

        return parts === null
            ? []
            : [{ ...(parts[1] === undefined ? {} : { from: readPart(parts[1]) }), ...readPart(parts[2]), to }];
    });
    const width = ({ from, range }: Resolution): number => (from === undefined ? 2 : 0) + (range === undefined ? 1 : 0);

    return found.sort((left, right) => width(left) - width(right));
}

export function createBerryProject(source: BerryProjectSource): NpmProject {
    const { manifest, lockfile, projectKey, members } = source;
    const resolutions = readResolutions(source.resolutions);
    const targets = new Map<string, PackageTarget>();
    const packages = new Map<string, BerryPackage>();
    const ownNames = new Set<string>();

    for (const found of [...lockfile.entries.values(), ...lockfile.workspaces.values()]) {
        packages.set(found.id, found);
    }

    const self = lockfile.workspaces.get(projectKey);
    const manifestOf = (found: BerryPackage): NpmManifest | undefined => found.workspace === undefined
        ? undefined
        : found.workspace === projectKey ? manifest : members.get(found.workspace);

    // The range that resolutions puts in place of the one that is written.
    const replacement = (name: string, spec: string, parent: BerryPackage): string | undefined => resolutions.find((each) => each.name === name
        && (each.range === undefined || each.range === withoutNpm(spec))
        && (each.from === undefined || (each.from.name === parent.name && (each.from.range === undefined || each.from.range === parent.version))))?.to;

    const find = (name: string, spec: string, parent: BerryPackage): BerryPackage | undefined => {
        // A relative path in resolutions starts at the root, so the lockfile ties it to that folder.
        const replaced = replacement(name, spec, parent);
        const root = lockfile.workspaces.get('');
        const askers = (range: string): string[] => range === replaced && root !== undefined ? [parent.id, root.id] : [parent.id];

        // Yarn 2 and 3 leave npm: out where Yarn 4 writes it, and not every release applies every resolution.
        for (const range of [replaced, spec]) {
            if (range === undefined) {
                continue;
            }

            const ranges = /^[a-z][a-z0-9+.-]*:/i.test(range) ? [range] : [`npm:${range}`, range];

            for (const each of ranges) {
                const found = lockfile.entries.get(`${name}@${each}`)
                    ?? askers(range).map((asker) => lockfile.entries.get(`${name}@${each}::${asker}`)).find((entry) => entry !== undefined);

                if (found !== undefined) {
                    return found;
                }
            }
        }

        return undefined;
    };

    const follow = (name: string, found: BerryPackage): PackageTarget => {
        const own = manifestOf(found);
        const version = found.workspace === undefined ? found.version : own?.version;
        const target = {
            key: found.id,
            // An alias is listed as the package that is installed. A local folder keeps the name it is asked for with.
            name: found.own ? own?.name ?? name : found.name,
            ...(version === undefined ? {} : { version })
        };

        if (found.own) {
            ownNames.add(target.name);
        }

        targets.set(target.key, target);

        return target;
    };

    const resolve = (fromKey: string, name: string): PackageTarget | undefined => {
        const parent = packages.get(fromKey);

        if (parent === undefined) {
            return undefined;
        }

        const own = manifestOf(parent);
        // package.json can write a name twice, such as a peer dependency that is also a development one.
        const specs = own?.specs.get(name) ?? [parent.dependencies.get(name)?.spec].filter((spec) => spec !== undefined);

        for (const spec of specs) {
            const found = find(name, spec, parent);

            if (found !== undefined) {
                return follow(name, found);
            }
        }

        return undefined;
    };

    const declaredOf = (key: string) => {
        const found = packages.get(key);
        const own = found === undefined ? undefined : manifestOf(found);

        if (own !== undefined) {
            return new Map([...own.declared].filter(([, { kind }]) => kind === 'prod' || kind === 'optional'));
        }

        return new Map([...found?.dependencies ?? []]
            .map(([name, { optional }]) => [name, { kind: optional ? 'optional' as const : 'prod' as const }]));
    };

    const selfKey = self?.id ?? '';
    // Added or changed, and then removed. Yarn adds node-gyp by itself to a folder that has to be compiled.
    const stale = self === undefined
        || [...manifest.declared].some(([name, { kind }]) => kind !== 'peer' && resolve(selfKey, name) === undefined)
        || [...self.dependencies.keys()].some((name) => name !== 'node-gyp' && !manifest.declared.has(name));

    return createPackageProject({
        manifest,
        folderName: source.folderName,
        lockfileName: source.lockfileName,
        lockfileFolder: source.lockfileFolder,
        installedFolders: [...new Set([path.join(source.lockfileFolder, projectKey), source.lockfileFolder])],
        archiveFolders: yarnArchiveFolders(source.lockfileFolder)
    }, {
        tool: 'yarn',
        projectKey: selfKey,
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
}
