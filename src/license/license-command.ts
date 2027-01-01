import * as vscode from 'vscode';
import { REPOSITORY_URL } from '../ai/ai-consent';
import type { AiDisclosure, StateStore } from '../ai/ai-consent';
import { chooseProject } from '../commands/recommend-dependencies-command';
import { DEPS_DEV_HOST, DepsDevClient } from '../health/deps-dev-client';
import type { ProjectContextStore } from '../project/project-context-store';
import { collectProjectDependencies } from '../security/project-dependencies';
import { formatLicenseReport, lookUpLicenses, sortLicenses } from './license-check';
import type { CheckedLicense, ProjectLicense } from './license-check';
import { npmProjectLicense, readNpmLicenseChecks } from './npm-license';
import { readPomLicenses } from './pom-license';
import { readProjectLicense } from './project-license';
import { libraryLabel } from '../security/vulnerability-types';

// Agreed to on its own, because it sends every dependency and not only the recommended ones.
const CONSENT_KEY = 'dependencyAdvisor.licenseCheckConsent';

export interface LicenseCommandDependencies {
    projectContextStore: ProjectContextStore;
    ensureProjectContext: () => Promise<boolean>;
    confirm: (disclosure: AiDisclosure) => Promise<boolean>;
    outputChannel: vscode.OutputChannel;
    state: StateStore;
}

// The license of the project whose build file this is.
async function projectLicenseOf(buildFile: string | undefined, declared?: ProjectLicense): Promise<ProjectLicense | undefined> {
    const root = buildFile === undefined ? undefined : vscode.workspace.getWorkspaceFolder(vscode.Uri.file(buildFile))?.uri.fsPath;

    return buildFile === undefined || root === undefined ? declared : readProjectLicense(buildFile, root, declared);
}

export function registerLicenseCheckCommand(context: vscode.ExtensionContext, dependencies: LicenseCommandDependencies): void {
    const { projectContextStore, outputChannel, state } = dependencies;

    const showReport = (name: string, lines: string[]): void => {
        outputChannel.appendLine('');
        outputChannel.appendLine(`License check of ${name}`);
        lines.forEach((line) => outputChannel.appendLine(line));
        outputChannel.show(true);
    };

    // The Output channel is easy to miss, so a finding that matters is also said out loud.
    const warnAbout = (checked: readonly CheckedLicense[], license: ProjectLicense | undefined): void => {
        const { review, clashes } = sortLicenses(checked, license);
        const findings = [
            ...review.map((entry) => ({ entry, reason: 'It can require you to share your own source.' })),
            ...clashes
        ];

        if (findings.length === 0) {
            return;
        }

        // Only the first is named, so the notification stays readable.
        const [{ entry, reason }] = findings;
        const others = findings.length - 1;
        const more = others === 0 ? '' : ` ${others} more ${others === 1 ? 'library needs' : 'libraries need'} a look too.`;

        void vscode.window.showWarningMessage(`Dependency Advisor: ${libraryLabel(entry.ref)} ${entry.ref.version}. ${entry.licenses.join(', ')}. ${reason}${more} See the Output channel for more info.`);
    };

    context.subscriptions.push(vscode.commands.registerCommand('dependency-advisor.checkLicenses', async () => {
        if (!await dependencies.ensureProjectContext()) {
            void vscode.window.showWarningMessage('The project could not be inspected. See the Dependency Advisor Output channel for details.');

            return;
        }

        const projectContext = await chooseProject(projectContextStore);

        if (projectContext === undefined) {
            return;
        }

        // npm licenses are read from local files, so nothing is sent and nothing has to be agreed to.
        if (projectContext.npmLicenses === undefined && !state.get<boolean>(CONSENT_KEY, false)) {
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

        const refs = collectProjectDependencies(projectContext).dependencies;

        if (refs.length === 0) {
            void vscode.window.showInformationMessage('The project has no dependencies to check.');

            return;
        }

        // The key of an inspected project is its build file.
        const buildFile = [...projectContextStore.getAll()].find(([, value]) => value === projectContext)?.[0];

        const { npmLicenses } = projectContext;

        if (npmLicenses !== undefined) {
            const checked = await readNpmLicenseChecks(refs, npmLicenses);
            const license = await projectLicenseOf(buildFile, npmProjectLicense(npmLicenses.project));

            const source = npmLicenses.archiveFolders !== undefined ? 'the packages Yarn installed'
                : npmLicenses.installedFolders !== undefined ? 'the packages in node_modules' : 'your lockfile and the packages in node_modules';

            showReport(projectContext.project.name, formatLicenseReport(checked, license, refs.length, `Licenses come from ${source}. Nothing was sent anywhere.`));
            warnAbout(checked, license);

            if (npmLicenses.installedFolders !== undefined) {
                // With nothing installed, the project was most likely never installed here.
                if (checked.every((entry) => entry.absent)) {
                    const { snippetStyle } = projectContext;
                    const manager = snippetStyle?.buildTool === 'npm' && snippetStyle.manager === 'yarn' ? 'yarn' : 'pnpm';

                    outputChannel.appendLine(`Run ${manager} install, then check again. ${manager === 'yarn' ? 'Yarn' : 'pnpm'} lockfiles hold no licenses.`);
                }
            } else if (checked.some((entry) => entry.licenses.length === 0)) {
                outputChannel.appendLine('Running npm install lets licenses missing from the lockfile be read from node_modules.');
            }

            return;
        }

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

                const license = await projectLicenseOf(buildFile);

                showReport(projectContext.project.name, formatLicenseReport(checked, license, refs.length));
                warnAbout(checked, license);
            }
        );
    }));
}
