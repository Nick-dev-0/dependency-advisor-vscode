import type { DeclaredProjectDependency, KnownDirectDependency, ProjectContext, ProjectCoordinate, ProjectDependencyNode, SnippetStyle } from '../models/project-context';
import type { GradleDeclaredDependency, GradleGraph, GradleGraphNode, GradleReport } from './gradle-report';

export interface GradleBuildStyle {
    dsl: 'kotlin' | 'groovy';
    versionCatalog: boolean;
}

type MavenLikeScope = 'compile' | 'runtime' | 'provided' | 'test';

const SCOPE_BY_CONFIGURATION: Record<string, MavenLikeScope> = {
    api: 'compile',
    implementation: 'compile',
    compileOnly: 'provided',
    runtimeOnly: 'runtime',
    testImplementation: 'test',
    testCompileOnly: 'test',
    testRuntimeOnly: 'test'
};

function keyOf(entry: { group: string; name: string }): string {
    return `${entry.group}:${entry.name}`;
}

function usableGraph(graph: GradleGraph): GradleGraphNode[] | undefined {
    return graph.available && graph.error === undefined ? graph.children ?? [] : undefined;
}

function toTreeNode(node: GradleGraphNode, scope: MavenLikeScope): ProjectDependencyNode {
    const children = (node.children ?? []).filter((child) => child.platform !== true).map((child) => toTreeNode(child, scope));

    return {
        groupId: node.group,
        artifactId: node.name,
        version: node.version,
        scope,
        ...(children.length === 0 ? {} : { children })
    };
}

// Compile and runtime are merged the way Maven scopes work. What only the test classpaths have gets the test scope.
function buildTree(compile: GradleGraphNode[] | undefined, runtime: GradleGraphNode[] | undefined, test: GradleGraphNode[]): ProjectDependencyNode | undefined {
    if (compile === undefined && runtime === undefined) {
        return undefined;
    }

    const regular = (nodes: GradleGraphNode[] | undefined): Map<string, GradleGraphNode> =>
        new Map((nodes ?? []).filter((node) => node.platform !== true).map((node) => [keyOf(node), node]));

    const compileNodes = regular(compile);
    const runtimeNodes = regular(runtime);
    const children: ProjectDependencyNode[] = [];

    for (const key of new Set([...compileNodes.keys(), ...runtimeNodes.keys()])) {
        const inCompile = compileNodes.get(key);
        const inRuntime = runtimeNodes.get(key);
        const scope: MavenLikeScope = inCompile !== undefined && inRuntime !== undefined ? 'compile' : inRuntime !== undefined ? 'runtime' : 'provided';

        children.push(toTreeNode((inRuntime ?? inCompile) as GradleGraphNode, scope));
    }

    for (const [key, node] of regular(test)) {
        if (!compileNodes.has(key) && !runtimeNodes.has(key)) {
            children.push(toTreeNode(node, 'test'));
        }
    }

    return { groupId: '', artifactId: '', children };
}

function collectOwnModules(nodes: readonly GradleGraphNode[], found = new Set<string>()): Set<string> {
    for (const node of nodes) {
        if (node.module === true) {
            found.add(keyOf(node));
        }

        collectOwnModules(node.children ?? [], found);
    }

    return found;
}

function parseJavaVersion(value: string | undefined): number | undefined {
    if (value === undefined) {
        return undefined;
    }

    const match = /^(?:1\.)?(\d+)$/.exec(value.trim());
    const version = match === null ? undefined : Number(match[1]);

    return version !== undefined && version > 0 ? version : undefined;
}

function describeJava(report: GradleReport): { version?: number; configuration: string } {
    const { release, toolchain, targetCompatibility } = report.java;

    if (release !== undefined) {
        return { version: release, configuration: 'release-configured' };
    }

    if (toolchain !== undefined) {
        return { version: toolchain, configuration: 'toolchain-configured' };
    }

    const target = parseJavaVersion(targetCompatibility);

    if (target === undefined) {
        return { configuration: 'unavailable' };
    }

    // Without any setting, Java compiles for the JDK that runs Gradle, so a match cannot be told apart from a setting.
    return { version: target, configuration: target === report.java.gradleJdk ? 'compatibility-or-gradle-jdk' : 'compatibility-configured' };
}

function collectManagedVersions(platforms: GradleDeclaredDependency[], graphs: Array<GradleGraphNode[] | undefined>): Map<string, string> {
    const versions = new Map<string, string>();
    const declared = new Set(platforms.map(keyOf));

    for (const nodes of graphs) {
        for (const node of nodes ?? []) {
            if (node.platform === true && declared.has(keyOf(node))) {
                for (const constraint of node.constraints ?? []) {
                    if (!versions.has(keyOf(constraint))) {
                        versions.set(keyOf(constraint), constraint.version);
                    }
                }
            }
        }
    }

    return versions;
}

