import type { MavenDependencyTreeNode } from '../models/maven';
import type { MavenProjectContext } from '../models/maven-project-context';
import { getMavenJavaBytecodeTargetVersion } from '../maven/maven-project-context';

export const DEFAULT_MAX_SUMMARY_DEPENDENCIES = 80;
export const DEFAULT_MAX_SUMMARY_FIELD_LENGTH = 200;

export interface ProjectSummaryOptions {
    maxDependencies?: number;
    maxFieldLength?: number;
}

export interface ProjectSummaryDependency {
    coordinate: string;
    version?: string;
    scope: string;
    versionManaged: boolean;
}

export interface ProjectSummary {
    project: string;
    parent?: string;
    importedBoms: string[];
    javaTargetVersion?: number;
    javaConfiguration: string;
    managedDependencyCount: number;
    transitiveDependencyCount?: number;
    dependencies: ProjectSummaryDependency[];
    omittedDependencyCount: number;
}

type CleanText = (value: string) => string;

function createTextCleaner(maxLength: number): CleanText {
    return (value) => {
        // POM values are not trusted. Control characters and line breaks are removed so a
        // value cannot start a new line of instructions when the summary is placed in a prompt.
        const singleLine = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();

        return singleLine.length > maxLength ? `${singleLine.slice(0, maxLength - 1)}…` : singleLine;
    };
}

function countTransitiveDependencies(dependencyTree: MavenDependencyTreeNode): number {
    const countEntries = (node: MavenDependencyTreeNode): number =>
        (node.children ?? []).reduce((total, child) => total + 1 + countEntries(child), 0);

    return countEntries(dependencyTree) - (dependencyTree.children?.length ?? 0);
}

function formatCoordinate(parts: ReadonlyArray<string | undefined>, clean: CleanText): string {
    return parts.filter((part): part is string => part !== undefined).map(clean).join(':');
}

export function createProjectSummary(projectContext: MavenProjectContext, options: ProjectSummaryOptions = {}): ProjectSummary {
    const maxDependencies = Math.max(0, options.maxDependencies ?? DEFAULT_MAX_SUMMARY_DEPENDENCIES);
    const clean = createTextCleaner(options.maxFieldLength ?? DEFAULT_MAX_SUMMARY_FIELD_LENGTH);
    const originalProject = projectContext.originalProject;
    const parent = originalProject.parent;

    const allDependencies: ProjectSummaryDependency[] = projectContext.analyzedDependencies.map((analysis) => {
        const version = analysis.resolvedDependency?.version ?? analysis.versionSelection.version;
        const scope = analysis.resolvedDependency?.scope ?? analysis.declaredDependency.scope ?? 'compile';

        return {
            coordinate: formatCoordinate([analysis.declaredDependency.groupId, analysis.declaredDependency.artifactId], clean),
            ...(version === undefined ? {} : { version: clean(version) }),
            scope: clean(scope),
            versionManaged: analysis.versionSelection.source === 'managed'
        };
    });

    const importedBoms = originalProject.managedDependencies
        .filter((managedDependency) => managedDependency.type === 'pom' && managedDependency.scope === 'import')
        .map((bom) => formatCoordinate([bom.groupId, bom.artifactId, bom.version], clean));

    const javaTargetVersion = getMavenJavaBytecodeTargetVersion(projectContext.javaCompatibilityAnalysis);
    const managedDependencies = (projectContext.effectiveProject ?? originalProject).managedDependencies;

    return {
        project: formatCoordinate([originalProject.groupId ?? parent?.groupId, originalProject.artifactId], clean),
        ...(parent === undefined ? {} : { parent: formatCoordinate([parent.groupId, parent.artifactId, parent.version], clean) }),
        importedBoms,
        ...(javaTargetVersion === undefined ? {} : { javaTargetVersion }),
        javaConfiguration: projectContext.javaCompatibilityAnalysis.status,
        managedDependencyCount: managedDependencies.length,
        ...(projectContext.dependencyTree === undefined ? {} : { transitiveDependencyCount: countTransitiveDependencies(projectContext.dependencyTree) }),
        dependencies: allDependencies.slice(0, maxDependencies),
        omittedDependencyCount: Math.max(0, allDependencies.length - maxDependencies)
    };
}

export function formatProjectSummary(summary: ProjectSummary): string {
    const lines = [`Project: ${summary.project}`];

    if (summary.parent !== undefined) {
        lines.push(`Parent: ${summary.parent}`);
    }

    if (summary.importedBoms.length > 0) {
        lines.push(`Imported BOMs: ${summary.importedBoms.join(', ')}`);
    }

    lines.push(`Java target: ${summary.javaTargetVersion ?? 'unknown'} (${summary.javaConfiguration})`);
    lines.push(`Managed dependency versions: ${summary.managedDependencyCount}`);
    lines.push(`Transitive dependencies: ${summary.transitiveDependencyCount ?? 'unknown (dependency tree unavailable)'}`);

    const totalDependencies = summary.dependencies.length + summary.omittedDependencyCount;

    lines.push(`Direct dependencies (${totalDependencies}):`);

    for (const dependency of summary.dependencies) {
        const details = dependency.versionManaged ? `${dependency.scope}, managed` : dependency.scope;

        lines.push(`- ${dependency.coordinate}${dependency.version === undefined ? '' : ` ${dependency.version}`} [${details}]`);
    }

    if (summary.omittedDependencyCount > 0) {
        lines.push(`- ... and ${summary.omittedDependencyCount} more not shown`);
    }

    return lines.join('\n');
}
