
import assert from 'node:assert/strict';
import type { MavenCentralSearchResponse } from '../../../models/maven-central';
import type { MavenCentralArtifactSearchResult } from '../../../models/maven-central-artifact';
import { MavenCentralSearchClient, MavenCentralSearchError } from '../../../maven/maven-central-client';
import { MavenCentralArtifactService } from '../../../maven/maven-central-artifact-service';

const sampleResponse: MavenCentralSearchResponse = {
    responseHeader: {
        status: 0,
        QTime: 2,
        params: {
            q: 'guice',
            rows: '20',
            start: '0',
            wt: 'json'
        }
    },
    response: {
        numFound: 1,
        start: 0,
        docs: [
            {
                id: 'com.google.inject:guice',
                g: 'com.google.inject',
                a: 'guice',
                latestVersion: '7.0.0',
                p: 'jar',
                timestamp: 1730000000000,
                versionCount: 5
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

suite('MavenCentralArtifactService', () => {
    test('searchArtifacts converts API documents into Maven Central artifacts', async () => {
        const service = createService(sampleResponse);

        const result = await service.searchArtifacts('guice');

        const expectedResult: MavenCentralArtifactSearchResult = {
            totalResults: 1,
            start: 0,
            artifacts: [
                {
                    groupId: 'com.google.inject',
                    artifactId: 'guice',
                    latestVersion: '7.0.0',
                    packaging: 'jar',
                    timestamp: 1730000000000,
                    versionCount: 5
                }
            ]
        };

        assert.deepEqual(result, expectedResult);
    });

    test('searchArtifacts converts multiple API documents into multiple artifacts', async () => {
        const secondDocument = {
            id: 'com.google.inject.extensions:guice-multibindings',
            g: 'com.google.inject.extensions',
            a: 'guice-multibindings',
            latestVersion: '4.2.3',
            p: 'jar',
            timestamp: 1730000000000,
            versionCount: 3
        };

        const multipleResultsResponse: MavenCentralSearchResponse = {
            ...sampleResponse,
            response: {
                ...sampleResponse.response,
                numFound: 2,
                docs: [...sampleResponse.response.docs, secondDocument]
            }
        };

        const service = createService(multipleResultsResponse);

        const result = await service.searchArtifacts('guice');

        assert.equal(result.artifacts.length, 2);
        assert.equal(result.artifacts[0].artifactId, 'guice');
        assert.equal(result.artifacts[1].artifactId, 'guice-multibindings');
    });

    test('searchArtifacts handles documents with missing optional fields', async () => {
        const responseWithoutOptionalFields: MavenCentralSearchResponse = {
            ...sampleResponse,
            response: {
                ...sampleResponse.response,
                docs: [
                    {
                        id: 'org.example:example-library',
                        g: 'org.example',
                        a: 'example-library'
                    }
                ]
            }
        };

        const service = createService(responseWithoutOptionalFields);

        const result = await service.searchArtifacts('example-library');

        assert.deepEqual(result.artifacts, [
            {
                groupId: 'org.example',
                artifactId: 'example-library'
            }
        ]);
    });

    test('searchArtifacts preserves the total result count and pagination offset', async () => {
        const paginatedResponse: MavenCentralSearchResponse = {
            ...sampleResponse,
            response: {
                ...sampleResponse.response,
                numFound: 125,
                start: 20
            }
        };

        const service = createService(paginatedResponse);

        const result = await service.searchArtifacts('guice');

        assert.equal(result.totalResults, 125);
        assert.equal(result.start, 20);
    });

    test('searchArtifacts forwards the query and pagination options to the search client', async () => {
        let requestedUrl: URL | undefined;

        const searchClient = new MavenCentralSearchClient(async (input) => {
            requestedUrl = new URL(String(input));
            return createJsonResponse(sampleResponse);
        });

        const service = new MavenCentralArtifactService(searchClient);

        await service.searchArtifacts('  guice  ', { rows: 50, start: 25 });

        assert.equal(requestedUrl?.searchParams.get('q'), 'guice');
        assert.equal(requestedUrl?.searchParams.get('rows'), '50');
        assert.equal(requestedUrl?.searchParams.get('start'), '25');
    });

    test('searchArtifacts returns an empty artifact array when there are no results', async () => {
        const emptyResponse: MavenCentralSearchResponse = {
            ...sampleResponse,
            response: {
                numFound: 0,
                start: 0,
                docs: []
            }
        };

        const service = createService(emptyResponse);

        const result = await service.searchArtifacts('nonexistent-artifact');

        assert.deepEqual(result, {
            totalResults: 0,
            start: 0,
            artifacts: []
        });
    });

    test('searchArtifacts propagates errors from the search client', async () => {
        const searchClient = new MavenCentralSearchClient(async () => {
            throw new Error('Connection refused');
        });

        const service = new MavenCentralArtifactService(searchClient);

        await assert.rejects(() => service.searchArtifacts('guice'),
            (error: unknown) => error instanceof MavenCentralSearchError && error.message.includes('Connection refused')
        );
    });
});
