const PRE_RELEASE_WORDS = new Set([
    'alpha', 'beta', 'rc', 'cr', 'm', 'milestone', 'snapshot', 'preview', 'pre',
    'dev', 'ea', 'a', 'b', 'candidate', 'nightly', 'incubating'
]);

export interface VersionWithTimestamp {
    version: string;
    timestamp?: number;
}

function tokenize(version: string): string[] {
    return version.toLowerCase().split(/[.\-_+]+/).flatMap((part) => part.match(/\d+|[a-z]+/g) ?? []);
}

export function isPreReleaseVersion(version: string): boolean {
    return tokenize(version).some((token) => PRE_RELEASE_WORDS.has(token));
}

function numericPrefix(version: string): number[] {
    const match = /^\d+(?:\.\d+)*/.exec(version.trim());

    return match === null ? [] : match[0].split('.').map(Number);
}

// Only meant for ordering released versions of one artifact. Qualifiers such as jre or sp1 are compared as text.
export function compareVersions(left: string, right: string): number {
    const leftNumbers = numericPrefix(left);
    const rightNumbers = numericPrefix(right);
    const length = Math.max(leftNumbers.length, rightNumbers.length);

    for (let index = 0; index < length; index++) {
        const difference = (leftNumbers[index] ?? 0) - (rightNumbers[index] ?? 0);

        if (difference !== 0) {
            return difference < 0 ? -1 : 1;
        }
    }

    const leftQualifier = left.trim().slice(leftNumbers.join('.').length).toLowerCase();
    const rightQualifier = right.trim().slice(rightNumbers.join('.').length).toLowerCase();

    if (leftQualifier === rightQualifier) {
        return 0;
    }

    return leftQualifier < rightQualifier ? -1 : 1;
}

export function pickNewestStableVersion(versions: readonly VersionWithTimestamp[]): string | undefined {
    let newest: VersionWithTimestamp | undefined;

    for (const candidate of versions) {
        if (isPreReleaseVersion(candidate.version)) {
            continue;
        }

        if (newest === undefined) {
            newest = candidate;
            continue;
        }

        const order = compareVersions(candidate.version, newest.version);

        if (order > 0 || (order === 0 && (candidate.timestamp ?? 0) > (newest.timestamp ?? 0))) {
            newest = candidate;
        }
    }

    return newest?.version;
}
