import { access, constants, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { CommandExecutionError, runCommand } from '../process/command-runner';
import type { CommandOptions, CommandResult } from '../process/command-runner';
import type { GradleBuildStyle } from './gradle-project-context';
import { parseGradleReport } from './gradle-report';
import type { GradleBuildReport } from './gradle-report';
import { GRADLE_INIT_SCRIPT, GRADLE_OUTPUT_PROPERTY, GRADLE_REPORT_TASK } from './init-script';

export type CommandRunner = (executable: string, args: readonly string[], options: CommandOptions) => Promise<CommandResult>;

// The first run can download Gradle itself and the dependencies, so this is more generous than the Maven timeout.
const GRADLE_TIMEOUT_MS = 5 * 60_000;
const MAX_REPORT_BYTES = 20 * 1024 * 1024;

export class GradleExecutionError extends Error {
    constructor(message: string, readonly timedOut: boolean) {
        super(message);
        this.name = 'GradleExecutionError';
    }
}

async function isFile(filePath: string): Promise<boolean> {
    try {
        return (await stat(filePath)).isFile();
    } catch {
        return false;
    }
}

async function isRunnable(filePath: string): Promise<boolean> {
    if (!await isFile(filePath)) {
        return false;
    }

    if (process.platform !== 'win32') {
        try {
            await access(filePath, constants.X_OK);
        } catch {
            return false;
        }
    }

    return true;
}

// Looks from the project folder up to the workspace folder, like the Maven wrapper search.
export async function findGradleWrapper(projectDirectory: string, workspaceRoot: string): Promise<string | undefined> {
    const rootDirectory = path.resolve(workspaceRoot);
    let currentDirectory = path.resolve(projectDirectory);
    const relativePath = path.relative(rootDirectory, currentDirectory);

    if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
        return undefined;
    }

    const script = process.platform === 'win32' ? 'gradlew.bat' : 'gradlew';

    while (true) {
        const executable = path.join(currentDirectory, script);

        if (await isRunnable(executable) && await isFile(path.join(currentDirectory, 'gradle', 'wrapper', 'gradle-wrapper.properties'))) {
            return executable;
        }

        if (currentDirectory === rootDirectory) {
            return undefined;
        }

        const parentDirectory = path.dirname(currentDirectory);

        if (parentDirectory === currentDirectory) {
            return undefined;
        }

        currentDirectory = parentDirectory;
    }
}

// Used when a build has no wrapper. Only full paths from PATH count, and never a folder of the workspace,
// so opening a project cannot make its own file run as Gradle.
export async function findInstalledGradle(workspaceRoot: string, searchPath: string | undefined = process.env.PATH): Promise<string | undefined> {
    const names = process.platform === 'win32' ? ['gradle.bat', 'gradle.cmd', 'gradle.exe'] : ['gradle'];

    for (const entry of (searchPath ?? '').split(path.delimiter)) {
        const directory = entry.trim().replace(/^"(.*)"$/, '$1');

        if (!path.isAbsolute(directory)) {
            continue;
        }

        const relative = path.relative(path.resolve(workspaceRoot), path.resolve(directory));

        if (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
            continue;
        }

        for (const name of names) {
            const executable = path.join(directory, name);

            if (await isRunnable(executable)) {
                return executable;
            }
        }
    }

    return undefined;
}

// The build file of the project decides between Kotlin and Groovy. The settings file and the version catalog
// belong to the build as a whole, so they are looked for in the folder of the build, which is the project folder
// unless the project is a module of a larger build.
export async function detectGradleBuildStyle(projectDirectory: string, buildDirectory: string = projectDirectory): Promise<GradleBuildStyle> {
    const [kotlinBuild, groovyBuild, kotlinSettings, catalog] = await Promise.all([
        isFile(path.join(projectDirectory, 'build.gradle.kts')),
        isFile(path.join(projectDirectory, 'build.gradle')),
        isFile(path.join(buildDirectory, 'settings.gradle.kts')),
        isFile(path.join(buildDirectory, 'gradle', 'libs.versions.toml'))
    ]);

    const kotlin = kotlinBuild || (!groovyBuild && kotlinSettings);

    return { dsl: kotlin ? 'kotlin' : 'groovy', versionCatalog: catalog };
}

// Gradle puts the reason after "What went wrong". That text is what the person needs.
export function summarizeGradleFailure(output: string): string {
    const lines = output.split(/\r?\n/);
    const start = lines.findIndex((line) => line.trim() === '* What went wrong:');

    if (start === -1) {
        const lastLine = lines.map((line) => line.trim()).filter((line) => line !== '').pop();

        return lastLine === undefined ? 'Gradle did not give a reason.' : lastLine.slice(0, 300);
    }

    const reason: string[] = [];

    for (const line of lines.slice(start + 1)) {
        if (line.trim() === '' || line.startsWith('* ')) {
            break;
        }

        reason.push(line.trim().replace(/^>\s*/, ''));
    }

    return reason.join(' ').slice(0, 500);
}

// Runs Gradle with an init script that is written to a temporary folder and removed afterwards.
// Nothing in the project is changed.
export async function readGradleReport(gradle: string, projectDirectory: string, run: CommandRunner = runCommand): Promise<GradleBuildReport> {
    const workDirectory = await mkdtemp(path.join(tmpdir(), 'dependency-advisor-'));

    try {
        const scriptPath = path.join(workDirectory, 'advisor.init.gradle');
        const reportPath = path.join(workDirectory, 'report.json');

        await writeFile(scriptPath, GRADLE_INIT_SCRIPT, 'utf8');

        try {
            await run(gradle, [
                '--quiet',
                '--console=plain',
                '--no-configuration-cache',
                '--init-script', scriptPath,
                `-P${GRADLE_OUTPUT_PROPERTY}=${reportPath}`,
                GRADLE_REPORT_TASK
            ], { cwd: projectDirectory, timeoutMs: GRADLE_TIMEOUT_MS, toolName: 'Gradle' });
        } catch (error) {
            if (error instanceof CommandExecutionError) {
                const output = `${error.stderr}\n${error.stdout}`.trim();

                throw new GradleExecutionError(
                    error.timedOut ? 'Gradle took too long and was stopped.' : error.outputTooLarge || output === '' ? error.message : summarizeGradleFailure(output),
                    error.timedOut
                );
            }

            throw error;
        }

        if (!await isFile(reportPath)) {
            throw new GradleExecutionError('Gradle finished but did not write the dependency report.', false);
        }

        if ((await stat(reportPath)).size > MAX_REPORT_BYTES) {
            throw new GradleExecutionError('The Gradle report was larger than expected.', false);
        }

        return parseGradleReport(await readFile(reportPath, 'utf8'));
    } finally {
        await rm(workDirectory, { recursive: true, force: true });
    }
}
