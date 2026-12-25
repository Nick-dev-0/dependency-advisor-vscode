
import { CommandExecutionError, runCommand } from '../process/command-runner';
import type { MavenEnvironment } from './maven-environment';

export interface MavenExecutionResult {
    stdout: string;
    stderr: string;
}

export interface MavenExecutionOptions {
    cwd?: string;
    timeoutMs?: number;
}

export class MavenExecutionError extends Error {
    constructor(message: string, stdout: string, stderr: string, exitCode: number | null, timedOut: boolean) {
        super(message);
        this.name = 'MavenExecutionError';
        this.stdout = stdout;
        this.stderr = stderr;
        this.exitCode = exitCode;
        this.timedOut = timedOut;
    }

    readonly stdout: string;
    readonly stderr: string;
    readonly exitCode: number | null;
    readonly timedOut: boolean;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_BUFFER_BYTES = 1024 * 1024;

export async function runMavenCommand(environment: MavenEnvironment, mavenArguments: readonly string[], options: MavenExecutionOptions = {}): Promise<MavenExecutionResult> {
    try {
        return await runCommand(environment.executable, [...environment.extraArguments ?? [], ...mavenArguments], {
            toolName: 'Maven',
            maxBufferBytes: MAX_BUFFER_BYTES,
            timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
            ...(options.cwd === undefined ? {} : { cwd: options.cwd })
        });
    } catch (error) {
        if (error instanceof CommandExecutionError) {
            throw new MavenExecutionError(error.message, error.stdout, error.stderr, error.exitCode, error.timedOut);
        }

        throw error;
    }
}

export function runMavenVersion(environment: MavenEnvironment, options: MavenExecutionOptions = {}): Promise<MavenExecutionResult> {
    return runMavenCommand(environment, ['-version'], options);
}
