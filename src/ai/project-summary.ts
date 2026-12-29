import type { BuildTool, ProjectContext, ProjectDependencyNode } from '../models/project-context';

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
    buildTool: BuildTool;
    project: string;
    parent?: string;
    importedBoms: string[];
    javaTargetVersion?: number;
    javaConfiguration: string;
    managedDependencyCount: number;
    transitiveDependencyCount?: number;
    dependencies: ProjectSummaryDependency[];
    omittedDependencyCount: number;
    // Libraries that other modules of the same build use, as one line each.
    otherModuleDependencies?: string[];
}

const MAX_OTHER_MODULE_DEPENDENCIES = 40;

type CleanText = (value: string) => string;

function createTextCleaner(maxLength: number): CleanText {
    return (value) => {
        // POM values are not trusted. Control characters and line breaks are removed so a
        // value cannot start a new line of instructions when the summary is placed in a prompt.
        const singleLine = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();

        return singleLine.length > maxLength ? `${singleLine.slice(0, maxLength - 1)}…` : singleLine;
    };
}

function countTransitiveDependencies(dependencyTree: ProjectDependencyNode): number {
    const countEntries = (node: ProjectDependencyNode): number =>
        (node.children ?? []).reduce((total, child) => total + 1 + countEntries(child), 0);

    return countEntries(dependencyTree) - (dependencyTree.children?.length ?? 0);
}

function formatCoordinate(parts: ReadonlyArray<string | undefined>, clean: CleanText): string {
    // npm packages have an empty group, which is left out.
    return parts.filter((part): part is string => part !== undefined && part !== '').map(clean).join(':');
}

export function createProjectSummary(projectContext: ProjectContext, options: ProjectSummaryOptions = {}): ProjectSummary {
    const maxDependencies = Math.max(0, options.maxDependencies ?? DEFAULT_MAX_SUMMARY_DEPENDENCIES);
    const clean = createTextCleaner(options.maxFieldLength ?? DEFAULT_MAX_SUMMARY_FIELD_LENGTH);
    const parent = projectContext.parent;

    const allDependencies: ProjectSummaryDependency[] = projectContext.declaredDependencies.map((dependency) => ({
        coordinate: formatCoordinate([dependency.groupId, dependency.artifactId], clean),
        ...(dependency.version === undefined ? {} : { version: clean(dependency.version) }),
        scope: clean(dependency.scope ?? (projectContext.buildTool === 'npm' ? 'prod' : 'compile')),
        versionManaged: dependency.versionManaged
    }));

    const importedBoms = projectContext.importedPlatforms
        .map((platform) => formatCoordinate([platform.groupId, platform.artifactId, platform.version], clean));

    return {
        buildTool: projectContext.buildTool,
        project: formatCoordinate([projectContext.project.groupId ?? parent?.groupId, projectContext.project.name], clean),
        ...(parent === undefined ? {} : { parent: formatCoordinate([parent.groupId, parent.artifactId, parent.version], clean) }),
        importedBoms,
        ...(projectContext.javaTargetVersion === undefined ? {} : { javaTargetVersion: projectContext.javaTargetVersion }),
        javaConfiguration: projectContext.javaConfiguration,
        managedDependencyCount: projectContext.managedDependencyCount,
        ...(projectContext.dependencyTree === undefined ? {} : { transitiveDependencyCount: countTransitiveDependencies(projectContext.dependencyTree) }),
        dependencies: allDependencies.slice(0, maxDependencies),
        omittedDependencyCount: Math.max(0, allDependencies.length - maxDependencies),
        ...(projectContext.siblingDependencies === undefined || maxDependencies === 0 ? {} : {
            otherModuleDependencies: projectContext.siblingDependencies.slice(0, MAX_OTHER_MODULE_DEPENDENCIES)
                .map((dependency) => `${formatCoordinate([dependency.groupId, dependency.artifactId], clean)} ${clean(dependency.version)} (${clean(dependency.modules.join(', '))})`)
        })
    };
}

export function formatProjectSummary(summary: ProjectSummary): string {
    const lines = [`Project: ${summary.project}`];

    // Maven is the default, so its text stays as it was.
    if (summary.buildTool === 'gradle') {
        lines.push('Build tool: Gradle');
    } else if (summary.buildTool === 'npm') {
        lines.push('Build tool: npm');
    }

    if (summary.parent !== undefined) {
        lines.push(`Parent: ${summary.parent}`);
    }

    if (summary.importedBoms.length > 0) {
        lines.push(`${summary.buildTool === 'gradle' ? 'Platforms' : 'Imported BOMs'}: ${summary.importedBoms.join(', ')}`);
    }

    if (summary.buildTool !== 'npm') {
        lines.push(`Java target: ${summary.javaTargetVersion ?? 'unknown'} (${summary.javaConfiguration})`);
        lines.push(`Managed dependency versions: ${summary.managedDependencyCount}`);
    }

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

    if (summary.otherModuleDependencies !== undefined) {
        lines.push('Used by other modules of this build:');
        summary.otherModuleDependencies.forEach((dependency) => lines.push(`- ${dependency}`));
    }

    return lines.join('\n');
}
