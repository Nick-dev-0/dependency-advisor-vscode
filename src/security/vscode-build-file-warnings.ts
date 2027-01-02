import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ProjectContext } from '../models/project-context';
import { findingKey } from './ignored-findings';
import type { IgnoredFinding, IgnoredFindings } from './ignored-findings';
import { readSharedIgnoreList, SHARED_IGNORE_FILE } from './shared-ignore-list';
import { findingKeys, planBuildFileWarnings, warningsOutOfDate } from './build-file-warnings';
import type { BuildFileText, BuildFileWarning } from './build-file-warnings';
import type { ProjectDependencies } from './project-dependencies';
import type { VulnerabilityReport } from './vulnerability-check';
import { libraryLabel, libraryName } from './vulnerability-types';

const IGNORE_COMMAND = 'dependency-advisor.ignoreFindings';

// Shows the findings of the last vulnerability check on the lines of the build files. No file is changed.
export class BuildFileWarnings implements vscode.Disposable {
    private readonly collection = vscode.languages.createDiagnosticCollection('dependencyAdvisor');
    // Kept for each project, because projects of one build can share a version catalog.
    private readonly byProject = new Map<string, BuildFileWarning[]>();
    private readonly subscriptions: vscode.Disposable[];
    // What the warnings of each project were last made from.
    private readonly shown = new Map<string, { context: ProjectContext; findings: Set<string> }>();

    public constructor(private readonly ignored: IgnoredFindings) {
        this.subscriptions = [
            vscode.languages.registerCodeActionsProvider({ scheme: 'file' }, { provideCodeActions: (document, range) => this.quickFixes(document.uri.fsPath, range) }, { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),
            vscode.commands.registerCommand(IGNORE_COMMAND, (findings: IgnoredFinding[]) => this.ignore(findings)),
            vscode.commands.registerCommand('dependency-advisor.showIgnoredFindings', () => this.showIgnored()),
            // After an edit the lines may have moved and the finding may be fixed, so the old warnings go.
            vscode.workspace.onDidChangeTextDocument((event) => {
                if (event.contentChanges.length > 0) {
                    this.forget(event.document.uri.fsPath);
                }
            }),
            vscode.workspace.onDidDeleteFiles((event) => event.files.forEach((file) => this.forget(file.fsPath)))
        ];
    }

    // Replaces the warnings of one project. Returns how many lines were marked and how many findings had none.
    public async show(
        buildFile: string,
        projectContext: ProjectContext,
        project: ProjectDependencies,
        report: VulnerabilityReport,
        advice?: ReadonlyMap<string, string[]>
    ): Promise<{ marked: number; notPlaced: number }> {
        this.shown.set(buildFile, { context: projectContext, findings: findingKeys(report) });

        const files = await readBuildFiles(buildFile, projectContext);
        const plan = planBuildFileWarnings(files, project, report, advice, projectContext.catalogLibraries);
        const touched = new Set([...(this.byProject.get(buildFile) ?? []), ...plan.warnings].map((warning) => warning.file));

        this.byProject.set(buildFile, plan.warnings);
        touched.forEach((file) => this.publish(file));

        return { marked: new Set(plan.warnings.map((warning) => `${warning.file}:${warning.line}`)).size, notPlaced: plan.notPlaced };
    }

    // Whether the warnings are missing or no longer match what was found for this reading of the project.
    public isOutOfDate(buildFile: string, projectContext: ProjectContext, report: VulnerabilityReport): boolean {
        const shown = this.shown.get(buildFile);

        return shown === undefined || shown.context !== projectContext || warningsOutOfDate(shown.findings, report);
    }

    // The quick fix only remembers a choice. It does not change the build file.
    private quickFixes(file: string, range: vscode.Range): vscode.CodeAction[] {
        const here = [...this.byProject.values()].flat().filter((warning) => warning.file === file && warning.line >= range.start.line && warning.line <= range.end.line);
        const libraries = new Map(here.map((warning) => [`${warning.findings[0].groupId}:${warning.findings[0].artifactId}`, warning.findings]));

        return [...libraries].map(([library, findings]) => {
            const title = `Ignore the ${findings.length === 1 ? 'vulnerability' : `${findings.length} vulnerabilities`} of ${libraryName(library)}`;
            const action = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);

            action.command = { title, command: IGNORE_COMMAND, arguments: [findings] };

            return action;
        });
    }

