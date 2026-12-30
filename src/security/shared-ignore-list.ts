import { readFile, stat } from 'node:fs/promises';
import * as path from 'node:path';
import { isPackageName } from '../npm/npm-lockfile';
import { isValidCoordinatePart } from '../recommend/candidate-retrieval';
import { findingKey, MAX_IGNORED_FINDINGS } from './ignored-findings';
import type { IgnoredFinding } from './ignored-findings';
import { isValidVulnerabilityId } from './osv-client';

// A file a team keeps next to its code. The person writes it. The extension only ever reads it.
export const SHARED_IGNORE_FILE = '.dependency-advisor.json';
export const MAX_SHARED_IGNORE_BYTES = 256 * 1024;

export interface SharedIgnoreList {
    findings: IgnoredFinding[];
    // What the person should be told about the file, for example that entries were skipped.
    notes: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// A library is written the way results name it. Maven and Gradle use group:artifact, npm uses the package name.
function readLibrary(value: string): Pick<IgnoredFinding, 'groupId' | 'artifactId'> | undefined {
    const parts = value.split(':');

    if (parts.length === 2) {
        const [groupId, artifactId] = parts;

        return isValidCoordinatePart(groupId) && isValidCoordinatePart(artifactId) ? { groupId, artifactId } : undefined;
    }

    return isPackageName(value) ? { groupId: '', artifactId: value } : undefined;
}

function unreadable(reason: string): SharedIgnoreList {
    return { findings: [], notes: [`${SHARED_IGNORE_FILE} was not used. ${reason}`] };
}

export function parseSharedIgnoreList(text: string): SharedIgnoreList {
    let raw: unknown;

    try {
        // Some Windows editors start a file with a byte order mark.
        raw = JSON.parse(text.replace(/^\uFEFF/, '')) as unknown;
    } catch {
        return unreadable('It is not valid JSON.');
    }

    if (!isRecord(raw) || !Array.isArray(raw.ignore)) {
        return unreadable('It needs a list called ignore.');
    }

    const entries = raw.ignore as unknown[];

    if (entries.length > MAX_IGNORED_FINDINGS) {
        return unreadable(`It has more than ${MAX_IGNORED_FINDINGS} entries.`);
    }

    const findings = new Map<string, IgnoredFinding>();
    let incomplete = 0;
    let malicious = 0;

    for (const entry of entries) {
        const library = isRecord(entry) && typeof entry.library === 'string' ? readLibrary(entry.library.trim()) : undefined;
        const id = isRecord(entry) && typeof entry.id === 'string' ? entry.id.trim() : undefined;

        if (library === undefined || id === undefined || !isValidVulnerabilityId(id)) {
            incomplete++;
        } else if (id.toUpperCase().startsWith('MAL-')) {
            // A file that arrives with a project must not be able to hide that one of its packages is malware.
            malicious++;
        } else {
            findings.set(findingKey({ ...library, id }), { ...library, id });
        }
    }

    const notes: string[] = [];

    if (incomplete > 0) {
        notes.push(`${incomplete} ${incomplete === 1 ? 'entry' : 'entries'} in ${SHARED_IGNORE_FILE} could not be used. Each one needs a library and an id.`);
    }

    if (malicious > 0) {
        notes.push(`${SHARED_IGNORE_FILE} cannot hide a malicious package report.`);
    }

    return { findings: [...findings.values()], notes };
}

// The file of one workspace folder. An untrusted workspace could use it to hide its own problems, so it waits for trust.
export async function readSharedIgnoreList(folder: string, trusted: boolean): Promise<SharedIgnoreList> {
    const file = path.join(folder, SHARED_IGNORE_FILE);

    try {
        const details = await stat(file);

        if (!trusted) {
            return { findings: [], notes: [`${SHARED_IGNORE_FILE} is not used until you trust this workspace.`] };
        }

        if (!details.isFile()) {
            return unreadable('It is not a file.');
        }

        if (details.size > MAX_SHARED_IGNORE_BYTES) {
            return unreadable('It is too large.');
        }

        return parseSharedIgnoreList(await readFile(file, 'utf8'));
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { findings: [], notes: [] } : unreadable('It could not be read.');
    }
}
