// Reads the yarn.lock of Yarn 2 and newer, which is YAML. It comes from the workspace, so every field is checked.
import * as path from 'node:path';
import { FAILSAFE_SCHEMA, load } from 'js-yaml';
import { isPackageName, isPackageVersion } from './npm-lockfile';

const MAX_ENTRIES = 50_000;
const MAX_KEY_LENGTH = 100_000;
const MAX_DESCRIPTOR_LENGTH = 1_000;
// Yarn 2.4 writes 4, Yarn 3 writes 6 and Yarn 4 writes 8 and newer.
const OLDEST_VERSION = 4;

const UNSUPPORTED = 'The lockfile has a format that is not supported.';
const TARBALL = /\.(tgz|tar\.gz)$/i;

export interface BerryPackage {
    // What the lockfile resolved the entry to. It tells entries apart, and local folders are tied to it.
    id: string;
    name: string;
    version?: string;
    dependencies: Map<string, { spec: string; optional: boolean }>;
    // Set for a workspace folder, relative to the folder of the lockfile. Empty for that folder itself.
    workspace?: string;
    // True for the person's own code, which is a workspace folder or another local folder.
    own: boolean;
    // Set for a local folder that is not a workspace, relative to the folder of the lockfile.
    directory?: string;
}

export interface BerryLockfileData {
    format: 'berry';
    // By name@range. A local folder also has the package that asks for it: name@range::locator.
    entries: ReadonlyMap<string, BerryPackage>;
    // By folder, relative to the folder of the lockfile.
    workspaces: ReadonlyMap<string, BerryPackage>;
}

export type BerryLockfile = ({ ok: true } & BerryLockfileData) | { ok: false; problem: string };

export function isBerryLockfile(text: string): boolean {
    return /^__metadata:/m.test(text);
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function folderOf(from: string, target: string): string {
    const folder = path.posix.join(from, target.replace(/\\/g, '/')).replace(/\/$/, '');

    return folder === '.' ? '' : folder;
}

// A scoped name starts with @, so what follows the name begins at the next one.
function splitAt(value: string): { name: string; rest: string } | undefined {
    const at = value.indexOf('@', 1);
    const name = value.slice(0, at);

    return at > 0 && isPackageName(name) ? { name, rest: value.slice(at + 1) } : undefined;
}

// A descriptor can end with ::locator=, which names the package that asked for a local folder.
function lookupKey(descriptor: string): string {
    const marker = descriptor.indexOf('::locator=');

    if (marker < 0) {
        return descriptor;
    }

    const encoded = descriptor.slice(marker + '::locator='.length).split('&')[0];

    try {
        return `${descriptor.slice(0, marker)}::${decodeURIComponent(encoded)}`;
    } catch {
        return descriptor;
    }
}

function readDependencies(entry: Record<string, unknown>): BerryPackage['dependencies'] {
    const dependencies: BerryPackage['dependencies'] = new Map();
    const meta = isObject(entry.dependenciesMeta) ? entry.dependenciesMeta : {};

    for (const [name, spec] of isObject(entry.dependencies) ? Object.entries(entry.dependencies) : []) {
        if (isPackageName(name) && typeof spec === 'string' && spec.length <= MAX_DESCRIPTOR_LENGTH) {
            const settings = meta[name];

            dependencies.set(name, { spec, optional: isObject(settings) && settings.optional === 'true' });
        }
    }

    return dependencies;
}

function readPackage(entry: Record<string, unknown>): BerryPackage | undefined {
    const resolution = entry.resolution;

    if (typeof resolution !== 'string' || resolution.length > MAX_DESCRIPTOR_LENGTH) {
        return undefined;
    }

    const split = splitAt(resolution);

    if (split === undefined) {
        return undefined;
    }

    const reference = split.rest.split('::')[0];
    const workspace = reference.startsWith('workspace:') ? folderOf('', reference.slice('workspace:'.length)) : undefined;
    const folder = /^(portal:|link:|file:)/.test(reference) && !TARBALL.test(reference.split('#')[0]);
    const own = workspace !== undefined || folder;

    return {
        id: resolution,
        name: split.name,
        // Own folders are written as 0.0.0-use.local, except those taken with file:.
        ...(typeof entry.version === 'string' && entry.version !== '0.0.0-use.local' && isPackageVersion(entry.version) ? { version: entry.version } : {}),
        dependencies: readDependencies(entry),
        ...(workspace === undefined ? {} : { workspace }),
        own
    };
}

// The folder of a local package is written from the folder of the package that asks for it.
function setDirectories(packages: readonly BerryPackage[]): void {
    const byId = new Map(packages.map((found) => [found.id, found]));

    const directoryOf = (found: BerryPackage, depth: number): string | undefined => {
        if (found.workspace !== undefined) {
            return found.workspace;
        }

        const reference = /@(?:portal|link|file):([^#:]+)/.exec(found.id)?.[1];
        const marker = /[:&]locator=([^&]+)/.exec(found.id)?.[1];

        if (reference === undefined || marker === undefined || depth > 10) {
            return undefined;
        }

        try {
            const parent = byId.get(decodeURIComponent(marker));
            const from = parent === undefined ? undefined : directoryOf(parent, depth + 1);

            return from === undefined ? undefined : folderOf(from, reference);
        } catch {
            return undefined;
        }
    };

    for (const found of packages) {
        const directory = found.own && found.workspace === undefined ? directoryOf(found, 0) : undefined;

        if (directory !== undefined) {
            found.directory = directory;
        }
    }
}

export function parseBerryLockfile(text: string): BerryLockfile {
    if (/^<<<<<<< /m.test(text)) {
        return { ok: false, problem: 'The lockfile has merge conflicts. Run yarn install, then inspect again.' };
    }

    let source: unknown;

    try {
        // Every value stays a string, so a version is never turned into a number.
        source = load(text.replace(/^\uFEFF/, ''), { schema: FAILSAFE_SCHEMA, json: true });
    } catch {
        return { ok: false, problem: UNSUPPORTED };
    }

    if (!isObject(source) || !isObject(source.__metadata) || !(Number(source.__metadata.version) >= OLDEST_VERSION)) {
        return { ok: false, problem: UNSUPPORTED };
    }

    const listed = Object.entries(source).filter(([key]) => key !== '__metadata');

    if (listed.length > MAX_ENTRIES) {
        return { ok: false, problem: 'The lockfile lists too many packages to read.' };
    }

    const entries = new Map<string, BerryPackage>();
    const workspaces = new Map<string, BerryPackage>();
    const packages: BerryPackage[] = [];

    for (const [key, value] of listed) {
        const found = key.length <= MAX_KEY_LENGTH && isObject(value) ? readPackage(value) : undefined;

        if (found === undefined) {
            continue;
        }

        packages.push(found);

        // One key lists every range the entry answers.
        for (const descriptor of key.split(', ')) {
            if (descriptor.length <= MAX_DESCRIPTOR_LENGTH) {
                entries.set(lookupKey(descriptor), found);
            }
        }

        if (found.workspace !== undefined) {
            workspaces.set(found.workspace, found);
        }
    }

    setDirectories(packages);

    return { ok: true, format: 'berry', entries, workspaces };
}
