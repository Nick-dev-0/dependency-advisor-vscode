import * as assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { suite, suiteSetup, suiteTeardown, test } from 'mocha';
import { CommandExecutionError } from '../../../process/command-runner';
import type { CommandOptions } from '../../../process/command-runner';
import { detectGradleBuildStyle, findGradleWrapper, GradleExecutionError, readGradleReport, summarizeGradleFailure } from '../../../gradle/gradle-runner';
import { SAMPLE_GRADLE_REPORT } from './gradle-report-fixture';

const WRAPPER_NAME = process.platform === 'win32' ? 'gradlew.bat' : 'gradlew';

suite('Gradle runner', () => {
    let root: string;

    suiteSetup(async () => {
        root = await mkdtemp(path.join(tmpdir(), 'gradle-runner-test-'));
    });

    suiteTeardown(async () => {
        await rm(root, { recursive: true, force: true });
    });

    async function createFolder(name: string, files: Record<string, string>): Promise<string> {
        const folder = path.join(root, name);

        for (const [relative, content] of Object.entries(files)) {
            await mkdir(path.dirname(path.join(folder, relative)), { recursive: true });
            await writeFile(path.join(folder, relative), content);
        }

        return folder;
    }

    suite('finding the wrapper', () => {
        test('finds the wrapper in the project folder', async () => {
            const folder = await createFolder('wrapper-here', { [WRAPPER_NAME]: '', 'gradle/wrapper/gradle-wrapper.properties': '' });

            await chmod(path.join(folder, WRAPPER_NAME), 0o755);

            assert.strictEqual(await findGradleWrapper(folder, root), path.join(folder, WRAPPER_NAME));
        });

        test('finds the wrapper in a parent folder inside the workspace', async () => {
            const folder = await createFolder('wrapper-parent', { [WRAPPER_NAME]: '', 'gradle/wrapper/gradle-wrapper.properties': '', 'app/build.gradle': '' });

            await chmod(path.join(folder, WRAPPER_NAME), 0o755);

            assert.strictEqual(await findGradleWrapper(path.join(folder, 'app'), folder), path.join(folder, WRAPPER_NAME));
        });

        test('does not use a wrapper without its properties file', async () => {
            const folder = await createFolder('wrapper-incomplete', { [WRAPPER_NAME]: '' });

            await chmod(path.join(folder, WRAPPER_NAME), 0o755);

            assert.strictEqual(await findGradleWrapper(folder, folder), undefined);
        });

        test('does not look outside the workspace', async () => {
            const folder = await createFolder('wrapper-outside', { 'inner/build.gradle': '' });

            assert.strictEqual(await findGradleWrapper(path.join(folder, 'inner'), path.join(folder, 'other')), undefined);
        });
    });

    suite('build style', () => {
        test('uses Kotlin when the build file is a Kotlin script', async () => {
            const folder = await createFolder('style-kotlin', { 'build.gradle.kts': '', 'settings.gradle.kts': '' });

            assert.deepStrictEqual(await detectGradleBuildStyle(folder), { dsl: 'kotlin', versionCatalog: false });
        });

        test('uses Groovy when the build file is a Groovy script', async () => {
            const folder = await createFolder('style-groovy', { 'build.gradle': '', 'settings.gradle': '' });

            assert.deepStrictEqual(await detectGradleBuildStyle(folder), { dsl: 'groovy', versionCatalog: false });
        });

        test('trusts the build file over a Kotlin settings file', async () => {
            const folder = await createFolder('style-mixed', { 'build.gradle': '', 'settings.gradle.kts': '' });

            assert.strictEqual((await detectGradleBuildStyle(folder)).dsl, 'groovy');
        });

        test('falls back to the settings file when the folder has no build file', async () => {
            const folder = await createFolder('style-settings-only', { 'settings.gradle.kts': '' });

            assert.strictEqual((await detectGradleBuildStyle(folder)).dsl, 'kotlin');
        });

        test('notices the standard version catalog', async () => {
            const folder = await createFolder('style-catalog', { 'build.gradle.kts': '', 'gradle/libs.versions.toml': '[versions]' });

            assert.strictEqual((await detectGradleBuildStyle(folder)).versionCatalog, true);
        });

        test('finds the catalog and the settings file in the folder of the build for a module', async () => {
            const folder = await createFolder('style-module', { 'settings.gradle.kts': '', 'gradle/libs.versions.toml': '[versions]', 'core/build.gradle': '', 'app/build.gradle.kts': '', 'docs/readme.txt': '' });

            assert.deepStrictEqual(await detectGradleBuildStyle(path.join(folder, 'core'), folder), { dsl: 'groovy', versionCatalog: true });
            assert.deepStrictEqual(await detectGradleBuildStyle(path.join(folder, 'app'), folder), { dsl: 'kotlin', versionCatalog: true });
            assert.deepStrictEqual(await detectGradleBuildStyle(path.join(folder, 'docs'), folder), { dsl: 'kotlin', versionCatalog: true });
        });

        test('does not look for a catalog inside the module', async () => {
            const folder = await createFolder('style-module-catalog', { 'settings.gradle': '', 'core/build.gradle': '', 'core/gradle/libs.versions.toml': '[versions]' });

            assert.strictEqual((await detectGradleBuildStyle(path.join(folder, 'core'), folder)).versionCatalog, false);
        });
    });

    suite('failure messages', () => {
        test('keeps the reason Gradle gives', () => {
            const output = [
                'FAILURE: Build failed with an exception.',
                '',
                '* What went wrong:',
                "Execution failed for task ':dependencies'.",
                '> Could not resolve all dependencies for configuration \':runtimeClasspath\'.',
                '   > Cannot find a Java installation on your machine matching: {languageVersion=17}.',
                '',
                '* Try:',
                '> Run with --stacktrace option to get the stack trace.'
            ].join('\n');

            const summary = summarizeGradleFailure(output);

            assert.ok(summary.includes('Cannot find a Java installation'));
            assert.ok(!summary.includes('stacktrace'));
        });

        test('uses the last line when there is no reason section', () => {
            assert.strictEqual(summarizeGradleFailure('one\ntwo\n\n'), 'two');
        });

        test('says so when there is no output', () => {
            assert.strictEqual(summarizeGradleFailure(''), 'Gradle did not give a reason.');
        });
    });

    suite('reading the report', () => {
        test('runs the wrapper with the init script and reads the report', async () => {
            let seen: { executable: string; args: readonly string[]; options: CommandOptions } | undefined;
            let scriptText = '';

            const report = await readGradleReport('/project/gradlew', '/project', async (executable, args, options) => {
                seen = { executable, args, options };
                scriptText = await readFile(args[args.indexOf('--init-script') + 1], 'utf8');
                const output = args.find((argument) => argument.startsWith('-PdependencyAdvisorOutput='))?.split('=')[1] as string;

                await writeFile(output, SAMPLE_GRADLE_REPORT);

                return { stdout: '', stderr: '' };
            });

            assert.strictEqual(report.modules[0].project.name, 'lab-app');
            assert.strictEqual(seen?.executable, '/project/gradlew');
            assert.strictEqual(seen?.options.cwd, '/project');
            assert.ok(seen?.args.includes('dependencyAdvisorReport'));
            assert.ok(seen?.args.includes('--no-configuration-cache'));
            assert.ok(scriptText.includes('dependencyAdvisorReport'));
        });

        test('removes the temporary folder afterwards', async () => {
            let reportPath = '';

            await readGradleReport('/project/gradlew', '/project', async (_executable, args) => {
                reportPath = (args.find((argument) => argument.startsWith('-PdependencyAdvisorOutput=')) as string).split('=')[1];
                await writeFile(reportPath, SAMPLE_GRADLE_REPORT);

                return { stdout: '', stderr: '' };
            });

            await assert.rejects(readFile(reportPath));
        });

        test('reports why Gradle failed', async () => {
            await assert.rejects(
                readGradleReport('/project/gradlew', '/project', async () => {
                    throw new CommandExecutionError('Command failed', '', '* What went wrong:\nUnsupported Java Runtime\n', 1, false);
                }),
                (error: unknown) => error instanceof GradleExecutionError && error.message === 'Unsupported Java Runtime' && !error.timedOut
            );
        });

        test('uses the system error when Gradle printed nothing', async () => {
            await assert.rejects(
                readGradleReport('/project/gradlew', '/project', async () => {
                    throw new CommandExecutionError('spawn gradlew ENOENT', '', '', null, false);
                }),
                /spawn gradlew ENOENT/
            );
        });

        test('reports a timeout', async () => {
            await assert.rejects(
                readGradleReport('/project/gradlew', '/project', async () => {
                    throw new CommandExecutionError('timed out', '', '', null, true);
                }),
                (error: unknown) => error instanceof GradleExecutionError && error.timedOut
            );
        });

        test('reports a missing report file', async () => {
            await assert.rejects(
                readGradleReport('/project/gradlew', '/project', async () => ({ stdout: '', stderr: '' })),
                /did not write the dependency report/
            );
        });
    });
});

suite('Gradle runner output limit', () => {
    test('says the output was too large instead of a timeout', async () => {
        await assert.rejects(
            readGradleReport('/project/gradlew', '/project', async () => {
                throw new CommandExecutionError('Gradle printed more output than expected and was stopped.', 'out', 'err', null, false, true);
            }),
            (error: unknown) => error instanceof GradleExecutionError && !error.timedOut && error.message === 'Gradle printed more output than expected and was stopped.'
        );
    });
});
