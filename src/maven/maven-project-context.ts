import type { MavenDependencyAnalysis, MavenDependencyTreeNode, MavenJavaCompatibility, MavenJavaCompilerSettings, MavenProject } from '../models/maven';
import type { MavenJavaCompatibilityAnalysis, MavenProjectContext } from '../models/maven-project-context';
import { analyzeMavenDependencies, findManagedDependency } from './dependency-management';

type MavenJavaCompilerSettingName = keyof MavenJavaCompilerSettings;

function collectJavaSettingValues(settings: MavenJavaCompatibility, settingName: MavenJavaCompilerSettingName): string[] {
    const pluginValue = settings.compilerPlugin?.[settingName];

    const values = [
        settings.properties?.[settingName],
        pluginValue,
        pluginValue === undefined ? settings.compilerPluginManagement?.[settingName] : undefined
    ];

    return values.filter((value): value is string => value !== undefined);
}

function getUniqueSettingValue(values: string[]): string | undefined {
    const uniqueValues = [...new Set(values)];

    return uniqueValues.length === 1 ? uniqueValues[0] : undefined;
}

function hasConflictingValues(values: string[]): boolean {
    return new Set(values).size > 1;
}

function normalizeJavaVersionForComparison(version: string): string {
    return version.replace(/^1\.(\d+)$/, '$1');
}

function analyzeMavenJavaCompatibility(originalProject: MavenProject, effectiveProject?: MavenProject): MavenJavaCompatibilityAnalysis {
    const settings = effectiveProject?.javaCompatibility ?? originalProject.javaCompatibility;
    const source = effectiveProject?.javaCompatibility ? 'effective-pom' : originalProject.javaCompatibility ? 'original-pom' : 'unavailable';

    if (!settings) {
        return {
            source: 'unavailable',
            status: 'unavailable'
        };
    }

    const releaseValues = collectJavaSettingValues(settings, 'release');
    const sourceValues = collectJavaSettingValues(settings, 'source');
    const targetValues = collectJavaSettingValues(settings, 'target');

    const allValues = [...releaseValues, ...sourceValues, ...targetValues];

    if (allValues.length === 0) {
        return {
            source: 'unavailable',
            status: 'unavailable'
        };
    }

    const configuredRelease = getUniqueSettingValue(releaseValues);
    const configuredSource = getUniqueSettingValue(sourceValues);
    const configuredTarget = getUniqueSettingValue(targetValues);

    const hasConflictingDeclarations = [
        releaseValues,
        sourceValues,
        targetValues
    ].some(hasConflictingValues);

    const hasReleaseWithSourceOrTarget = releaseValues.length > 0
        && (sourceValues.length > 0 || targetValues.length > 0);

    const sourceAndTargetDisagree = configuredSource !== undefined
        && configuredTarget !== undefined
        && normalizeJavaVersionForComparison(configuredSource) !== normalizeJavaVersionForComparison(configuredTarget);

    const hasConflictingConfiguration = hasConflictingDeclarations
        || hasReleaseWithSourceOrTarget
        || sourceAndTargetDisagree;

    const hasUnresolvedValues = allValues.some((value) => /\$\{[^}]+\}/.test(value));

    const hasNonManagedSettings = settings.properties !== undefined || settings.compilerPlugin !== undefined;
    const hasOnlyManagedSettings = !hasNonManagedSettings && settings.compilerPluginManagement !== undefined;

    let status: MavenJavaCompatibilityAnalysis['status'];

    if (hasConflictingConfiguration) {
        status = 'conflicting-configuration';
    } else if (hasUnresolvedValues) {
        status = 'unresolved-configuration';
    } else if (hasOnlyManagedSettings) {
        status = 'plugin-management-only';
    } else if (configuredRelease !== undefined) {
        status = 'release-configured';
    } else if (configuredSource !== undefined && configuredTarget !== undefined) {
        status = 'source-and-target-configured';
    } else {
        status = 'partial-configuration';
    }

    return {
        settings,
        source,
        status,
        ...(configuredRelease === undefined ? {} : { configuredRelease }),
        ...(configuredSource === undefined ? {} : { configuredSource }),
        ...(configuredTarget === undefined ? {} : { configuredTarget })
    };
}

export function getMavenJavaBytecodeTargetVersion(analysis: MavenJavaCompatibilityAnalysis): number | undefined {
    let configuredVersion: string | undefined;

    if (analysis.status === 'release-configured') {
        configuredVersion = analysis.configuredRelease;
    } else if (analysis.status === 'source-and-target-configured' || analysis.status === 'partial-configuration') {
        configuredVersion = analysis.configuredTarget;
    } else {
        return undefined;
    }

    if (configuredVersion === undefined) {
        return undefined;
    }

    const trimmedValue = configuredVersion.trim();
    const legacyVersionMatch = /^1\.(\d+)$/.exec(trimmedValue);
    const normalizedValue = legacyVersionMatch?.[1] ?? trimmedValue;

    if (!/^\d+$/.test(normalizedValue)) {
        return undefined;
    }

    const javaVersion = Number(normalizedValue);

    return Number.isSafeInteger(javaVersion) && javaVersion > 0 ? javaVersion : undefined;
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