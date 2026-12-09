import type { MavenDependencyAnalysis, MavenDependencyTreeNode, MavenProject } from '../models/maven';
import type { MavenJavaCompatibilityAnalysis, MavenProjectContext } from '../models/maven-project-context';
import { analyzeMavenDependencies, findManagedDependency } from './dependency-management';

function analyzeMavenJavaCompatibility(originalProject: MavenProject, effectiveProject?: MavenProject): MavenJavaCompatibilityAnalysis {
    if (effectiveProject?.javaCompatibility) {
        return {
            settings: effectiveProject.javaCompatibility,
            source: 'effective-pom'
        };
    }

    if (originalProject.javaCompatibility) {
        return {
            settings: originalProject.javaCompatibility,
            source: 'original-pom'
        };
    }

    return {
        source: 'unavailable'
    };
}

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
        dependencyAnalysisSource: effectiveProject ? 'effective-pom' : 'original-pom',
        javaCompatibilityAnalysis: analyzeMavenJavaCompatibility(originalProject, effectiveProject)
    };
}