import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { selectGradleBuilds } from '../../../gradle/gradle-build-discovery';

const at = (...parts: string[]): string => path.join(path.sep, 'work', ...parts);

suite('Gradle build discovery', () => {
    test('uses a folder with a settings file as a build', () => {
        const builds = selectGradleBuilds([at('app', 'settings.gradle.kts')], [at('app', 'build.gradle.kts')]);

        assert.deepStrictEqual(builds, [{ directory: at('app'), file: at('app', 'settings.gradle.kts') }]);
    });

    test('finds a build that has a build file and no settings file', () => {
        const builds = selectGradleBuilds([], [at('solo', 'build.gradle')]);

        assert.deepStrictEqual(builds, [{ directory: at('solo'), file: at('solo', 'build.gradle') }]);
    });

    test('does not treat a subproject build file as a build of its own', () => {
        const builds = selectGradleBuilds([at('multi', 'settings.gradle')], [at('multi', 'build.gradle'), at('multi', 'core', 'build.gradle'), at('multi', 'libs', 'util', 'build.gradle')]);

        assert.deepStrictEqual(builds.map((build) => build.directory), [at('multi')]);
    });

    test('keeps a standalone build next to a multi project build', () => {
        const builds = selectGradleBuilds([at('multi', 'settings.gradle')], [at('multi', 'core', 'build.gradle'), at('other', 'build.gradle.kts')]);

        assert.deepStrictEqual(builds.map((build) => build.directory), [at('multi'), at('other')]);
    });

    test('is not fooled by folders that only share a name prefix', () => {
        const builds = selectGradleBuilds([at('app', 'settings.gradle')], [at('app-extra', 'build.gradle')]);

        assert.deepStrictEqual(builds.map((build) => build.directory), [at('app'), at('app-extra')]);
    });

    test('counts a folder once when it has both build files', () => {
        const builds = selectGradleBuilds([], [at('solo', 'build.gradle'), at('solo', 'build.gradle.kts')]);

        assert.strictEqual(builds.length, 1);
    });

    test('returns nothing when there are no files', () => {
        assert.deepStrictEqual(selectGradleBuilds([], []), []);
    });
});
