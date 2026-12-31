// Reads pnpm-lock.yaml text. It comes from the workspace, so every field is checked before it is used.
import { FAILSAFE_SCHEMA, load } from 'js-yaml';
import { isPackageName, isPackageVersion } from './npm-lockfile';

const MAX_ENTRIES = 50_000;
const MAX_KEY_LENGTH = 1_000;
const SHIPPED_SECTIONS = ['dependencies', 'optionalDependencies'];
const DIRECT_SECTIONS = [...SHIPPED_SECTIONS, 'devDependencies'];

export interface PnpmImporterDependency {
    // What package.json asked for, after any override.
    spec: string;
    // Where the lockfile says it came from, such as 1.2.0, name@1.2.0 or link:../b.
    ref: string;
}

// A folder with a package.json of its own, which is the project or a workspace member.
export interface PnpmImporter {
    direct: ReadonlyMap<string, PnpmImporterDependency>;
    // The names that come along when another project depends on this folder.
    shipped: ReadonlySet<string>;
}

export interface PnpmPackage {
    name: string;
    version?: string;
    // Set for a package that is a folder on disk, relative to the folder of the lockfile.
    directory?: string;
    dependencies: ReadonlyMap<string, { ref: string; optional: boolean }>;
}

export interface PnpmLockfileData {
    // By the folder of the importer relative to the lockfile. Empty for the folder of the lockfile.
    importers: ReadonlyMap<string, PnpmImporter>;
    packages: ReadonlyMap<string, PnpmPackage>;
    // The key of a package for a reference to it.
    keyOf: (name: string, ref: string) => string | undefined;
    // Names whose version an override decides, so they can differ from package.json.
    overridden: ReadonlySet<string>;
}

export type PnpmLockfile = ({ ok: true } & PnpmLockfileData) | { ok: false; problem: string };

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function entriesOf(value: unknown): Array<[string, unknown]> {
    return isObject(value) ? Object.entries(value).filter(([key]) => key.length <= MAX_KEY_LENGTH) : [];
}

// pnpm 11 and newer can put a document about pnpm itself before the one about the project. This splits them as pnpm does.
function projectDocument(text: string): string {
    const content = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

    if (!content.startsWith('---\n')) {
        return content;
    }

    const separator = content.indexOf('\n---\n', 4);

    return separator < 0 ? '' : content.slice(separator + 5);
}

function parseDocument(text: string): Record<string, unknown> | undefined {
    try {
        // Every value stays a string, so a version is never turned into a number.
        const value: unknown = load(projectDocument(text), { schema: FAILSAFE_SCHEMA, json: true });

        return isObject(value) ? value : undefined;
    } catch {
        return undefined;
    }
}

// pnpm can lock a Node.js, Bun or Deno runtime like a dependency. A runtime is not a library.
function isRuntime(ref: string): boolean {
    return ref.startsWith('runtime:');
}

function readImporter(source: Record<string, unknown>): PnpmImporter {
    const direct = new Map<string, PnpmImporterDependency>();
    const shipped = new Set<string>();

    for (const section of DIRECT_SECTIONS) {
        for (const [name, value] of entriesOf(source[section])) {
            if (isPackageName(name) && isObject(value) && typeof value.specifier === 'string' && typeof value.version === 'string' && !isRuntime(value.version)) {
                direct.set(name, { spec: value.specifier, ref: value.version });

                if (SHIPPED_SECTIONS.includes(section)) {
                    shipped.add(name);
                }
            }
        }
    }

    return { direct, shipped };
}

// The name, version and folder of a package. The key is name@version unless the entry says otherwise.
function readIdentity(key: string, entry: Record<string, unknown>): { name: string; version?: string; directory?: string } | undefined {
    const bare = key.startsWith('/') ? key.slice(1) : key;
    const at = bare.indexOf('@', 1);
    const name: unknown = entry.name ?? (at > 0 ? bare.slice(0, at) : undefined);

    if (!isPackageName(name)) {
        return undefined;
    }

    const version: unknown = entry.version ?? (at > 0 ? bare.slice(at + 1).split('(')[0] : undefined);
    const directory: unknown = isObject(entry.resolution) ? entry.resolution.directory : undefined;

    return { name, ...(isPackageVersion(version) ? { version } : {}), ...(typeof directory === 'string' ? { directory } : {}) };
}

function readDependencies(source: Record<string, unknown>): PnpmPackage['dependencies'] {
    const dependencies = new Map<string, { ref: string; optional: boolean }>();

    for (const section of SHIPPED_SECTIONS) {
        for (const [name, ref] of entriesOf(source[section])) {
            if (isPackageName(name) && typeof ref === 'string' && !isRuntime(ref)) {
                dependencies.set(name, { ref, optional: section === 'optionalDependencies' });
            }
        }
    }

    return dependencies;
}

export function parsePnpmLockfile(text: string): PnpmLockfile {
    const source = parseDocument(text);

    if (source === undefined) {
        return { ok: false, problem: 'The lockfile could not be read. Run pnpm install again.' };
    }

    const format = typeof source.lockfileVersion === 'string' ? source.lockfileVersion : '';

    if (/^[1-5](\.|$)/.test(format)) {
        return { ok: false, problem: 'The lockfile was written by pnpm 7 or older, which is not supported. Run pnpm install with pnpm 8 or newer.' };
    }

    if (!/^(6|9)\./.test(format)) {
        return { ok: false, problem: 'The lockfile has a format that is not supported.' };
    }

    // Format 6 has one entry per installed package. Format 9 keeps what a package is apart from what it got.
    const isVersion6 = format.startsWith('6');
    const described = new Map(entriesOf(source.packages));
    const installed = isVersion6 ? [...described] : entriesOf(source.snapshots);
    // A project without a workspace has its dependencies at the top in format 6.
    const importers = isObject(source.importers) ? entriesOf(source.importers) : [['.', source] as [string, unknown]];

    if (installed.length > MAX_ENTRIES || importers.length > MAX_ENTRIES) {
        return { ok: false, problem: 'The lockfile lists too many packages to read.' };
    }

    const packages = new Map<string, PnpmPackage>();

    for (const [key, value] of installed) {
        if (!isObject(value)) {
            continue;
        }

        // A key of format 9 ends with the peers and patches it was installed with, which its description leaves out.
        const description = described.get(key) ?? described.get(key.split('(')[0]);
        const identity = readIdentity(key, isObject(description) ? description : {});

        if (identity !== undefined) {
            packages.set(key, { ...identity, dependencies: readDependencies(value) });
        }
    }

    const keyOf = (name: string, ref: string): string | undefined =>
        [`${isVersion6 ? '/' : ''}${name}@${ref}`, ref].find((key) => packages.has(key));
    // An override can name a range, such as name@1. One for the dependency of another package, such as a>b,
    // does not change what package.json asks for. pnpm tells that > from the one in a range the same way.
    const overridden = entriesOf(source.overrides)
        .filter(([selector]) => !/[^ |@]>/.test(selector))
        .map(([selector]) => selector.replace(/^(@?[^@]+)@.*$/, '$1'))
        .filter(isPackageName);

    return {
        ok: true,
        importers: new Map(importers.flatMap(([folder, value]) => isObject(value) ? [[folder === '.' ? '' : folder, readImporter(value)] as const] : [])),
        packages,
        keyOf,
        overridden: new Set(overridden)
    };
}
