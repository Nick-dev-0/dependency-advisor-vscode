// Matching for the folders a person wants left out of the inspection. Nothing here reads a file.
export const MAX_EXCLUDED_PATTERNS = 100;
const MAX_PATTERN_LENGTH = 200;

// Each pattern as its folder names. A name alone matches a folder of that name anywhere, and a path is
// read from the top of the workspace folder. The value comes from settings, so it is checked.
export function parseExcludedFolders(value: unknown): string[][] {
    if (!Array.isArray(value)) {
        return [];
    }

    return (value as unknown[]).slice(0, MAX_EXCLUDED_PATTERNS).flatMap((entry) => {
        if (typeof entry !== 'string' || entry.length > MAX_PATTERN_LENGTH) {
            return [];
        }

        const names = entry.trim().replace(/\\/g, '/').split('/').filter((name) => name !== '' && name !== '.');

        // Everything below an excluded folder is left out anyway, so a trailing ** adds nothing.
        while (names[names.length - 1] === '**') {
            names.pop();
        }

        if (names.length === 0 || names.includes('..')) {
            return [];
        }

        const fromTop = names.length > 1 || /^\s*\.?[\\/]/.test(entry);
        const pattern = fromTop ? names : ['**', ...names];

        return [pattern.filter((name, index) => name !== '**' || pattern[index - 1] !== '**')];
    });
}

// A * stands for any part of one folder name. Written without a regular expression, so no pattern can be slow.
function matchesName(pattern: string, name: string): boolean {
    let at = 0;
    let star = -1;
    let resume = 0;

    for (let index = 0; index < name.length;) {
        if (pattern[at] === '*') {
            star = at++;
            resume = index;
        } else if (pattern[at] === name[index]) {
            at++;
            index++;
        } else if (star >= 0) {
            at = star + 1;
            index = ++resume;
        } else {
            return false;
        }
    }

    return /^\**$/.test(pattern.slice(at));
}

// True when the folder, or one that holds it, matches the pattern.
function matchesFolder(pattern: readonly string[], folder: readonly string[]): boolean {
    // The places in the folder path that the pattern so far can reach.
    let reached = new Set<number>([0]);

    for (const name of pattern) {
        const next = new Set<number>();

        for (const at of reached) {
            if (name === '**') {
                for (let index = at; index <= folder.length; index++) {
                    next.add(index);
                }
            } else if (at < folder.length && matchesName(name, folder[at])) {
                next.add(at + 1);
            }
        }

        reached = next;
    }

    return reached.size > 0;
}

// relativeFolder is the folder of a build file, seen from the workspace folder, with either kind of slash.
export function isInExcludedFolder(relativeFolder: string, patterns: readonly string[][], ignoreCase: boolean): boolean {
    const fold = (text: string): string => ignoreCase ? text.toLowerCase() : text;
    const folder = fold(relativeFolder).split(/[\\/]/).filter((name) => name !== '' && name !== '.');

    // The top of the workspace folder itself is never left out.
    return folder.length > 0 && patterns.some((pattern) => matchesFolder(pattern.map(fold), folder));
}
