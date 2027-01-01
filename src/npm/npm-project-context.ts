import type { DeclaredProjectDependency, ProjectContext, ProjectDependencyNode } from '../models/project-context';
import type { NpmDependencyKind, NpmLockEntry, NpmManifest } from './npm-lockfile';

// Deeper packages are listed under their direct dependency, so a hostile lockfile cannot make a tree too deep to walk.
const MAX_TREE_DEPTH = 100;
const MAX_LISTED_DEPENDENCIES = 100;

// How much a package matters to what is shipped. A lower number wins.
const RANKS = { prod: 0, optional: 1, dev: 2 } as const;
type Rank = typeof RANKS[keyof typeof RANKS];

export interface NpmProject {
    context: ProjectContext;
    // What is written to the Output channel.
    description: string[];
}

export interface NpmProjectSource {
    manifest: NpmManifest;
    // The name used when package.json has none.
    folderName: string;
    entries: ReadonlyMap<string, NpmLockEntry>;
    // The key of this project in the lockfile. Empty for the folder of the lockfile.
    projectKey: string;
    lockfileName: string;
    lockfileFolder: string;
}

export interface PackageTarget {
    key: string;
    name: string;
    version?: string;
}

function nameFromKey(key: string): string {
    const marker = 'node_modules/';
    const index = key.lastIndexOf(marker);

    return index >= 0 ? key.slice(index + marker.length) : key.slice(key.lastIndexOf('/') + 1);
}

// Finds a dependency the way Node does, in the node_modules of the package's folder and then of the folders above it.
function resolveDependency(entries: ReadonlyMap<string, NpmLockEntry>, fromKey: string, name: string): PackageTarget | undefined {
    const outside = fromKey.startsWith('../');

    for (let directory = fromKey; ;) {
        if (directory !== 'node_modules' && !directory.endsWith('/node_modules')) {
            const key = directory === '' ? `node_modules/${name}` : `${directory}/node_modules/${name}`;
            const entry = entries.get(key);

            if (entry !== undefined) {
                const targetKey = entry.linkTarget ?? key;
                const target = entries.get(targetKey);

                if (target === undefined || target.linkTarget !== undefined) {
                    return undefined;
                }

                return { key: targetKey, name: target.name ?? name, ...(target.version === undefined ? {} : { version: target.version }) };
            }
        }

        const slash = directory.lastIndexOf('/');

        // A folder outside the project does not look into the node_modules of the project.
        if (directory === '' || (outside && slash < 0)) {
            return undefined;
        }

        directory = slash < 0 ? '' : directory.slice(0, slash);
    }
}

function scopeOfRank(rank: Rank | undefined): string | undefined {
    return rank === RANKS.dev ? 'dev' : rank === RANKS.optional ? 'optional' : undefined;
}

// What a lockfile says about the installed packages, in a form that does not depend on who wrote it.
export interface PackageGraph {
    tool: 'npm' | 'pnpm' | 'yarn';
    projectKey: string;
    // Follows a dependency of the package with this key. Nothing when the lockfile does not have it.
    resolve(fromKey: string, name: string): PackageTarget | undefined;
    declaredOf(key: string): ReadonlyMap<string, { kind: NpmDependencyKind }> | undefined;
    infoOf(key: string): { name: string; version?: string; licenses: readonly string[] };
    // True for a folder outside the project, whose own dependencies the lockfile may not have.
    isOutside(key: string): boolean;
    // The names of the person's own packages.
    ownNames: ReadonlySet<string>;
    // True when package.json changed after the lockfile was written.
    stale: boolean;
    // Names that are allowed to be missing, because an override can remove a dependency.
    mayBeMissing: ReadonlySet<string>;
}

export interface PackageProjectSource {
    manifest: NpmManifest;
    folderName: string;
    lockfileName: string;
    lockfileFolder: string;
    // Set for a pnpm or Yarn project at the root of a workspace, where adding a package needs to say so.
    workspaceRoot?: boolean;
    // Set for pnpm and Yarn, see NpmLicenses.
    installedFolders?: readonly string[];
    // Set for Yarn 2 and newer, see NpmLicenses.
    archiveFolders?: readonly string[];
}

