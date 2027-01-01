import type { CatalogLibrary, SnippetStyle } from '../models/project-context';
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

// A catalog alias starts with a lowercase letter and uses letters, digits and dashes. Dots are left out,
// because TOML reads a dot in a key as a nested table. A part that starts with a digit has no usable
// accessor in Gradle, so it is joined to the part before it, which turns log4j-1.2-api into log4j12-api.
export function createCatalogAlias(artifactId: string): string {
    const cleaned = artifactId.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z]+/, '');
    const parts: string[] = [];

    for (const part of cleaned.split(/[-_]+/).filter((value) => value !== '')) {
        if (/^[0-9]/.test(part) && parts.length > 0) {
            parts[parts.length - 1] += part;
        } else {
            parts.push(part);
        }
    }

    const alias = parts.length === 0 ? 'lib' : parts.join('-');

    return RESERVED_ALIAS_START.test(alias) ? `lib-${alias}` : alias;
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

function createGradleSnippet(groupId: string, artifactId: string, version: string | undefined, scope: DependencyScope, style: Extract<SnippetStyle, { buildTool: 'gradle' }>, catalogLibrary?: CatalogLibrary): string {
    const configuration = GRADLE_CONFIGURATION[scope];
    const buildFile = style.dsl === 'kotlin' ? 'build.gradle.kts' : 'build.gradle';

    // An entry with the same version is used as it is, so the catalog does not need a change.
    if (style.versionCatalog && catalogLibrary !== undefined && catalogLibrary.version === version) {
        const accessor = `libs.${withoutControlCharacters(catalogLibrary.accessor)}`;

        return [
            `// ${buildFile}, the version catalog already has this library`,
            style.dsl === 'kotlin' ? `${configuration}(${accessor})` : `${configuration} ${accessor}`
        ].join('\n');
    }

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

// The command the person would run. npm, pnpm and Yarn write the version range into package.json themselves.
function createNpmSnippet(name: string, version: string | undefined, scope: DependencyScope, style: Extract<SnippetStyle, { buildTool: 'npm' }>): string {
    const target = version === undefined ? name : `${name}@${version}`;

    if (style.manager === 'pnpm') {
        // Older pnpm releases refuse to add to the root of a workspace unless told to.
        return `pnpm add ${style.workspaceRoot ? '-w ' : ''}${scope === 'test' ? '-D ' : ''}${target}`;
    }

    if (style.manager === 'yarn') {
        // Yarn 1 refuses to add to the root of a workspace unless told to.
        return `yarn add ${style.workspaceRoot ? '-W ' : ''}${scope === 'test' ? '-D ' : ''}${target}`;
    }

    return `npm install ${scope === 'test' ? '--save-dev ' : ''}${target}`;
}

export function createDependencySnippet(groupId: string, artifactId: string, version: string | undefined, scope: DependencyScope, style: SnippetStyle = MAVEN_STYLE, catalogLibrary?: CatalogLibrary): string {
    if (style.buildTool === 'npm') {
        return createNpmSnippet(artifactId, version, scope, style);
    }

    return style.buildTool === 'gradle'
        ? createGradleSnippet(groupId, artifactId, version, scope, style, catalogLibrary)
        : createMavenSnippet(groupId, artifactId, version, scope);
}
