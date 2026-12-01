import type {MavenDependency, MavenManagedDependency, MavenDependencyVersionSelection, MavenDependencyAnalysis, MavenDependencyTreeNode} from '../models/maven';
import { collectTransitiveDependencyPaths, findResolvedDirectDependency } from './dependency-tree';

export function findManagedDependency(dependency: MavenDependency, managedDependencies: MavenManagedDependency[]) : MavenManagedDependency | undefined {
    const dependencyType = dependency.type ?? 'jar';
    const dependencyClassifier = dependency.classifier ?? '';

    return managedDependencies.find((managedDependency) =>
        managedDependency.groupId === dependency.groupId
        && managedDependency.artifactId === dependency.artifactId
        && (managedDependency.type ?? 'jar') === dependencyType
        && (managedDependency.classifier ?? '') === dependencyClassifier
    );
}

export function selectDependencyVersion(dependency: MavenDependency, managedDependencies: MavenManagedDependency[]): MavenDependencyVersionSelection {
    if (dependency.version !== undefined) {
        return {
            version: dependency.version,
            source: 'declared'
        };
    }

    const managedDependency = findManagedDependency(dependency, managedDependencies);

    if (managedDependency?.version !== undefined) {
        return {
            version: managedDependency.version,
            source: 'managed'
        };
    }

    return {
        version: undefined,
        source: 'unresolved'
    };
}

export function analyzeMavenDependencies(dependencies: MavenDependency[], managedDependencies: MavenManagedDependency[], dependencyTree?: MavenDependencyTreeNode): MavenDependencyAnalysis[] {
    return dependencies.map((dependency) => {
        const analysis: MavenDependencyAnalysis = {
            declaredDependency: dependency,
            versionSelection: selectDependencyVersion(dependency, managedDependencies)
        };

        if (dependencyTree) {
            const resolvedDependency = findResolvedDirectDependency(dependency, dependencyTree);

            if (resolvedDependency) {
                analysis.resolvedDependency = resolvedDependency;
                analysis.transitiveDependencies = collectTransitiveDependencyPaths(resolvedDependency);
            }
        }

        return analysis;
    });
}

