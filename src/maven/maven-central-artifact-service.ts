import type { MavenCentralArtifact, MavenCentralArtifactSearchResult } from '../models/maven-central-artifact';
import { MavenCentralSearchClient } from './maven-central-client';

export interface MavenCentralArtifactSearchOptions {
    rows?: number;
    start?: number;
    timeoutMs?: number;
}

export class MavenCentralArtifactService {
    constructor(private readonly searchClient: MavenCentralSearchClient = new MavenCentralSearchClient()) {}

    async searchArtifacts(query: string, options: MavenCentralArtifactSearchOptions = {}): Promise<MavenCentralArtifactSearchResult> {
        const searchResponse = await this.searchClient.search(query, options);

        const artifacts = searchResponse.response.docs.map((document): MavenCentralArtifact => {
            const artifact: MavenCentralArtifact = {
                groupId: document.g,
                artifactId: document.a
            };

            if (document.latestVersion !== undefined) {
                artifact.latestVersion = document.latestVersion;
            }

            if (document.p !== undefined) {
                artifact.packaging = document.p;
            }

            if (document.timestamp !== undefined) {
                artifact.timestamp = document.timestamp;
            }

            if (document.versionCount !== undefined) {
                artifact.versionCount = document.versionCount;
            }

            return artifact;
        });

        return {
            totalResults: searchResponse.response.numFound,
            start: searchResponse.response.start,
            artifacts
        };
    }
}