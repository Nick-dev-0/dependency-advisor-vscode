import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { isInExcludedFolder, MAX_EXCLUDED_PATTERNS, parseExcludedFolders } from '../../../project/excluded-folders';

const excluded = (patterns: unknown, folder: string, ignoreCase = false): boolean => isInExcludedFolder(folder, parseExcludedFolders(patterns), ignoreCase);

suite('Excluded folders', () => {
    test('matches a folder name anywhere, with everything below it', () => {
        for (const folder of ['fixtures', 'a/fixtures', 'a\\fixtures\\b']) {
            assert.ok(excluded(['fixtures'], folder), folder);
        }

        assert.ok(!excluded(['fixtures'], 'a/fixtures-old'));
        assert.ok(!excluded(['fixtures'], ''));
    });

    test('reads a path from the top of the workspace folder', () => {
        assert.ok(excluded(['examples/old'], 'examples/old/app'));
        assert.ok(excluded(['examples\\old\\'], 'examples/old'));
        assert.ok(!excluded(['examples/old'], 'a/examples/old'));
        assert.ok(excluded(['/tools'], 'tools'));
        assert.ok(excluded(['./tools'], 'tools'));
        assert.ok(!excluded(['/tools'], 'a/tools'));
    });

    test('understands stars', () => {
        assert.ok(excluded(['sample-*'], 'a/sample-one'));
        assert.ok(excluded(['*-test-*'], 'my-test-app'));
        assert.ok(excluded(['a/**/fixtures'], 'a/fixtures'));
        assert.ok(excluded(['a/**/fixtures/**'], 'a/b/c/fixtures/d'));
        assert.ok(excluded(['apps/*'], 'apps/one'));
        assert.ok(!excluded(['apps/*'], 'apps'));
        assert.ok(!excluded(['sample-*'], 'sample'));
    });

    test('ignores case only when the file system does', () => {
        assert.ok(excluded(['Fixtures'], 'fixtures', true));
        assert.ok(!excluded(['Fixtures'], 'fixtures'));
    });

    test('leaves nothing out for settings it cannot use', () => {
        for (const value of [undefined, 'fixtures', [1, null, '', '  ', '.', '**', '../x', 'x'.repeat(201)]]) {
            assert.deepStrictEqual(parseExcludedFolders(value), []);
        }

        assert.strictEqual(parseExcludedFolders(Array.from({ length: 200 }, () => 'a')).length, MAX_EXCLUDED_PATTERNS);
        assert.ok(!excluded([`${'*a'.repeat(90)}b`], 'a'.repeat(200)));
    });
});
