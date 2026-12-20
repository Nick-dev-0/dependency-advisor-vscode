import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import type { SnippetStyle } from '../../../models/project-context';
import { createCatalogAlias, createDependencySnippet } from '../../../recommend/dependency-snippet';

const KOTLIN: SnippetStyle = { buildTool: 'gradle', dsl: 'kotlin', versionCatalog: false };
const GROOVY: SnippetStyle = { buildTool: 'gradle', dsl: 'groovy', versionCatalog: false };
const KOTLIN_CATALOG: SnippetStyle = { buildTool: 'gradle', dsl: 'kotlin', versionCatalog: true };
const GROOVY_CATALOG: SnippetStyle = { buildTool: 'gradle', dsl: 'groovy', versionCatalog: true };

suite('Gradle dependency snippet', () => {
    test('writes the Kotlin form', () => {
        assert.strictEqual(createDependencySnippet('com.google.guava', 'guava', '33.2.1-jre', 'compile', KOTLIN), 'implementation("com.google.guava:guava:33.2.1-jre")');
    });

    test('writes the Groovy form', () => {
        assert.strictEqual(createDependencySnippet('com.google.guava', 'guava', '33.2.1-jre', 'compile', GROOVY), "implementation 'com.google.guava:guava:33.2.1-jre'");
    });

    test('maps each scope to a Gradle configuration', () => {
        const configurationOf = (scope: 'compile' | 'runtime' | 'provided' | 'test'): string =>
            createDependencySnippet('g', 'a', '1', scope, KOTLIN).split('(')[0];

        assert.deepStrictEqual(['compile', 'runtime', 'provided', 'test'].map((scope) => configurationOf(scope as 'compile')), ['implementation', 'runtimeOnly', 'compileOnly', 'testImplementation']);
    });

    test('leaves out the version when a platform manages it', () => {
        assert.strictEqual(createDependencySnippet('org.demo', 'core', undefined, 'compile', KOTLIN), 'implementation("org.demo:core")');
        assert.strictEqual(createDependencySnippet('org.demo', 'core', undefined, 'compile', GROOVY), "implementation 'org.demo:core'");
    });

    test('escapes characters that would end the string', () => {
        assert.strictEqual(createDependencySnippet('g', 'a"$b', '1', 'compile', KOTLIN), 'implementation("g:a\\"\\$b:1")');
        assert.strictEqual(createDependencySnippet('g', "a'b", '1', 'compile', GROOVY), "implementation 'g:a\\'b:1'");
    });

    test('drops line breaks from a value', () => {
        assert.strictEqual(createDependencySnippet('g', 'a\nb', '1', 'compile', KOTLIN), 'implementation("g:ab:1")');
    });

    test('writes the catalog entry and the usage for a Kotlin build', () => {
        assert.strictEqual(createDependencySnippet('org.apache.commons', 'commons-lang3', '3.14.0', 'compile', KOTLIN_CATALOG), [
            '# gradle/libs.versions.toml',
            '[versions]',
            'commons-lang3 = "3.14.0"',
            '',
            '[libraries]',
            'commons-lang3 = { module = "org.apache.commons:commons-lang3", version.ref = "commons-lang3" }',
            '',
            '// build.gradle.kts',
            'implementation(libs.commons.lang3)'
        ].join('\n'));
    });

    test('writes the usage in Groovy form for a Groovy build with a catalog', () => {
        assert.ok(createDependencySnippet('g', 'a-b', '1', 'test', GROOVY_CATALOG).endsWith('// build.gradle\ntestImplementation libs.a.b'));
    });

    test('has no versions section when the version is managed', () => {
        const snippet = createDependencySnippet('org.demo', 'core', undefined, 'compile', KOTLIN_CATALOG);

        assert.ok(!snippet.includes('[versions]'));
        assert.ok(snippet.includes('core = { module = "org.demo:core" }'));
    });

    test('still writes the Maven form by default and for a Maven project', () => {
        assert.ok(createDependencySnippet('g', 'a', '1', 'compile').startsWith('<dependency>'));
        assert.ok(createDependencySnippet('g', 'a', '1', 'compile', { buildTool: 'maven' }).startsWith('<dependency>'));
    });
});

suite('Catalog alias', () => {
    test('keeps a normal artifact id', () => {
        assert.strictEqual(createCatalogAlias('jackson-databind'), 'jackson-databind');
    });

    test('lowercases and replaces characters that are not allowed', () => {
        assert.strictEqual(createCatalogAlias('Spring Core+X'), 'spring-core-x');
    });

    test('starts with a letter', () => {
        assert.strictEqual(createCatalogAlias('4j-lib'), 'j-lib');
        assert.strictEqual(createCatalogAlias('123'), 'lib');
    });

    test('joins a part that starts with a digit to the part before it', () => {
        assert.strictEqual(createCatalogAlias('log4j-1.2-api'), 'log4j12-api');
        assert.strictEqual(createCatalogAlias('slf4j-2_0-impl'), 'slf4j20-impl');
        assert.strictEqual(createCatalogAlias('commons-lang3'), 'commons-lang3');
    });

    test('never uses a dot, which TOML reads as a nested table', () => {
        assert.ok(!createCatalogAlias('a.b.c').includes('.'));
        assert.strictEqual(createCatalogAlias('a.b.c'), 'a-b-c');
    });

    test('writes a usable accessor for an artifact with digits after a separator', () => {
        const snippet = createDependencySnippet('org.apache.logging.log4j', 'log4j-1.2-api', '2.23.1', 'compile', KOTLIN_CATALOG);

        assert.ok(snippet.includes('log4j12-api = { module = "org.apache.logging.log4j:log4j-1.2-api", version.ref = "log4j12-api" }'));
        assert.ok(snippet.endsWith('implementation(libs.log4j12.api)'));
    });

    test('does not start with a name the catalog keeps for itself', () => {
        assert.strictEqual(createCatalogAlias('versions-maven-plugin'), 'lib-versions-maven-plugin');
        assert.strictEqual(createCatalogAlias('plugins'), 'lib-plugins');
        assert.strictEqual(createCatalogAlias('bundles-x'), 'lib-bundles-x');
    });
});
