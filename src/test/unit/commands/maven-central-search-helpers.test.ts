
import assert from 'node:assert/strict';
import type { MavenCentralArtifact } from '../../../models/maven-central-artifact';
import { MavenCentralSearchError } from '../../../maven/maven-central-client';
import {createArtifactDetails, createArtifactQuickPickItem, createArtifactVersionQuickPickItem, createLoadMoreQuickPickItem, createLoadMoreVersionsQuickPickItem, createMavenCoordinates, createVersionCoordinates, createVersionReleaseDetails, getMavenCentralSearchValidationMessage} from '../../../commands/maven-central-search-helpers';
import type { MavenCentralArtifactVersionRelease } from '../../../models/maven-central-artifact-version';

const sampleArtifact: MavenCentralArtifact = {
    groupId: 'com.google.inject',
    artifactId: 'guice',
    latestVersion: '7.0.0',
    packaging: 'jar',
    timestamp: 1730000000000,
    versionCount: 24
};

const sampleVersionRelease: MavenCentralArtifactVersionRelease = {
    groupId: 'com.google.inject',
    artifactId: 'guice',
    version: '6.0.0-rc2',
    packaging: 'jar',
    timestamp: 1730000000000
};

suite('MavenCentralSearchHelpers', () => {
    test('createMavenCoordinates includes the latest version when available', () => {
        const result = createMavenCoordinates(sampleArtifact);

        assert.equal(result, 'com.google.inject:guice:7.0.0');
    });

    test('createMavenCoordinates omits the version when unavailable', () => {
        const artifact: MavenCentralArtifact = {
            groupId: 'com.example',
            artifactId: 'example-library'
        };

        const result = createMavenCoordinates(artifact);

        assert.equal(result, 'com.example:example-library');
    });

    test('createArtifactDetails includes all available artifact information', () => {
        const result = createArtifactDetails(sampleArtifact, 'com.google.inject:guice:7.0.0');

        assert.equal(result, [
            'Group ID: com.google.inject',
            'Artifact ID: guice',
            'Latest version: 7.0.0',
            'Packaging: jar',
            'Published versions: 24',
            '',
            'Maven coordinates: com.google.inject:guice:7.0.0'
        ].join('\n'));
    });

    test('createArtifactDetails handles missing optional artifact information', () => {
        const artifact: MavenCentralArtifact = {
            groupId: 'com.example',
            artifactId: 'example-library'
        };

        const result = createArtifactDetails(artifact, 'com.example:example-library');

        assert.equal(result, [
            'Group ID: com.example',
            'Artifact ID: example-library',
            'Latest version: Not available',
            'Packaging: Not available',
            'Published versions: Not available',
            '',
            'Maven coordinates: com.example:example-library'
        ].join('\n'));
    });

    test('createArtifactQuickPickItem includes artifact information', () => {
        const result = createArtifactQuickPickItem(sampleArtifact);

        assert.equal(result.type, 'artifact');
        assert.equal(result.label, 'com.google.inject:guice');
        assert.equal(result.description, 'Latest version: 7.0.0');
        assert.equal(result.detail, 'Packaging: jar · Published versions: 24');
        assert.deepEqual(result.artifact, sampleArtifact);
    });

    test('createArtifactQuickPickItem handles missing optional information', () => {
        const artifact: MavenCentralArtifact = {
            groupId: 'com.example',
            artifactId: 'example-library'
        };

        const result = createArtifactQuickPickItem(artifact);

        assert.equal(result.label, 'com.example:example-library');
        assert.equal(result.description, 'Latest version unavailable');
        assert.equal(result.detail, undefined);
    });

    test('createLoadMoreQuickPickItem creates the pagination option', () => {
        const result = createLoadMoreQuickPickItem(944);

        assert.equal(result.type, 'loadMore');
        assert.equal(result.label, 'Load next page');
        assert.equal(result.description, '944 more matching artifacts available');
    });

    test('getMavenCentralSearchValidationMessage handles generic errors', () => {
        const result = getMavenCentralSearchValidationMessage(new Error('Unexpected failure'));

        assert.equal(result.message, 'The search could not be completed: Unexpected failure');
        assert.equal(result.severity, 'warning');
    });

    test('getMavenCentralSearchValidationMessage handles unknown error values', () => {
        const result = getMavenCentralSearchValidationMessage('Unknown failure');

        assert.equal(result.message, 'The search could not be completed: Unknown failure');
        assert.equal(result.severity, 'warning');
    });

    test('getMavenCentralSearchValidationMessage handles rate limiting with Retry-After', () => {
        const error = new MavenCentralSearchError('Maven Central returned HTTP 429.', 429, '120');

        const result = getMavenCentralSearchValidationMessage(error);

        assert.equal(result.message, 'Maven Central is temporarily rate-limiting requests. Suggested retry time: 120.');
        assert.equal(result.severity, 'warning');
    });

    test('getMavenCentralSearchValidationMessage handles rate limiting without Retry-After', () => {
        const error = new MavenCentralSearchError('Maven Central returned HTTP 429.', 429);

        const result = getMavenCentralSearchValidationMessage(error);

        assert.equal(result.message, 'Maven Central is temporarily rate-limiting requests.');
        assert.equal(result.severity, 'warning');
    });

    test('getMavenCentralSearchValidationMessage handles other HTTP errors', () => {
        const error = new MavenCentralSearchError('Maven Central returned HTTP 500.', 500);

        const result = getMavenCentralSearchValidationMessage(error);

        assert.equal(result.message, 'Maven Central returned HTTP 500. The search could not be completed. You can try again.');
        assert.equal(result.severity, 'warning');
    });

    test('getMavenCentralSearchValidationMessage handles request timeouts', () => {
        const error = new MavenCentralSearchError('Maven Central search request timed out after 240000ms.');

        const result = getMavenCentralSearchValidationMessage(error);

        assert.equal(result.message, 'Maven Central took too long to respond. The request timed out. You can try again.');
        assert.equal(result.severity, 'warning');
    });

    test('getMavenCentralSearchValidationMessage handles network failures', () => {
        const error = new MavenCentralSearchError('Maven Central search request failed: Connection refused');

        const result = getMavenCentralSearchValidationMessage(error);

        assert.equal(result.message, 'Could not reach Maven Central. Check your internet connection and try again.');
        assert.equal(result.severity, 'warning');
    });

    test('getMavenCentralSearchValidationMessage handles invalid API responses', () => {
        const error = new MavenCentralSearchError('Maven Central search returned invalid JSON.');

        const result = getMavenCentralSearchValidationMessage(error);

        assert.equal(result.message, 'Maven Central responded, but its response could not be processed. Try again later.');
        assert.equal(result.severity, 'warning');
    });

    test('getMavenCentralSearchValidationMessage handles unexpected Maven Central errors', () => {
        const error = new MavenCentralSearchError('An unexpected API problem occurred.');

        const result = getMavenCentralSearchValidationMessage(error);

        assert.equal(result.message, 'Maven Central search could not be completed: An unexpected API problem occurred.');
        assert.equal(result.severity, 'warning');
    });

    suite('MavenCentralArtifactVersionHelpers', () => {
    test('createArtifactVersionQuickPickItem includes version release information', () => {
        const result = createArtifactVersionQuickPickItem(sampleVersionRelease);

        assert.equal(result.type, 'version');
        assert.equal(result.label, '6.0.0-rc2');
        assert.equal(result.description, 'Packaging: jar');
        assert.equal(result.detail, 'Published: 2024-10-27');
        assert.deepEqual(result.versionRelease, sampleVersionRelease);
    });

    test('createArtifactVersionQuickPickItem handles missing optional information', () => {
        const versionRelease: MavenCentralArtifactVersionRelease = {
            groupId: 'com.example',
            artifactId: 'example-library',
            version: '1.0.0'
        };

        const result = createArtifactVersionQuickPickItem(versionRelease);

        assert.equal(result.label, '1.0.0');
        assert.equal(result.description, undefined);
        assert.equal(result.detail, undefined);
    });

    test('createArtifactVersionQuickPickItem handles an invalid publication timestamp', () => {
        const versionRelease: MavenCentralArtifactVersionRelease = {
            ...sampleVersionRelease,
            timestamp: NaN
        };

        const result = createArtifactVersionQuickPickItem(versionRelease);

        assert.equal(result.label, '6.0.0-rc2');
        assert.equal(result.detail, undefined);
    });

    test('createLoadMoreVersionsQuickPickItem creates the pagination option', () => {
        const result = createLoadMoreVersionsQuickPickItem(44);

        assert.equal(result.type, 'loadMoreVersions');
        assert.equal(result.label, 'Load more versions');
        assert.equal(result.description, '44 more published versions available');
    });

    test('createVersionCoordinates uses the exact selected release', () => {
        const result = createVersionCoordinates(sampleVersionRelease);

        assert.equal(result, 'com.google.inject:guice:6.0.0-rc2');
    });

    test('createVersionReleaseDetails includes all available release information', () => {
        const result = createVersionReleaseDetails(sampleVersionRelease, 'com.google.inject:guice:6.0.0-rc2');

        assert.equal(result, [
            'Group ID: com.google.inject',
            'Artifact ID: guice',
            'Version: 6.0.0-rc2',
            'Packaging: jar',
            'Published: 2024-10-27',
            '',
            'Maven coordinates: com.google.inject:guice:6.0.0-rc2'
        ].join('\n'));
    });

    test('createVersionReleaseDetails handles missing optional information', () => {
        const versionRelease: MavenCentralArtifactVersionRelease = {
            groupId: 'com.example',
            artifactId: 'example-library',
            version: '1.0.0'
        };

        const result = createVersionReleaseDetails(versionRelease, 'com.example:example-library:1.0.0');

        assert.equal(result, [
            'Group ID: com.example',
            'Artifact ID: example-library',
            'Version: 1.0.0',
            'Packaging: Not available',
            'Published: Not available',
            '',
            'Maven coordinates: com.example:example-library:1.0.0'
        ].join('\n'));
    });
});
});
