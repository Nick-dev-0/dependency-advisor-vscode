import { readFile, stat } from 'node:fs/promises';
import * as path from 'node:path';
import { MAX_LOCKFILE_BYTES, MAX_MANIFEST_BYTES, parseNpmLockfile, parseNpmManifest } from './npm-lockfile';
import type { NpmLockfile, NpmManifest } from './npm-lockfile';
import { createNpmProject } from './npm-project-context';
import type { NpmProject } from './npm-project-context';
import { isBerryLockfile, parseBerryLockfile } from './yarn-berry-lockfile';
import type { BerryLockfile } from './yarn-berry-lockfile';
import { createBerryProject } from './yarn-berry-project-context';
import { parseYarnLockfile } from './yarn-lockfile';
import type { YarnLockfile } from './yarn-lockfile';
import { createYarnProject } from './yarn-project-context';
import { readFolderManifests, readYarnFolders } from './yarn-workspace';
import { parsePnpmLockfile } from './pnpm-lockfile';
import type { PnpmLockfile } from './pnpm-lockfile';
import { createPnpmProject } from './pnpm-project-context';

// npm uses the shrinkwrap file when a folder has both.
const NPM_LOCKFILE_NAMES = ['npm-shrinkwrap.json', 'package-lock.json'];
const PNPM_LOCKFILE_NAME = 'pnpm-lock.yaml';
const PNPM_WORKSPACE_NAME = 'pnpm-workspace.yaml';
const YARN_LOCKFILE_NAME = 'yarn.lock';
// Settings files that only Yarn reads.
const YARN_SETTINGS_NAMES = ['.yarnrc', '.yarnrc.yml'];
const TOO_LARGE = { ok: false as const, problem: 'The lockfile is too large to read.' };
const MAX_PROJECTS = 200;

type Tool = 'npm' | 'pnpm' | 'yarn';

// What each tool leaves in node_modules after installing.
const INSTALL_MARKERS: Record<Tool, string> = { npm: '.package-lock.json', pnpm: '.modules.yaml', yarn: '.yarn-integrity' };

export interface NpmPackageFile {
    packageFile: string;
    // The workspace folder that holds it. Nothing above it is looked at.
    root: string;
}

export interface NpmProblem {
    file: string;
    message: string;
    needsInstall: boolean;
    // The tool whose install command would help.
    tool: Tool;
}

export interface NpmReadResult {
    projects: Array<NpmProject & { packageFile: string }>;
    problems: NpmProblem[];
    notes: string[];
}

type FoundLockfile = { name: string; folder: string } & (
    | { tool: 'npm'; lockfile: NpmLockfile }
    | { tool: 'pnpm'; lockfile: PnpmLockfile }
    | { tool: 'yarn'; lockfile: YarnLockfile | BerryLockfile; members: ReadonlyMap<string, NpmManifest>; linked: ReadonlyMap<string, NpmManifest> }
);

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

function listsFolder(found: FoundLockfile, key: string): boolean {
    if (found.tool === 'npm') {
        return found.lockfile.ok && found.lockfile.entries.has(key);
    }

    if (found.tool === 'pnpm') {
        return found.lockfile.ok && found.lockfile.importers.has(key);
    }

    return found.lockfile.ok && (key === '' || ('format' in found.lockfile ? found.lockfile.workspaces.has(key) : found.members.has(key)));
}

// For a folder with lockfiles of several tools. The one that package.json names wins, then one that installed node_modules.
async function preferredTool(directory: string, tools: readonly Tool[]): Promise<Tool> {
    const named = (await readManifest(path.join(directory, 'package.json')))?.packageManager;
    const match = tools.find((tool) => tool === named);

    if (match !== undefined) {
        return match;
    }

    for (const tool of tools) {
        if (await exists(path.join(directory, 'node_modules', INSTALL_MARKERS[tool]))) {
            return tool;
        }
    }

    return tools[0];
}

