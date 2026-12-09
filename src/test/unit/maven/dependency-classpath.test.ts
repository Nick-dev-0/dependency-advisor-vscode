import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { parseMavenDependencyClasspath } from '../../../maven/dependency-classpath';

suite('Maven dependency classpath', () => {
    test('parses multiple artifact paths from the classpath', () => {
        const artifactPaths = [
            path.resolve('repository', 'library-one.jar'),
            path.resolve('repository', 'library-two.jar')
        ];

        const classpathText = artifactPaths.join(path.delimiter);

        assert.deepStrictEqual(parseMavenDependencyClasspath(classpathText), artifactPaths);
    });

    test('removes duplicate artifact paths', () => {
        const firstArtifactPath = path.resolve('repository', 'library-one.jar');
        const secondArtifactPath = path.resolve('repository', 'library-two.jar');
        const classpathText = [firstArtifactPath, secondArtifactPath, firstArtifactPath].join(path.delimiter);

        assert.deepStrictEqual(parseMavenDependencyClasspath(classpathText), [firstArtifactPath, secondArtifactPath]);
    });

    test('returns an empty array when the classpath is empty', () => {
        assert.deepStrictEqual(parseMavenDependencyClasspath(''), []);
    });

    test('trims whitespace around artifact paths', () => {
        const firstArtifactPath = path.resolve('repository', 'library-one.jar');
        const secondArtifactPath = path.resolve('repository', 'library-two.jar');
        const classpathText = ` ${firstArtifactPath} ${path.delimiter} ${secondArtifactPath} `;

        assert.deepStrictEqual(parseMavenDependencyClasspath(classpathText), [firstArtifactPath, secondArtifactPath]);
    });
});