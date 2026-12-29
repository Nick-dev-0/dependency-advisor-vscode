import { readFile, stat } from 'node:fs/promises';
import * as path from 'node:path';
import { MAX_LOCKFILE_BYTES, MAX_MANIFEST_BYTES, parseNpmLockfile, parseNpmManifest } from './npm-lockfile';
import type { NpmLockfile, NpmManifest } from './npm-lockfile';
import { createNpmProject } from './npm-project-context';
import type { NpmProject } from './npm-project-context';

// npm uses the shrinkwrap file when a folder has both.
const LOCKFILE_NAMES = ['npm-shrinkwrap.json', 'package-lock.json'];
const OTHER_LOCKFILES: Array<[string, string]> = [['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'Yarn']];
const MAX_PROJECTS = 200;

export interface NpmPackageFile {
    packageFile: string;
    // The workspace folder that holds it. Nothing above it is looked at.
    root: string;
}

export interface NpmProblem {
    file: string;
    message: string;
    needsInstall: boolean;
}

export interface NpmReadResult {
    projects: Array<NpmProject & { packageFile: string }>;
    problems: NpmProblem[];
    notes: string[];
}

interface FoundLockfile {
    name: string;
    folder: string;
    lockfile: NpmLockfile;
}

// Nothing when there is no file. The size is checked first, and only a normal file is read.
async function readLimited(file: string, maxBytes: number): Promise<{ text: string } | 'too-large' | undefined> {
    try {
        const details = await stat(file);

        if (!details.isFile()) {
            return undefined;
        }

        return details.size > maxBytes ? 'too-large' : { text: await readFile(file, 'utf8') };
    } catch {
        return undefined;
    }
}

async function exists(file: string): Promise<boolean> {
    try {
        return (await stat(file)).isFile();
    } catch {
        return false;
    }
}

async function readManifest(packageFile: string): Promise<NpmManifest | undefined> {
    const read = await readLimited(packageFile, MAX_MANIFEST_BYTES);

    return read === undefined || read === 'too-large' ? undefined : parseNpmManifest(read.text);
}

// The folder and the folders above it, up to the workspace folder.
function foldersUpTo(directory: string, root: string): string[] {
    const folders = [directory];

    for (let current = directory; path.relative(root, current) !== '' && path.dirname(current) !== current;) {
        current = path.dirname(current);
        folders.push(current);
    }

    return folders;
}

// True when at least one package.json declares a dependency. A package.json that only holds scripts is not a project.
export async function hasNpmDependencies(packageFiles: readonly string[]): Promise<boolean> {
    for (const packageFile of packageFiles) {
        if (((await readManifest(packageFile))?.declared.size ?? 0) > 0) {
            return true;
        }
    }

    return false;
}

export async function readNpmProjects(files: readonly NpmPackageFile[]): Promise<NpmReadResult> {
    const lockfiles = new Map<string, FoundLockfile | undefined>();
    const result: NpmReadResult = { projects: [], problems: [], notes: [] };
    const reported = new Set<string>();

    const report = (file: string, message: string, needsInstall = false): void => {
        if (!reported.has(`${file} ${message}`)) {
            reported.add(`${file} ${message}`);
            result.problems.push({ file, message, needsInstall });
        }
    };

    const findLockfile = async (directory: string): Promise<FoundLockfile | undefined> => {
        if (!lockfiles.has(directory)) {
            let found: FoundLockfile | undefined;

            for (const name of LOCKFILE_NAMES) {
                const read = await readLimited(path.join(directory, name), MAX_LOCKFILE_BYTES);

                if (read !== undefined) {
                    found = { name, folder: directory, lockfile: read === 'too-large' ? { ok: false, problem: 'The lockfile is too large to read.' } : parseNpmLockfile(read.text) };
                    break;
                }
            }

            lockfiles.set(directory, found);
        }

        return lockfiles.get(directory);
    };

    const sorted = [...files].sort((left, right) => left.packageFile.localeCompare(right.packageFile));

    if (sorted.length > MAX_PROJECTS) {
        result.notes.push(`Only the first ${MAX_PROJECTS} package.json files were read.`);
    }

    for (const { packageFile, root } of sorted.slice(0, MAX_PROJECTS)) {
        const directory = path.dirname(packageFile);
        const folders = foldersUpTo(directory, root);
        let found: (FoundLockfile & { key: string }) | undefined;
        let brokenAbove = false;

        // A lockfile further up that lists this folder wins, which is how npm workspaces work.
        for (const folder of folders.slice(1)) {
            const above = await findLockfile(folder);
            const key = path.relative(folder, directory).split(path.sep).join('/');

            if (above?.lockfile.ok === false) {
                brokenAbove = true;
            } else if (above?.lockfile.ok && above.lockfile.entries.has(key)) {
                found = { ...above, key };
                break;
            }
        }

        const own = found === undefined ? await findLockfile(directory) : undefined;

        if (own !== undefined) {
            found = { ...own, key: '' };
        }

        const manifest = await readManifest(packageFile);

        if (manifest === undefined) {
            report(packageFile, 'package.json could not be read.');
            continue;
        }

        if (found !== undefined) {
            if (!found.lockfile.ok) {
                report(packageFile, found.lockfile.problem);
            } else if (manifest.declared.size > 0) {
                result.projects.push({ packageFile, ...createNpmProject({ manifest, folderName: path.basename(directory), entries: found.lockfile.entries, projectKey: found.key, lockfileName: found.name, lockfileFolder: found.folder }) });
            } else {
                result.notes.push(`${packageFile} declares no dependencies.`);
            }

            continue;
        }

        if (manifest.declared.size === 0 || brokenAbove) {
            continue;
        }

        let other: string | undefined;
        // npm install has to run where the workspaces are declared, not in a member.
        let installFile = packageFile;

        for (const folder of folders) {
            for (const [name, tool] of OTHER_LOCKFILES) {
                if (other === undefined && await exists(path.join(folder, name))) {
                    other = tool;
                }
            }

            const above = path.join(folder, 'package.json');

            if (folder !== directory && (await readManifest(above))?.hasWorkspaces) {
                installFile = above;
            }
        }

        if (other !== undefined) {
            report(packageFile, `${other} projects are not supported yet.`);
        } else if (installFile !== packageFile && await findLockfile(path.dirname(installFile)) !== undefined) {
            report(packageFile, 'The lockfile of the workspace does not list this folder yet. Run npm install, then inspect again.', true);
        } else {
            report(installFile, 'There is no package-lock.json. Run npm install in this folder, then inspect again.', true);
        }
    }

    return result;
}