// Folders that a pnpm or Yarn lockfile uses as packages without listing them as projects.
function localPackageFolders(found: FoundLockfile): Set<string> {
    const folders = new Set<string>();

    if (found.tool === 'pnpm' && found.lockfile.ok) {
        for (const { directory } of found.lockfile.packages.values()) {
            if (directory !== undefined) {
                folders.add(path.resolve(found.folder, directory));
            }
        }

        for (const [importer, { direct }] of found.lockfile.importers) {
            for (const { ref } of direct.values()) {
                if (ref.startsWith('link:')) {
                    folders.add(path.resolve(found.folder, importer, ref.slice('link:'.length)));
                }
            }
        }
    }

    if (found.tool === 'yarn' && found.lockfile.ok) {
        const local = 'format' in found.lockfile ? [...found.lockfile.entries.values()] : [...found.lockfile.folders.values()].flat();

        for (const { directory } of local) {
            if (directory !== undefined) {
                folders.add(path.resolve(found.folder, directory));
            }
        }
    }

    return folders;
}

// The names of the workspace folders, which the lockfile of pnpm does not hold. Nothing outside its folder is read.
async function readImporterNames(folder: string, importers: Iterable<string>): Promise<Map<string, string>> {
    const names = new Map<string, string>();

    for (const importer of [...importers].slice(0, MAX_PROJECTS)) {
        const directory = path.resolve(folder, importer);
        const relative = path.relative(folder, directory);

        if (relative.startsWith('..') || path.isAbsolute(relative)) {
            continue;
        }

        const name = (await readManifest(path.join(directory, 'package.json')))?.name;

        if (name !== undefined) {
            names.set(importer, name);
        }
    }

    return names;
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
    const importerNames = new Map<string, Map<string, string>>();
    const result: NpmReadResult = { projects: [], problems: [], notes: [] };
    const reported = new Set<string>();

    const report = (file: string, message: string, needsInstall = false, tool: Tool = 'npm'): void => {
        if (!reported.has(`${file} ${message}`)) {
            reported.add(`${file} ${message}`);
            result.problems.push({ file, message, needsInstall, tool });
        }
    };

    const readLockfile = async (directory: string): Promise<FoundLockfile | undefined> => {
        let npmName: string | undefined;

        for (const name of NPM_LOCKFILE_NAMES) {
            if (npmName === undefined && await exists(path.join(directory, name))) {
                npmName = name;
            }
        }

        const names: Array<[Tool, string]> = [];

        if (npmName !== undefined) {
            names.push(['npm', npmName]);
        }

        for (const [tool, name] of [['pnpm', PNPM_LOCKFILE_NAME], ['yarn', YARN_LOCKFILE_NAME]] as const) {
            if (await exists(path.join(directory, name))) {
                names.push([tool, name]);
            }
        }

        if (names.length === 0) {
            return undefined;
        }

        const tool = names.length === 1 ? names[0][0] : await preferredTool(directory, names.map(([each]) => each));
        const name = names.find(([each]) => each === tool)?.[1] ?? '';
        const read = await readLimited(path.join(directory, name), MAX_LOCKFILE_BYTES);

        if (read === undefined) {
            return undefined;
        }

        if (names.length > 1) {
            const all = names.map(([, each]) => each);

            const list = all.length === 2 ? `both ${all[0]} and ${all[1]}` : `${all[0]}, ${all[1]} and ${all[2]}`;

            result.notes.push(`${directory} has ${list}. ${name} was read.`);
        }

        const common = { name, folder: directory };

        if (tool === 'npm') {
            return { ...common, tool, lockfile: read === 'too-large' ? TOO_LARGE : parseNpmLockfile(read.text) };
        }

        if (tool === 'pnpm') {
            return { ...common, tool, lockfile: read === 'too-large' ? TOO_LARGE : parsePnpmLockfile(read.text) };
        }

        const lockfile = read === 'too-large' ? TOO_LARGE
            : isBerryLockfile(read.text) ? parseBerryLockfile(read.text) : parseYarnLockfile(read.text);
        const none = new Map<string, NpmManifest>();

        if (!lockfile.ok) {
            return { ...common, tool, lockfile, members: none, linked: none };
        }

        // Newer lockfiles list the workspace folders, older ones leave that to package.json.
        const folders = 'format' in lockfile
            ? { members: await readFolderManifests(directory, lockfile.workspaces.keys(), readManifest, MAX_PROJECTS), linked: none }
            : await readYarnFolders(directory, lockfile, readManifest, MAX_PROJECTS);

        return { ...common, tool, lockfile, ...folders };
    };

    const findLockfile = async (directory: string): Promise<FoundLockfile | undefined> => {
        if (!lockfiles.has(directory)) {
            lockfiles.set(directory, await readLockfile(directory));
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
        let usedAsPackage = false;

        // A lockfile further up that lists this folder wins, which is how workspaces work.
        for (const folder of folders.slice(1)) {
            const above = await findLockfile(folder);
            const key = path.relative(folder, directory).split(path.sep).join('/');

            if (above?.lockfile.ok === false) {
                brokenAbove = true;
            } else if (above !== undefined && listsFolder(above, key)) {
                found = { ...above, key };
                break;
            } else if (above !== undefined) {
                usedAsPackage ||= localPackageFolders(above).has(directory);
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
                report(packageFile, found.lockfile.problem, false, found.tool);
            } else if (manifest.declared.size === 0) {
                result.notes.push(`${packageFile} declares no dependencies.`);
            } else if (!listsFolder(found, found.key) && found.tool !== 'npm') {
                report(packageFile, `${found.name} does not list this folder. Run ${found.tool} install, then inspect again.`, true, found.tool);
            } else {
                const common = { manifest, folderName: path.basename(directory), projectKey: found.key, lockfileName: found.name, lockfileFolder: found.folder };
                let project: NpmProject;

                if (found.tool === 'npm') {
                    project = createNpmProject({ ...common, entries: found.lockfile.entries });
                } else if (found.tool === 'yarn') {
                    const { lockfile, members, linked } = found;

                    if ('format' in lockfile) {
                        const resolutions = (await readManifest(path.join(found.folder, 'package.json')))?.resolutions ?? [];

                        project = createBerryProject({ ...common, lockfile, members, resolutions });
                    } else {
                        project = createYarnProject({ ...common, lockfile, members, linked });
                    }
                } else {
                    const names = importerNames.get(found.folder) ?? await readImporterNames(found.folder, found.lockfile.importers.keys());

                    importerNames.set(found.folder, names);
                    project = createPnpmProject({ ...common, lockfile: found.lockfile, importerNames: names });
                }

                result.projects.push({ packageFile, ...project });
            }

            continue;
        }

        if (manifest.declared.size > 0 && usedAsPackage) {
            result.notes.push(`${packageFile} is a local package of another project and is read as part of it.`);
            continue;
        }

        if (manifest.declared.size === 0 || brokenAbove) {
            continue;
        }

        // Installing has to run where the workspaces are declared, not in a member.
        let installFile = packageFile;
        // The nearest folder that says which tool is used. A settings file of Yarn counts only when nothing else does.
        let named: Tool | undefined;
        let hasYarnSettings = false;

        for (const folder of folders) {
            const above = path.join(folder, 'package.json');
            const parent = await readManifest(above);

            if (folder !== directory && parent?.hasWorkspaces) {
                installFile = above;
            }

            const pnpmWorkspace = await exists(path.join(folder, PNPM_WORKSPACE_NAME));

            if (pnpmWorkspace) {
                installFile = above;
            }

            // A lockfile further up does not list this folder, but it says which tool is used here.
            if (named === undefined) {
                if (pnpmWorkspace || parent?.packageManager === 'pnpm' || await exists(path.join(folder, PNPM_LOCKFILE_NAME))) {
                    named = 'pnpm';
                } else if (parent?.packageManager === 'yarn' || await exists(path.join(folder, YARN_LOCKFILE_NAME))) {
                    named = 'yarn';
                } else if (parent?.packageManager === 'npm') {
                    named = 'npm';
                }
            }

            for (const name of YARN_SETTINGS_NAMES) {
                hasYarnSettings ||= await exists(path.join(folder, name));
            }
        }

        const tool: Tool = named ?? (hasYarnSettings ? 'yarn' : 'npm');

        if (installFile !== packageFile && await findLockfile(path.dirname(installFile)) !== undefined) {
            report(packageFile, `The lockfile of the workspace does not list this folder yet. Run ${tool} install, then inspect again.`, true, tool);
        } else {
            const missing = { npm: 'package-lock.json', pnpm: PNPM_LOCKFILE_NAME, yarn: YARN_LOCKFILE_NAME }[tool];

            report(installFile, `There is no ${missing}. Run ${tool} install in this folder, then inspect again.`, true, tool);
        }
    }

    return result;
}
