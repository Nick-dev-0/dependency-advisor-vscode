export interface MavenCentralSearchResponse {
    responseHeader: MavenCentralSearchResponseHeader;
    response: MavenCentralSearchResult;
}

export interface MavenCentralSearchResponseHeader {
    status: number;
    QTime: number;
    params?: Record<string, string>;
}

export interface MavenCentralSearchResult {
    numFound: number;
    start: number;
    docs: MavenCentralSearchDocument[];
}

export interface MavenCentralSearchDocument {
    id: string;
    g: string;
    a: string;
    latestVersion?: string;
    v?: string;
    repositoryId?: string;
    p?: string;
    timestamp?: number;
    versionCount?: number;
    text?: string[];
    ec?: string[];
}