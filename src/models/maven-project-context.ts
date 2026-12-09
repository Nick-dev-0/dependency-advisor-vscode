import type { MavenDependencyAnalysis, MavenDependencyTreeNode, MavenJavaCompatibility, MavenProject } from './maven';

export interface MavenJavaCompatibilityAnalysis {
    settings?: MavenJavaCompatibility;
    source: 'effective-pom' | 'original-pom' | 'unavailable';
}

export interface MavenProjectContext {
    originalProject: MavenProject;
    effectiveProject?: MavenProject;
    dependencyTree?: MavenDependencyTreeNode;
    analyzedDependencies: MavenDependencyAnalysis[];
    dependencyAnalysisSource: 'effective-pom' | 'original-pom';
    javaCompatibilityAnalysis: MavenJavaCompatibilityAnalysis;
}