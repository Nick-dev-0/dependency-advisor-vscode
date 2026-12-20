import { execFile } from 'node:child_process';

export interface CommandResult {
    stdout: string;
    stderr: string;
}

export interface CommandOptions {
    cwd?: string;
    timeoutMs?: number;
    maxBufferBytes?: number;
    // Used in messages, for example Maven or Gradle.
    toolName: string;
}

export class CommandExecutionError extends Error {
    constructor(message: string, readonly stdout: string, readonly stderr: string, readonly exitCode: number | null, readonly timedOut: boolean, readonly outputTooLarge = false) {
        super(message);
        this.name = 'CommandExecutionError';
    }
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BUFFER_BYTES = 1024 * 1024;

// Runs a program without a shell on Linux and macOS. On Windows, scripts such as mvnw.cmd and gradlew.bat need cmd.exe,
// so the arguments are checked for characters that cmd.exe would read as commands before they are quoted.
export function runCommand(executable: string, commandArguments: readonly string[], options: CommandOptions): Promise<CommandResult> {
    return new Promise((resolve, reject) => {
        const isWindows = process.platform === 'win32';

        if (isWindows && [executable, ...commandArguments].some((value) => /[%"\r\n]/.test(value))) {
            reject(new CommandExecutionError(
                `${options.toolName} executable paths and arguments cannot contain "%", quotation marks, or newline characters on Windows.`,
                '',
                '',
                null,
                false
            ));
            return;
        }

        const command = isWindows ? process.env.ComSpec || 'cmd.exe' : executable;

        const windowsCommand = [
            `"${executable}"`,
            ...commandArguments.map((argument) => `"${argument}"`)
        ].join(' ');

        const args = isWindows ? ['/d', '/v:off', '/s', '/c', `"${windowsCommand}"`] : [...commandArguments];

        execFile(command, args, {
            cwd: options.cwd,
            encoding: 'utf8',
            timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
            maxBuffer: options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES,
            windowsHide: true,
            windowsVerbatimArguments: isWindows
        }, (error, stdout, stderr) => {
            if (error) {
                // Node stops the program in both cases, so only the error code tells them apart.
                const outputTooLarge = (error as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';

                reject(new CommandExecutionError(
                    outputTooLarge ? `${options.toolName} printed more output than expected and was stopped.` : error.message,
                    stdout,
                    stderr,
                    typeof error.code === 'number' ? error.code : null,
                    error.killed === true && !outputTooLarge,
                    outputTooLarge
                ));
                return;
            }

            resolve({ stdout, stderr });
        });
    });
}
