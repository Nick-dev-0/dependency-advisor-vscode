import type { MavenDependency, MavenTransitiveDependencyAnalysis } from '../models/maven';
import type { MavenProjectContext } from '../models/maven-project-context';
import { findTransitiveDependencyPaths } from './dependency-tree';

export type MavenArtifactProjectPresence =
    | { status: 'direct'; version?: string; versionSource?: string }
    | { status: 'transitive'; paths: MavenTransitiveDependencyAnalysis[] }
    | { status: 'not-found' }
    | { status: 'unknown' };

export function findArtifactInProjectContext(artifact: Pick<MavenDependency, 'groupId' | 'artifactId'>, projectContext: MavenProjectContext): MavenArtifactProjectPresence {
    const matchesArtifact = (dependency: MavenDependency): boolean =>
        dependency.groupId === artifact.groupId && dependency.artifactId === artifact.artifactId;

    const originalDependency = projectContext.originalProject.dependencies.find(matchesArtifact);
    const effectiveDependency = projectContext.effectiveProject?.dependencies.find(matchesArtifact);
    const resolvedDirectDependency = projectContext.dependencyTree?.children?.find(matchesArtifact);

    const analysis = projectContext.analyzedDependencies.find((dependencyAnalysis) =>
        matchesArtifact(dependencyAnalysis.declaredDependency)
    );

    if (originalDependency || effectiveDependency || resolvedDirectDependency) {
        const version = resolvedDirectDependency?.version
            ?? analysis?.versionSelection.version
            ?? effectiveDependency?.version
            ?? originalDependency?.version;

        const versionSource = resolvedDirectDependency?.version !== undefined
            ? 'resolved dependency tree'
            : analysis?.versionSelection.version !== undefined
                ? analysis.versionSelection.source
                : effectiveDependency?.version !== undefined
                    ? 'effective POM'
                    : originalDependency?.version !== undefined
                        ? 'original POM'
                        : undefined;

        return {
            status: 'direct',
            version,
            versionSource
        };
    }

    if (!projectContext.dependencyTree) {
        return { status: 'unknown' };
    }

    const paths = findTransitiveDependencyPaths(artifact, projectContext.dependencyTree);

    if (paths.length > 0) {
        return {
            status: 'transitive',
            paths
        };
    }

    return { status: 'not-found' };
}