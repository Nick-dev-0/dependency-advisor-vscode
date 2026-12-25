import * as assert from 'assert';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { findInstalledGradle } from '../../../gradle/gradle-runner';

suite('Installed Gradle', () => {
    const name = process.platform === 'win32' ? 'gradle.bat' : 'gradle';
    let root: string;
    let workspace: string;

    async function addGradle(directory: string): Promise<string> {
        const file = path.join(directory, name);

        await mkdir(directory, { recursive: true });
        await writeFile(file, '');
        await chmod(file, 0o755);

        return file;
    }

    setup(async () => {
        root = await mkdtemp(path.join(os.tmpdir(), 'installed-gradle-'));
        workspace = path.join(root, 'workspace');
    });

    teardown(async () => {
        await rm(root, { recursive: true, force: true });
    });

    test('takes the first Gradle on the path', async () => {
        const expected = await addGradle(path.join(root, 'tools'));
        const searchPath = [path.join(root, 'empty'), path.dirname(expected)].join(path.delimiter);

        assert.strictEqual(await findInstalledGradle(workspace, searchPath), expected);
    });

    test('never takes a Gradle from the workspace or from a relative path entry', async () => {
        await addGradle(workspace);
        await addGradle(path.join(workspace, 'bin'));
        const relative = path.relative(process.cwd(), path.dirname(await addGradle(path.join(root, 'tools'))));
        const searchPath = [workspace, path.join(workspace, 'bin'), '.', relative].filter((entry) => !path.isAbsolute(entry) || entry.startsWith(workspace)).join(path.delimiter);

        assert.strictEqual(await findInstalledGradle(workspace, searchPath), undefined);
    });

    test('finds nothing without a path', async () => {
        assert.strictEqual(await findInstalledGradle(workspace, ''), undefined);
    });
});
