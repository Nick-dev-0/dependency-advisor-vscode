import * as path from 'node:path';
import { JarIndexCache } from '../maven/jar-index-cache';
import { inspectMavenDependencyJars } from '../maven/maven-dependency-jar-inspector';
import type { GradleArtifact } from './gradle-report';

const MAX_LISTED_JARS = 5;

export interface GradleJarCheckOptions {
    // Where the indexes of inspected JARs are kept. The Maven check uses the same folder.
    cacheDirectory?: string;
    // Set when no Java setting was found, so the target may only be the JDK that runs Gradle.
    targetMayBeGradleJdk?: boolean;
    onProgress?: (completed: number, total: number) => void;
}

// Compares the class files of the dependency JARs with the Java version the project targets, and
// returns what was found as lines for the Output channel.
export async function describeGradleJarCompatibility(artifacts: readonly GradleArtifact[], targetJavaVersion: number | undefined, options: GradleJarCheckOptions = {}): Promise<string[]> {
    if (targetJavaVersion === undefined) {
        return ['Java bytecode compatibility comparison: skipped because the Java target is unknown.'];
    }

    if (artifacts.length === 0) {
        return ['Java bytecode compatibility comparison: skipped because there are no dependency JARs.'];
    }

    const cache = options.cacheDirectory === undefined ? undefined : new JarIndexCache(options.cacheDirectory);
    const summary = await inspectMavenDependencyJars(artifacts.map((artifact) => artifact.file), {
        maxConcurrency: 4,
        targetJavaVersion,
        ...(cache === undefined ? {} : { indexCache: cache }),
        resolvedArtifacts: artifacts.map((artifact) => ({
            groupId: artifact.group,
            artifactId: artifact.name,
            version: artifact.version,
            type: 'jar',
            scope: artifact.testOnly ? 'test' : 'compile',
            filePath: artifact.file
        })),
        onProgress: ({ completedJars, totalJars }) => options.onProgress?.(completedJars, totalJars)
    });

    const lines = [
        'Java bytecode compatibility:',
        `Comparison target: Java ${targetJavaVersion}${options.targetMayBeGradleJdk ? ', which may only be the JDK that runs Gradle' : ''}`,
        `Dependency JARs checked: ${summary.inspectedJars}${summary.failedJars > 0 ? `, ${summary.failedJars} could not be read` : ''}`
    ];

    if (cache !== undefined) {
        lines.push(`JAR inspection cache: ${cache.hits} reused, ${cache.misses} inspected${cache.writeFailures > 0 ? `, ${cache.writeFailures} could not be saved` : ''}.`);
        await cache.prune();
    }

    const testOnly = new Set(artifacts.filter((artifact) => artifact.testOnly).map((artifact) => path.resolve(artifact.file)));
    // The JARs of the main code are listed first, because they are the ones the project ships.
    const above = summary.inspections
        .filter((entry) => (entry.inspection?.targetCompatibility?.classFilesExceedingTarget ?? 0) > 0)
        .sort((left, right) => Number(testOnly.has(path.resolve(left.jarPath))) - Number(testOnly.has(path.resolve(right.jarPath))));

    lines.push(`JARs with bytecode above target: ${above.length}`);

    for (const entry of above.slice(0, MAX_LISTED_JARS)) {
        const label = entry.artifact === undefined ? entry.jarPath : `${entry.artifact.groupId}:${entry.artifact.artifactId}:${entry.artifact.version}`;

        lines.push(`${label}: ${entry.inspection?.targetCompatibility?.classFilesExceedingTarget} class file(s) above target${testOnly.has(path.resolve(entry.jarPath)) ? ', used by tests only' : ''}.`);
    }

    if (above.length > MAX_LISTED_JARS) {
        lines.push(`...and ${above.length - MAX_LISTED_JARS} additional candidate(s).`);
    }

    if ((summary.compatibility?.previewClassFiles ?? 0) > 0) {
        lines.push('Note: Preview class files may require --enable-preview on their matching Java release.');
    }

    return lines;
}
