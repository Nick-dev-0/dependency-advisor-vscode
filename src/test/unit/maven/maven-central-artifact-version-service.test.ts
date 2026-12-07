
import assert from 'node:assert/strict';
import type { MavenCentralSearchResponse } from '../../../models/maven-central';
import type { MavenCentralArtifactVersionSearchResult } from '../../../models/maven-central-artifact-version';
import { MavenCentralSearchClient, MavenCentralSearchError } from '../../../maven/maven-central-client';
import { MavenCentralArtifactService } from '../../../maven/maven-central-artifact-service';

const sampleResponse: MavenCentralSearchResponse = {
    responseHeader: {
        status: 0,
        QTime: 2
    },
    response: {
        numFound: 1,
        start: 0,
        docs: [
            {
                id: 'com.google.inject:guice:7.0.0',
                g: 'com.google.inject',
                a: 'guice',
                v: '7.0.0',
                p: 'jar',
                timestamp: 1730000000000
            }
        ]
    }
};

function createJsonResponse(body: unknown): Response {
    return new Response(JSON.stringify(body), {
        status: 200,
        headers: {
            'Content-Type': 'application/json'
        }
    });
}

function createService(response: MavenCentralSearchResponse): MavenCentralArtifactService {
    const searchClient = new MavenCentralSearchClient(async () => createJsonResponse(response));
    return new MavenCentralArtifactService(searchClient);
}

suite('MavenCentralArtifactVersionService', () => {
    test('searchArtifactVersions converts an API document into a version release', async () => {
        const service = createService(sampleResponse);

        const result = await service.searchArtifactVersions('com.google.inject', 'guice');

        const expectedResult: MavenCentralArtifactVersionSearchResult = {
            totalResults: 1,
            start: 0,
            versions: [
                {
                    groupId: 'com.google.inject',
                    artifactId: 'guice',
                    version: '7.0.0',
                    packaging: 'jar',
                    timestamp: 1730000000000
                }
            ]
        };

        assert.deepEqual(result, expectedResult);
    });

    test('searchArtifactVersions converts multiple API documents into multiple version releases', async () => {
        const multipleVersionsResponse: MavenCentralSearchResponse = {
            ...sampleResponse,
            response: {
                ...sampleResponse.response,
                numFound: 3,
                docs: [
                    {
                        id: 'com.google.inject:guice:7.0.0',
                        g: 'com.google.inject',
                        a: 'guice',
                        v: '7.0.0',
                        p: 'jar'
                    },
                    {
                        id: 'com.google.inject:guice:6.0.0',
                        g: 'com.google.inject',
                        a: 'guice',
                        v: '6.0.0',
                        p: 'jar'
                    },
                    {
                        id: 'com.google.inject:guice:5.1.0',
                        g: 'com.google.inject',
                        a: 'guice',
                        v: '5.1.0',
                        p: 'jar'
                    }
                ]
            }
        };

        const service = createService(multipleVersionsResponse);

        const result = await service.searchArtifactVersions('com.google.inject', 'guice');

        assert.equal(result.versions.length, 3);
        assert.deepEqual(result.versions.map((version) => version.version), ['7.0.0', '6.0.0', '5.1.0']);
    });

    test('searchArtifactVersions handles missing optional fields', async () => {
        const responseWithoutOptionalFields: MavenCentralSearchResponse = {
            ...sampleResponse,
            response: {
                ...sampleResponse.response,
                docs: [
                    {
                        id: 'org.example:example-library:1.0.0',
                        g: 'org.example',
                        a: 'example-library',
                        v: '1.0.0'
                    }
                ]
            }
        };

        const service = createService(responseWithoutOptionalFields);

        const result = await service.searchArtifactVersions('org.example', 'example-library');

        assert.deepEqual(result.versions, [
            {
                groupId: 'org.example',
                artifactId: 'example-library',
                version: '1.0.0'
            }
        ]);
    });

    test('searchArtifactVersions preserves the total result count and pagination offset', async () => {
        const paginatedResponse: MavenCentralSearchResponse = {
            ...sampleResponse,
            response: {
                ...sampleResponse.response,
                numFound: 25,
                start: 20
            }
        };

        const service = createService(paginatedResponse);

        const result = await service.searchArtifactVersions('com.google.inject', 'guice');

        assert.equal(result.totalResults, 25);
        assert.equal(result.start, 20);
    });

    test('searchArtifactVersions sends the correct query, gav core, and pagination options', async () => {
        let requestedUrl: URL | undefined;

        const searchClient = new MavenCentralSearchClient(async (input) => {
            requestedUrl = new URL(String(input));
            return createJsonResponse(sampleResponse);
        });

        const service = new MavenCentralArtifactService(searchClient);

        await service.searchArtifactVersions('  com.google.inject  ', ' guice ', { rows: 50, start: 25 });

        assert.equal(requestedUrl?.searchParams.get('q'), 'g:com.google.inject AND a:guice');
        assert.equal(requestedUrl?.searchParams.get('core'), 'gav');
        assert.equal(requestedUrl?.searchParams.get('rows'), '50');
        assert.equal(requestedUrl?.searchParams.get('start'), '25');
    });

    test('searchArtifactVersions returns an empty version array when there are no results', async () => {
        const emptyResponse: MavenCentralSearchResponse = {
            ...sampleResponse,
            response: {
                numFound: 0,
                start: 0,
                docs: []
            }
        };

        const service = createService(emptyResponse);

        const result = await service.searchArtifactVersions('com.google.inject', 'guice');

        assert.deepEqual(result, {
            totalResults: 0,
            start: 0,
            versions: []
        });
    });

    test('searchArtifactVersions rejects an empty group ID', async () => {
        const service = createService(sampleResponse);

        await assert.rejects(() => service.searchArtifactVersions('   ', 'guice'), /Maven Central group ID cannot be empty/);
    });

    test('searchArtifactVersions rejects an empty artifact ID', async () => {
        const service = createService(sampleResponse);

        await assert.rejects(() => service.searchArtifactVersions('com.google.inject', '   '), /Maven Central artifact ID cannot be empty/);
    });

    test('searchArtifactVersions rejects documents without a version', async () => {
        const responseWithoutVersion: MavenCentralSearchResponse = {
            ...sampleResponse,
            response: {
                ...sampleResponse.response,
                docs: [
                    {
                        id: 'com.google.inject:guice',
                        g: 'com.google.inject',
                        a: 'guice'
                    }
                ]
            }
        };

        const service = createService(responseWithoutVersion);

        await assert.rejects(() => service.searchArtifactVersions('com.google.inject', 'guice'), /Maven Central version search returned a document without a version/);
    });

    test('searchArtifactVersions propagates errors from the search client', async () => {
        const searchClient = new MavenCentralSearchClient(async () => {
            throw new Error('Connection refused');
        });

        const service = new MavenCentralArtifactService(searchClient);

        await assert.rejects(() => service.searchArtifactVersions('com.google.inject', 'guice'),
            (error: unknown) => error instanceof MavenCentralSearchError && error.message.includes('Connection refused')
        );
    });
});
