import { summarizeJarClassIndex } from '../maven/jar-inspector';
import type { JarClassIndex } from '../maven/jar-inspector';

// How one release of a library compares with the Java version a project is built for.
export type JavaFit =
    | { status: 'fits'; builtFor: number; target: number }
    | { status: 'too-new'; builtFor: number; target: number; tooNew: number; total: number }
    // The project does not say which Java version it uses, so only what the library needs is known.
    | { status: 'not-compared'; builtFor: number }
    // Nothing to compare, for example a library that only holds resources.
    | { status: 'no-code' }
    | { status: 'unknown'; reason: string };

export interface FittingVersion {
    version: string;
    builtFor: number;
}

export const MAX_JAVA_RELEASE = 99;

function javaRelease(version: { javaVersion?: number } | undefined): number {
    return version?.javaVersion ?? 1;
}

// Works from the class file versions inside the JAR, which is what Java itself checks when it loads a class.
export function evaluateJarIndex(index: JarClassIndex, target: number | undefined): JavaFit {
    const summary = summarizeJarClassIndex('', index, target === undefined ? {} : { targetJavaVersion: target });

    if (summary.classCount === 0) {
        return { status: 'no-code' };
    }

    if (target === undefined || summary.targetCompatibility === undefined) {
        const highest = summary.highestBaseClassVersion ?? summary.versionedClassVersions.at(-1)?.highestClassVersion;

        return highest === undefined ? { status: 'no-code' } : { status: 'not-compared', builtFor: javaRelease(highest) };
    }

    const compatibility = summary.targetCompatibility;

    if (compatibility.selectedClassCount === 0) {
        return { status: 'no-code' };
    }

    const builtFor = javaRelease(compatibility.highestSelectedClassVersion);

    if (compatibility.classFilesExceedingTarget > 0) {
        return { status: 'too-new', builtFor, target, tooNew: compatibility.classFilesExceedingTarget, total: compatibility.selectedClassCount };
    }

    return { status: 'fits', builtFor, target };
}

export function describeJavaFit(fit: JavaFit | undefined, fitting?: FittingVersion): string[] {
    if (fit === undefined) {
        return [];
    }

    const lines: string[] = [];

    switch (fit.status) {
        case 'fits':
            lines.push(`Java compatibility. Built for Java ${fit.builtFor}, your project targets Java ${fit.target}, so this fits.`);
            break;
        case 'too-new':
            lines.push(fit.tooNew >= fit.total
                ? `Java compatibility. This version needs Java ${fit.builtFor} but your project targets Java ${fit.target}, so it will not work there.`
                : `Java compatibility. Parts of this version need Java ${fit.builtFor} but your project targets Java ${fit.target}, so it may fail there. ${fit.tooNew} of ${fit.total} class files are too new.`);
            break;
        case 'not-compared':
            lines.push(`Java compatibility. Built for Java ${fit.builtFor}. Your project does not say which Java version it uses, so this was not compared.`);
            break;
        case 'unknown':
            lines.push(`Java compatibility. Could not be checked. ${fit.reason}`);
            break;
        case 'no-code':
            break;
    }

    if (fitting !== undefined) {
        lines.push(`Java compatibility. Version ${fitting.version} is the newest release found that fits, built for Java ${fitting.builtFor}.`);
    } else if (fit.status === 'too-new') {
        lines.push('Java compatibility. No recent older release was found that fits.');
    }

    return lines;
}
