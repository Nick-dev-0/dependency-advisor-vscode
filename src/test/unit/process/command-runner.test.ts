import * as assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { suite, suiteSetup, suiteTeardown, test } from 'mocha';
import { CommandExecutionError, runCommand } from '../../../process/command-runner';

suite('Command runner', () => {
    let folder: string;

    suiteSetup(async () => {
        folder = await mkdtemp(path.join(tmpdir(), 'command-runner-test-'));
    });

    suiteTeardown(async () => {
        await rm(folder, { recursive: true, force: true });
    });

    async function script(name: string, code: string): Promise<string> {
        const file = path.join(folder, name);

        await writeFile(file, code);

        return file;
    }

    async function failure(promise: Promise<unknown>): Promise<CommandExecutionError> {
        try {
            await promise;
        } catch (error) {
            assert.ok(error instanceof CommandExecutionError);

            return error;
        }

        throw new assert.AssertionError({ message: 'The command did not fail.' });
    }

    test('returns what the command printed', async () => {
        const file = await script('hello.js', "console.log('hello');");
        const result = await runCommand(process.execPath, [file], { toolName: 'Tool' });

        assert.strictEqual(result.stdout.trim(), 'hello');
    });

    test('reports a timeout as a timeout', async () => {
        const file = await script('slow.js', 'setTimeout(() => undefined, 30000);');
        const error = await failure(runCommand(process.execPath, [file], { toolName: 'Tool', timeoutMs: 300 }));

        assert.strictEqual(error.timedOut, true);
        assert.strictEqual(error.outputTooLarge, false);
    });

    test('does not call too much output a timeout', async () => {
        const file = await script('loud.js', "process.stdout.write('x'.repeat(100000));");
        const error = await failure(runCommand(process.execPath, [file], { toolName: 'Tool', maxBufferBytes: 1000, timeoutMs: 20000 }));

        assert.strictEqual(error.timedOut, false);
        assert.strictEqual(error.outputTooLarge, true);
        assert.strictEqual(error.message, 'Tool printed more output than expected and was stopped.');
    });

    test('reports the exit code of a failing command', async () => {
        const file = await script('fail.js', 'process.exit(3);');
        const error = await failure(runCommand(process.execPath, [file], { toolName: 'Tool' }));

        assert.strictEqual(error.exitCode, 3);
        assert.strictEqual(error.timedOut, false);
        assert.strictEqual(error.outputTooLarge, false);
    });
});
