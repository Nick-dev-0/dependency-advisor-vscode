import { readFile, stat } from 'node:fs/promises';
import * as path from 'node:path';
import type { NpmLicenses } from '../models/project-context';
import { MAX_MANIFEST_BYTES, readNpmLicenses } from '../npm/npm-lockfile';
import type { ProjectDependencyRef } from '../security/project-dependencies';
import { levelOfLicenses } from './license-check';
import type { CheckedLicense, ProjectLicense } from './license-check';

// The folder comes from the lockfile, so it must stay inside the folder of the lockfile.
function installedManifest(root: string, folder: string): string | undefined {
    const parts = folder.split('/');

    return parts.every((part) => part !== '' && part !== '..' && part !== '.' && !/[\\:]/.test(part))
        ? path.join(root, ...parts, 'package.json')
        : undefined;
}

async function readInstalledLicenses(root: string, folder: string): Promise<string[]> {
    const file = installedManifest(root, folder);

    if (file === undefined) {
        return [];
    }

    try {
        const details = await stat(file);

        if (!details.isFile() || details.size > MAX_MANIFEST_BYTES) {
            return [];
        }

        const source: unknown = JSON.parse(await readFile(file, 'utf8'));

        return typeof source === 'object' && source !== null ? readNpmLicenses(source as Record<string, unknown>) : [];
    } catch {
        // It is not installed, or cannot be read.
        return [];
    }
}

// Nothing is sent anywhere. The licenses come from the lockfile and, where it has none, from the installed package.
export async function readNpmLicenseChecks(refs: readonly ProjectDependencyRef[], declared: NpmLicenses): Promise<CheckedLicense[]> {
    const checked: CheckedLicense[] = [];

    for (const ref of refs) {
        const known = declared.packages.get(`${ref.artifactId}@${ref.version}`);
        const licenses = known === undefined ? []
            : known.licenses.length > 0 ? [...known.licenses] : await readInstalledLicenses(declared.root, known.folder);
        const level = levelOfLicenses(licenses);

        checked.push({ ref, licenses, ...(level === undefined ? {} : { level }), failed: false });
    }

    return checked;
}

// Used when the project has no license file.
export function npmProjectLicense(licenses: readonly string[]): ProjectLicense | undefined {
    const level = levelOfLicenses(licenses);

    return level === undefined ? undefined : { name: licenses.join(', '), level, ids: [...licenses] };
}
