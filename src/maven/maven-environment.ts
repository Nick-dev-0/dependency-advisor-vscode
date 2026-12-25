import { access, constants, stat } from 'node:fs/promises';
import * as path from 'node:path';

export interface MavenEnvironment {
    source: 'setting' | 'wrapper' | 'global';
    executable: string;
    // From the person's settings. They go on every Maven run.
    extraArguments?: readonly string[];
    version?: string;
}

async function isFile(filePath: string): Promise<boolean> {
    try {
        return (await stat(filePath)).isFile();
    } catch {
        return false;
    }
}

async function isExecutableFile(filePath: string): Promise<boolean> {
    try {
        const fileStats = await stat(filePath);

        if (!fileStats.isFile()) {
            return false;
        }

        if (process.platform !== 'win32') {
            await access(filePath, constants.X_OK);
        }

        return true;
    } catch {
        return false;
    }
}

export async function findMavenWrapper(projectDirectory: string, workspaceRoot: string): Promise<MavenEnvironment | undefined> {
    const rootDirectory = path.resolve(workspaceRoot);
    let currentDirectory = path.resolve(projectDirectory);

    const relativePath = path.relative(rootDirectory, currentDirectory);

    if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
        return undefined;
    }

    const wrapperScript = process.platform === 'win32' ? 'mvnw.cmd' : 'mvnw';

    while (true) {
        const executable = path.join(currentDirectory, wrapperScript);
        const propertiesFile = path.join(currentDirectory, '.mvn', 'wrapper', 'maven-wrapper.properties');

        const wrapperExists = await isExecutableFile(executable);
        const propertiesExist = await isFile(propertiesFile);

        if (wrapperExists && propertiesExist) {
            return {
                source: 'wrapper',
                executable
            };
        }

        if (currentDirectory === rootDirectory) {
            break;
        }

        const parentDirectory = path.dirname(currentDirectory);

        if (parentDirectory === currentDirectory) {
            break;
        }

        currentDirectory = parentDirectory;
    }

    return undefined;
}

export async function findGlobalMaven(searchPath: string | undefined = process.env.PATH): Promise<MavenEnvironment | undefined> {
    if (!searchPath) {
        return undefined;
    }

    const directories = searchPath.split(path.delimiter);

    const executableNames = process.platform === 'win32'
        ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').map((extension) => `mvn${extension.toLowerCase()}`) : ['mvn'];

    for (const directoryEntry of directories) {
        const directory = directoryEntry.trim().replace(/^"(.*)"$/, '$1');

        if (!directory) {
            continue;
        }

        for (const executableName of executableNames) {
            const executable = path.join(directory, executableName);

            if (await isExecutableFile(executable)) {
                return {
                    source: 'global',
                    executable
                };
            }
        }
    }

    return undefined;
}

export interface MavenSettings {
    path?: string;
    extraArguments?: readonly string[];
}

// A path from the settings has to be a full path to a file that can be run.
export async function findConfiguredExecutable(configuredPath: string): Promise<string | undefined> {
    const executable = configuredPath.trim().replace(/^"(.*)"$/, '$1');

    return path.isAbsolute(executable) && await isExecutableFile(executable) ? executable : undefined;
}

// A path from the settings wins and nothing else is tried when it is wrong, so the person notices the mistake.
export async function findMavenEnvironment(projectDirectory: string, workspaceRoot: string, searchPath: string | undefined = process.env.PATH, settings: MavenSettings = {}): Promise<MavenEnvironment | undefined> {
    let environment: MavenEnvironment | undefined;

    if (settings.path?.trim()) {
        const executable = await findConfiguredExecutable(settings.path);

        environment = executable === undefined ? undefined : { source: 'setting', executable };
    } else {
        environment = await findMavenWrapper(projectDirectory, workspaceRoot) ?? await findGlobalMaven(searchPath);
    }

    const extraArguments = (settings.extraArguments ?? []).filter((argument) => typeof argument === 'string' && argument.trim() !== '');

    return environment === undefined || extraArguments.length === 0 ? environment : { ...environment, extraArguments };
}
