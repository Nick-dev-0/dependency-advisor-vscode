import * as assert from 'assert';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { findMavenEnvironment } from '../../../maven/maven-environment';

suite('Maven settings', () => {
    let root: string;
    let executable: string;

    setup(async () => {
        root = await mkdtemp(path.join(os.tmpdir(), 'maven-settings-'));
        executable = path.join(root, process.platform === 'win32' ? 'mvn.cmd' : 'mvn');
        await writeFile(executable, '');
        await chmod(executable, 0o755);
    });

    teardown(async () => {
        await rm(root, { recursive: true, force: true });
    });

    test('uses the Maven from the settings and keeps the extra arguments', async () => {
        const environment = await findMavenEnvironment(root, root, '', { path: `"${executable}"`, extraArguments: ['-Pcompany', ' '] });

        assert.deepStrictEqual(environment, { source: 'setting', executable, extraArguments: ['-Pcompany'] });
    });

    test('does not fall back to another Maven when the path in the settings is wrong', async () => {
        assert.strictEqual(await findMavenEnvironment(root, root, root, { path: path.join(root, 'missing') }), undefined);
        assert.strictEqual(await findMavenEnvironment(root, root, root, { path: path.basename(executable) }), undefined);
    });

    test('adds the extra arguments to the Maven that was found', async () => {
        const environment = await findMavenEnvironment(root, root, root, { extraArguments: ['-o'] });

        assert.strictEqual(environment?.source, 'global');
        assert.deepStrictEqual(environment.extraArguments, ['-o']);
    });
});
