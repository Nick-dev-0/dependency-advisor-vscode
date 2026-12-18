import { scanMavenJarBuffer } from '../maven/jar-inspector';
import type { JarClassIndex } from '../maven/jar-inspector';
import { mapWithConcurrency } from '../recommend/concurrency';
import { compareVersions, isPreReleaseVersion } from '../recommend/version-utils';
import { evaluateJarIndex } from './java-fit';
import type { FittingVersion, JavaFit } from './java-fit';
import type { JavaFitStore } from './java-fit-cache';
import { JarDownloadError } from './jar-download';
import type { JarSource } from './jar-download';

export const DEFAULT_JAVA_FIT_BUDGET_MS = 30_000;
export const DEFAULT_JAVA_FIT_CONCURRENCY = 3;
export const DEFAULT_MAX_OLDER_VERSIONS = 4;

export interface JavaFitCoordinate {
    groupId: string;
    artifactId: string;
    version: string;
}

export interface JavaFitDependencies {
    jars: JarSource;
    // Lists the released versions of an artifact. Without it no older version is suggested.
    readVersions?: (groupId: string, artifactId: string, signal?: AbortSignal) => Promise<readonly string[] | undefined>;
    cache?: JavaFitStore;
    scan?: (jar: Buffer) => Promise<JarClassIndex>;
}

export interface JavaFitReport {
    fit: JavaFit;
    fitting?: FittingVersion;
}

export interface JavaFitRunOptions {
    signal?: AbortSignal;
    budgetMs?: number;
    concurrency?: number;
    maxOlderVersions?: number;
}

function cacheKey(coordinate: JavaFitCoordinate, target: number | undefined): string {
    return `${coordinate.groupId}:${coordinate.artifactId}:${coordinate.version}@${target ?? 'none'}`;
}

// Whatever follows the numbers, such as jre or android, so that only the same kind of release is offered as an alternative.
function qualifierOf(version: string): string {
    return version.trim().replace(/^\d+(?:\.\d+)*/, '').toLowerCase();
}

export class JavaFitChecker {
    public constructor(private readonly dependencies: JavaFitDependencies) {}

    public async check(coordinate: JavaFitCoordinate, target: number | undefined, signal?: AbortSignal): Promise<JavaFit> {
        const key = cacheKey(coordinate, target);
        const cached = this.dependencies.cache?.get(key);

        if (cached !== undefined) {
            return cached;
        }

        let jar: Buffer | undefined;

        try {
            jar = await this.dependencies.jars.download(coordinate.groupId, coordinate.artifactId, coordinate.version, signal === undefined ? {} : { signal });
        } catch (error) {
            return { status: 'unknown', reason: error instanceof JarDownloadError ? this.describeDownloadFailure(error) : 'The JAR could not be downloaded.' };
        }

        if (jar === undefined) {
            return { status: 'unknown', reason: 'This version has no JAR on Maven Central to check.' };
        }

        let fit: JavaFit;

        try {
            fit = evaluateJarIndex(await (this.dependencies.scan ?? scanMavenJarBuffer)(jar), target);
        } catch {
            return { status: 'unknown', reason: 'The JAR could not be read.' };
        }

        try {
            await this.dependencies.cache?.set(key, fit);
        } catch {
            // Remembering the answer is only a speed up, so a failure to store it never fails the check.
        }

        return fit;
    }

    // Looks through the newest older releases of the same kind and returns the first one that fits.
    public async findFittingVersion(coordinate: JavaFitCoordinate, target: number, options: { signal?: AbortSignal; maxOlderVersions?: number } = {}): Promise<FittingVersion | undefined> {
        if (this.dependencies.readVersions === undefined) {
            return undefined;
        }

        let versions: readonly string[] | undefined;

        try {
            versions = await this.dependencies.readVersions(coordinate.groupId, coordinate.artifactId, options.signal);
        } catch {
            return undefined;
        }

        const qualifier = qualifierOf(coordinate.version);
        const older = [...new Set(versions ?? [])]
            .filter((version) => !isPreReleaseVersion(version) && qualifierOf(version) === qualifier && compareVersions(version, coordinate.version) < 0)
            .sort((left, right) => compareVersions(right, left))
            .slice(0, options.maxOlderVersions ?? DEFAULT_MAX_OLDER_VERSIONS);

        for (const version of older) {
            if (options.signal?.aborted) {
                return undefined;
            }

            const fit = await this.check({ ...coordinate, version }, target, options.signal);

            if (fit.status === 'fits') {
                return { version, builtFor: fit.builtFor };
            }
        }

        return undefined;
    }

    private describeDownloadFailure(error: JarDownloadError): string {
        return error.failure === 'cancelled' ? 'The check was stopped before it finished.' : error.message;
    }
}

// The whole step has a time limit, so a slow download can never hold up the recommendations for long.
export async function checkJavaFit(checker: JavaFitChecker, coordinates: readonly JavaFitCoordinate[], target: number | undefined, options: JavaFitRunOptions = {}): Promise<JavaFitReport[]> {
    const budget = AbortSignal.timeout(options.budgetMs ?? DEFAULT_JAVA_FIT_BUDGET_MS);
    const signal = options.signal === undefined ? budget : AbortSignal.any([options.signal, budget]);

    return await mapWithConcurrency(coordinates, options.concurrency ?? DEFAULT_JAVA_FIT_CONCURRENCY, async (coordinate): Promise<JavaFitReport> => {
        try {
            const fit = await checker.check(coordinate, target, signal);

            if (fit.status !== 'too-new' || target === undefined) {
                return { fit };
            }

            const fitting = await checker.findFittingVersion(coordinate, target, { signal, ...(options.maxOlderVersions === undefined ? {} : { maxOlderVersions: options.maxOlderVersions }) });

            return fitting === undefined ? { fit } : { fit, fitting };
        } catch {
            return { fit: { status: 'unknown', reason: 'The check did not finish.' } };
        }
    });
}
