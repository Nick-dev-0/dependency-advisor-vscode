// Reads package.json and lockfile text. Both come from the workspace, so every field is checked before it is used.
import { cleanText } from '../health/deps-dev-client';

export const MAX_MANIFEST_BYTES = 1_000_000;
export const MAX_LOCKFILE_BYTES = 20_000_000;
const MAX_ENTRIES = 50_000;
const MAX_KEY_LENGTH = 1_000;
const MAX_LICENSES = 4;

const PACKAGE_NAME = /^(@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i;
const PACKAGE_VERSION = /^\d+\.\d+\.\d+([-+][0-9a-z.+-]*)?$/i;

export type NpmDependencyKind = 'prod' | 'optional' | 'peer' | 'dev';

export interface NpmDeclaredDependency {
    // What is written after the name, such as ^1.2.0. Only compared, never used.
    spec: string;
    kind: NpmDependencyKind;
}

export type NpmDeclared = ReadonlyMap<string, NpmDeclaredDependency>;

export interface NpmManifest {
    name?: string;
    version?: string;
    declared: NpmDeclared;
    licenses: string[];
    hasWorkspaces: boolean;
    // What engines says about Node.
    nodeRange?: string;
    // The folders that workspaces names, such as packages/*.
    workspacePatterns: readonly string[];
    // What resolutions puts in place of a dependency, as Yarn reads it.
    resolutions: ReadonlyArray<readonly [string, string]>;
    // Every range written for a name. declared keeps one, and pnpm can have locked another.
    specs: ReadonlyMap<string, readonly string[]>;
    // The tool the project says it is managed with, such as pnpm.
    packageManager?: string;
}

export interface NpmLockEntry {
    name?: string;
    version?: string;
    // Set for a link, which points at the entry of a local folder.
    linkTarget?: string;
    declared: NpmDeclared;
    licenses: string[];
}

export type NpmLockfile =
    | { ok: true; entries: ReadonlyMap<string, NpmLockEntry> }
    | { ok: false; problem: string };

export function isPackageName(value: unknown): value is string {
    return typeof value === 'string' && value.length <= 214 && PACKAGE_NAME.test(value);
}

export function isPackageVersion(value: unknown): value is string {
    return typeof value === 'string' && value.length <= 100 && PACKAGE_VERSION.test(value);
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseObject(text: string): Record<string, unknown> | undefined {
    try {
        const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));

        return isObject(value) ? value : undefined;
    } catch {
        return undefined;
    }
}

// A name listed twice counts once, as the first section that has it. An optional dependency wins, which is how npm treats it.
function readDeclared(source: Record<string, unknown>): NpmDeclared {
    const declared = new Map<string, NpmDeclaredDependency>();
    const sections: Array<[string, NpmDependencyKind]> = [['dependencies', 'prod'], ['optionalDependencies', 'optional'], ['peerDependencies', 'peer'], ['devDependencies', 'dev']];

    for (const [section, kind] of sections) {
        const values = source[section];

        if (!isObject(values)) {
            continue;
        }

        for (const [name, spec] of Object.entries(values)) {
            if (isPackageName(name) && typeof spec === 'string' && (kind === 'optional' || !declared.has(name))) {
                declared.set(name, { spec, kind });
            }
        }
    }

    return declared;
}

function readIdentity(source: Record<string, unknown>): { name?: string; version?: string } {
    return {
        ...(isPackageName(source.name) ? { name: source.name } : {}),
        ...(isPackageVersion(source.version) ? { version: source.version } : {})
    };
}

function readSpecs(source: Record<string, unknown>): Map<string, string[]> {
    const specs = new Map<string, string[]>();

    for (const section of ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies']) {
        const values = source[section];

        for (const [name, spec] of isObject(values) ? Object.entries(values) : []) {
            if (isPackageName(name) && typeof spec === 'string') {
                specs.set(name, [...(specs.get(name) ?? []), spec]);
            }
        }
    }

    return specs;
}

// Written as name@version, such as pnpm@10.1.0.
function readPackageManager(value: unknown): { packageManager?: string } {
    const name = typeof value === 'string' ? /^(npm|pnpm|yarn)@/.exec(value)?.[1] : undefined;

    return name === undefined ? {} : { packageManager: name };
}

// A list, or an object whose packages field is the list.
function readWorkspacePatterns(value: unknown): string[] {
    const list: unknown = isObject(value) ? value.packages : value;

    return Array.isArray(list) ? list.filter((entry): entry is string => typeof entry === 'string' && entry.length <= MAX_KEY_LENGTH && !entry.startsWith('!')) : [];
}

function readResolutionsField(value: unknown): Array<[string, string]> {
    return (isObject(value) ? Object.entries(value) : []).flatMap(([pattern, to]): Array<[string, string]> =>
        typeof to === 'string' && pattern.length <= MAX_KEY_LENGTH && to.length <= MAX_KEY_LENGTH ? [[pattern, to]] : []);
}

// The license field is an SPDX expression. Old packages use an object or a list of objects instead.
export function readNpmLicenses(source: Record<string, unknown>): string[] {
    const value = source.license ?? source.licenses;
    const names = (Array.isArray(value) ? value : [value]).flatMap((entry: unknown) => {
        const name: unknown = isObject(entry) ? entry.type : entry;
        const cleaned = cleanText(name);

        return cleaned === undefined ? [] : [cleaned];
    });

    return [...new Set(names)].slice(0, MAX_LICENSES);
}

export function parseNpmManifest(text: string): NpmManifest | undefined {
    const source = parseObject(text);

    return source === undefined
        ? undefined
        : {
            ...readIdentity(source),
            ...readPackageManager(source.packageManager),
            ...(isObject(source.engines) && typeof source.engines.node === 'string' ? { nodeRange: source.engines.node } : {}),
            declared: readDeclared(source),
            specs: readSpecs(source),
            licenses: readNpmLicenses(source),
            hasWorkspaces: source.workspaces !== undefined,
            workspacePatterns: readWorkspacePatterns(source.workspaces),
            resolutions: readResolutionsField(source.resolutions)
        };
}

export function parseNpmLockfile(text: string): NpmLockfile {
    const source = parseObject(text);

    if (source === undefined) {
        return { ok: false, problem: 'The lockfile is not valid JSON.' };
    }

    if (source.lockfileVersion === 1) {
        return { ok: false, problem: 'The lockfile was written by npm 6 or older, which is not supported. Run npm install with npm 7 or newer.' };
    }

    if ((source.lockfileVersion !== 2 && source.lockfileVersion !== 3) || !isObject(source.packages)) {
        return { ok: false, problem: 'The lockfile has a format that is not supported.' };
    }

    const packages = Object.entries(source.packages);

    if (packages.length > MAX_ENTRIES) {
        return { ok: false, problem: 'The lockfile lists too many packages to read.' };
    }

    const entries = new Map<string, NpmLockEntry>();

    for (const [key, value] of packages) {
        if (key.length > MAX_KEY_LENGTH || !isObject(value)) {
            continue;
        }

        entries.set(key, {
            ...readIdentity(value),
            ...(value.link === true && typeof value.resolved === 'string' ? { linkTarget: value.resolved } : {}),
            declared: readDeclared(value),
            licenses: readNpmLicenses(value)
        });
    }

    return { ok: true, entries };
}
