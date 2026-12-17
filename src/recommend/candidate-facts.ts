import { findArtifactInProjectContext } from '../maven/maven-project-context-lookup';
import type { MavenProjectContext } from '../models/maven-project-context';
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
    presence: CandidatePresence;
    presentVersion?: string;
    transitiveVia?: string;
    lastReleased?: string;
    monthsSinceRelease?: number;
    versionCount?: number;
}

// Months are counted as whole periods of about 30 days, so zero can still fall in the previous calendar month.
export function describeReleaseAge(months: number): string {
    if (months === 0) {
        return 'less than a month ago';
    }

    return months === 1 ? '1 month ago' : `${months} months ago`;
}

function findManagedVersion(candidate: RetrievedCandidate, projectContext: MavenProjectContext): string | undefined {
    const managedDependencies = (projectContext.effectiveProject ?? projectContext.originalProject).managedDependencies;

    const managed = managedDependencies.find((dependency) =>
        dependency.groupId === candidate.groupId
        && dependency.artifactId === candidate.artifactId
        && (dependency.type ?? 'jar') === 'jar'
        && (dependency.classifier ?? '') === ''
    );

    // A version that still contains a property reference was not resolved, so it cannot be used.
    return managed?.version === undefined || managed.version.includes('${') ? undefined : managed.version;
}

export function buildCandidateFacts(candidates: readonly RetrievedCandidate[], projectContext: MavenProjectContext, now: number): CandidateFacts[] {
    return candidates.map((candidate, index): CandidateFacts => {
        const presence = findArtifactInProjectContext(candidate, projectContext);
        const managedVersion = findManagedVersion(candidate, projectContext);

        const facts: CandidateFacts = {
            id: `c${index + 1}`,
            groupId: candidate.groupId,
            artifactId: candidate.artifactId,
            version: managedVersion ?? candidate.version,
            versionManaged: managedVersion !== undefined,
            presence: presence.status
        };

        if (facts.version !== candidate.version) {
            facts.newestVersion = candidate.version;
        }

        if (presence.status === 'direct' && presence.version !== undefined) {
            facts.presentVersion = presence.version;
        }

        if (presence.status === 'transitive') {
            const entry = presence.paths[0]?.dependencyPath[0];

            if (entry !== undefined) {
                facts.transitiveVia = `${entry.groupId}:${entry.artifactId}`;
            }
        }

        if (candidate.timestamp !== undefined) {
            facts.lastReleased = new Date(candidate.timestamp).toISOString().slice(0, 10);
            facts.monthsSinceRelease = Math.max(0, Math.floor((now - candidate.timestamp) / MILLISECONDS_PER_MONTH));
        }

        if (candidate.versionCount !== undefined) {
            facts.versionCount = candidate.versionCount;
        }

        return facts;
    });
}
