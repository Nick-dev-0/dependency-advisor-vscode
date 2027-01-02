import type { CatalogLibrary } from '../models/project-context';
import { findDependencyInBuildFile } from './build-file-locator';
import type { BuildFileKind, TextSpan } from './build-file-locator';
import { findingKey } from './ignored-findings';
import type { IgnoredFinding } from './ignored-findings';
import type { ProjectDependencies, ProjectDependencyRef } from './project-dependencies';
import { coordinateKey } from './vulnerability-check';
import type { VulnerabilityReport } from './vulnerability-check';
import { OSV_ADVISORY_URL } from './vulnerability-display';
import { libraryLabel, libraryName, severityRank } from './vulnerability-types';

export interface BuildFileText {
    path: string;
    kind: BuildFileKind;
    text: string;
}

export interface BuildFileWarning extends TextSpan {
    file: string;
    message: string;
    // Moderate and worse are warnings. Low or unrated ones are only information.
    serious: boolean;
    advisoryId: string;
    advisoryUrl: string;
    // Everything the line reports for one library, for the quick fix that ignores it.
    findings: IgnoredFinding[];
}

export interface BuildFileWarningPlan {
    warnings: BuildFileWarning[];
    // Vulnerable dependencies that none of the files declare, for example ones a parent POM brings in.
    notPlaced: number;
}

export function planBuildFileWarnings(
    files: readonly BuildFileText[],
    project: ProjectDependencies,
    report: VulnerabilityReport,
    advice: ReadonlyMap<string, string[]> = new Map(),
    catalogLibraries?: ReadonlyMap<string, CatalogLibrary>
): BuildFileWarningPlan {
    const refs = new Map<string, ProjectDependencyRef>(project.dependencies.map((ref) => [coordinateKey(ref), ref]));
    const warnings: BuildFileWarning[] = [];
    let notPlaced = 0;

    for (const check of report.checks) {
        if (check.status !== 'checked' || check.vulnerabilities.length === 0) {
            continue;
        }

        const key = coordinateKey(check.coordinate);
        const ref = refs.get(key);
        // A transitive dependency is shown on the line of the dependency that brings it in.
        const declared = ref === undefined || ref.direct || ref.via === undefined ? `${check.coordinate.groupId}:${check.coordinate.artifactId}` : ref.via;
        const [groupId, artifactId] = declared.split(':');
        const catalogAccessor = catalogLibraries?.get(declared)?.accessor;
        const spots = files.flatMap((file) => {
            const span = findDependencyInBuildFile(file.text, file.kind, { groupId, artifactId, ...(ref?.viaOwnModule === true ? { ownModule: true } : {}), ...(catalogAccessor === undefined ? {} : { catalogAccessor }) });

            return span === undefined ? [] : [{ file: file.path, ...span }];
        });

        if (spots.length === 0) {
            notPlaced++;
            continue;
        }

        const worst = [...check.vulnerabilities].sort((left, right) => severityRank(right.severity) - severityRank(left.severity))[0];
        const count = check.vulnerabilities.length;
        const lines = advice.get(key) ?? (ref !== undefined && !ref.direct && ref.via !== undefined ? [`It comes in through ${libraryName(ref.via)}.`] : []);
        const message = [
            `${libraryLabel(check.coordinate)} ${check.coordinate.version} has ${count} known ${count === 1 ? 'vulnerability' : 'vulnerabilities'}${worst.severity === undefined ? '' : `, the worst ${worst.severity}`}.`,
            ...lines
        ].join(' ');

        for (const spot of spots) {
            warnings.push({
                ...spot,
                message,
                serious: severityRank(worst.severity) >= severityRank('moderate'),
                advisoryId: worst.id,
                advisoryUrl: `${OSV_ADVISORY_URL}${worst.id}`,
                findings: check.vulnerabilities.map(({ id }) => ({ groupId: check.coordinate.groupId, artifactId: check.coordinate.artifactId, id }))
            });
        }
    }

    return { warnings, notPlaced };
}

// Every vulnerability in a report, named the way ignored findings are.
export function findingKeys(report: VulnerabilityReport): Set<string> {
    return new Set(report.checks.flatMap((check) => check.status === 'checked'
        ? check.vulnerabilities.map((info) => findingKey({ groupId: check.coordinate.groupId, artifactId: check.coordinate.artifactId, id: info.id }))
        : []));
}

// Whether warnings made for the shown findings no longer match a newer report. A report
// with gaps is not a reason, because it would take away warnings that still hold.
export function warningsOutOfDate(shown: ReadonlySet<string>, report: VulnerabilityReport): boolean {
    if (report.checks.some((check) => check.status === 'unknown')) {
        return false;
    }

    const found = findingKeys(report);

    return found.size !== shown.size || [...found].some((key) => !shown.has(key));
}
