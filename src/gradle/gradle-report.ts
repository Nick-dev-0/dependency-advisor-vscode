import * as path from 'node:path';
export type GradleGraphName = 'compileClasspath' | 'runtimeClasspath' | 'testCompileClasspath' | 'testRuntimeClasspath';

export interface GradleCoordinate {
    group: string;
    name: string;
    version: string;
}

export interface GradleGraphNode {
    group: string;
    name: string;
    version: string;
    platform?: boolean;
    // A module of the same build, not a library.
    module?: boolean;
    repeated?: boolean;
    constraints?: GradleCoordinate[];
    children?: GradleGraphNode[];
}

export interface GradleGraph {
    available: boolean;
    error?: string;
    children?: GradleGraphNode[];
}

export interface GradleDeclaredDependency {
    configuration: string;
    group: string;
    name: string;
    version?: string;
    platform?: boolean;
}

export interface GradleJavaSettings {
    release?: number;
    toolchain?: number;
    sourceCompatibility?: string;
    targetCompatibility?: string;
    // The Java version Gradle itself runs on. It is what Java compiles for when nothing is configured.
    gradleJdk?: number;
}

// One project of the build. A build with subprojects has one of these for each project.
// A JAR on the compile or runtime classpath, as it lies in the Gradle cache.
export interface GradleArtifact {
    group: string;
    name: string;
    version: string;
    file: string;
    // Set when only the test classpaths have this JAR.
    testOnly?: boolean;
}

export interface GradleReport {
    artifacts: GradleArtifact[];
    gradleVersion: string;
    // The Gradle path of the project, for example :core. The root project is :
    path: string;
    directory: string;
    // Missing when the project has no build file of its own.
    buildFile?: string;
    project: { group: string; name: string; version: string };
    javaProject: boolean;
    java: GradleJavaSettings;
    declared: GradleDeclaredDependency[];
    graphs: Record<GradleGraphName, GradleGraph>;
    unresolved: string[];
}

export interface GradleModuleFailure {
    path: string;
    message: string;
}

export interface GradleCatalogLibrary {
    // As Gradle reports it, for example junit.jupiter
    alias: string;
    group: string;
    name: string;
    version?: string;
}

export interface GradleBuildReport {
    catalog: GradleCatalogLibrary[];
    gradleVersion: string;
    rootDirectory: string;
    modules: GradleReport[];
    // Projects Gradle could not read. The others are still in modules.
    failed: GradleModuleFailure[];
}

export class GradleReportError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'GradleReportError';
    }
}

const MAX_TEXT_LENGTH = 300;
const MAX_DEPTH = 64;
const MAX_NODES = 20_000;
const MAX_DECLARED = 2_000;
const MAX_MODULES = 200;
const MAX_ARTIFACTS = 2_000;
const MAX_CATALOG_LIBRARIES = 500;
// The alias is written into a snippet the person copies, so only the characters Gradle allows are accepted.
const CATALOG_ALIAS = /^[a-zA-Z][a-zA-Z0-9._-]{0,199}$/;
const MAX_PATH_LENGTH = 1_024;
const GRAPH_NAMES: readonly GradleGraphName[] = ['compileClasspath', 'runtimeClasspath', 'testCompileClasspath', 'testRuntimeClasspath'];

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown, field: string, required = true): string {
    if (typeof value === 'string' && value.length <= MAX_TEXT_LENGTH) {
        return value;
    }

    if (!required && value === undefined) {
        return '';
    }

    throw new GradleReportError(`The Gradle report has an invalid value for ${field}.`);
}

function pathText(value: unknown, field: string): string {
    if (typeof value === 'string' && value.length > 0 && value.length <= MAX_PATH_LENGTH) {
        return value;
    }

    throw new GradleReportError(`The Gradle report has an invalid value for ${field}.`);
}

// Messages from Gradle can be long. They are shortened, not rejected, so one long message cannot lose the report.
function shortText(value: unknown, field: string): string | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }

    if (typeof value === 'string') {
        return value.length <= MAX_TEXT_LENGTH ? value : `${value.slice(0, MAX_TEXT_LENGTH - 1)}…`;
    }

    throw new GradleReportError(`The Gradle report has an invalid value for ${field}.`);
}

function optionalText(value: unknown, field: string): string | undefined {
    return value === undefined || value === null ? undefined : text(value, field);
}

function wholeNumber(value: unknown, field: string): number | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }

    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
        return value;
    }

    throw new GradleReportError(`The Gradle report has an invalid value for ${field}.`);
}

function parseCoordinate(value: unknown, field: string): GradleCoordinate {
    if (!isObject(value)) {
        throw new GradleReportError(`The Gradle report has an invalid entry in ${field}.`);
    }

    return { group: text(value.group, `${field}.group`), name: text(value.name, `${field}.name`), version: text(value.version, `${field}.version`) };
}

function parseNode(value: unknown, depth: number, counter: { nodes: number }): GradleGraphNode {
    if (depth > MAX_DEPTH || ++counter.nodes > MAX_NODES) {
        throw new GradleReportError('The Gradle report is larger than expected.');
    }

    const coordinate = parseCoordinate(value, 'a dependency');
    const source = value as Json;
    const children = source.children;
    const constraints = source.constraints;

    return {
        ...coordinate,
        ...(source.platform === true ? { platform: true } : {}),
        ...(source.module === true ? { module: true } : {}),
        ...(source.repeated === true ? { repeated: true } : {}),
        ...(Array.isArray(constraints) ? { constraints: constraints.slice(0, MAX_DECLARED).map((entry) => parseCoordinate(entry, 'constraints')) } : {}),
        ...(Array.isArray(children) ? { children: children.map((child) => parseNode(child, depth + 1, counter)) } : {})
    };
}

