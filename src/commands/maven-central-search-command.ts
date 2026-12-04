import * as vscode from 'vscode';
import { MavenCentralArtifactService } from '../maven/maven-central-artifact-service';
import { MavenCentralSearchError } from '../maven/maven-central-client';
import type { MavenCentralArtifactSearchResult } from '../models/maven-central-artifact';

export function registerMavenCentralSearchCommand(context: vscode.ExtensionContext): void {
    const artifactService = new MavenCentralArtifactService();

    const command = vscode.commands.registerCommand('dependency-advisor.searchMavenCentral', async () => {
        const query = await vscode.window.showInputBox({
            title: 'Search Maven Central',
            prompt: 'Enter an artifact name or Maven Central query.',
            placeHolder: 'e.g. guice or g:com.google.inject AND a:guice'
        });

        if (query === undefined) {
            return;
        }

        const trimmedQuery = query.trim();

        if (!trimmedQuery) {
            await vscode.window.showWarningMessage('Enter a search term to search Maven Central.');
            return;
        }

        let searchResult: MavenCentralArtifactSearchResult;

        try {
            searchResult = await vscode.window.withProgress(
                {
                    location: vscode.ProgressLocation.Notification,
                    title: `Searching Maven Central for "${trimmedQuery}"`,
                    cancellable: false
                },
                () => artifactService.searchArtifacts(trimmedQuery)
            );
        } catch (error: unknown) {
            if (error instanceof MavenCentralSearchError && error.statusCode === 429) {
                const retryAfterMessage = error.retryAfter
                    ? ` The server supplied a Retry-After header: ${error.retryAfter}.` : '';

                await vscode.window.showErrorMessage(`Maven Central rate-limited this search.${retryAfterMessage}`);
            } else {
                const message = error instanceof Error ? error.message : String(error);

                await vscode.window.showErrorMessage(`Maven Central search failed: ${message}`);
            }

            return;
        }

        if (searchResult.artifacts.length === 0) {
            await vscode.window.showInformationMessage(`No Maven Central artifacts found for "${trimmedQuery}".`);
            return;
        }

        const quickPickItems = searchResult.artifacts.map((artifact) => ({
            label: `${artifact.groupId}:${artifact.artifactId}`,
            description: artifact.latestVersion
                ? `Latest version: ${artifact.latestVersion}` : 'Latest version unavailable',
            detail: [
                artifact.packaging ? `Packaging: ${artifact.packaging}` : undefined,
                artifact.versionCount !== undefined ? `Published versions: ${artifact.versionCount}` : undefined
            ].filter((detail): detail is string => detail !== undefined).join(' · '),
            artifact
        }));

        const selectedItem = await vscode.window.showQuickPick(quickPickItems, {
            title: 'Maven Central Search Results',
            placeHolder: `Select an artifact (${searchResult.artifacts.length} of ${searchResult.totalResults} results shown)`,
            matchOnDescription: true,
            matchOnDetail: true
        });

        if (!selectedItem) {
            return;
        }

        const selectedArtifact = selectedItem.artifact;
        const coordinates = selectedArtifact.latestVersion
            ? `${selectedArtifact.groupId}:${selectedArtifact.artifactId}:${selectedArtifact.latestVersion}`
            : `${selectedArtifact.groupId}:${selectedArtifact.artifactId}`;

        const action = await vscode.window.showInformationMessage(
            `Selected ${coordinates}. Would you like to copy these Maven coordinates?`, 'Copy Maven coordinates'
        );

        if (action === 'Copy Maven coordinates') {
            try {
                await vscode.env.clipboard.writeText(coordinates);
                await vscode.window.showInformationMessage('Maven coordinates copied to clipboard.');
            } catch (error: unknown) {
                const message = error instanceof Error ? error.message : String(error);

                await vscode.window.showErrorMessage(`Could not copy Maven coordinates: ${message}`);
            }
        }
    });

    context.subscriptions.push(command);
}