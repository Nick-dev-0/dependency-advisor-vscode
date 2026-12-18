import type { MavenDependencyTreeNode } from '../models/maven';
import type { MavenProjectContext } from '../models/maven-project-context';
import { isCheckableCoordinate } from './osv-client';
import type { OsvCoordinate } from './osv-client';

export interface ProjectDependencyRef extends OsvCoordinate {
    scope?: string;
    direct: boolean;
    // For a transitive dependency, the direct dependency that brings it in.
    via?: string;
}

export interface ProjectDependencies {
    dependencies: ProjectDependencyRef[];
    // False when only the declared dependencies could be used, because the dependency tree was not available.
    includesTransitive: boolean;
    // Entries that were left out because their version is missing or is not a real Maven version.
    skipped: number;
}

function refKey(ref: OsvCoordinate): string {
    return `${ref.groupId}:${ref.artifactId}@${ref.version}`;
}

// Uses the versions Maven resolved, so what is checked is what the project really ships.
export function collectProjectDependencies(projectContext: MavenProjectContext): ProjectDependencies {
    const found = new Map<string, ProjectDependencyRef>();
    let skipped = 0;

    const add = (node: MavenDependencyTreeNode, direct: boolean, via: string | undefined): void => {
        const coordinate = { groupId: node.groupId, artifactId: node.artifactId, version: node.version ?? '' };

        if (!isCheckableCoordinate(coordinate)) {
            skipped++;
            return;
        }

        const key = refKey(coordinate);
        const existing = found.get(key);

        if (existing !== undefined && (existing.direct || !direct)) {
            return;
        }

        found.set(key, {
            ...coordinate,
            ...(node.scope === undefined ? {} : { scope: node.scope }),
            direct,
            ...(direct || via === undefined ? {} : { via })
        });
    };

    const tree = projectContext.dependencyTree;

    if (tree !== undefined) {
        const direct = tree.children ?? [];

        direct.forEach((node) => add(node, true, undefined));

        const walk = (node: MavenDependencyTreeNode, via: string): void => {
            for (const child of node.children ?? []) {
                add(child, false, via);
                walk(child, via);
            }
        };

        direct.forEach((node) => walk(node, `${node.groupId}:${node.artifactId}`));

        return { dependencies: [...found.values()], includesTransitive: true, skipped };
    }

    for (const analysis of projectContext.analyzedDependencies) {
        const version = analysis.resolvedDependency?.version ?? analysis.versionSelection.version;
        const scope = analysis.resolvedDependency?.scope ?? analysis.declaredDependency.scope;

        add({ ...analysis.declaredDependency, ...(version === undefined ? {} : { version }), ...(scope === undefined ? {} : { scope }) }, true, undefined);
    }

    return { dependencies: [...found.values()], includesTransitive: false, skipped };
}
