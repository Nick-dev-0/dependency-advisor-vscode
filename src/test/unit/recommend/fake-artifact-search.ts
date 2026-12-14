import type { MavenCentralArtifact, MavenCentralArtifactSearchResult } from '../../../models/maven-central-artifact';
import type { MavenCentralArtifactVersionRelease, MavenCentralArtifactVersionSearchResult } from '../../../models/maven-central-artifact-version';
import type { ArtifactSearch } from '../../../recommend/candidate-retrieval';

export type SearchReply = MavenCentralArtifact[] | Error;

export class FakeArtifactSearch implements ArtifactSearch {
    public readonly queries: string[] = [];
    public readonly versionLookups: string[] = [];

    public constructor(
        private readonly replies: Record<string, SearchReply> = {},
        private readonly versions: Record<string, MavenCentralArtifactVersionRelease[] | Error> = {}
    ) {}

    public async searchArtifacts(query: string): Promise<MavenCentralArtifactSearchResult> {
        this.queries.push(query);

        const reply = this.replies[query] ?? [];

        if (reply instanceof Error) {
            throw reply;
        }

        return { totalResults: reply.length, start: 0, artifacts: reply };
    }

    public async searchArtifactVersions(groupId: string, artifactId: string): Promise<MavenCentralArtifactVersionSearchResult> {
        const key = `${groupId}:${artifactId}`;

        this.versionLookups.push(key);

        const reply = this.versions[key] ?? [];

        if (reply instanceof Error) {
            throw reply;
        }

        return { totalResults: reply.length, start: 0, versions: reply };
    }
}

export function artifact(groupId: string, artifactId: string, latestVersion: string, extra: Partial<MavenCentralArtifact> = {}): MavenCentralArtifact {
    return { groupId, artifactId, latestVersion, packaging: 'jar', timestamp: Date.UTC(2024, 5, 15), versionCount: 12, ...extra };
}

export function release(groupId: string, artifactId: string, version: string, timestamp?: number): MavenCentralArtifactVersionRelease {
    return { groupId, artifactId, version, ...(timestamp === undefined ? {} : { timestamp }) };
}
