import type { ProjectContext } from '../models/project-context';
import type { GradleReport } from './gradle-report';

// The lines written to the Output channel after a Gradle project was read.
export function describeGradleInspection(report: GradleReport, projectContext: ProjectContext): string[] {
    const entries = (projectContext.dependencyTree?.children ?? [])
        .filter((entry) => !projectContext.ownModules?.includes(`${entry.groupId}:${entry.artifactId}`));
    const testEntries = entries.filter((entry) => entry.scope === 'test').length;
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
            : `Resolved dependency tree: ${entries.length - testEntries} direct dependency(ies) on the compile and runtime classpaths${testEntries === 0 ? '' : `, ${testEntries} more for tests`}`,
        ...projectContext.warnings.map((warning) => `Note: ${warning}`)
    ];
}
