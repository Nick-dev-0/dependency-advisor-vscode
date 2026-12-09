import type { MavenDependencyAnalysis, MavenDependencyTreeNode, MavenJavaCompatibility, MavenProject } from './maven';

export type MavenJavaCompatibilityStatus =
    | 'release-configured'
    | 'source-and-target-configured'
    | 'partial-configuration'
    | 'plugin-management-only'
    | 'conflicting-configuration'
    | 'unresolved-configuration'
    | 'unavailable';

export interface MavenJavaCompatibilityAnalysis {
    settings?: MavenJavaCompatibility;
    source: 'effective-pom' | 'original-pom' | 'unavailable';
    status: MavenJavaCompatibilityStatus;
    configuredRelease?: string;
    configuredSource?: string;
    configuredTarget?: string;
}

export interface MavenProjectContext {
    originalProject: MavenProject;
    effectiveProject?: MavenProject;
    dependencyTree?: MavenDependencyTreeNode;
    analyzedDependencies: MavenDependencyAnalysis[];
    dependencyAnalysisSource: 'effective-pom' | 'original-pom';
    javaCompatibilityAnalysis: MavenJavaCompatibilityAnalysis;
}