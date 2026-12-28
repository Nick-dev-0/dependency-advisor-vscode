import type { JavaFit } from '../compatibility/java-fit';
import { mapWithConcurrency } from '../recommend/concurrency';
import { compareVersions, isPreReleaseVersion } from '../recommend/version-utils';
import { withoutIgnored } from './ignored-findings';
import type { IgnoredFinding } from './ignored-findings';
import type { OsvCoordinate, OsvLookup } from './osv-client';
import { isNpmPackage, libraryName, severityRank } from './vulnerability-types';
import type { ProjectDependencyRef } from './project-dependencies';
import { checkVulnerabilities, coordinateKey } from './vulnerability-check';
import type { CheckOptions, DependencyCheck, VulnerabilityReport } from './vulnerability-check';

export const MAX_ADVISED_DEPENDENCIES = 10;
export const MAX_CANDIDATE_VERSIONS = 12;
const MAX_JAVA_CHECKS = 4;
const ADVICE_CONCURRENCY = 3;
const DEFAULT_ADVICE_BUDGET_MS = 45_000;

type CheckedDependency = Extract<DependencyCheck, { status: 'checked' }>;

export interface UpgradeAdviceDependencies {
    osv: OsvLookup;
    // The released versions of an artifact, so only versions that exist are suggested.
    readVersions: (groupId: string, artifactId: string, signal?: AbortSignal) => Promise<readonly string[] | undefined>;
    // Missing when Java compatibility checks are turned off.
    javaFit?: { check: (coordinate: OsvCoordinate, target: number | undefined, signal?: AbortSignal) => Promise<JavaFit> };
}

export interface UpgradeAdviceOptions extends CheckOptions {
    javaTarget?: number;
    // Versions that other projects in the workspace use, keyed by groupId:artifactId.
    otherVersions?: ReadonlyMap<string, readonly string[]>;
    // Accepted findings do not count against a newer version either.
    ignored?: readonly IgnoredFinding[];
    budgetMs?: number;
}

// Whatever follows the numbers, such as -jre or -android.
function qualifierOf(version: string): string {
    return version.replace(/^\d+(?:\.\d+)*/, '').toLowerCase();
}

function numbersOf(version: string): string {
    return version.slice(0, version.length - qualifierOf(version).length);
}

// Advisories sometimes name the Android build of a fix. The same numbers are taken in the kind the project uses.
export function matchVersionKind(current: string, version: string): string {
    const kind = qualifierOf(current);
    const other = qualifierOf(version);

    return (kind === '-jre' && other === '-android') || (kind === '-android' && other === '-jre') ? `${numbersOf(version)}${kind}` : version;
}

// For npm a new major version may break things, and below 1.0.0 a new minor version may too.
function isLargerStep(from: string, to: string, npm: boolean): boolean {
    const parts = npm && !from.startsWith('0.') ? 1 : 2;
    const leading = (version: string): string => numbersOf(version).split('.').slice(0, parts).join('.');

    return leading(from) !== leading(to);
}

// The fixed versions OSV names, what other projects use and the newest release, limited to what was really released.
function candidateVersions(check: CheckedDependency, released: readonly string[], others: readonly string[]): string[] {
    const current = check.coordinate.version;
    const kind = qualifierOf(current);
    // The npm list only holds stable versions, so a project on a pre release can move to any newer one.
    const sameKind = (version: string): boolean => isNpmPackage(check.coordinate) || (!isPreReleaseVersion(version) && qualifierOf(version) === kind);
    const usable = [...new Set(released)]
        .filter((version) => sameKind(version) && compareVersions(version, current) > 0)
        .sort(compareVersions);
    const wanted = new Set([...check.vulnerabilities.flatMap((info) => info.fixedIn), ...others].map((version) => matchVersionKind(current, version)));
    const picked = usable.filter((version) => wanted.has(version)).slice(0, MAX_CANDIDATE_VERSIONS - 1);
    const newest = usable.at(-1);

    return newest === undefined || picked.includes(newest) ? picked : [...picked, newest];
}

