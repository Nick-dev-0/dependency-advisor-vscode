import * as vscode from 'vscode';
import type { MavenCentralArtifact, MavenCentralArtifactSearchResult } from '../models/maven-central-artifact';
import { MavenCentralArtifactService } from '../maven/maven-central-artifact-service';
import { MavenCentralSearchError } from '../maven/maven-central-client';

const ARTIFACTS_PER_PAGE = 20;

const SEARCH_INPUT_PROMPT = 'Enter an artifact name or Maven Central query.';
const SEARCH_IN_PROGRESS_PROMPT = 'Searching Maven Central. This request may take up to one minute. Please wait...';

interface ArtifactQuickPickItem extends vscode.QuickPickItem {
    type: 'artifact';
    artifact: MavenCentralArtifact;
}

interface LoadMoreQuickPickItem extends vscode.QuickPickItem {
    type: 'loadMore';
}

interface QuickPickSeparatorItem extends vscode.QuickPickItem {
    type: 'separator';
    kind: vscode.QuickPickItemKind.Separator;
}

interface MavenCentralSearchSession {
    query: string;
    searchResult: MavenCentralArtifactSearchResult;
}

type MavenCentralSearchQuickPickItem = ArtifactQuickPickItem | LoadMoreQuickPickItem | QuickPickSeparatorItem;

