import type { MavenCentralArtifact, MavenCentralArtifactSearchResult } from '../models/maven-central-artifact';
import type { MavenCentralArtifactVersionRelease, MavenCentralArtifactVersionSearchResult } from '../models/maven-central-artifact-version';
import { MavenCentralSearchClient } from './maven-central-client';

export interface MavenCentralArtifactSearchOptions {
    rows?: number;
    start?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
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

    async searchArtifactVersions(groupId: string, artifactId: string, options: MavenCentralArtifactSearchOptions = {}): Promise<MavenCentralArtifactVersionSearchResult> {
        if (!groupId.trim()) {
            throw new Error('Maven Central group ID cannot be empty.');
        }

        if (!artifactId.trim()) {
            throw new Error('Maven Central artifact ID cannot be empty.');
        }

        const query = `g:${groupId.trim()} AND a:${artifactId.trim()}`;

        const searchResponse = await this.searchClient.search(query, { ...options, core: 'gav' });

        const versions = searchResponse.response.docs.map((document): MavenCentralArtifactVersionRelease => {
            if (!document.v) {
                throw new Error('Maven Central version search returned a document without a version.');
            }

            const version: MavenCentralArtifactVersionRelease = {
                groupId: document.g,
                artifactId: document.a,
                version: document.v
            };

            if (document.p !== undefined) {
                version.packaging = document.p;
            }

            if (document.timestamp !== undefined) {
                version.timestamp = document.timestamp;
            }

            return version;
        });

        return {
            totalResults: searchResponse.response.numFound,
            start: searchResponse.response.start,
            versions
        };
    }
}