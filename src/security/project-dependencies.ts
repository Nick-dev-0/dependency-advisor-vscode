import type { ProjectContext, ProjectDependencyNode } from '../models/project-context';
import { isCheckableCoordinate } from './osv-client';
import type { OsvCoordinate } from './osv-client';

export interface ProjectDependencyRef extends OsvCoordinate {
    scope?: string;
    direct: boolean;
    // For a transitive dependency, the direct dependency that brings it in.
    via?: string;
    // True when via is a module of the same build.
    viaOwnModule?: boolean;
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

// Uses the versions the build tool resolved, so what is checked is what the project really ships.
export function collectProjectDependencies(projectContext: ProjectContext): ProjectDependencies {
    const found = new Map<string, ProjectDependencyRef>();
    let skipped = 0;
    const own = new Set(projectContext.ownModules);

    const add = (node: ProjectDependencyNode, direct: boolean, via: string | undefined): void => {
        // The person's own modules are not sent to OSV. What they bring in is still checked.
        if (own.has(`${node.groupId}:${node.artifactId}`)) {
            return;
        }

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
            ...(direct || via === undefined ? {} : { via, ...(own.has(via) ? { viaOwnModule: true } : {}) })
        });
    };

    const tree = projectContext.dependencyTree;

    if (tree !== undefined) {
        const direct = tree.children ?? [];

        direct.forEach((node) => add(node, true, undefined));

        const walk = (node: ProjectDependencyNode, via: string): void => {
            for (const child of node.children ?? []) {
                add(child, false, via);
                walk(child, via);
            }
        };

        direct.forEach((node) => walk(node, `${node.groupId}:${node.artifactId}`));

        return { dependencies: [...found.values()], includesTransitive: true, skipped };
    }

    for (const dependency of projectContext.declaredDependencies) {
        add(dependency, true, undefined);
    }

    return { dependencies: [...found.values()], includesTransitive: false, skipped };
}

// The versions the other projects of the same build tool declare, so advice can keep a workspace consistent.
export function collectOtherVersions(projectContexts: Iterable<ProjectContext>, current: ProjectContext): Map<string, string[]> {
    const versions = new Map<string, string[]>();

    for (const projectContext of projectContexts) {
        if (projectContext === current || projectContext.buildTool !== current.buildTool) {
            continue;
        }

        for (const { groupId, artifactId, version } of projectContext.declaredDependencies) {
            const key = `${groupId}:${artifactId}`;
            const known = versions.get(key) ?? [];

            if (version !== undefined && !known.includes(version)) {
                versions.set(key, [...known, version]);
            }
        }
    }

    return versions;
}