function createArtifactQuickPickItem(artifact: MavenCentralArtifact): ArtifactQuickPickItem {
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

function createLoadMoreQuickPickItem(remainingResults: number): LoadMoreQuickPickItem {
    return {
        type: 'loadMore',
        label: 'Load next page',
        description: `${remainingResults} more matching artifacts available`
    };
}

function createMavenCoordinates(artifact: MavenCentralArtifact): string {
    return artifact.latestVersion
        ? `${artifact.groupId}:${artifact.artifactId}:${artifact.latestVersion}` : `${artifact.groupId}:${artifact.artifactId}`;
}

function createArtifactDetails(artifact: MavenCentralArtifact, coordinates: string): string {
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

function getMavenCentralSearchValidationMessage(error: unknown): vscode.InputBoxValidationMessage {
    if (!(error instanceof MavenCentralSearchError)) {
        const message = error instanceof Error ? error.message : String(error);

        return {
            message: `The search could not be completed: ${message}`,
            severity: vscode.InputBoxValidationSeverity.Warning
        };
    }

    if (error.statusCode === 429) {
        const retryAfterMessage = error.retryAfter
            ? ` Suggested retry time: ${error.retryAfter}.`
            : '';

        return {
            message: `Maven Central is temporarily rate-limiting requests.${retryAfterMessage}`,
            severity: vscode.InputBoxValidationSeverity.Warning
        };
    }

    if (error.statusCode !== undefined) {
        return {
            message: `Maven Central returned HTTP ${error.statusCode}. The search could not be completed. You can try again.`,
            severity: vscode.InputBoxValidationSeverity.Warning
        };
    }

    const errorMessage = error.message.toLowerCase();

    if (errorMessage.includes('timed out')) {
        return {
            message: 'Maven Central took too long to respond. The request timed out. You can try again.',
            severity: vscode.InputBoxValidationSeverity.Warning
        };
    }

    if (errorMessage.includes('request failed')) {
        return {
            message: 'Could not reach Maven Central. Check your internet connection and try again.',
            severity: vscode.InputBoxValidationSeverity.Warning
        };
    }

    if (errorMessage.includes('invalid json') || errorMessage.includes('does not match') || errorMessage.includes('reported api status')) {
        return {
            message: 'Maven Central responded, but its response could not be processed. Try again later.',
            severity: vscode.InputBoxValidationSeverity.Warning
        };
    }

    return {
        message: `Maven Central search could not be completed: ${error.message}`,
        severity: vscode.InputBoxValidationSeverity.Warning
    };
}

function promptForMavenCentralSearch(artifactService: MavenCentralArtifactService): Promise<MavenCentralSearchSession | undefined> {
    const inputBox = vscode.window.createInputBox();

    inputBox.title = 'Search Maven Central';
    inputBox.prompt = SEARCH_INPUT_PROMPT;
    inputBox.placeholder = 'e.g. guice or g:com.google.inject AND a:guice';

    return new Promise((resolve) => {
        let isResolved = false;

        const finish = (result: MavenCentralSearchSession | undefined): void => {
            if (isResolved) {
                return;
            }

            isResolved = true;
            inputBox.dispose();
            resolve(result);
        };

        inputBox.onDidChangeValue(() => {
            inputBox.validationMessage = undefined;
        });

        inputBox.onDidAccept(async () => {
            if (inputBox.busy) {
                return;
            }

            const query = inputBox.value.trim();

            if (!query) {
                inputBox.validationMessage = {
                    message: 'Enter a search term to search Maven Central.',
                    severity: vscode.InputBoxValidationSeverity.Error
                };
                return;
            }

            inputBox.validationMessage = undefined;
            inputBox.prompt = SEARCH_IN_PROGRESS_PROMPT;
            inputBox.busy = true;
            inputBox.enabled = false;

            try {
                const searchResult = await artifactService.searchArtifacts(query, { rows: ARTIFACTS_PER_PAGE, start: 0 });

                if (searchResult.artifacts.length === 0) {
                    inputBox.busy = false;
                    inputBox.enabled = true;
                    inputBox.prompt = SEARCH_INPUT_PROMPT;

                    inputBox.validationMessage = searchResult.totalResults === 0
                        ? {
                            message: `Search completed successfully, but no Maven Central artifacts matched "${query}". Try a broader search.`,
                            severity: vscode.InputBoxValidationSeverity.Info
                        }
                        : {
                            message: `Maven Central reported ${searchResult.totalResults} matching artifacts but returned an empty result page. You can try again.`,
                            severity: vscode.InputBoxValidationSeverity.Warning
                        };

                    return;
                }

                finish({ query, searchResult });
            } catch (error: unknown) {
                inputBox.busy = false;
                inputBox.enabled = true;
                inputBox.prompt = SEARCH_INPUT_PROMPT;
                inputBox.validationMessage = getMavenCentralSearchValidationMessage(error);
            }
        });

        inputBox.onDidHide(() => {
            if (!isResolved) {
                isResolved = true;
                inputBox.dispose();
                resolve(undefined);
            }
        });

        inputBox.show();
    });
}

export function registerMavenCentralSearchCommand(context: vscode.ExtensionContext): void {
    const artifactService = new MavenCentralArtifactService();

    const command = vscode.commands.registerCommand('dependency-advisor.searchMavenCentral', async () => {
        const searchSession = await promptForMavenCentralSearch(artifactService);

        if (!searchSession) {
            return;
        }

        const trimmedQuery = searchSession.query;
        const searchResult = searchSession.searchResult;

        const loadedArtifacts = [...searchResult.artifacts];

        let totalResults = searchResult.totalResults;
        let nextStart = searchResult.start + searchResult.artifacts.length;
        let selectedArtifact: MavenCentralArtifact | undefined;

        while (selectedArtifact === undefined) {
            const quickPickItems: MavenCentralSearchQuickPickItem[] = loadedArtifacts.map(createArtifactQuickPickItem);

            if (nextStart < totalResults) {
                quickPickItems.push({
                    type: 'separator',
                    kind: vscode.QuickPickItemKind.Separator,
                    label: 'More results'
                });

                quickPickItems.push(createLoadMoreQuickPickItem(totalResults - nextStart));
            }

            const selectedItem = await vscode.window.showQuickPick(quickPickItems, {
                title: 'Maven Central Search Results',
                placeHolder: `Select an artifact (${loadedArtifacts.length} of ${totalResults} results loaded)`,
                matchOnDescription: true,
                matchOnDetail: true
            });

            if (!selectedItem) {
                return;
            }

            if (selectedItem.type === 'separator') {
                continue;
            }

            if (selectedItem.type === 'loadMore') {
                try {
                    const nextPage = await vscode.window.withProgress(
                        {
                            location: vscode.ProgressLocation.Notification,
                            title: 'Loading more Maven Central results',
                            cancellable: false
                        },
                        () => artifactService.searchArtifacts(trimmedQuery, { rows: ARTIFACTS_PER_PAGE, start: nextStart })
                    );

                    if (nextPage.artifacts.length === 0) {
                        totalResults = nextStart;
                        await vscode.window.showInformationMessage('Maven Central returned no additional artifacts.');
                        continue;
                    }

                    loadedArtifacts.push(...nextPage.artifacts);
                    totalResults = nextPage.totalResults;
                    nextStart = nextPage.start + nextPage.artifacts.length;
                } catch (error: unknown) {
                    await vscode.window.showErrorMessage(getMavenCentralSearchValidationMessage(error).message);
                }

                continue;
            }

            selectedArtifact = selectedItem.artifact;
        }

        const coordinates = createMavenCoordinates(selectedArtifact);

        const action = await vscode.window.showInformationMessage(
            `Maven Central artifact: ${selectedArtifact.groupId}:${selectedArtifact.artifactId}`,
            {
                modal: true,
                detail: createArtifactDetails(selectedArtifact, coordinates)
            },
            'Copy Maven coordinates'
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