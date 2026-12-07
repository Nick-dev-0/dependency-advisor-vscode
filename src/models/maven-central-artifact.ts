export interface MavenCentralArtifact {
    groupId: string;
    artifactId: string;
    latestVersion?: string;
    packaging?: string;
    timestamp?: number;
    versionCount?: number;
}

export interface MavenCentralArtifactSearchResult {
    totalResults: number;
    start: number;
    artifacts: MavenCentralArtifact[];
}