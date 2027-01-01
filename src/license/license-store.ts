// Keeps what a license check found for Maven and Gradle libraries, so an SBOM export can state it
// without sending anything. The license of a released version does not change.
import type { StateStore } from '../ai/ai-consent';
import type { ProjectDependencyRef } from '../security/project-dependencies';
import type { CheckedLicense } from './license-check';

const STORE_KEY = 'dependencyAdvisor.knownLicenses';
const MAX_LIBRARIES = 5_000;
const MAX_LICENSES = 8;
const MAX_LENGTH = 300;

function keyOf({ groupId, artifactId, version }: ProjectDependencyRef): string {
    return `${groupId}:${artifactId}@${version}`;
}

// Stored data is checked again, like any other file.
function readStore(state: StateStore): Map<string, string[]> {
    const stored = state.get<unknown>(STORE_KEY, undefined);
    const entries = typeof stored === 'object' && stored !== null && !Array.isArray(stored) ? Object.entries(stored) : [];

    return new Map(entries.filter((entry): entry is [string, string[]] => Array.isArray(entry[1])
        && entry[1].length <= MAX_LICENSES && entry[1].every((license) => typeof license === 'string' && license.length <= MAX_LENGTH)));
}

export async function rememberLicenses(state: StateStore, checked: readonly CheckedLicense[]): Promise<void> {
    const known = readStore(state);

    for (const { ref, licenses, failed } of checked) {
        // deps.dev says non-standard when it cannot name a license, which states nothing.
        const named = licenses.filter((license) => license !== 'non-standard' && license.length <= MAX_LENGTH).slice(0, MAX_LICENSES);

        if (!failed && named.length > 0) {
            // Added again at the end, so the libraries checked longest ago are dropped first.
            known.delete(keyOf(ref));
            known.set(keyOf(ref), named);
        }
    }

    await state.update(STORE_KEY, Object.fromEntries([...known].slice(-MAX_LIBRARIES)));
}

export function knownLicenses(state: StateStore, refs: readonly ProjectDependencyRef[]): Map<string, readonly string[]> {
    const known = readStore(state);

    return new Map(refs.flatMap((ref): Array<[string, string[]]> => {
        const licenses = known.get(keyOf(ref));

        return licenses === undefined ? [] : [[keyOf(ref), licenses]];
    }));
}
