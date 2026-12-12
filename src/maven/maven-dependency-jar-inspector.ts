import { performance } from 'node:perf_hooks';
import * as path from 'node:path';
import type { MavenResolvedArtifact } from '../models/maven';
import type { JarClassIndexStore, JavaClassFileVersion, MavenJarInspectionResult } from './jar-inspector';
import { inspectMavenJar } from './jar-inspector';

export interface MavenDependencyJarInspection {
    jarPath: string;
    artifact?: MavenResolvedArtifact;
    inspection?: MavenJarInspectionResult;
    error?: string;
}

export interface MavenDependencyJarInspectionProgress {
    completedJars: number;
    totalJars: number;
    failedJars: number;
}

export interface MavenDependencyJarInspectionTiming {
    jarPath: string;
    durationMs: number;
    failed: boolean;
}

export interface MavenDependencyJarInspectionOptions {
    maxConcurrency?: number;
    targetJavaVersion?: number;
    indexCache?: JarClassIndexStore;
    resolvedArtifacts?: readonly MavenResolvedArtifact[];
    onProgress?: (progress: MavenDependencyJarInspectionProgress) => void;
    onJarTiming?: (timing: {
    jarPath: string;
    durationMs: number;
    failed: boolean;
    }) => void;
}

export interface MavenDependencyJarCompatibilitySummary {
    targetJavaVersion: number;
    totalSelectedClassFiles: number;
    jarsWithBytecodeAboveTarget: number;
    classFilesExceedingTarget: number;
    jarsWithPreviewClasses: number;
    previewClassFiles: number;
    jarsWithPreviewClassVersionMismatch: number;
}

export interface MavenDependencyJarInspectionSummary {
    totalJars: number;
    inspectedJars: number;
    failedJars: number;
    totalClassFiles: number;
    totalBaseClassFiles: number;
    totalInvalidClassEntries: number;
    multiReleaseJars: number;
    durationMs: number;
    compatibility?: MavenDependencyJarCompatibilitySummary;
    highestBaseClassVersion?: JavaClassFileVersion;
    highestBaseClassVersionJarPath?: string;
    highestSelectedClassVersion?: JavaClassFileVersion;
    highestSelectedClassVersionJarPath?: string;
    inspections: MavenDependencyJarInspection[];
}

const DEFAULT_MAX_CONCURRENT_JAR_INSPECTIONS = 4;

function isHigherClassFileVersion(candidate: JavaClassFileVersion, current: JavaClassFileVersion): boolean {
    return candidate.majorVersion > current.majorVersion
        || (candidate.majorVersion === current.majorVersion && candidate.minorVersion > current.minorVersion);
}

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function getArtifactPathKey(filePath: string): string {
    const normalizedPath = path.resolve(filePath);

    return process.platform === 'win32' ? normalizedPath.toLowerCase() : normalizedPath;
}

