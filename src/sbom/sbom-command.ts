import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { StateStore } from '../ai/ai-consent';
import { chooseProject } from '../commands/recommend-dependencies-command';
import { knownLicenses } from '../license/license-store';
import { readNpmLicenseChecks } from '../license/npm-license';
import type { ProjectContext } from '../models/project-context';
import { buildToolOfPath } from '../project/build-tool-choice';
import type { ProjectContextStore } from '../project/project-context-store';
import { collectProjectDependencies } from '../security/project-dependencies';
import { createSbom } from './cyclonedx';

export interface SbomCommandDependencies {
    projectContextStore: ProjectContextStore;
    ensureProjectContext: () => Promise<boolean>;
    state: StateStore;
}

// npm states licenses in local files. For Maven and Gradle the last license check is used,
// because looking them up here would send the dependencies somewhere.
async function localLicenses(projectContext: ProjectContext, state: StateStore): Promise<Map<string, readonly string[]>> {
    const { npmLicenses } = projectContext;

    if (npmLicenses === undefined) {
        return knownLicenses(state, collectProjectDependencies(projectContext).dependencies);
    }

    const checked = await readNpmLicenseChecks(collectProjectDependencies(projectContext).dependencies, npmLicenses);

    return new Map(checked.map(({ ref, licenses }) => [`${ref.groupId}:${ref.artifactId}@${ref.version}`, licenses]));
}

export function registerSbomExportCommand(context: vscode.ExtensionContext, dependencies: SbomCommandDependencies): void {
    const { projectContextStore } = dependencies;

    context.subscriptions.push(vscode.commands.registerCommand('dependency-advisor.exportSbom', async () => {
        if (!await dependencies.ensureProjectContext()) {
            void vscode.window.showWarningMessage('The project could not be inspected. See the Dependency Advisor Output channel for details.');

            return;
        }

        const projectContext = await chooseProject(projectContextStore);

        if (projectContext === undefined) {
            return;
        }

        const licenses = await localLicenses(projectContext, dependencies.state);
        const sbom = createSbom(projectContext, {
            licenses,
            projectLicenses: projectContext.npmLicenses?.project ?? [],
            toolVersion: String(context.extension.packageJSON.version),
            serialNumber: `urn:uuid:${randomUUID()}`,
            timestamp: new Date().toISOString()
        });

        // The key of an inspected project is its build file.
        const buildFile = [...projectContextStore.getAll()].find(([, value]) => value === projectContext)?.[0];
        const fileName = `${projectContext.project.name.replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^-+|-+$/g, '') || 'project'}.cdx.json`;
        const target = await vscode.window.showSaveDialog({
            title: 'Export SBOM',
            saveLabel: 'Export',
            filters: { 'CycloneDX JSON': ['json'] },
            ...(buildFile === undefined ? {} : { defaultUri: vscode.Uri.file(path.join(path.dirname(buildFile), fileName)) })
        });

        if (target === undefined) {
            return;
        }

        // The extension never edits project files, not even when one is picked here.
        if (buildToolOfPath(path.basename(target.fsPath)) !== undefined) {
            void vscode.window.showErrorMessage('Dependency Advisor does not overwrite build files. Choose another file name.');

            return;
        }

        try {
            await vscode.workspace.fs.writeFile(target, Buffer.from(`${JSON.stringify(sbom.document, null, 2)}\n`, 'utf8'));
        } catch {
            void vscode.window.showErrorMessage('The SBOM could not be written. Check that the folder can be written to.');

            return;
        }

        const count = `${sbom.componentCount} ${sbom.componentCount === 1 ? 'library' : 'libraries'}`;
        const withoutCheck = projectContext.npmLicenses === undefined && licenses.size === 0 && sbom.componentCount > 0;
        const hint = withoutCheck ? ' Check licenses first and export again to include them.' : '';
        const message = `Dependency Advisor: Exported ${count} to ${path.basename(target.fsPath)}.${hint}`;

        void (sbom.complete
            ? vscode.window.showInformationMessage(message)
            : vscode.window.showWarningMessage(`${message} The dependency tree was not available, so only the dependencies written in the project are listed.`));
    }));
}