function parseGraph(value: unknown, name: string, counter: { nodes: number }): GradleGraph {
    if (!isObject(value) || typeof value.available !== 'boolean') {
        throw new GradleReportError(`The Gradle report has an invalid graph for ${name}.`);
    }

    const error = shortText(value.error, `${name}.error`);

    return {
        available: value.available,
        ...(error === undefined ? {} : { error }),
        ...(Array.isArray(value.children) ? { children: value.children.map((child) => parseNode(child, 1, counter)) } : {})
    };
}

function parseModule(raw: Json, gradleVersion: string): GradleReport {
    if (!isObject(raw.project) || !isObject(raw.graphs) || !Array.isArray(raw.declared)) {
        throw new GradleReportError('The Gradle report has an unexpected format.');
    }

    const java = isObject(raw.java) ? raw.java : {};
    const release = wholeNumber(java.release, 'java.release');
    const toolchain = wholeNumber(java.toolchain, 'java.toolchain');
    const sourceCompatibility = optionalText(java.sourceCompatibility, 'java.sourceCompatibility');
    const targetCompatibility = optionalText(java.targetCompatibility, 'java.targetCompatibility');
    const gradleJdk = wholeNumber(java.gradleJdk, 'java.gradleJdk');
    const graphs = {} as Record<GradleGraphName, GradleGraph>;

    for (const name of GRAPH_NAMES) {
        // Each graph has its own budget, so a large project does not lose the report because of the other graphs.
        graphs[name] = raw.graphs[name] === undefined ? { available: false } : parseGraph(raw.graphs[name], name, { nodes: 0 });
    }

    const artifacts = (Array.isArray(raw.artifacts) ? raw.artifacts.slice(0, MAX_ARTIFACTS) : []).flatMap((entry): GradleArtifact[] => {
        if (!isObject(entry)) {
            return [];
        }

        const file = pathText(entry.file, 'artifacts.file');

        // Only JAR files with a full path are read.
        return path.isAbsolute(file) && file.toLowerCase().endsWith('.jar')
            ? [{ group: text(entry.group, 'artifacts.group'), name: text(entry.name, 'artifacts.name'), version: text(entry.version, 'artifacts.version'), file, ...(entry.testOnly === true ? { testOnly: true } : {}) }]
            : [];
    });

    return {
        artifacts,
        gradleVersion,
        path: text(raw.path, 'path'),
        directory: pathText(raw.directory, 'directory'),
        ...(raw.buildFile === undefined || raw.buildFile === null ? {} : { buildFile: pathText(raw.buildFile, 'buildFile') }),
        project: { group: text(raw.project.group, 'project.group', false), name: text(raw.project.name, 'project.name'), version: text(raw.project.version, 'project.version', false) },
        javaProject: raw.javaProject === true,
        java: {
            ...(release === undefined ? {} : { release }),
            ...(toolchain === undefined ? {} : { toolchain }),
            ...(sourceCompatibility === undefined ? {} : { sourceCompatibility }),
            ...(targetCompatibility === undefined ? {} : { targetCompatibility }),
            ...(gradleJdk === undefined ? {} : { gradleJdk })
        },
        declared: raw.declared.slice(0, MAX_DECLARED).map((entry): GradleDeclaredDependency => {
            if (!isObject(entry)) {
                throw new GradleReportError('The Gradle report has an invalid declared dependency.');
            }

            const version = optionalText(entry.version, 'declared.version');

            return {
                configuration: text(entry.configuration, 'declared.configuration'),
                group: text(entry.group, 'declared.group'),
                name: text(entry.name, 'declared.name'),
                ...(version === undefined ? {} : { version }),
                ...(entry.platform === true ? { platform: true } : {})
            };
        }),
        graphs,
        unresolved: Array.isArray(raw.unresolved) ? raw.unresolved.slice(0, 50).map((entry) => text(entry, 'unresolved')) : []
    };
}

function parseCatalog(raw: unknown): GradleCatalogLibrary[] {
    if (!Array.isArray(raw)) {
        return [];
    }

    return raw.slice(0, MAX_CATALOG_LIBRARIES).flatMap((entry): GradleCatalogLibrary[] => {
        if (!isObject(entry) || typeof entry.alias !== 'string' || !CATALOG_ALIAS.test(entry.alias)) {
            return [];
        }

        const version = optionalText(entry.version, 'catalog.version');

        return [{ alias: entry.alias, group: text(entry.group, 'catalog.group'), name: text(entry.name, 'catalog.name'), ...(version === undefined ? {} : { version }) }];
    });
}

export function parseGradleReport(content: string): GradleBuildReport {
    let raw: unknown;

    try {
        raw = JSON.parse(content);
    } catch {
        throw new GradleReportError('The Gradle report is not valid JSON.');
    }

    if (!isObject(raw) || raw.schema !== 2 || !Array.isArray(raw.modules) || raw.modules.length > MAX_MODULES) {
        throw new GradleReportError('The Gradle report has an unexpected format.');
    }

    const gradleVersion = text(raw.gradleVersion, 'gradleVersion');
    const modules: GradleReport[] = [];
    const failed: GradleModuleFailure[] = [];

    for (const entry of raw.modules) {
        if (!isObject(entry)) {
            throw new GradleReportError('The Gradle report has an unexpected format.');
        }

        if (entry.error !== undefined) {
            failed.push({ path: text(entry.path, 'path'), message: shortText(entry.error, 'error') ?? '' });
            continue;
        }

        modules.push(parseModule(entry, gradleVersion));
    }

    return { gradleVersion, rootDirectory: pathText(raw.rootDirectory, 'rootDirectory'), modules, failed, catalog: parseCatalog(raw.catalog) };
}
