
import * as vscode from 'vscode';
import type { MavenCentralArtifact, MavenCentralArtifactSearchResult } from '../models/maven-central-artifact';
import type { MavenCentralArtifactVersionRelease } from '../models/maven-central-artifact-version';
import { MavenCentralArtifactService } from '../maven/maven-central-artifact-service';
import { ProjectContextStore } from '../project/project-context-store';
import { findArtifactInProjectContext } from '../project/project-context-lookup';
import { createArtifactDetails, createArtifactQuickPickItem, createArtifactVersionQuickPickItem, createLoadMoreQuickPickItem, createLoadMoreVersionsQuickPickItem, createMavenCoordinates, createVersionCoordinates, createVersionReleaseDetails, getMavenCentralSearchValidationMessage } from './maven-central-search-helpers';
import type { ArtifactQuickPickItem, ArtifactVersionQuickPickItem, LoadMoreQuickPickItem, LoadMoreVersionsQuickPickItem, MavenCentralSearchValidationMessage } from './maven-central-search-helpers';

const ARTIFACTS_PER_PAGE = 20;
const SEARCH_INPUT_PROMPT = 'Enter an artifact name or Maven Central query.';
const SEARCH_IN_PROGRESS_PROMPT = 'Searching Maven Central. This request may take a few minutes. Please wait...';

interface QuickPickSeparatorItem extends vscode.QuickPickItem {
    type: 'separator';
    kind: vscode.QuickPickItemKind.Separator;
}

interface MavenCentralSearchSession {
    query: string;
    searchResult: MavenCentralArtifactSearchResult;
}

type MavenCentralSearchQuickPickItem = ArtifactQuickPickItem | LoadMoreQuickPickItem | QuickPickSeparatorItem;
type MavenCentralVersionQuickPickItem = ArtifactVersionQuickPickItem | LoadMoreVersionsQuickPickItem | QuickPickSeparatorItem;

function toVscodeInputBoxValidationMessage(validationMessage: MavenCentralSearchValidationMessage): vscode.InputBoxValidationMessage {
    const severity = validationMessage.severity === 'info'
        ? vscode.InputBoxValidationSeverity.Info
        : validationMessage.severity === 'error'
            ? vscode.InputBoxValidationSeverity.Error
            : vscode.InputBoxValidationSeverity.Warning;

    return {
        message: validationMessage.message,
        severity
    };
}

async function copyMavenCoordinates(coordinates: string): Promise<void> {
    try {
        await vscode.env.clipboard.writeText(coordinates);
        await vscode.window.showInformationMessage('Maven coordinates copied to clipboard.');
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);

        await vscode.window.showErrorMessage(`Could not copy Maven coordinates: ${message}`);
    }
}

function createArtifactProjectContextDetails(artifact: MavenCentralArtifact, projectContextStore: ProjectContextStore): string {
    // An npm project cannot hold a Maven artifact, so it is not listed.
    const projectContexts = new Map([...projectContextStore.getAll()].filter(([, projectContext]) => projectContext.buildTool !== 'npm'));

    if (projectContexts.size === 0) {
        return 'Project context: no inspected Maven projects are currently available.';
    }

    const projectDetails = [...projectContexts.entries()].map(([pomPath, projectContext]) => {
        const presence = findArtifactInProjectContext(artifact, projectContext);

        if (presence.status === 'direct') {
            return `${pomPath}\n  Status: Direct dependency\n  Selected version: ${presence.version ?? '(not resolved)'}\n  Version source: ${presence.versionSource ?? '(not available)'}`;
        }

        if (presence.status === 'transitive') {
            const paths = presence.paths.map(({ dependencyPath }) =>
                dependencyPath.map((dependency, index) => {
                    const coordinates = `${dependency.groupId}:${dependency.artifactId}:${dependency.version ?? '(no version)'}`;
                    const arrow = index < dependencyPath.length - 1 ? ' ->' : '';

                    return `${'  '.repeat(index + 1)}${coordinates}${arrow}`;
                }).join('\n')
            ).join('\n\n');

            return `${pomPath}\n  Status: Transitive dependency\n  Occurrences: ${presence.paths.length}\n  Dependency paths:\n${paths}`;
        }

        if (presence.status === 'not-found') {
            return `${pomPath}\n  Status: Not found in the resolved dependency tree.`;
        }

        return `${pomPath}\n  Status: Unknown. The Maven dependency tree is unavailable, so transitive presence could not be determined.`;
    });

    return `Project context:\n${projectDetails.join('\n\n')}`;
}

