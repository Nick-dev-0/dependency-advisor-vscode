import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { parseMavenDependencyList } from '../../../maven/dependency-classpath';

suite('Maven dependency classpath', () => {
    test('parses resolved dependencies and their absolute Windows artifact paths', () => {
        const artifactPath = 'C:\\Users\\developer\\.m2\\repository\\org\\example\\library\\1.0\\library-1.0.jar';

        const artifacts = parseMavenDependencyList([
            'The following files have been resolved:',
            `   org.example:library:jar:1.0:compile:${artifactPath}`
        ].join('\n'));

        assert.deepStrictEqual(artifacts, [
            {
                groupId: 'org.example',
                artifactId: 'library',
                type: 'jar',
                version: '1.0',
                scope: 'compile',
                filePath: artifactPath
            }
        ]);
    });

    test('parses classifiers and optional dependencies', () => {
        const artifactPath = 'C:\\repository\\library-1.0-tests.jar';

        const artifacts = parseMavenDependencyList([
            'The following files have been resolved:',
            `org.example:library:jar:tests:1.0:test:${artifactPath} (optional)`
        ].join('\n'));

        assert.deepStrictEqual(artifacts, [
            {
                groupId: 'org.example',
                artifactId: 'library',
                type: 'jar',
                classifier: 'tests',
                version: '1.0',
                scope: 'test',
                filePath: artifactPath,
                optional: true
            }
        ]);
    });

    test('preserves spaces in absolute artifact paths', () => {
        const artifactPath = 'C:\\Maven Repository\\org\\example\\library\\1.0\\library-1.0.jar';

        const artifacts = parseMavenDependencyList([
            'The following files have been resolved:',
            `org.example:library:jar:1.0:compile:${artifactPath}`
        ].join('\n'));

        assert.strictEqual(artifacts[0].filePath, artifactPath);
    });

    test('parses resolved artifact coordinates when no file path is available', () => {
        const artifacts = parseMavenDependencyList([
            'The following files have been resolved:',
            'org.example:metadata:pom:1.0:compile'
        ].join('\n'));

        assert.deepStrictEqual(artifacts, [
            {
                groupId: 'org.example',
                artifactId: 'metadata',
                type: 'pom',
                version: '1.0',
                scope: 'compile'
            }
        ]);
    });

    test('ignores skipped and unresolved dependency sections', () => {
        const resolvedPath = 'C:\\repository\\resolved-1.0.jar';

        const artifacts = parseMavenDependencyList([
            'The following files have been resolved:',
            `org.example:resolved:jar:1.0:compile:${resolvedPath}`,
            'The following files were skipped:',
            'org.example:skipped:jar:1.0:runtime:C:\\repository\\skipped-1.0.jar',
            'The following files have NOT been resolved:',
            'org.example:missing:jar:1.0:compile'
        ].join('\n'));

        assert.strictEqual(artifacts.length, 1);
        assert.strictEqual(artifacts[0].artifactId, 'resolved');
    });

    test('returns an empty array when no dependencies were resolved', () => {
        const artifacts = parseMavenDependencyList('The following files have been resolved:\n   none');

        assert.deepStrictEqual(artifacts, []);
    });

    test('rejects malformed entries in the resolved dependency section', () => {
        assert.throws(
            () => parseMavenDependencyList('The following files have been resolved:\ninvalid-entry'),
            /Unable to parse Maven dependency coordinates/
        );
    });

    test('removes Maven module metadata from resolved artifact paths', () => {
        const artifactPath = 'C:\\Users\\developer\\.m2\\repository\\org\\springframework\\library\\1.0\\library-1.0.jar';

        const artifacts = parseMavenDependencyList([
            'The following files have been resolved:',
            `org.springframework:library:jar:1.0:compile:${artifactPath} -- module spring.library [auto]`
        ].join('\n'));

        assert.strictEqual(artifacts.length, 1);
        assert.strictEqual(artifacts[0].filePath, artifactPath);
        assert.strictEqual(artifacts[0].artifactId, 'library');
    });
});