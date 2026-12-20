import type { SnippetStyle } from '../models/project-context';
import type { DependencyScope } from './recommendation-schemas';

const MAVEN_STYLE: SnippetStyle = { buildTool: 'maven' };

const GRADLE_CONFIGURATION: Record<DependencyScope, string> = {
    compile: 'implementation',
    runtime: 'runtimeOnly',
    provided: 'compileOnly',
    test: 'testImplementation'
};

// The first part of a catalog alias is reserved for the catalog itself.
const RESERVED_ALIAS_START = /^(bundles|versions|plugins)([-_.]|$)/;

function escapeXml(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function withoutControlCharacters(value: string): string {
    return value.replace(/[\u0000-\u001f\u007f]+/g, '');
}

function kotlinString(value: string): string {
    return withoutControlCharacters(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$');
}

function groovyString(value: string): string {
    return withoutControlCharacters(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

// A catalog alias starts with a lowercase letter and uses letters, digits, dashes, underscores and dots.
export function createCatalogAlias(artifactId: string): string {
    const cleaned = artifactId.toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^[^a-z]+/, '');
    const alias = cleaned === '' ? 'lib' : cleaned.replace(/[-_.]+$/, '');
    const safe = alias === '' ? 'lib' : alias;

    return RESERVED_ALIAS_START.test(safe) ? `lib-${safe}` : safe;
}

function createMavenSnippet(groupId: string, artifactId: string, version: string | undefined, scope: DependencyScope): string {
    return [
        '<dependency>',
        `    <groupId>${escapeXml(groupId)}</groupId>`,
        `    <artifactId>${escapeXml(artifactId)}</artifactId>`,
        ...(version === undefined ? [] : [`    <version>${escapeXml(version)}</version>`]),
        ...(scope === 'compile' ? [] : [`    <scope>${scope}</scope>`]),
        '</dependency>'
    ].join('\n');
}

function createGradleSnippet(groupId: string, artifactId: string, version: string | undefined, scope: DependencyScope, style: Extract<SnippetStyle, { buildTool: 'gradle' }>): string {
    const configuration = GRADLE_CONFIGURATION[scope];
    const buildFile = style.dsl === 'kotlin' ? 'build.gradle.kts' : 'build.gradle';

    if (style.versionCatalog) {
        const alias = createCatalogAlias(artifactId);
        const accessor = `libs.${alias.replace(/[-_]/g, '.')}`;
        const module = `${withoutControlCharacters(groupId)}:${withoutControlCharacters(artifactId)}`;
        const usage = style.dsl === 'kotlin' ? `${configuration}(${accessor})` : `${configuration} ${accessor}`;

        return [
            '# gradle/libs.versions.toml',
            ...(version === undefined ? [] : ['[versions]', `${alias} = "${kotlinString(version)}"`, '']),
            '[libraries]',
            `${alias} = { module = "${kotlinString(module)}"${version === undefined ? '' : `, version.ref = "${alias}"`} }`,
            '',
            `// ${buildFile}`,
            usage
        ].join('\n');
    }

    const coordinate = version === undefined ? `${groupId}:${artifactId}` : `${groupId}:${artifactId}:${version}`;

    return style.dsl === 'kotlin'
        ? `${configuration}("${kotlinString(coordinate)}")`
        : `${configuration} '${groovyString(coordinate)}'`;
}

export function createDependencySnippet(groupId: string, artifactId: string, version: string | undefined, scope: DependencyScope, style: SnippetStyle = MAVEN_STYLE): string {
    return style.buildTool === 'gradle'
        ? createGradleSnippet(groupId, artifactId, version, scope, style)
        : createMavenSnippet(groupId, artifactId, version, scope);
}
