import { readFile, stat } from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { REPOSITORY_URL } from '../ai/ai-consent';
import type { AiDisclosure, StateStore } from '../ai/ai-consent';
import { chooseProject } from '../commands/recommend-dependencies-command';
import { DEPS_DEV_HOST, DepsDevClient } from '../health/deps-dev-client';
import type { ProjectContextStore } from '../project/project-context-store';
import { collectProjectDependencies } from '../security/project-dependencies';
import { detectProjectLicense, formatLicenseReport, lookUpLicenses } from './license-check';
import type { ProjectLicense } from './license-check';
import { readPomLicenses } from './pom-license';

// Agreed to on its own, because it sends every dependency and not only the recommended ones.
const CONSENT_KEY = 'dependencyAdvisor.licenseCheckConsent';
const LICENSE_FILES = ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'COPYING'];
const MAX_LICENSE_BYTES = 200_000;

export interface LicenseCommandDependencies {
    projectContextStore: ProjectContextStore;
    ensureProjectContext: () => Promise<boolean>;
    confirm: (disclosure: AiDisclosure) => Promise<boolean>;
    outputChannel: vscode.OutputChannel;
    state: StateStore;
}

// Looks from the folder of the build file up to the workspace folder.
async function readProjectLicense(buildFile: string): Promise<ProjectLicense | undefined> {
    const root = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(buildFile))?.uri.fsPath;

    for (let directory = path.dirname(buildFile); root !== undefined; directory = path.dirname(directory)) {
        for (const name of LICENSE_FILES) {
            const file = path.join(directory, name);

            try {
                if ((await stat(file)).size <= MAX_LICENSE_BYTES) {
                    return detectProjectLicense(await readFile(file, 'utf8'));
                }
            } catch {
                // There is no such file here.
            }
        }

        if (path.relative(root, directory) === '' || path.dirname(directory) === directory) {
            break;
        }
    }

    return undefined;
}

export function registerLicenseCheckCommand(context: vscode.ExtensionContext, dependencies: LicenseCommandDependencies): void {
    const { projectContextStore, outputChannel, state } = dependencies;

    context.subscriptions.push(vscode.commands.registerCommand('dependency-advisor.checkLicenses', async () => {
        if (!state.get<boolean>(CONSENT_KEY, false)) {
            const agreed = await dependencies.confirm({
                message: 'Check the licenses of your dependencies with deps.dev?',
                detail: `This sends the group, name and version of the dependencies of the project to ${DEPS_DEV_HOST}, a free service run by Google. When it does not know a license, the library file is read from Maven Central. Nothing else about your project is sent and no AI model is involved. You are only asked once.`,
                repositoryUrl: REPOSITORY_URL
            });

            if (!agreed) {
                return;
            }

            await state.update(CONSENT_KEY, true);
        }

        if (!await dependencies.ensureProjectContext()) {
            void vscode.window.showWarningMessage('The project could not be inspected. See the Dependency Advisor Output channel for details.');

            return;
        }

        const projectContext = await chooseProject(projectContextStore);

        if (projectContext === undefined) {
            return;
        }

        const refs = collectProjectDependencies(projectContext).dependencies;

        if (refs.length === 0) {
            void vscode.window.showInformationMessage('The project has no dependencies to check.');

            return;
        }

        // The key of an inspected project is its build file.
        const buildFile = [...projectContextStore.getAll()].find(([, value]) => value === projectContext)?.[0];

        await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: 'Dependency Advisor: Checking licenses', cancellable: true },
            async (progress, token) => {
                const abort = new AbortController();

                token.onCancellationRequested(() => abort.abort());

                const checked = await lookUpLicenses(new DepsDevClient(), refs, abort.signal, (done, total) => progress.report({ message: `${done}/${total}` }),
                    (groupId, artifactId, version, signal) => readPomLicenses(groupId, artifactId, version, fetch, signal));

                if (abort.signal.aborted) {
                    return;
                }

                const license = buildFile === undefined ? undefined : await readProjectLicense(buildFile);

                outputChannel.appendLine('');
                outputChannel.appendLine(`License check of ${projectContext.project.name}`);
                formatLicenseReport(checked, license, refs.length).forEach((line) => outputChannel.appendLine(line));
                outputChannel.show(true);
            }
        );
    }));
}