export function createNpmProject(source: NpmProjectSource): NpmProject {
    const { manifest, entries, projectKey } = source;
    // Local folders that are linked into the project are the person's own code.
    const ownNames = new Set<string>();

    for (const [key, entry] of entries) {
        if (entry.linkTarget !== undefined) {
            ownNames.add(entries.get(entry.linkTarget)?.name ?? nameFromKey(key));
        }
    }

    const locked = entries.get(projectKey)?.declared;
    const stale = locked === undefined
        || locked.size !== manifest.declared.size
        || [...manifest.declared].some(([dependency, { spec, kind }]) => locked.get(dependency)?.spec !== spec || locked.get(dependency)?.kind !== kind);

    return createPackageProject(source, {
        tool: 'npm',
        projectKey,
        resolve: (fromKey, name) => resolveDependency(entries, fromKey, name),
        declaredOf: (key) => entries.get(key)?.declared,
        infoOf: (key) => {
            const entry = entries.get(key);

            return { name: entry?.name ?? nameFromKey(key), ...(entry?.version === undefined ? {} : { version: entry.version }), licenses: entry?.licenses ?? [] };
        },
        isOutside: (key) => key.startsWith('../'),
        ownNames,
        stale,
        mayBeMissing: new Set()
    });
}

export function createPackageProject(source: PackageProjectSource, graph: PackageGraph): NpmProject {
    const { manifest, lockfileName } = source;
    const { tool, projectKey, ownNames } = graph;
    const missing = new Set<string>();
    let missingOutside = false;

    const resolve = (fromKey: string, name: string, kind: NpmDependencyKind): PackageTarget | undefined => {
        const target = graph.resolve(fromKey, name);

        // Optional and peer dependencies may be left out on purpose.
        if (target === undefined && !graph.mayBeMissing.has(name) && (kind === 'prod' || (kind === 'dev' && fromKey === projectKey))) {
            if (graph.isOutside(fromKey)) {
                missingOutside = true;
            } else {
                missing.add(name);
            }
        }

        return target?.key === projectKey ? undefined : target;
    };

    const direct = [...manifest.declared].map(([name, dependency]) => ({ name, kind: dependency.kind, target: resolve(projectKey, name, dependency.kind) }));

    // Every package is ranked by the best way to reach it: shipped, then optional, then only for development.
    const ranks = new Map<string, Rank>();
    const optionalStarts: string[] = [];

    const rankFrom = (starts: string[], rank: Rank): void => {
        const queue: string[] = [];
        const visit = (key: string): void => {
            if (!ranks.has(key)) {
                ranks.set(key, rank);
                queue.push(key);
            }
        };

        starts.forEach(visit);

        for (let index = 0; index < queue.length; index++) {
            for (const [name, { kind }] of graph.declaredOf(queue[index]) ?? []) {
                // The development dependencies of a dependency are not installed for this project.
                if (kind === 'dev') {
                    continue;
                }

                const target = resolve(queue[index], name, kind);

                if (target === undefined) {
                    continue;
                }

                if (kind === 'optional' && rank === RANKS.prod) {
                    optionalStarts.push(target.key);
                } else {
                    visit(target.key);
                }
            }
        }
    };

    const startsOf = (...kinds: NpmDependencyKind[]): string[] => direct.flatMap(({ kind, target }) => kinds.includes(kind) && target !== undefined ? [target.key] : []);

    rankFrom(startsOf('prod', 'peer'), RANKS.prod);
    rankFrom([...startsOf('optional'), ...optionalStarts], RANKS.optional);
    rankFrom(startsOf('dev'), RANKS.dev);

    // The same version can be installed in several places, and all of them count the same.
    const versionKey = (target: PackageTarget): string => `${target.name}@${target.version ?? ''}`;
    const versionRanks = new Map<string, Rank>();

    for (const [key, rank] of ranks) {
        const { name, version } = graph.infoOf(key);
        const id = versionKey({ key, name, version });
        const known = versionRanks.get(id);

        versionRanks.set(id, known === undefined || rank < known ? rank : known);
    }

    const createNode = (target: PackageTarget): ProjectDependencyNode => {
        const scope = scopeOfRank(versionRanks.get(versionKey(target)));

        // npm has no groupId. It stays empty, which no Maven or Gradle library can have, and the whole package name is the artifactId.
        return {
            groupId: '',
            artifactId: target.name,
            ...(target.version === undefined ? {} : { version: target.version }),
            ...(scope === undefined ? {} : { scope })
        };
    };

    // Each package is opened once, level by level, so cycles end and a shared package is listed where it is nearest.
    const children: ProjectDependencyNode[] = [];
    const opened = new Set<string>();
    const queue: Array<{ key: string; node: ProjectDependencyNode; top: ProjectDependencyNode; depth: number }> = [];

    for (const { target } of direct) {
        if (target !== undefined && !opened.has(target.key)) {
            const node = createNode(target);

            children.push(node);
            opened.add(target.key);
            queue.push({ key: target.key, node, top: node, depth: 1 });
        }
    }

    for (let index = 0; index < queue.length; index++) {
        const { key, node, top, depth } = queue[index];

        for (const [name, { kind }] of graph.declaredOf(key) ?? []) {
            const target = kind === 'dev' ? undefined : resolve(key, name, kind);

            if (target === undefined) {
                continue;
            }

            const child = createNode(target);

            ((depth < MAX_TREE_DEPTH ? node : top).children ??= []).push(child);

            if (!opened.has(target.key)) {
                opened.add(target.key);
                queue.push({ key: target.key, node: child, top, depth: depth + 1 });
            }
        }
    }

    const declaredDependencies: DeclaredProjectDependency[] = direct.map(({ name, kind, target }) => ({
        groupId: '',
        // For an alias this is the real package, which is the one that is installed.
        artifactId: target?.name ?? name,
        ...(target?.version === undefined ? {} : { version: target.version }),
        ...(kind === 'prod' ? {} : { scope: kind }),
        versionManaged: false
    }));
    const name = manifest.name ?? source.folderName;
    const warnings: string[] = [];
    if (graph.stale) {
        warnings.push(`package.json and ${lockfileName} do not match. Run ${tool} install, then inspect again.`);
    }

    if (missing.size > 0) {
        warnings.push(`${missing.size} ${missing.size === 1 ? 'dependency is' : 'dependencies are'} not in ${lockfileName}, for example ${[...missing][0]}.`);
    }

    if (missingOutside) {
        warnings.push('A linked folder outside this project has its own dependencies. They are not in this lockfile and were not read.');
    }

    const packages = new Map<string, { licenses: readonly string[]; folder: string }>();

    for (const key of ranks.keys()) {
        const { name: packageName, version, licenses } = graph.infoOf(key);
        const id = `${packageName}@${version ?? ''}`;

        // The same version can be installed twice. A copy that states its license is preferred.
        if ((packages.get(id)?.licenses.length ?? 0) === 0) {
            packages.set(id, { licenses, folder: key });
        }
    }

    const context: ProjectContext = {
        buildTool: 'npm',
        project: { name },
        ...(manifest.nodeRange === undefined ? {} : { nodeRange: manifest.nodeRange }),
        importedPlatforms: [],
        declaredDependencies,
        knownDirectDependencies: declaredDependencies.map(({ groupId, artifactId, version }) => ({ groupId, artifactId, ...(version === undefined ? {} : { version }) })),
        dependencyTree: { groupId: '', artifactId: name, ...(manifest.version === undefined ? {} : { version: manifest.version }), children },
        managedVersions: new Map(),
        managedDependencyCount: 0,
        javaConfiguration: 'not-applicable',
        warnings,
        snippetStyle: tool !== 'npm' ? { buildTool: 'npm', manager: tool, ...(source.workspaceRoot ? { workspaceRoot: true } : {}) } : { buildTool: 'npm' },
        npmLicenses: { root: source.lockfileFolder, packages, project: manifest.licenses, ...(source.installedFolders === undefined ? {} : { installedFolders: source.installedFolders }), ...(source.archiveFolders === undefined ? {} : { archiveFolders: source.archiveFolders }) },
        ...(ownNames.size === 0 ? {} : { ownModules: [...ownNames].map((own) => `:${own}`) })
    };

    const libraries = [...versionRanks].filter(([id]) => !ownNames.has(id.slice(0, id.lastIndexOf('@'))));
    const developmentOnly = libraries.filter(([, rank]) => rank === RANKS.dev).length;
    const listed = direct.slice(0, MAX_LISTED_DEPENDENCIES).map(({ name: dependency, kind, target }) => {
        const label = target === undefined ? `${dependency} not installed` : `${target.name} ${target.version ?? ''}`.trimEnd();
        const alias = target !== undefined && target.name !== dependency ? `, written as ${dependency}` : '';
        const note = kind === 'prod' ? '' : kind === 'dev' ? ', development' : `, ${kind}`;

        return `    ${label}${alias}${note}`;
    });
    const description = [
        `${tool} project. ${name}${manifest.version === undefined ? '' : ` ${manifest.version}`}`,
        `  Read from ${lockfileName} without running any command.`,
        `  Dependencies. ${direct.length} direct and ${libraries.length} installed in total, ${developmentOnly} of them only for development.`,
        ...listed,
        ...(direct.length > listed.length ? [`    and ${direct.length - listed.length} more`] : []),
        ...warnings.map((warning) => `  Note. ${warning}`)
    ];

    return { context, description };
}
