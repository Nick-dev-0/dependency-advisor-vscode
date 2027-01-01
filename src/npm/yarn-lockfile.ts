// Reads the yarn.lock of Yarn 1, which has a format of its own. It comes from the workspace, so every field is checked.
import { isPackageName, isPackageVersion } from './npm-lockfile';

const MAX_PATTERNS = 50_000;
const MAX_PATTERN_LENGTH = 1_000;
const MAX_LINE_LENGTH = 100_000;

const UNSUPPORTED = 'The lockfile has a format that is not supported.';
// One string, quoted or not, and what follows it on the line.
const STRING = /^("[^"\\]*(?:\\.[^"\\]*)*"|[^\s",]+)(.*)$/;

export interface YarnPackage {
    // The first pattern of the entry, which is enough to tell entries apart.
    id: string;
    name: string;
    version?: string;
    dependencies: Map<string, { spec: string; optional: boolean }>;
    // Set for a local folder, which is the person's own code. Relative to the folder of the lockfile.
    directory?: string;
    // True for link:, which points at the folder. A folder taken with file: is copied instead.
    linked: boolean;
}

export interface YarnLockfileData {
    // By name@range, as package.json writes them.
    entries: ReadonlyMap<string, YarnPackage>;
    // The local folders by the name they are asked for with, since Yarn can rewrite their paths.
    folders: ReadonlyMap<string, readonly YarnPackage[]>;
}

export type YarnLockfile =
    | ({ ok: true } & YarnLockfileData)
    | { ok: false; problem: string };

export function isLocalRange(range: string): boolean {
    return /^(file:|link:|\.{1,2}(\/|$)|\/)/.test(range);
}

export function localPath(range: string): string {
    return range.replace(/^(file|link):/, '');
}

function readString(text: string): { value: string; rest: string } | undefined {
    const found = STRING.exec(text);

    if (found === null) {
        return undefined;
    }

    try {
        const value: unknown = found[1].startsWith('"') ? JSON.parse(found[1]) : found[1];

        return typeof value === 'string' ? { value, rest: found[2] } : undefined;
    } catch {
        return undefined;
    }
}

// The line that opens an entry lists every name@range it answers, then a colon.
function readPatterns(line: string): string[] | undefined {
    if (!line.endsWith(':')) {
        return undefined;
    }

    const patterns: string[] = [];

    for (let rest = line.slice(0, -1); ;) {
        const read = readString(rest);

        if (read === undefined) {
            return undefined;
        }

        patterns.push(read.value);

        if (read.rest === '') {
            return patterns;
        }

        if (!read.rest.startsWith(', ')) {
            return undefined;
        }

        rest = read.rest.slice(2);
    }
}

// A scoped name starts with @, so the range begins at the next one.
function splitPattern(pattern: string): { name: string; range: string } | undefined {
    const at = pattern.indexOf('@', 1);
    const name = pattern.slice(0, at);

    return at > 0 && isPackageName(name) ? { name, range: pattern.slice(at + 1) } : undefined;
}

// The package that is installed. An alias is written as npm:other-name@range.
function realName(name: string, range: string): string {
    if (!range.startsWith('npm:')) {
        return name;
    }

    const target = range.slice('npm:'.length);
    const at = target.indexOf('@', 1);
    const real = at > 0 ? target.slice(0, at) : target;

    return isPackageName(real) ? real : name;
}

interface Block {
    patterns: string[];
    fields: Map<string, string>;
    dependencies: YarnPackage['dependencies'];
}

function readBlocks(lines: readonly string[]): Block[] | undefined {
    const blocks: Block[] = [];
    let block: Block | undefined;
    let section: string | undefined;
    let count = 0;

    for (const line of lines) {
        if (line.length > MAX_LINE_LENGTH) {
            return undefined;
        }

        if (line.trim() === '' || line.startsWith('#')) {
            continue;
        }

        const indent = line.length - line.trimStart().length;

        if (indent === 0) {
            const patterns = readPatterns(line);
            count += patterns?.length ?? 0;

            if (patterns === undefined || count > MAX_PATTERNS) {
                return undefined;
            }

            block = { patterns, fields: new Map(), dependencies: new Map() };
            section = undefined;
            blocks.push(block);
            continue;
        }

        const text = line.trim();

        if (block === undefined) {
            return undefined;
        }

        if (indent === 2 && text.endsWith(':')) {
            section = text.slice(0, -1);
            continue;
        }

        const key = readString(text);
        const value = key === undefined ? undefined : readString(key.rest.trim());

        if (key === undefined || value === undefined) {
            continue;
        }

        if (indent === 2) {
            section = undefined;
            block.fields.set(key.value, value.value);
        } else if ((section === 'dependencies' || section === 'optionalDependencies') && isPackageName(key.value)) {
            block.dependencies.set(key.value, { spec: value.value, optional: section === 'optionalDependencies' });
        }
    }

    return blocks;
}

export function parseYarnLockfile(text: string): YarnLockfile {
    const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);

    // Yarn 2 and newer use the same file name for a different format.
    if (lines.some((line) => line.startsWith('__metadata:'))) {
        return { ok: false, problem: 'Yarn 2 and newer are not supported yet. Only Yarn 1 lockfiles can be read.' };
    }

    if (lines.some((line) => line.startsWith('<<<<<<< '))) {
        return { ok: false, problem: 'The lockfile has merge conflicts. Run yarn install, then inspect again.' };
    }

    const blocks = readBlocks(lines);

    if (blocks === undefined) {
        return { ok: false, problem: UNSUPPORTED };
    }

    const entries = new Map<string, YarnPackage>();
    const folders = new Map<string, YarnPackage[]>();

    for (const { patterns, fields, dependencies } of blocks) {
        const first = patterns[0].length > MAX_PATTERN_LENGTH ? undefined : splitPattern(patterns[0]);

        if (first === undefined) {
            continue;
        }

        const version = fields.get('version');
        // A folder has nothing to download. A tarball on disk does, and is a library like any other.
        const directory = isLocalRange(first.range) && !fields.has('resolved') ? localPath(first.range) : undefined;
        const linked = directory !== undefined && first.range.startsWith('link:');
        const found: YarnPackage = {
            id: patterns[0],
            name: realName(first.name, first.range),
            // Yarn writes 0.0.0 for a link, whatever the folder says.
            ...(!linked && isPackageVersion(version) ? { version } : {}),
            dependencies,
            ...(directory === undefined ? {} : { directory }),
            linked
        };

        for (const pattern of patterns) {
            if (pattern.length <= MAX_PATTERN_LENGTH) {
                entries.set(pattern, found);
            }
        }

        if (directory !== undefined) {
            folders.set(first.name, [...folders.get(first.name) ?? [], found]);
        }
    }

    return { ok: true, entries, folders };
}
