import type * as vscode from 'vscode';
import type { MavenCentralArtifact } from '../models/maven-central-artifact';
import { MavenCentralSearchError } from '../maven/maven-central-client';

export interface ArtifactQuickPickItem extends vscode.QuickPickItem {
    type: 'artifact';
    artifact: MavenCentralArtifact;
}

export interface LoadMoreQuickPickItem extends vscode.QuickPickItem {
    type: 'loadMore';
}

export type MavenCentralSearchValidationSeverity = 'info' | 'warning' | 'error';

export interface MavenCentralSearchValidationMessage {
    message: string;
    severity: MavenCentralSearchValidationSeverity;
}

export function createArtifactQuickPickItem(artifact: MavenCentralArtifact): ArtifactQuickPickItem {
    const details = [
        artifact.packaging ? `Packaging: ${artifact.packaging}` : undefined,
        artifact.versionCount !== undefined ? `Published versions: ${artifact.versionCount}` : undefined
    ].filter((detail): detail is string => detail !== undefined);

    return {
        type: 'artifact',
        label: `${artifact.groupId}:${artifact.artifactId}`,
        description: artifact.latestVersion ? `Latest version: ${artifact.latestVersion}` : 'Latest version unavailable',
        detail: details.length > 0 ? details.join(' · ') : undefined,
        artifact
    };
}

export function createLoadMoreQuickPickItem(remainingResults: number): LoadMoreQuickPickItem {
    return {
        type: 'loadMore',
        label: 'Load next page',
        description: `${remainingResults} more matching artifacts available`
    };
}

export function createMavenCoordinates(artifact: MavenCentralArtifact): string {
    return artifact.latestVersion
        ? `${artifact.groupId}:${artifact.artifactId}:${artifact.latestVersion}` : `${artifact.groupId}:${artifact.artifactId}`;
}

export function createArtifactDetails(artifact: MavenCentralArtifact, coordinates: string): string {
    return [
        `Group ID: ${artifact.groupId}`,
        `Artifact ID: ${artifact.artifactId}`,
        `Latest version: ${artifact.latestVersion ?? 'Not available'}`,
        `Packaging: ${artifact.packaging ?? 'Not available'}`,
        `Published versions: ${artifact.versionCount ?? 'Not available'}`,
        '',
        `Maven coordinates: ${coordinates}`
    ].join('\n');
}

export function getMavenCentralSearchValidationMessage(error: unknown): MavenCentralSearchValidationMessage {
    if (!(error instanceof MavenCentralSearchError)) {
        const message = error instanceof Error ? error.message : String(error);

        return {
            message: `The search could not be completed: ${message}`,
            severity: 'warning'
        };
    }

    if (error.statusCode === 429) {
        const retryAfterMessage = error.retryAfter
            ? ` Suggested retry time: ${error.retryAfter}.`
            : '';

        return {
            message: `Maven Central is temporarily rate-limiting requests.${retryAfterMessage}`,
            severity: 'warning'
        };
    }

    if (error.statusCode !== undefined) {
        return {
            message: `Maven Central returned HTTP ${error.statusCode}. The search could not be completed. You can try again.`,
            severity: 'warning'
        };
    }

    const errorMessage = error.message.toLowerCase();

    if (errorMessage.includes('timed out')) {
        return {
            message: 'Maven Central took too long to respond. The request timed out. You can try again.',
            severity: 'warning'
        };
    }

    if (errorMessage.includes('request failed')) {
        return {
            message: 'Could not reach Maven Central. Check your internet connection and try again.',
            severity: 'warning'
        };
    }

    if (errorMessage.includes('invalid json') || errorMessage.includes('does not match') || errorMessage.includes('reported api status')) {
        return {
            message: 'Maven Central responded, but its response could not be processed. Try again later.',
            severity: 'warning'
        };
    }

    return {
        message: `Maven Central search could not be completed: ${error.message}`,
        severity: 'warning'
    };
}