import type { MavenDependencyAnalysis, MavenDependencyTreeNode, MavenProject } from '../models/maven';
import type { MavenProjectContext } from '../models/maven-project-context';
import { analyzeMavenDependencies, findManagedDependency } from './dependency-management';

export function createMavenProjectContext(originalProject: MavenProject, effectiveProject?: MavenProject, dependencyTree?: MavenDependencyTreeNode): MavenProjectContext {
    const dependenciesForAnalysis = originalProject.dependencies.map((dependency) => {
        if (!effectiveProject || dependency.version === undefined) {
            return dependency;
        }

        const effectiveDependency = findManagedDependency(dependency, effectiveProject.dependencies);

        if (effectiveDependency?.version !== undefined) {
            return {
                ...dependency,
                version: effectiveDependency.version
            };
        }

        return dependency;
    });

    const managedDependencies = effectiveProject?.managedDependencies ?? originalProject.managedDependencies;
    const analyzedDependencies: MavenDependencyAnalysis[] = analyzeMavenDependencies(dependenciesForAnalysis, managedDependencies, dependencyTree);

    return {
        originalProject,
        effectiveProject,
        dependencyTree,
        analyzedDependencies,
        dependencyAnalysisSource: effectiveProject ? 'effective-pom' : 'original-pom'
    };
}