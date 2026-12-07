export interface MavenCentralArtifactVersionRelease {
    groupId: string;
    artifactId: string;
    version: string;
    packaging?: string;
    timestamp?: number;
}

export interface MavenCentralArtifactVersionSearchResult {
    totalResults: number;
    start: number;
    versions: MavenCentralArtifactVersionRelease[];
}