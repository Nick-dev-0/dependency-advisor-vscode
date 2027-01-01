import * as vscode from 'vscode';
import { REPOSITORY_URL } from '../ai/ai-consent';
import type { AiDisclosure, StateStore } from '../ai/ai-consent';
import { chooseProject } from '../commands/recommend-dependencies-command';
import { DEPS_DEV_HOST, DepsDevClient } from '../health/deps-dev-client';
import type { ProjectContextStore } from '../project/project-context-store';
import { collectProjectDependencies } from '../security/project-dependencies';
import { createLicenseView, formatLicenseReport, lookUpLicenses, sortLicenses } from './license-check';
import type { CheckedLicense, LicenseView, ProjectLicense } from './license-check';
import type { ProjectContext } from '../models/project-context';
import { npmProjectLicense, readNpmLicenseChecks } from './npm-license';
import { readPomLicenses } from './pom-license';
import { rememberLicenses } from './license-store';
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

export type LicenseRunDependencies = Pick<LicenseCommandDependencies, 'projectContextStore' | 'confirm' | 'outputChannel' | 'state'>;

export type LicenseRun =
    | { kind: 'done'; view: LicenseView; checked: CheckedLicense[]; license?: ProjectLicense }
    | { kind: 'declined' }
    | { kind: 'cancelled' }
    | { kind: 'nothing' };

// Checks one project and writes the report to the Output channel. The command and the panel both use it.
export async function runLicenseCheck(projectContext: ProjectContext, dependencies: LicenseRunDependencies, signal?: AbortSignal): Promise<LicenseRun> {
    const { projectContextStore, outputChannel, state } = dependencies;

    // npm licenses are read from local files, so nothing is sent and nothing has to be agreed to.
    if (projectContext.npmLicenses === undefined && !state.get<boolean>(CONSENT_KEY, false)) {
        const agreed = await dependencies.confirm({
            message: 'Check the licenses of your dependencies with deps.dev?',
            detail: `This sends the group, name and version of the dependencies of the project to ${DEPS_DEV_HOST}, a free service run by Google. When it does not know a license, the library file is read from Maven Central. Nothing else about your project is sent and no AI model is involved. You are only asked once.`,
            repositoryUrl: REPOSITORY_URL
        });

        if (!agreed) {
            return { kind: 'declined' };
        }

        await state.update(CONSENT_KEY, true);
    }

    const refs = collectProjectDependencies(projectContext).dependencies;

    if (refs.length === 0) {
        return { kind: 'nothing' };
    }

    const name = projectContext.project.name;
    // The key of an inspected project is its build file.
    const buildFile = [...projectContextStore.getAll()].find(([, value]) => value === projectContext)?.[0];

    const report = (checked: CheckedLicense[], license: ProjectLicense | undefined, source?: string): LicenseRun => {
        outputChannel.appendLine('');
        outputChannel.appendLine(`License check of ${name}`);
        formatLicenseReport(checked, license, refs.length, source).forEach((line) => outputChannel.appendLine(line));

        return { kind: 'done', view: createLicenseView(name, checked, license, refs.length, source), checked, ...(license === undefined ? {} : { license }) };
    };

    const { npmLicenses } = projectContext;

    if (npmLicenses !== undefined) {
        const checked = await readNpmLicenseChecks(refs, npmLicenses);
        const license = await projectLicenseOf(buildFile, npmProjectLicense(npmLicenses.project));
        const source = npmLicenses.archiveFolders !== undefined ? 'the packages Yarn installed'
            : npmLicenses.installedFolders !== undefined ? 'the packages in node_modules' : 'your lockfile and the packages in node_modules';
        const run = report(checked, license, `Licenses come from ${source}. Nothing was sent anywhere.`);
        let hint: string | undefined;

        if (npmLicenses.installedFolders !== undefined) {
            // With nothing installed, the project was most likely never installed here.
            if (checked.every((entry) => entry.absent)) {
                const { snippetStyle } = projectContext;
                const manager = snippetStyle?.buildTool === 'npm' && snippetStyle.manager === 'yarn' ? 'yarn' : 'pnpm';

                hint = `Run ${manager} install, then check again. ${manager === 'yarn' ? 'Yarn' : 'pnpm'} lockfiles hold no licenses.`;
            }
        } else if (checked.some((entry) => entry.licenses.length === 0)) {
            hint = 'Running npm install lets licenses missing from the lockfile be read from node_modules.';
        }

        if (hint !== undefined && run.kind === 'done') {
            outputChannel.appendLine(hint);
            run.view.notes.unshift(hint);
        }

        return run;
    }

    return vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Dependency Advisor: Checking licenses', cancellable: true },
        async (progress, token): Promise<LicenseRun> => {
            const abort = new AbortController();

            token.onCancellationRequested(() => abort.abort());
            signal?.addEventListener('abort', () => abort.abort(), { once: true });

            const checked = await lookUpLicenses(new DepsDevClient(), refs, abort.signal, (done, total) => progress.report({ message: `${done}/${total}` }),
                (groupId, artifactId, version, lookupSignal) => readPomLicenses(groupId, artifactId, version, fetch, lookupSignal));

            if (abort.signal.aborted) {
                return { kind: 'cancelled' };
            }

            // For the SBOM export, which does not look anything up.
            await rememberLicenses(state, checked);

            return report(checked, await projectLicenseOf(buildFile));
        }
    );
}

export function registerLicenseCheckCommand(context: vscode.ExtensionContext, dependencies: LicenseCommandDependencies): void {
    const { projectContextStore, outputChannel } = dependencies;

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

        const run = await runLicenseCheck(projectContext, dependencies);

        if (run.kind === 'nothing') {
            void vscode.window.showInformationMessage('The project has no dependencies to check.');
        } else if (run.kind === 'done') {
            outputChannel.show(true);
            warnAbout(run.checked, run.license);
        }
    }));
}
