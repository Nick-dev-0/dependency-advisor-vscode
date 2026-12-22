import type { ProjectContext } from '../models/project-context';
import type { GradleReport } from './gradle-report';

// The lines written to the Output channel after a Gradle project was read.
export function describeGradleInspection(report: GradleReport, projectContext: ProjectContext): string[] {
    const treeEntries = (projectContext.dependencyTree?.children ?? []).length;
    const javaText = projectContext.javaTargetVersion === undefined
        ? 'unknown'
        : `${projectContext.javaTargetVersion} (${projectContext.javaConfiguration})`;

    return [
        ...(report.path === ':' ? [] : [`Module: ${report.path}`]),
        `Gradle version: ${report.gradleVersion}`,
        `Project: ${projectContext.project.groupId === undefined ? '' : `${projectContext.project.groupId}:`}${projectContext.project.name}`,
        `Java target: ${javaText}`,
        `Declared dependencies: ${projectContext.declaredDependencies.length}`,
        projectContext.dependencyTree === undefined
            ? 'Resolved dependency tree: not available'
            : `Resolved dependency tree: ${treeEntries} direct dependency(ies) on the compile and runtime classpaths`,
        ...projectContext.warnings.map((warning) => `Note: ${warning}`)
    ];
}