export async function inspectMavenDependencyJars(artifactPaths: readonly string[], options: MavenDependencyJarInspectionOptions = {}): Promise<MavenDependencyJarInspectionSummary> {
    const maxConcurrency = options.maxConcurrency ?? DEFAULT_MAX_CONCURRENT_JAR_INSPECTIONS;
    const targetJavaVersion = options.targetJavaVersion;
    const indexCache = options.indexCache;

    if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1) {
        throw new RangeError('Maximum JAR inspection concurrency must be a positive integer.');
    }

    if (targetJavaVersion !== undefined && (!Number.isSafeInteger(targetJavaVersion) || targetJavaVersion < 1)) {
        throw new RangeError('Target Java version must be a positive integer.');
    }

    const startTime = performance.now();
    const jarPaths = [...new Set(artifactPaths.filter((artifactPath) => path.extname(artifactPath).toLowerCase() === '.jar'))];

    const resolvedArtifactsByPath = new Map<string, MavenResolvedArtifact>();

    for (const artifact of options.resolvedArtifacts ?? []) {
        if (artifact.filePath !== undefined) {
            resolvedArtifactsByPath.set(getArtifactPathKey(artifact.filePath), artifact);
        }
    }

    const inspections = new Array<MavenDependencyJarInspection>(jarPaths.length);
    let nextIndex = 0;
    let completedJars = 0;
    let failedJarCount = 0;

    const inspectNextJars = async (): Promise<void> => {
        while (true) {
            const index = nextIndex++;
            const jarPath = jarPaths[index];

            if (jarPath === undefined) {
                return;
            }

            const artifact = resolvedArtifactsByPath.get(getArtifactPathKey(jarPath));
            const jarStartTime = performance.now();
            let failed = false;

            try {
                const inspection = await inspectMavenJar(
                    jarPath,
                    {
                        ...(targetJavaVersion === undefined ? {} : { targetJavaVersion }),
                        ...(indexCache === undefined ? {} : { indexCache })
                    }
                );

                inspections[index] = {
                    jarPath,
                    ...(artifact === undefined ? {} : { artifact }),
                    inspection
                };
            } catch (error: unknown) {
                inspections[index] = {
                    jarPath,
                    ...(artifact === undefined ? {} : { artifact }),
                    error: getErrorMessage(error)
                };

                failedJarCount++;
                failed = true;
            }

            options.onJarTiming?.({
                jarPath,
                durationMs: performance.now() - jarStartTime,
                failed
            });

            completedJars++;

            options.onProgress?.({
                completedJars,
                totalJars: jarPaths.length,
                failedJars: failedJarCount
            });
        }
    };

    const workerCount = Math.min(maxConcurrency, jarPaths.length);

    await Promise.all(Array.from({ length: workerCount }, () => inspectNextJars()));

    let inspectedJars = 0;
    let failedJars = 0;
    let totalClassFiles = 0;
    let totalBaseClassFiles = 0;
    let totalInvalidClassEntries = 0;
    let multiReleaseJars = 0;

    let highestBaseClassVersion: JavaClassFileVersion | undefined;
    let highestBaseClassVersionJarPath: string | undefined;

    let highestSelectedClassVersion: JavaClassFileVersion | undefined;
    let highestSelectedClassVersionJarPath: string | undefined;

    let totalSelectedClassFiles = 0;
    let jarsWithBytecodeAboveTarget = 0;
    let classFilesExceedingTarget = 0;
    let jarsWithPreviewClasses = 0;
    let previewClassFiles = 0;
    let jarsWithPreviewClassVersionMismatch = 0;

    for (const result of inspections) {
        if (!result.inspection) {
            failedJars++;
            continue;
        }

        inspectedJars++;

        totalClassFiles += result.inspection.classCount;
        totalBaseClassFiles += result.inspection.baseClassCount;
        totalInvalidClassEntries += result.inspection.invalidClassEntries.length;

        if (result.inspection.isMultiRelease) {
            multiReleaseJars++;
        }

        const currentHighestVersion = result.inspection.highestBaseClassVersion;

        if (
            currentHighestVersion
            && (!highestBaseClassVersion || isHigherClassFileVersion(currentHighestVersion, highestBaseClassVersion))
        ) {
            highestBaseClassVersion = currentHighestVersion;
            highestBaseClassVersionJarPath = result.jarPath;
        }

        const targetCompatibility = result.inspection.targetCompatibility;

        if (targetCompatibility) {
            totalSelectedClassFiles += targetCompatibility.selectedClassCount;
            classFilesExceedingTarget += targetCompatibility.classFilesExceedingTarget;
            previewClassFiles += targetCompatibility.previewClassCount;

            if (targetCompatibility.classFilesExceedingTarget > 0) {
                jarsWithBytecodeAboveTarget++;
            }

            if (targetCompatibility.previewClassCount > 0) {
                jarsWithPreviewClasses++;
            }

            if (targetCompatibility.previewClassVersionMismatchCount > 0) {
                jarsWithPreviewClassVersionMismatch++;
            }
        }

        const currentHighestSelectedVersion = targetCompatibility?.highestSelectedClassVersion;

        if (
            currentHighestSelectedVersion
            && (!highestSelectedClassVersion || isHigherClassFileVersion(currentHighestSelectedVersion, highestSelectedClassVersion))
        ) {
            highestSelectedClassVersion = currentHighestSelectedVersion;
            highestSelectedClassVersionJarPath = result.jarPath;
        }
    }

    return {
        totalJars: jarPaths.length,
        inspectedJars,
        failedJars,
        totalClassFiles,
        totalBaseClassFiles,
        totalInvalidClassEntries,
        multiReleaseJars,
        durationMs: performance.now() - startTime,
        ...(targetJavaVersion === undefined ? {} : {
            compatibility: {
                targetJavaVersion,
                totalSelectedClassFiles,
                jarsWithBytecodeAboveTarget,
                classFilesExceedingTarget,
                jarsWithPreviewClasses,
                previewClassFiles,
                jarsWithPreviewClassVersionMismatch
            }
        }),
        ...(highestBaseClassVersion === undefined ? {} : { highestBaseClassVersion }),
        ...(highestBaseClassVersionJarPath === undefined ? {} : { highestBaseClassVersionJarPath }),
        ...(highestSelectedClassVersion === undefined ? {} : { highestSelectedClassVersion }),
        ...(highestSelectedClassVersionJarPath === undefined ? {} : { highestSelectedClassVersionJarPath }),
        inspections
    };
}