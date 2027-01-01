import { findArtifactInProjectContext } from '../project/project-context-lookup';
import type { ProjectContext } from '../models/project-context';
import { libraryLabel } from '../security/vulnerability-types';
import type { RetrievedCandidate } from './candidate-retrieval';

const MILLISECONDS_PER_MONTH = 30.44 * 24 * 60 * 60 * 1000;

export type CandidatePresence = 'direct' | 'transitive' | 'not-found' | 'unknown';

export interface CandidateFacts {
    id: string;
    groupId: string;
    artifactId: string;
    version: string;
    versionManaged: boolean;
    // Set when the version shown is not the newest release, which happens when the project manages the version.
    newestVersion?: string;
    // Set when an older version is offered because the build already uses it.
    versionOrigin?: 'other-modules' | 'catalog';
    presence: CandidatePresence;
    presentVersion?: string;
    transitiveVia?: string;
    lastReleased?: string;
    monthsSinceRelease?: number;
    versionCount?: number;
    // The other modules of the build that use this library.
    usedByModules?: string[];
    monthlyDownloads?: number;
    license?: string;
    hasTypes?: boolean;
    esmOnly?: boolean;
    nodeRange?: string;
}

// Months are counted as whole periods of about 30 days, so zero can still fall in the previous calendar month.
// Rounded, because the exact figure changes every day.
export function describeDownloads(count: number): string {
    if (count >= 999_500_000) {
        return `${(count / 1_000_000_000).toFixed(1)} billion`;
    }

    if (count >= 999_500) {
        return `${Math.round(count / 1_000_000)} million`;
    }

    return count >= 1000 ? `${Math.round(count / 1000)} thousand` : String(count);
}

export function describeReleaseAge(months: number): string {
    if (months === 0) {
        return 'less than a month ago';
    }

    return months === 1 ? '1 month ago' : `${months} months ago`;
}

function findManagedVersion(candidate: RetrievedCandidate, projectContext: ProjectContext): string | undefined {
    return projectContext.managedVersions.get(`${candidate.groupId}:${candidate.artifactId}`);
}

export function buildCandidateFacts(candidates: readonly RetrievedCandidate[], projectContext: ProjectContext, now: number): CandidateFacts[] {
    return candidates.map((candidate, index): CandidateFacts => {
        const presence = findArtifactInProjectContext(candidate, projectContext);
        const managedVersion = findManagedVersion(candidate, projectContext);

        // A library another module already uses is offered at that version, so the build stays consistent.
        const sibling = presence.status === 'direct'
            ? undefined
            : projectContext.siblingDependencies?.find((dependency) => dependency.groupId === candidate.groupId && dependency.artifactId === candidate.artifactId);

        const catalogVersion = presence.status === 'direct' ? undefined : projectContext.catalogLibraries?.get(`${candidate.groupId}:${candidate.artifactId}`)?.version;

        const facts: CandidateFacts = {
            id: `c${index + 1}`,
            groupId: candidate.groupId,
            artifactId: candidate.artifactId,
            version: managedVersion ?? sibling?.version ?? catalogVersion ?? candidate.version,
            versionManaged: managedVersion !== undefined,
            presence: presence.status
        };

        if (sibling !== undefined) {
            facts.usedByModules = sibling.modules;
        }

        if (facts.version !== candidate.version) {
            facts.newestVersion = candidate.version;

            if (managedVersion === undefined) {
                facts.versionOrigin = sibling === undefined ? 'catalog' : 'other-modules';
            }
        }

        if (presence.status === 'direct' && presence.version !== undefined) {
            facts.presentVersion = presence.version;
        }

        if (presence.status === 'transitive') {
            const entry = presence.paths[0]?.dependencyPath[0];

            if (entry !== undefined) {
                facts.transitiveVia = libraryLabel(entry);
            }
        }

        if (candidate.timestamp !== undefined) {
            facts.lastReleased = new Date(candidate.timestamp).toISOString().slice(0, 10);
            facts.monthsSinceRelease = Math.max(0, Math.floor((now - candidate.timestamp) / MILLISECONDS_PER_MONTH));
        }

        if (candidate.versionCount !== undefined) {
            facts.versionCount = candidate.versionCount;
        }

        if (candidate.monthlyDownloads !== undefined) {
            facts.monthlyDownloads = candidate.monthlyDownloads;
        }

        if (candidate.license !== undefined) {
            facts.license = candidate.license;
        }

        if (candidate.hasTypes === true) {
            facts.hasTypes = true;
        }

        if (candidate.esmOnly === true) {
            facts.esmOnly = true;
        }

        if (candidate.nodeRange !== undefined) {
            facts.nodeRange = candidate.nodeRange;
        }

        return facts;
    });
}
