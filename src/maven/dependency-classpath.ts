import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { MavenDependencyTreeNode, MavenResolvedArtifact } from '../models/maven';
import type { MavenEnvironment } from './maven-environment';
import { runMavenCommand } from './maven-runner';

export interface MavenDependencyClasspathResult {
    artifactPaths: string[];
    artifacts: MavenResolvedArtifact[];
    stdout: string;
    stderr: string;
}

export interface MavenDependencyClasspathOptions {
    timeoutMs?: number;
    // Set when the module depends on other modules of the same build.
    externalOnly?: {
        tree: MavenDependencyTreeNode;
        ownModules: readonly string[];
        // The repositories element of the effective POM, so libraries are found where the project finds them.
        repositories?: string;
    };
}

const MAVEN_DEPENDENCY_PLUGIN_VERSION = '3.11.0';
const DEFAULT_DEPENDENCY_CLASSPATH_TIMEOUT_MS = 120_000;

function parseResolvedArtifactLine(line: string): MavenResolvedArtifact {
    let normalizedLine = line.trim().replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, '');

    const moduleMetadataIndex = normalizedLine.indexOf(' -- module ');

    if (moduleMetadataIndex >= 0) {
        normalizedLine = normalizedLine.slice(0, moduleMetadataIndex).trimEnd();
    }

    const optional = normalizedLine.endsWith(' (optional)');

    if (optional) {
        normalizedLine = normalizedLine.slice(0, -' (optional)'.length);
    }

    const artifactPathMatch = /^(.+?):((?:[A-Za-z]:[\\/]|\\\\|\/).+)$/.exec(normalizedLine);
    const coordinateText = artifactPathMatch?.[1] ?? normalizedLine;
    const coordinateParts = coordinateText.split(':');

    let groupId: string;
    let artifactId: string;
    let type: string;
    let classifier: string | undefined;
    let version: string;
    let scope: string;

    if (coordinateParts.length === 5) {
        [groupId, artifactId, type, version, scope] = coordinateParts;
    } else if (coordinateParts.length === 6) {
        [groupId, artifactId, type, classifier, version, scope] = coordinateParts;
    } else {
        throw new Error(`Unable to parse Maven dependency coordinates: ${coordinateText}`);
    }

    if ([groupId, artifactId, type, version, scope].some((value) => value.trim().length === 0)) {
        throw new Error(`Maven dependency coordinates contain an empty required field: ${coordinateText}`);
    }

    const filePath = artifactPathMatch?.[2].trim();

    return {
        groupId,
        artifactId,
        type,
        version,
        scope,
        ...(classifier === undefined ? {} : { classifier }),
        ...(filePath === undefined ? {} : { filePath }),
        ...(optional ? { optional: true } : {})
    };
}

export function parseMavenDependencyList(dependencyListText: string): MavenResolvedArtifact[] {
    const artifacts: MavenResolvedArtifact[] = [];
    let isReadingResolvedArtifacts = false;

    for (const rawLine of dependencyListText.split(/\r?\n/)) {
        const line = rawLine.replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, '').trim();

        if (!line) {
            continue;
        }

        if (/^The following files have been resolved:$/i.test(line)) {
            isReadingResolvedArtifacts = true;
            continue;
        }

        if (/^The following files (?:were skipped|have NOT been resolved):$/i.test(line)) {
            isReadingResolvedArtifacts = false;
            continue;
        }

        if (!isReadingResolvedArtifacts || line.toLowerCase() === 'none') {
            continue;
        }

        artifacts.push(parseResolvedArtifactLine(line));
    }

    return artifacts;
}

export function parseMavenDependencyClasspath(classpathText: string): string[] {
    const trimmedClasspath = classpathText.trim();

    if (!trimmedClasspath) {
        return [];
    }

    const artifactPaths = trimmedClasspath.split(path.delimiter)
        .map((artifactPath) => artifactPath.trim())
        .filter((artifactPath) => artifactPath.length > 0);

    return [...new Set(artifactPaths)];
}

