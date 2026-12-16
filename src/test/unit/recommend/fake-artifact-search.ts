import type { MavenCentralArtifact, MavenCentralArtifactSearchResult } from '../../../models/maven-central-artifact';
import type { MavenCentralArtifactVersionRelease, MavenCentralArtifactVersionSearchResult } from '../../../models/maven-central-artifact-version';
import type { ArtifactMetadata, ArtifactSearch, LookupOptions } from '../../../recommend/candidate-retrieval';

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

// A reply of null stands for an artifact that Maven Central does not have. A function can answer slowly or differently on each call.
export type MetadataReply = ArtifactMetadata | null | Error | ((callNumber: number, options: LookupOptions | undefined) => Promise<ArtifactMetadata | null>);

export class FakeMetadataSearch extends FakeArtifactSearch {
    public readonly metadataLookups: string[] = [];
    public readonly packagingLookups: string[] = [];
    public inFlight = 0;
    public maxInFlight = 0;

    public constructor(
        replies: Record<string, SearchReply> = {},
        versions: Record<string, MavenCentralArtifactVersionRelease[] | Error> = {},
        private readonly metadata: Record<string, MetadataReply> = {},
        private readonly packaging: Record<string, string | Error> = {}
    ) {
        super(replies, versions);
    }

    public async readArtifactMetadata(groupId: string, artifactId: string, options?: LookupOptions): Promise<ArtifactMetadata | undefined> {
        const key = `${groupId}:${artifactId}`;

        this.metadataLookups.push(key);
        this.inFlight++;
        this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);

        try {
            const reply = this.metadata[key] ?? null;

            if (reply instanceof Error) {
                throw reply;
            }

            const resolved = typeof reply === 'function' ? await reply(this.metadataLookups.filter((entry) => entry === key).length, options) : reply;

            return resolved === null ? undefined : resolved;
        } finally {
            this.inFlight--;
        }
    }

    public async readArtifactPackaging(groupId: string, artifactId: string, version: string): Promise<string | undefined> {
        const key = `${groupId}:${artifactId}:${version}`;

        this.packagingLookups.push(key);

        const reply = this.packaging[key];

        if (reply instanceof Error) {
            throw reply;
        }

        return reply;
    }
}

export function metadata(versions: string[], extra: Partial<ArtifactMetadata> = {}): ArtifactMetadata {
    const last = versions[versions.length - 1];

    return { release: last, latest: last, versions, lastUpdated: Date.UTC(2026, 11, 9, 6, 17, 45), ...extra };
}

export function artifact(groupId: string, artifactId: string, latestVersion: string, extra: Partial<MavenCentralArtifact> = {}): MavenCentralArtifact {
    return { groupId, artifactId, latestVersion, packaging: 'jar', timestamp: Date.UTC(2024, 5, 15), versionCount: 12, ...extra };
}

export function release(groupId: string, artifactId: string, version: string, timestamp?: number): MavenCentralArtifactVersionRelease {
    return { groupId, artifactId, version, ...(timestamp === undefined ? {} : { timestamp }) };
}
