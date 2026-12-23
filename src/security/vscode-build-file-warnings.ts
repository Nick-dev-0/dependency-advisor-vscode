import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ProjectContext } from '../models/project-context';
import { planBuildFileWarnings } from './build-file-warnings';
import type { BuildFileText, BuildFileWarning } from './build-file-warnings';
import type { ProjectDependencies } from './project-dependencies';
import type { VulnerabilityReport } from './vulnerability-check';

// Shows the findings of the last vulnerability check on the lines of the build files. No file is changed.
export class BuildFileWarnings implements vscode.Disposable {
    private readonly collection = vscode.languages.createDiagnosticCollection('dependencyAdvisor');
    // Kept for each project, because projects of one build can share a version catalog.
    private readonly byProject = new Map<string, BuildFileWarning[]>();
    private readonly subscriptions: vscode.Disposable[];

    public constructor() {
        this.subscriptions = [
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
        const files = await readBuildFiles(buildFile, projectContext);
        const plan = planBuildFileWarnings(files, project, report, advice, projectContext.catalogLibraries);
        const touched = new Set([...(this.byProject.get(buildFile) ?? []), ...plan.warnings].map((warning) => warning.file));

        this.byProject.set(buildFile, plan.warnings);
        touched.forEach((file) => this.publish(file));

        return { marked: new Set(plan.warnings.map((warning) => `${warning.file}:${warning.line}`)).size, notPlaced: plan.notPlaced };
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

    const files = [await read(buildFile, projectContext.buildTool === 'maven' ? 'pom' : 'gradle')];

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