function escapeXml(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function hasOwnModuleDependency(tree: MavenDependencyTreeNode, ownModules: readonly string[]): boolean {
    return (tree.children ?? []).some((node) => ownModules.includes(`${node.groupId}:${node.artifactId}`) || hasOwnModuleDependency(node, ownModules));
}

// Maven cannot list the files of a module that depends on a sibling which has not been built. This writes a POM
// with only the outside libraries of the resolved tree, at the versions Maven chose, so nothing has to be built.
export function buildExternalDependenciesPom(tree: MavenDependencyTreeNode, ownModules: readonly string[], repositories = ''): string | undefined {
    const found = new Map<string, string>();

    const visit = (node: MavenDependencyTreeNode): void => {
        for (const child of node.children ?? []) {
            const scope = child.scope || 'compile';

            if (!ownModules.includes(`${child.groupId}:${child.artifactId}`) && (scope === 'compile' || scope === 'runtime') && child.version) {
                const fields = [['groupId', child.groupId], ['artifactId', child.artifactId], ['version', child.version],
                    ['type', child.type ?? 'jar'], ['classifier', child.classifier ?? ''], ['scope', scope]];
                const xml = fields.filter(([, value]) => value !== '').map(([name, value]) => `<${name}>${escapeXml(value)}</${name}>`).join('');

                found.set(`${child.groupId}:${child.artifactId}:${child.type ?? 'jar'}:${child.classifier ?? ''}`,
                    `<dependency>${xml}<exclusions><exclusion><groupId>*</groupId><artifactId>*</artifactId></exclusion></exclusions></dependency>`);
            }

            visit(child);
        }
    };

    visit(tree);

    if (found.size === 0) {
        return undefined;
    }

    return ['<?xml version="1.0" encoding="UTF-8"?>',
        '<project xmlns="http://maven.apache.org/POM/4.0.0">',
        '<modelVersion>4.0.0</modelVersion>',
        '<groupId>dependency-advisor</groupId><artifactId>external-dependencies</artifactId><version>1</version>',
        repositories,
        '<dependencies>', ...found.values(), '</dependencies>',
        '</project>'].filter((line) => line !== '').join('\n');
}

export async function generateMavenDependencyClasspath(environment: MavenEnvironment, projectDirectory: string, options: MavenDependencyClasspathOptions = {}): Promise<MavenDependencyClasspathResult> {
    const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'dependency-advisor-'));
    const outputFile = path.join(temporaryDirectory, 'dependency-list.txt');

    try {
        const external = options.externalOnly;
        const pomFile = path.join(temporaryDirectory, 'pom.xml');

        if (external !== undefined) {
            const pom = buildExternalDependenciesPom(external.tree, external.ownModules, external.repositories);

            if (pom === undefined) {
                return { artifactPaths: [], artifacts: [], stdout: '', stderr: '' };
            }

            await writeFile(pomFile, pom, 'utf8');
        }

        const executionResult = await runMavenCommand(
            environment,
            [
                ...(external === undefined ? [] : ['-f', pomFile]),
                '-N',
                '-ntp',
                `org.apache.maven.plugins:maven-dependency-plugin:${MAVEN_DEPENDENCY_PLUGIN_VERSION}:list`,
                '-DincludeScope=runtime',
                '-DoutputAbsoluteArtifactFilename=true',
                `-DoutputFile=${outputFile}`
            ],
            {
                cwd: projectDirectory,
                timeoutMs: options.timeoutMs ?? DEFAULT_DEPENDENCY_CLASSPATH_TIMEOUT_MS
            }
        );

        const dependencyListText = await readFile(outputFile, 'utf8');
        const artifacts = parseMavenDependencyList(dependencyListText);

        const artifactPaths = [...new Set(
            artifacts.flatMap((artifact) => artifact.filePath === undefined ? [] : [artifact.filePath])
        )];

        return {
            artifactPaths,
            artifacts,
            stdout: executionResult.stdout,
            stderr: executionResult.stderr
        };
    } finally {
        await rm(temporaryDirectory, { recursive: true, force: true });
    }
}