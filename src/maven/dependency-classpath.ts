import { mkdtemp, readFile, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { MavenEnvironment } from './maven-environment';
import { runMavenCommand } from './maven-runner';

export interface MavenDependencyClasspathResult {
    artifactPaths: string[];
    stdout: string;
    stderr: string;
}

export interface MavenDependencyClasspathOptions {
    timeoutMs?: number;
}

const MAVEN_DEPENDENCY_PLUGIN_VERSION = '3.11.0';
const DEFAULT_DEPENDENCY_CLASSPATH_TIMEOUT_MS = 120_000;

export function parseMavenDependencyClasspath(classpathText: string): string[] {
    const trimmedClasspath = classpathText.trim();

    if (!trimmedClasspath) {
        return [];
    }

    const artifactPaths = trimmedClasspath.split(path.delimiter)
        .map((artifactPath) => artifactPath.trim())
        .filter((artifactPath) => artifactPath.length > 0);

    return [...new Set(artifactPaths)];
}

export async function generateMavenDependencyClasspath(environment: MavenEnvironment, projectDirectory: string, options: MavenDependencyClasspathOptions = {}): Promise<MavenDependencyClasspathResult> {
    const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'dependency-advisor-'));
    const outputFile = path.join(temporaryDirectory, 'dependency-classpath.txt');

    try {
        const executionResult = await runMavenCommand(
            environment,
            [
                '-N',
                '-ntp',
                `org.apache.maven.plugins:maven-dependency-plugin:${MAVEN_DEPENDENCY_PLUGIN_VERSION}:build-classpath`,
                '-DincludeScope=runtime',
                `-Dmdep.outputFile=${outputFile}`
            ],
            {
                cwd: projectDirectory,
                timeoutMs: options.timeoutMs ?? DEFAULT_DEPENDENCY_CLASSPATH_TIMEOUT_MS
            }
        );

        const classpathText = await readFile(outputFile, 'utf8');

        return {
            artifactPaths: parseMavenDependencyClasspath(classpathText),
            stdout: executionResult.stdout,
            stderr: executionResult.stderr
        };
    } finally {
        await rm(temporaryDirectory, { recursive: true, force: true });
    }
}