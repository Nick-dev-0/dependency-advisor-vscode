
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { MavenDependency, MavenDependencyTreeNode, MavenTransitiveDependencyAnalysis} from '../models/maven';
import type { MavenEnvironment } from './maven-environment';
import { parseMavenDependencyTree } from './dependency-tree-parser';
import { runMavenCommand } from './maven-runner';
import type { MavenReactorModule } from './maven-reactor';

export interface MavenDependencyTreeResult {
    tree: MavenDependencyTreeNode;
    stdout: string;
    stderr: string;
}

export interface MavenDependencyTreeOptions {
    timeoutMs?: number;
    // Set for a module of a multi module build, so Maven can see the sibling modules it depends on.
    reactor?: MavenReactorModule & { artifactId: string };
}

const MAVEN_DEPENDENCY_PLUGIN_VERSION = '3.11.0';
const DEFAULT_DEPENDENCY_TREE_TIMEOUT_MS = 120_000;

// -N reads one POM on its own. A module is instead built with its parent and the modules it needs, where the
// module asked for is the last one Maven handles, so its tree is what ends up in the output file.
export function buildDependencyTreeArguments(outputFile: string, reactor?: MavenReactorModule): string[] {
    return [
        ...(reactor === undefined ? ['-N'] : ['-pl', reactor.modulePath, '-am']),
        '-ntp',
        `org.apache.maven.plugins:maven-dependency-plugin:${MAVEN_DEPENDENCY_PLUGIN_VERSION}:tree`,
        '-DoutputType=json',
        `-DoutputFile=${outputFile}`
    ];
}

export async function generateMavenDependencyTree(environment: MavenEnvironment, projectDirectory: string, options: MavenDependencyTreeOptions = {}): Promise<MavenDependencyTreeResult> {
    const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'dependency-advisor-'));
    const outputFile = path.join(temporaryDirectory, 'dependency-tree.json');
    const timeoutMs = options.timeoutMs ?? DEFAULT_DEPENDENCY_TREE_TIMEOUT_MS;

    const run = async (reactor: MavenReactorModule | undefined): Promise<MavenDependencyTreeResult> => {
        const executionResult = await runMavenCommand(environment, buildDependencyTreeArguments(outputFile, reactor), {
            cwd: reactor?.rootDirectory ?? projectDirectory,
            timeoutMs
        });

        const jsonText = await readFile(outputFile, 'utf8');

        if (!jsonText.trim()) {
            throw new Error('Maven generated an empty dependency tree JSON file.');
        }

        return { tree: parseMavenDependencyTree(jsonText), stdout: executionResult.stdout, stderr: executionResult.stderr };
    };

    try {
        const reactor = options.reactor;

        if (reactor !== undefined) {
            let problem: string;

            try {
                const result = await run(reactor);

                if (result.tree.artifactId === reactor.artifactId) {
                    return result;
                }

                problem = 'Maven wrote the tree of another module.';
            } catch (error) {
                problem = error instanceof Error ? error.message : String(error);
            }

            await rm(outputFile, { force: true });

            const result = await run(undefined);
            const note = `The tree could not be read through the parent build, so libraries that come from sibling modules may be missing. ${problem}`;

            return { ...result, stderr: [note, result.stderr].filter((text) => text.trim()).join('\n') };
        }

        return await run(undefined);
    } finally {
        await rm(temporaryDirectory, { recursive: true, force: true });
    }
}

export function findResolvedDirectDependency(dependency: MavenDependency, dependencyTree: MavenDependencyTreeNode): MavenDependencyTreeNode | undefined {
    const dependencyType = dependency.type ?? 'jar';
    const dependencyClassifier = dependency.classifier ?? '';

    return dependencyTree.children?.find((resolvedDependency) =>
        resolvedDependency.groupId === dependency.groupId
        && resolvedDependency.artifactId === dependency.artifactId
        && (resolvedDependency.type ?? 'jar') === dependencyType
        && (resolvedDependency.classifier ?? '') === dependencyClassifier
    );
}

export function collectTransitiveDependencyPaths(dependency: MavenDependencyTreeNode): MavenTransitiveDependencyAnalysis[] {
    const transitiveDependencies: MavenTransitiveDependencyAnalysis[] = [];

    function visitChildren(parent: MavenDependencyTreeNode, dependencyPath: MavenDependencyTreeNode[]): void {
        for (const child of parent.children ?? []) {
            const childPath = [...dependencyPath, child];

            transitiveDependencies.push({dependencyPath: childPath});

            visitChildren(child, childPath);
        }
    }

    visitChildren(dependency, [dependency]);

    return transitiveDependencies;
}

export function findTransitiveDependencyPaths(dependency: Pick<MavenDependency, 'groupId' | 'artifactId'>, dependencyTree: MavenDependencyTreeNode): MavenTransitiveDependencyAnalysis[] {
    const directDependencies = dependencyTree.children ?? [];

    return directDependencies.flatMap((directDependency) =>
        collectTransitiveDependencyPaths(directDependency).filter(({ dependencyPath }) => {
            const transitiveDependency = dependencyPath[dependencyPath.length - 1];

            return transitiveDependency.groupId === dependency.groupId
                && transitiveDependency.artifactId === dependency.artifactId;
        })
    );
}