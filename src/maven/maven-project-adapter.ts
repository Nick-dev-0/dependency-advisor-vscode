import type { MavenDependency } from '../models/maven';
import type { MavenProjectContext } from '../models/maven-project-context';
import type { KnownDirectDependency, ProjectContext } from '../models/project-context';
import { getMavenJavaBytecodeTargetVersion } from './maven-project-context';

// A version that still has a property reference was not resolved, so it is not a version to show or compare.
function resolvedVersion(version: string | undefined): string | undefined {
    return version === undefined || version.includes('${') ? undefined : version;
}

function describeDirectDependency(artifact: Pick<MavenDependency, 'groupId' | 'artifactId'>, projectContext: MavenProjectContext): KnownDirectDependency | undefined {
    const matchesArtifact = (dependency: MavenDependency): boolean =>
        dependency.groupId === artifact.groupId && dependency.artifactId === artifact.artifactId;

    const originalDependency = projectContext.originalProject.dependencies.find(matchesArtifact);
    const effectiveDependency = projectContext.effectiveProject?.dependencies.find(matchesArtifact);
    const resolvedDirectDependency = projectContext.dependencyTree?.children?.find(matchesArtifact);

    if (!originalDependency && !effectiveDependency && !resolvedDirectDependency) {
        return undefined;
    }

    const analysis = projectContext.analyzedDependencies.find((dependencyAnalysis) =>
        matchesArtifact(dependencyAnalysis.declaredDependency)
    );

    const treeVersion = resolvedVersion(resolvedDirectDependency?.version);
    const analysisVersion = resolvedVersion(analysis?.versionSelection.version);
    const effectiveVersion = resolvedVersion(effectiveDependency?.version);
    const originalVersion = resolvedVersion(originalDependency?.version);

    const version = treeVersion ?? analysisVersion ?? effectiveVersion ?? originalVersion;

    const versionSource = treeVersion !== undefined
        ? 'resolved dependency tree'
        : analysisVersion !== undefined
            ? analysis?.versionSelection.source
            : effectiveVersion !== undefined
                ? 'effective POM'
                : originalVersion !== undefined
                    ? 'original POM'
                    : undefined;

    return {
        groupId: artifact.groupId,
        artifactId: artifact.artifactId,
        ...(version === undefined ? {} : { version }),
        ...(versionSource === undefined ? {} : { versionSource })
    };
}

function collectKnownDirectDependencies(projectContext: MavenProjectContext): KnownDirectDependency[] {
    const sources: MavenDependency[] = [
        ...projectContext.originalProject.dependencies,
        ...(projectContext.effectiveProject?.dependencies ?? []),
        ...(projectContext.dependencyTree?.children ?? [])
    ];

    const known = new Map<string, KnownDirectDependency>();

    for (const source of sources) {
        const key = `${source.groupId}:${source.artifactId}`;

        if (!known.has(key)) {
            const description = describeDirectDependency(source, projectContext);

            if (description !== undefined) {
                known.set(key, description);
            }
        }
    }

    return [...known.values()];
}

function collectManagedVersions(projectContext: MavenProjectContext): Map<string, string> {
    const managedDependencies = (projectContext.effectiveProject ?? projectContext.originalProject).managedDependencies;
    const versions = new Map<string, string>();
    const seen = new Set<string>();

    for (const dependency of managedDependencies) {
        const key = `${dependency.groupId}:${dependency.artifactId}`;

        if ((dependency.type ?? 'jar') !== 'jar' || (dependency.classifier ?? '') !== '' || seen.has(key)) {
            continue;
        }

        // Only the first matching entry counts, as Maven uses it.
        seen.add(key);

        // A version that still contains a property reference was not resolved, so it cannot be used.
        if (dependency.version !== undefined && !dependency.version.includes('${')) {
            versions.set(key, dependency.version);
        }
    }

    return versions;
}

export function createProjectContextFromMaven(projectContext: MavenProjectContext): ProjectContext {
    const originalProject = projectContext.originalProject;
    const parent = originalProject.parent;
    const javaTargetVersion = getMavenJavaBytecodeTargetVersion(projectContext.javaCompatibilityAnalysis);
    const warnings: string[] = [];

    if (projectContext.effectiveProject === undefined) {
        warnings.push('The effective POM was not available, so versions managed by a parent POM or BOM may not have been detected.');
    }

    if (projectContext.dependencyTree === undefined) {
        warnings.push('The dependency tree was not available, so dependencies that arrive transitively may not have been detected.');
    }

    return {
        buildTool: 'maven',
        project: {
            ...(originalProject.groupId === undefined ? {} : { groupId: originalProject.groupId }),
            name: originalProject.artifactId
        },
        ...(parent === undefined ? {} : { parent: { groupId: parent.groupId, artifactId: parent.artifactId, version: parent.version } }),
        importedPlatforms: originalProject.managedDependencies
            .filter((managedDependency) => managedDependency.type === 'pom' && managedDependency.scope === 'import')
            .map((bom) => ({
                groupId: bom.groupId,
                artifactId: bom.artifactId,
                ...(bom.version === undefined ? {} : { version: bom.version })
            })),
        declaredDependencies: projectContext.analyzedDependencies.map((analysis) => {
            const version = resolvedVersion(analysis.resolvedDependency?.version) ?? resolvedVersion(analysis.versionSelection.version);
            const scope = analysis.resolvedDependency?.scope ?? analysis.declaredDependency.scope;

            return {
                groupId: analysis.declaredDependency.groupId,
                artifactId: analysis.declaredDependency.artifactId,
                ...(version === undefined ? {} : { version }),
                ...(scope === undefined ? {} : { scope }),
                versionManaged: analysis.versionSelection.source === 'managed'
            };
        }),
        knownDirectDependencies: collectKnownDirectDependencies(projectContext),
        ...(projectContext.dependencyTree === undefined ? {} : { dependencyTree: projectContext.dependencyTree }),
        managedVersions: collectManagedVersions(projectContext),
        managedDependencyCount: (projectContext.effectiveProject ?? originalProject).managedDependencies.length,
        ...(javaTargetVersion === undefined ? {} : { javaTargetVersion }),
        javaConfiguration: projectContext.javaCompatibilityAnalysis.status,
        warnings,
        snippetStyle: { buildTool: 'maven' }
    };
}