async function adviseOne(
    check: CheckedDependency,
    candidates: readonly CheckedDependency[],
    others: readonly string[],
    dependencies: UpgradeAdviceDependencies,
    target: number | undefined,
    ignoring: boolean,
    signal: AbortSignal
): Promise<string[]> {
    const total = check.vulnerabilities.length;
    const clear = candidates.filter((candidate) => candidate.vulnerabilities.length === 0 && !candidate.truncated);
    const shared = clear.find((candidate) => others.includes(candidate.coordinate.version));
    const fitOf = async (candidate: CheckedDependency): Promise<JavaFit | undefined> =>
        target === undefined || dependencies.javaFit === undefined ? undefined : await dependencies.javaFit.check(candidate.coordinate, target, signal);
    const lines: string[] = [];
    let blocked: { version: string; builtFor: number } | undefined;

    for (const candidate of shared === undefined ? clear.slice(0, 1) : [shared, ...clear.slice(0, 1)]) {
        const version = candidate.coordinate.version;
        const fit = await fitOf(candidate);

        if (fit?.status === 'too-new') {
            blocked ??= { version, builtFor: fit.builtFor };
            continue;
        }

        lines.push(`Move to ${version}. OSV lists no known vulnerabilities for it${ignoring ? ' besides any you ignored' : ''}.`);

        if (candidate === shared) {
            lines.push('Another project in your workspace already uses this version.');
        }

        if (fit?.status === 'fits') {
            lines.push(`It runs on Java ${target}, which your project targets.`);
        } else if (dependencies.javaFit !== undefined && target !== undefined) {
            lines.push('Whether it runs on your Java version could not be checked.');
        }

        if (isLargerStep(check.coordinate.version, version, isNpmPackage(check.coordinate))) {
            lines.push('This is a larger version step, so read the release notes first.');
        }

        return lines;
    }

    if (blocked === undefined) {
        lines.push('No newer release found here clears all of them.');
    } else {
        lines.push(`Version ${blocked.version} clears all of them but needs Java ${blocked.builtFor}. Your project targets Java ${target}.`);
    }

    // The best that can be done instead, which is the version with the fewest problems that still runs.
    const partial = candidates
        .filter((candidate) => candidate.vulnerabilities.length > 0 && candidate.vulnerabilities.length < total && !candidate.truncated)
        .sort((left, right) => left.vulnerabilities.length - right.vulnerabilities.length || compareVersions(left.coordinate.version, right.coordinate.version));

    for (const candidate of partial.slice(0, MAX_JAVA_CHECKS)) {
        const fit = await fitOf(candidate);

        if (fit === undefined || fit.status === 'fits') {
            const left = candidate.vulnerabilities.length;

            lines.push(`Version ${candidate.coordinate.version} ${fit === undefined ? '' : `runs on Java ${target} and `}has ${left} known ${left === 1 ? 'vulnerability' : 'vulnerabilities'} instead of ${total}.`);
            break;
        }
    }

    return lines;
}

// For each vulnerable dependency, says which version to move to. Only versions that OSV was asked about are suggested.
// The result is keyed like the checks of the report. A dependency that cannot be advised on has no entry.
export async function adviseUpgrades(
    dependencies: UpgradeAdviceDependencies,
    report: VulnerabilityReport,
    refs: readonly ProjectDependencyRef[],
    options: UpgradeAdviceOptions = {}
): Promise<Map<string, string[]>> {
    const budget = AbortSignal.timeout(options.budgetMs ?? DEFAULT_ADVICE_BUDGET_MS);
    const signal = options.signal === undefined ? budget : AbortSignal.any([options.signal, budget]);
    const worst = (check: CheckedDependency): number => Math.max(...check.vulnerabilities.map((info) => severityRank(info.severity)));
    const vulnerable = report.checks
        .filter((check): check is CheckedDependency => check.status === 'checked' && check.vulnerabilities.length > 0)
        .sort((left, right) => worst(right) - worst(left))
        .slice(0, MAX_ADVISED_DEPENDENCIES);
    const othersOf = (coordinate: OsvCoordinate): readonly string[] => options.otherVersions?.get(`${coordinate.groupId}:${coordinate.artifactId}`) ?? [];

    const plans = await mapWithConcurrency(vulnerable, ADVICE_CONCURRENCY, async (check) => {
        try {
            const released = await dependencies.readVersions(check.coordinate.groupId, check.coordinate.artifactId, signal);

            return released === undefined ? undefined : { check, versions: candidateVersions(check, released, othersOf(check.coordinate)) };
        } catch {
            return undefined;
        }
    });
    const known = plans.filter((plan): plan is NonNullable<typeof plan> => plan !== undefined);
    const coordinates = known.flatMap(({ check, versions }) => versions.map((version) => ({ groupId: check.coordinate.groupId, artifactId: check.coordinate.artifactId, version })));
    const candidates = coordinates.length === 0
        ? new Map<string, DependencyCheck>()
        : new Map(withoutIgnored(await checkVulnerabilities(dependencies.osv, coordinates, { ...options, signal }), options.ignored ?? []).report.checks.map((check) => [coordinateKey(check.coordinate), check]));
    const advice = new Map<string, string[]>();

    await mapWithConcurrency(known, ADVICE_CONCURRENCY, async ({ check, versions }) => {
        const checked = versions
            .map((version) => candidates.get(coordinateKey({ ...check.coordinate, version })))
            .filter((candidate): candidate is CheckedDependency => candidate?.status === 'checked');

        // Without an answer for every candidate, a lower version that was missed could be the right one.
        if (checked.length !== versions.length) {
            return;
        }

        try {
            const lines = await adviseOne(check, checked, othersOf(check.coordinate), dependencies, options.javaTarget, (options.ignored ?? []).some((finding) => finding.groupId === check.coordinate.groupId && finding.artifactId === check.coordinate.artifactId), signal);
            const ref = refs.find((entry) => coordinateKey(entry) === coordinateKey(check.coordinate));

            if (ref !== undefined && !ref.direct && ref.via !== undefined) {
                lines.push(ref.viaOwnModule
                    ? `It comes in through your own module ${libraryName(ref.via)}, so change the version there.`
                    : `It comes in through ${libraryName(ref.via)}, so try updating that first.`);
            }

            advice.set(coordinateKey(check.coordinate), lines);
        } catch {
            // The vulnerabilities are still shown without advice.
        }
    });

    return advice;
}
