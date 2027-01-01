// Plain facts about whether a package fits the project, read from what the registry says about its newest version.

const MAX_RANGE_LENGTH = 200;
// An old minimum is not worth a line when the project does not say which Node it uses.
const WORTH_NAMING_MAJOR = 18;
// The registry sorts the keys, so the written order is lost. default is the last one in a package.
const REQUIRE_CONDITIONS = ['require', 'node', 'default'];
const MAX_EXPORT_DEPTH = 10;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// The file that require() is given.
function requireTarget(value: unknown, depth = 0): string | undefined {
    if (typeof value === 'string') {
        return value;
    }

    if (depth >= MAX_EXPORT_DEPTH || (!Array.isArray(value) && !isRecord(value))) {
        return undefined;
    }

    const choices = Array.isArray(value) ? value : REQUIRE_CONDITIONS.flatMap((key) => key in value ? [value[key]] : []);

    for (const choice of choices) {
        const target = requireTarget(choice, depth + 1);

        if (target !== undefined) {
            return target;
        }
    }

    return undefined;
}

// True when the package only offers ES modules. False when unsure.
export function isEsmOnly(manifest: Record<string, unknown>): boolean {
    const isModule = manifest.type === 'module';
    const isEsmFile = (file: string): boolean => file.endsWith('.mjs') || (isModule && !file.endsWith('.cjs') && !file.endsWith('.json') && !file.endsWith('.node'));
    let main: unknown = manifest.exports;

    if (main === undefined || main === null) {
        return typeof manifest.main === 'string' && manifest.main !== '' ? isEsmFile(manifest.main) : isModule && manifest.main === undefined;
    }

    // Either the paths a package offers, or the conditions of its one entry.
    if (isRecord(main) && Object.keys(main).some((key) => key.startsWith('.'))) {
        if (main['.'] === undefined) {
            return false;
        }

        main = main['.'];
    }

    const target = requireTarget(main);

    // With entries for import and nothing for require, require() finds no file at all.
    return target === undefined ? JSON.stringify(main).includes('"import"') : isEsmFile(target);
}

type Version = [number, number, number];

const compare = (left: Version, right: Version): number => left[0] - right[0] || left[1] - right[1] || left[2] - right[2];

// The lowest version a range such as ^18.18.0 || >=20 allows. Nothing when the range is not understood.
export function minimumNode(range: string): Version | undefined {
    if (range.length > MAX_RANGE_LENGTH) {
        return undefined;
    }

    let lowest: Version | undefined;

    for (const alternative of range.split('||')) {
        // In 14 - 18 only the first is a lower bound.
        const words = alternative.replace(/\s+-\s+.*$/, '').replace(/([<>=^~])\s+/g, '$1').trim().split(/\s+/);
        let bound: Version = [0, 0, 0];

        for (const word of words) {
            if (word === '' || word === '*' || word === 'x' || word.startsWith('<')) {
                continue;
            }

            const parts = /^(?:>=|>|=|\^|~)?v?(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?(?:-[0-9A-Za-z.-]+)?$/.exec(word);

            if (parts === null) {
                return undefined;
            }

            const version: Version = [Number(parts[1]), Number(parts[2]) || 0, Number(parts[3]) || 0];

            bound = compare(version, bound) > 0 ? version : bound;
        }

        lowest = lowest === undefined || compare(bound, lowest) < 0 ? bound : lowest;
    }

    return lowest;
}

const written = ([major, minor, patch]: Version): string => patch > 0 ? `${major}.${minor}.${patch}` : minor > 0 ? `${major}.${minor}` : `${major}`;

export function describeNodeNeed(needed: string | undefined, project: string | undefined): string | undefined {
    const need = needed === undefined ? undefined : minimumNode(needed);
    const have = project === undefined ? undefined : minimumNode(project);

    if (need === undefined || need[0] === 0) {
        return undefined;
    }

    if (have === undefined) {
        return need[0] >= WORTH_NAMING_MAJOR ? `Needs Node ${written(need)} or newer` : undefined;
    }

    return compare(have, need) < 0 ? `Needs Node ${written(need)} or newer, but your package.json allows Node ${written(have)}` : undefined;
}
