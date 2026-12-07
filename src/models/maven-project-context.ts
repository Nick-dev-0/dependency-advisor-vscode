import type { MavenDependencyAnalysis, MavenDependencyTreeNode, MavenProject } from './maven';

export interface MavenProjectContext {
    originalProject: MavenProject;
    effectiveProject?: MavenProject;
    dependencyTree?: MavenDependencyTreeNode;
    analyzedDependencies: MavenDependencyAnalysis[];
    dependencyAnalysisSource: 'effective-pom' | 'original-pom';
}