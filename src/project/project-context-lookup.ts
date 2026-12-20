import type { MavenDependency, MavenTransitiveDependencyAnalysis } from '../models/maven';
import type { ProjectContext } from '../models/project-context';
import { findTransitiveDependencyPaths } from '../maven/dependency-tree';

export type ArtifactProjectPresence =
    | { status: 'direct'; version?: string; versionSource?: string }
    | { status: 'transitive'; paths: MavenTransitiveDependencyAnalysis[] }
    | { status: 'not-found' }
    | { status: 'unknown' };

export function findArtifactInProjectContext(artifact: Pick<MavenDependency, 'groupId' | 'artifactId'>, projectContext: ProjectContext): ArtifactProjectPresence {
    const direct = projectContext.knownDirectDependencies.find((dependency) =>
        dependency.groupId === artifact.groupId && dependency.artifactId === artifact.artifactId
    );

    if (direct !== undefined) {
        return {
            status: 'direct',
            ...(direct.version === undefined ? {} : { version: direct.version }),
            ...(direct.versionSource === undefined ? {} : { versionSource: direct.versionSource })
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
