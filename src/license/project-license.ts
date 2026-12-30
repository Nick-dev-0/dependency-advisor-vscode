import { readFile, stat } from 'node:fs/promises';
import * as path from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import { detectProjectLicense, levelOfLicenses } from './license-check';
import type { ProjectLicense } from './license-check';
import { matchLicense } from './pom-license';

const LICENSE_FILES = ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'COPYING'];
const MAX_LICENSE_BYTES = 200_000;
const MAX_POM_BYTES = 2_000_000;

const xmlParser = new XMLParser({ processEntities: false, parseTagValue: false });

async function readSmallFile(file: string, maxBytes: number): Promise<string | undefined> {
    try {
        const details = await stat(file);

        return details.isFile() && details.size <= maxBytes ? await readFile(file, 'utf8') : undefined;
    } catch {
        return undefined;
    }
}

// The folder of the build file and each one above it, up to the workspace folder.
function foldersUpTo(directory: string, root: string): string[] {
    const folders = [directory];

    for (let current = directory; path.relative(root, current) !== '' && path.dirname(current) !== current;) {
        current = path.dirname(current);
        folders.push(current);
    }

    return folders;
}

// The POM license names rarely carry an exact identifier, so the GPL version is read from the text.
function declaredId(name: unknown, url: unknown): string | undefined {
    const text = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;
    const id = matchLicense(text(name), text(url))?.id;

    if (id !== 'GPL-3.0' && id !== 'AGPL-3.0') {
        return id;
    }

    const words = `${text(name) ?? ''} ${text(url) ?? ''}`;

    if (/(version ?|v|gpl[- ]?)3/i.test(words)) {
        return id;
    }

    if (/(version ?|v|gpl[- ]?)2/i.test(words)) {
        return /or (any )?later/i.test(words) ? 'GPL-2.0-or-later' : 'GPL-2.0';
    }

    // A GPL with no version is kept as such, which is enough to know how much it asks.
    return id === 'GPL-3.0' ? 'GPL-1.0-or-later' : id;
}

async function readPomLicense(folders: readonly string[]): Promise<ProjectLicense | undefined> {
    for (const folder of folders) {
        const text = await readSmallFile(path.join(folder, 'pom.xml'), MAX_POM_BYTES);

        if (text === undefined) {
            continue;
        }

        let declared: Array<{ name?: unknown; url?: unknown }>;

        try {
            declared = [xmlParser.parse(text)?.project?.licenses?.license ?? []].flat();
        } catch {
            continue;
        }

        const ids = declared.map((license) => declaredId(license?.name, license?.url));

        if (ids.length > 0) {
            const known = ids.filter((id): id is string => id !== undefined);
            const level = known.length === ids.length ? levelOfLicenses(known) : undefined;

            return level === undefined ? undefined : { name: known.join(', '), level, ids: known };
        }
    }

    return undefined;
}

// A license file comes first. The declared license, from package.json or a POM, is used when there is
// no file, and tells which GPL version is meant when the file does not.
export async function readProjectLicense(buildFile: string, root: string, declared?: ProjectLicense): Promise<ProjectLicense | undefined> {
    const folders = foldersUpTo(path.dirname(buildFile), root);
    const stated = declared ?? (path.basename(buildFile) === 'pom.xml' ? await readPomLicense(folders) : undefined);

    for (const folder of folders) {
        for (const name of LICENSE_FILES) {
            const text = await readSmallFile(path.join(folder, name), MAX_LICENSE_BYTES);

            if (text === undefined) {
                continue;
            }

            const detected = detectProjectLicense(text);

            return detected !== undefined && stated !== undefined && detected.level === stated.level && stated.ids.length > 0
                ? { ...detected, ids: stated.ids }
                : detected ?? stated;
        }
    }

    return stated;
}
