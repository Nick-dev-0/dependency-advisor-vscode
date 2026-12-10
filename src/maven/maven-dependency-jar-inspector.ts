import { performance } from 'node:perf_hooks';
import * as path from 'node:path';
import type { JavaClassFileVersion, MavenJarInspectionResult } from './jar-inspector';
import { inspectMavenJar } from './jar-inspector';

export interface MavenDependencyJarInspection {
    jarPath: string;
    inspection?: MavenJarInspectionResult;
    error?: string;
}

export interface MavenDependencyJarInspectionOptions {
    maxConcurrency?: number;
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
    highestBaseClassVersion?: JavaClassFileVersion;
    highestBaseClassVersionJarPath?: string;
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

export async function inspectMavenDependencyJars(artifactPaths: readonly string[], options: MavenDependencyJarInspectionOptions = {}): Promise<MavenDependencyJarInspectionSummary> {
    const maxConcurrency = options.maxConcurrency ?? DEFAULT_MAX_CONCURRENT_JAR_INSPECTIONS;

    if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1) {
        throw new RangeError('Maximum JAR inspection concurrency must be a positive integer.');
    }

    const startTime = performance.now();
    const jarPaths = [...new Set(artifactPaths.filter((artifactPath) => path.extname(artifactPath).toLowerCase() === '.jar'))];

    const inspections = new Array<MavenDependencyJarInspection>(jarPaths.length);
    let nextIndex = 0;

    const inspectNextJars = async (): Promise<void> => {
        while (true) {
            const index = nextIndex++;
            const jarPath = jarPaths[index];

            if (jarPath === undefined) {
                return;
            }

            try {
                const inspection = await inspectMavenJar(jarPath);
                inspections[index] = { jarPath, inspection };
            } catch (error: unknown) {
                inspections[index] = { jarPath, error: getErrorMessage(error) };
            }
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
        ...(highestBaseClassVersion === undefined ? {} : { highestBaseClassVersion }),
        ...(highestBaseClassVersionJarPath === undefined ? {} : { highestBaseClassVersionJarPath }),
        inspections
    };
}