async function showArtifactVersions(artifactService: MavenCentralArtifactService, artifact: MavenCentralArtifact): Promise<void> {
    const artifactName = `${artifact.groupId}:${artifact.artifactId}`;

    let versionResult;

    try {
        versionResult = await vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: `Loading published versions of ${artifactName}. This request may take a few minutes.`,
                cancellable: false
            },
            () => artifactService.searchArtifactVersions(artifact.groupId, artifact.artifactId, { rows: ARTIFACTS_PER_PAGE, start: 0 })
        );
    } catch (error: unknown) {
        await vscode.window.showWarningMessage(getMavenCentralSearchValidationMessage(error).message);
        return;
    }

    if (versionResult.versions.length === 0) {
        await vscode.window.showInformationMessage(`No published versions were found for ${artifactName}.`);
        return;
    }

    const loadedVersions = [...versionResult.versions];

    let totalResults = versionResult.totalResults;
    let nextStart = versionResult.start + versionResult.versions.length;
    let selectedVersion: MavenCentralArtifactVersionRelease | undefined;

    while (selectedVersion === undefined) {
        const quickPickItems: MavenCentralVersionQuickPickItem[] = loadedVersions.map(createArtifactVersionQuickPickItem);

        if (nextStart < totalResults) {
            quickPickItems.push({
                type: 'separator',
                kind: vscode.QuickPickItemKind.Separator,
                label: 'More versions'
            });

            quickPickItems.push(createLoadMoreVersionsQuickPickItem(totalResults - nextStart));
        }

        const selectedItem = await vscode.window.showQuickPick(quickPickItems, {
            title: `Published Versions: ${artifactName}`,
            placeHolder: `Select a version (${loadedVersions.length} of ${totalResults} loaded)`,
            matchOnDescription: true,
            matchOnDetail: true
        });

        if (!selectedItem) {
            return;
        }

        if (selectedItem.type === 'separator') {
            continue;
        }

        if (selectedItem.type === 'loadMoreVersions') {
            try {
                const nextPage = await vscode.window.withProgress(
                    {
                        location: vscode.ProgressLocation.Notification,
                        title: `Loading more versions of ${artifactName}. This request may take a few minutes.`,
                        cancellable: false
                    },
                    () => artifactService.searchArtifactVersions(artifact.groupId, artifact.artifactId, { rows: ARTIFACTS_PER_PAGE, start: nextStart })
                );

                if (nextPage.versions.length === 0) {
                    totalResults = nextStart;
                    await vscode.window.showInformationMessage('Maven Central returned no additional versions.');
                    continue;
                }

                loadedVersions.push(...nextPage.versions);
                totalResults = nextPage.totalResults;
                nextStart = nextPage.start + nextPage.versions.length;
            } catch (error: unknown) {
                await vscode.window.showWarningMessage(getMavenCentralSearchValidationMessage(error).message);
            }

            continue;
        }

        selectedVersion = selectedItem.versionRelease;
    }

    const coordinates = createVersionCoordinates(selectedVersion);

    const action = await vscode.window.showInformationMessage(
        `Maven Central release: ${selectedVersion.groupId}:${selectedVersion.artifactId}:${selectedVersion.version}`,
        {
            modal: true,
            detail: createVersionReleaseDetails(selectedVersion, coordinates)
        },
        'Copy Maven coordinates'
    );

    if (action === 'Copy Maven coordinates') {
        await copyMavenCoordinates(coordinates);
    }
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
                inputBox.validationMessage = toVscodeInputBoxValidationMessage(getMavenCentralSearchValidationMessage(error));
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

export function registerMavenCentralSearchCommand(context: vscode.ExtensionContext, projectContextStore: ProjectContextStore, ensureProjectContext: () => Promise<boolean>): void {
    const artifactService = new MavenCentralArtifactService();

    const command = vscode.commands.registerCommand('dependency-advisor.searchMavenCentral', async () => {
        try {
            const inspectionCompleted = await ensureProjectContext();

            if (!inspectionCompleted) {
                return;
            }
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);

            await vscode.window.showWarningMessage(`Maven project inspection could not be completed. Search will continue without project context: ${message}`);
        }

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
                            title: 'Loading more Maven Central results. This request may take a few minutes.',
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
                detail: `${createArtifactDetails(selectedArtifact, coordinates)}\n\n${createArtifactProjectContextDetails(selectedArtifact, projectContextStore)}`
            },
            'View published versions',
            'Copy Maven coordinates'
        );

        if (action === 'View published versions') {
            await showArtifactVersions(artifactService, selectedArtifact);
        } else if (action === 'Copy Maven coordinates') {
            await copyMavenCoordinates(coordinates);
        }
    });

    context.subscriptions.push(command);
}