export function createProjectContextFromGradle(report: GradleReport, style: GradleBuildStyle): ProjectContext {
    const compile = usableGraph(report.graphs.compileClasspath);
    const runtime = usableGraph(report.graphs.runtimeClasspath);
    const testCompile = usableGraph(report.graphs.testCompileClasspath);
    const testRuntime = usableGraph(report.graphs.testRuntimeClasspath);
    // The runtime classpath comes last, so its version wins when the two test classpaths differ.
    const test = [...(testCompile ?? []), ...(testRuntime ?? [])];
    const dependencyTree = buildTree(compile, runtime, test);
    const ownModules = collectOwnModules([...test, ...(compile ?? []), ...(runtime ?? [])]);
    const resolvedVersions = new Map<string, string>();

    for (const node of [...test, ...(compile ?? []), ...(runtime ?? [])]) {
        if (node.platform !== true) {
            resolvedVersions.set(keyOf(node), node.version);
        }
    }

    const platforms = report.declared.filter((entry) => entry.platform === true);
    const regular = report.declared.filter((entry) => entry.platform !== true && SCOPE_BY_CONFIGURATION[entry.configuration] !== undefined);

    const declaredDependencies: DeclaredProjectDependency[] = regular.map((entry) => {
        const version = resolvedVersions.get(keyOf(entry)) ?? entry.version;

        return {
            groupId: entry.group,
            artifactId: entry.name,
            ...(version === undefined ? {} : { version }),
            scope: SCOPE_BY_CONFIGURATION[entry.configuration],
            versionManaged: entry.version === undefined
        };
    });

    const known = new Map<string, KnownDirectDependency>();

    for (const entry of regular) {
        const resolved = resolvedVersions.get(keyOf(entry));
        const version = resolved ?? entry.version;

        known.set(keyOf(entry), {
            groupId: entry.group,
            artifactId: entry.name,
            ...(version === undefined ? {} : { version }),
            ...(version === undefined ? {} : { versionSource: resolved === undefined ? 'declared' : 'resolved dependency tree' })
        });
    }

    for (const child of dependencyTree?.children ?? []) {
        const key = `${child.groupId}:${child.artifactId}`;

        if (!known.has(key) && !ownModules.has(key)) {
            known.set(key, {
                groupId: child.groupId,
                artifactId: child.artifactId,
                ...(child.version === undefined ? {} : { version: child.version, versionSource: 'resolved dependency tree' })
            });
        }
    }

    const managedVersions = collectManagedVersions(platforms, [compile, runtime]);
    const java = describeJava(report);
    const warnings: string[] = [];

    if (!report.javaProject) {
        warnings.push(`${report.path === ':' ? 'The root Gradle project' : `The Gradle project ${report.path}`} does not use the Java plugin, so no dependencies could be read from it.`);
    }

    const failures = [...new Set([report.graphs.compileClasspath, report.graphs.runtimeClasspath].flatMap((graph) => graph.error === undefined ? [] : [graph.error]))];

    if (failures.length > 0) {
        warnings.push(`Gradle could not resolve part of the dependency graph. ${failures.join(' ')}`);
    } else if (dependencyTree === undefined && report.javaProject) {
        warnings.push('The dependency tree was not available, so dependencies that arrive transitively may not have been detected.');
    }

    const testFailures = [...new Set([report.graphs.testCompileClasspath, report.graphs.testRuntimeClasspath].flatMap((graph) => graph.error === undefined ? [] : [graph.error]))];

    if (testFailures.length > 0) {
        warnings.push(`Gradle could not resolve the test classpath, so some test dependencies may not have been checked. ${testFailures.join(' ')}`);
    }

    if (report.unresolved.length > 0) {
        warnings.push(`Gradle could not resolve ${report.unresolved.length} dependency(ies), for example ${report.unresolved[0]}.`);
    }

    const importedPlatforms: ProjectCoordinate[] = platforms.map((entry) => ({
        groupId: entry.group,
        artifactId: entry.name,
        ...(entry.version === undefined ? {} : { version: entry.version })
    }));

    const snippetStyle: SnippetStyle = { buildTool: 'gradle', dsl: style.dsl, versionCatalog: style.versionCatalog };

    return {
        buildTool: 'gradle',
        project: { ...(report.project.group === '' ? {} : { groupId: report.project.group }), name: report.project.name },
        importedPlatforms,
        declaredDependencies,
        knownDirectDependencies: [...known.values()],
        ...(dependencyTree === undefined ? {} : { dependencyTree }),
        ...(ownModules.size === 0 ? {} : { ownModules: [...ownModules] }),
        managedVersions,
        managedDependencyCount: managedVersions.size,
        ...(java.version === undefined ? {} : { javaTargetVersion: java.version }),
        javaConfiguration: java.configuration,
        warnings,
        snippetStyle
    };
}