    private async ignore(findings: IgnoredFinding[]): Promise<void> {
        await this.ignored.add(findings);

        const keys = new Set(findings.map(findingKey));
        const touched = new Set<string>();

        // These warnings are taken away here, so the others keep their upgrade advice.
        this.shown.forEach((shown) => keys.forEach((key) => shown.findings.delete(key)));

        for (const [project, warnings] of this.byProject) {
            this.byProject.set(project, warnings.filter((warning) => {
                const gone = warning.findings.every((finding) => keys.has(findingKey(finding)));

                if (gone) {
                    touched.add(warning.file);
                }

                return !gone;
            }));
        }

        touched.forEach((file) => this.publish(file));
        void vscode.window.showInformationMessage('Dependency Advisor: Ignored in this workspace. Run Show Ignored Vulnerabilities to bring it back.');
    }

    private async showIgnored(): Promise<void> {
        const findings = this.ignored.list();
        // Those in the shared file are only mentioned, because the extension never changes it.
        const lists = await Promise.all((vscode.workspace.workspaceFolders ?? []).map((folder) => readSharedIgnoreList(folder.uri.fsPath, vscode.workspace.isTrusted)));
        const shared = lists.reduce((total, list) => total + list.findings.length, 0);
        const fromFile = shared === 0 ? '' : ` ${SHARED_IGNORE_FILE} ignores ${shared} more, edit that file to show ${shared === 1 ? 'it' : 'them'} again.`;

        if (findings.length === 0) {
            void vscode.window.showInformationMessage(shared === 0
                ? 'Dependency Advisor: No vulnerabilities are ignored in this workspace.'
                : `Dependency Advisor: ${SHARED_IGNORE_FILE} ignores ${shared} ${shared === 1 ? 'vulnerability' : 'vulnerabilities'}. Edit that file to show ${shared === 1 ? 'it' : 'them'} again.`);
            return;
        }

        const picked = await vscode.window.showQuickPick(
            findings.map((finding) => ({ label: finding.id, description: libraryLabel(finding), finding })),
            { canPickMany: true, title: 'Ignored vulnerabilities', placeHolder: `Select the ones to show again.${fromFile}` }
        );

        if (picked !== undefined && picked.length > 0) {
            await this.ignored.remove(picked.map((item) => item.finding));
            void vscode.window.showInformationMessage('Dependency Advisor: Run the vulnerability check again to see them.');
        }
    }

    public dispose(): void {
        this.subscriptions.forEach((subscription) => subscription.dispose());
        this.collection.dispose();
    }

    private forget(file: string): void {
        for (const [project, warnings] of this.byProject) {
            this.byProject.set(project, warnings.filter((warning) => warning.file !== file));
        }

        this.collection.delete(vscode.Uri.file(file));
    }

    private publish(file: string): void {
        // Two projects can find the same thing in a shared catalog, which is only shown once.
        const unique = new Map([...this.byProject.values()].flat().filter((warning) => warning.file === file).map((warning) => [`${warning.line}:${warning.message}`, warning]));

        this.collection.set(vscode.Uri.file(file), [...unique.values()].map((warning) => {
            const diagnostic = new vscode.Diagnostic(
                new vscode.Range(warning.line, warning.start, warning.line, warning.end),
                warning.message,
                warning.serious ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Information
            );

            diagnostic.source = 'Dependency Advisor';
            diagnostic.code = { value: warning.advisoryId, target: vscode.Uri.parse(warning.advisoryUrl) };

            return diagnostic;
        }));
    }
}

// The shared ignore list sits at the top of the workspace folder that holds the project.
export function sharedIgnoreFolder(buildFile: string): string {
    return vscode.workspace.getWorkspaceFolder(vscode.Uri.file(buildFile))?.uri.fsPath ?? path.dirname(buildFile);
}

// The build file of the project and, for Gradle, the version catalog of the build it belongs to.
async function readBuildFiles(buildFile: string, projectContext: ProjectContext): Promise<BuildFileText[]> {
    const read = async (file: string, kind: BuildFileText['kind']): Promise<BuildFileText | undefined> => {
        try {
            // An open editor may have changes that are not saved yet, and its lines are the ones to mark.
            return { path: file, kind, text: (await vscode.workspace.openTextDocument(vscode.Uri.file(file))).getText().replace(/\r\n/g, '\n') };
        } catch {
            return undefined;
        }
    };

    const kinds = { maven: 'pom', gradle: 'gradle', npm: 'package' } as const;
    const files = [await read(buildFile, kinds[projectContext.buildTool])];

    if (projectContext.buildTool === 'gradle') {
        const root = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(buildFile))?.uri.fsPath;

        for (let directory = path.dirname(buildFile); ; directory = path.dirname(directory)) {
            const catalog = await read(path.join(directory, 'gradle', 'libs.versions.toml'), 'catalog');

            if (catalog !== undefined) {
                files.push(catalog);
            }

            if (catalog !== undefined || root === undefined || directory === root || directory === path.dirname(directory)) {
                break;
            }
        }
    }

    return files.filter((file): file is BuildFileText => file !== undefined);
}
