import * as vscode from 'vscode';
import * as path from 'node:path';
import type { MavenDependencyTreeNode } from './models/maven';
import { parseMavenPom } from './maven/parser';
import { findManagedDependency } from './maven/dependency-management';
import { createMavenProjectContext } from './maven/maven-project-context';
import { findMavenEnvironment } from './maven/maven-environment';
import { MavenExecutionError, runMavenVersion } from './maven/maven-runner';
import { generateEffectivePom } from './maven/effective-pom';
import { generateMavenDependencyTree } from './maven/dependency-tree';
import { registerMavenCentralSearchCommand } from './commands/maven-central-search-command';
import type { MavenProjectContext } from './models/maven-project-context';
import { MavenProjectContextStore } from './maven/maven-project-context-store';


function countDependencyTreeEntries(node: MavenDependencyTreeNode): number {
    return (node.children ?? []).reduce((total, child) => total + 1 + countDependencyTreeEntries(child), 0);
}

function isPomEditor(editor: vscode.TextEditor | undefined): boolean {
    return editor !== undefined
        && editor.document.uri.scheme === 'file'
        && path.basename(editor.document.uri.fsPath).toLowerCase() === 'pom.xml';
}

async function requestMavenAnalysisApproval(): Promise<boolean> {
    const message = 'Dependency Advisor can inspect Maven dependencies in this workspace. This runs Maven, which may execute project configured plugins and download artifacts. Only continue if you trust this workspace.';

    const approval = await vscode.window.showWarningMessage(message, 'Run Maven Analysis', 'Skip');

    return approval === 'Run Maven Analysis';
}

export function activate(context: vscode.ExtensionContext): void {
    console.log('Dependency Advisor is now active.');

    const projectContextStore = new MavenProjectContextStore();
    registerMavenCentralSearchCommand(context, projectContextStore);

    const outputChannel = vscode.window.createOutputChannel('Dependency Advisor');
    context.subscriptions.push(outputChannel);

    let hasTriggeredAutomaticInspection = false;

    const triggerAutomaticInspection = (editor: vscode.TextEditor | undefined): void => {
        if (hasTriggeredAutomaticInspection || !isPomEditor(editor)) {
            return;
        }

        hasTriggeredAutomaticInspection = true;

        void vscode.commands.executeCommand('dependency-advisor.inspectCurrentProject').then(undefined, (error: unknown) => {
            vscode.window.showErrorMessage(`Dependency Advisor could not start the inspection: ${error instanceof Error ? error.message : String(error)}`);
        });
    };

    const inspectProjectCommand = vscode.commands.registerCommand(
        'dependency-advisor.inspectCurrentProject', async () => {
            hasTriggeredAutomaticInspection = true;

            const inspectedProjectContexts = new Map<string, MavenProjectContext>();
            const workspaceFolders = vscode.workspace.workspaceFolders;

            if (!workspaceFolders || workspaceFolders.length === 0) {
                projectContextStore.replace(inspectedProjectContexts);
                vscode.window.showInformationMessage('No workspace folder is currently open. Open a project folder and try again.');
                return;
            }

            const pomFiles = await vscode.workspace.findFiles('**/pom.xml');

            outputChannel.clear();
            outputChannel.appendLine('Dependency Advisor - Current Workspace');
            outputChannel.appendLine(`Detected ${workspaceFolders.length} workspace folder(s).`);
            outputChannel.appendLine('');

            for (const folder of workspaceFolders) {
                outputChannel.appendLine(`Name: ${folder.name}`);
                outputChannel.appendLine(`Path: ${folder.uri.fsPath}`);
                outputChannel.appendLine('');
            }

            if (pomFiles.length === 0) {
                outputChannel.appendLine('No pom.xml files found.');
            } else {
                outputChannel.appendLine(`Found ${pomFiles.length} pom.xml file(s).`);

                const mavenVersionChecks = new Map<string, Promise<{ stdout: string; stderr: string }>>();
                let mavenAnalysisApproval: Promise<boolean> | undefined;

                for (const pomFile of pomFiles) {
                    outputChannel.appendLine(`POM: ${pomFile.fsPath}`);

                    const workspaceFolder = vscode.workspace.getWorkspaceFolder(pomFile);

                    if (!workspaceFolder) {
                        outputChannel.appendLine('Could not determine the workspace folder for this POM.');
                        continue;
                    }

                    const pomContent = await vscode.workspace.fs.readFile(pomFile);
                    const pomText = new TextDecoder('utf-8').decode(pomContent);
                    const mavenProject = parseMavenPom(pomText);

                    const projectDirectory = path.dirname(pomFile.fsPath);
                    const mavenEnvironment = await findMavenEnvironment(projectDirectory, workspaceFolder.uri.fsPath);

                    let effectiveMavenProject: ReturnType<typeof parseMavenPom> | undefined;
                    let dependencyTree: MavenDependencyTreeNode | undefined;

                    if (mavenEnvironment) {
                        outputChannel.appendLine('Maven environment:');
                        outputChannel.appendLine(`Source: ${mavenEnvironment.source}`);
                        outputChannel.appendLine(`Executable: ${mavenEnvironment.executable}`);

                        if (!mavenAnalysisApproval) {
                            mavenAnalysisApproval = requestMavenAnalysisApproval();
                        }

                        const shouldRunMaven = await mavenAnalysisApproval;

                        if (shouldRunMaven) {
                            outputChannel.appendLine('Maven analysis: authorized by user.');

                            let versionCheck = mavenVersionChecks.get(mavenEnvironment.executable);

                            if (!versionCheck) {
                                versionCheck = runMavenVersion(mavenEnvironment, { cwd: projectDirectory });
                                mavenVersionChecks.set(mavenEnvironment.executable, versionCheck);
                            }

                            try {
                                const result = await versionCheck;

                                outputChannel.appendLine('Maven execution: successful');

                                if (result.stdout.trim()) {
                                    outputChannel.appendLine(result.stdout.trimEnd());
                                }

                                if (result.stderr.trim()) {
                                    outputChannel.appendLine('Maven diagnostics:');
                                    outputChannel.appendLine(result.stderr.trimEnd());
                                }
                            } catch (error: unknown) {
                                outputChannel.appendLine('Maven version check: failed.');

                                if (error instanceof MavenExecutionError) {
                                    outputChannel.appendLine(`Error: ${error.message}`);
                                    outputChannel.appendLine(`Exit code: ${error.exitCode ?? '(not available)'}`);

                                    if (error.timedOut) {
                                        outputChannel.appendLine('Reason: Maven execution timed out.');
                                    }

                                    if (error.stdout.trim()) {
                                        outputChannel.appendLine('Output before failure:');
                                        outputChannel.appendLine(error.stdout.trimEnd());
                                    }

                                    if (error.stderr.trim()) {
                                        outputChannel.appendLine('Diagnostic output:');
                                        outputChannel.appendLine(error.stderr.trimEnd());
                                    }
                                } else {
                                    outputChannel.appendLine(`Unexpected error: ${error instanceof Error ? error.message : String(error)}`);
                                }
                            }

                            try {
                                const effectivePomResult = await generateEffectivePom(mavenEnvironment, projectDirectory);
                                effectiveMavenProject = parseMavenPom(effectivePomResult.pomText);

                                outputChannel.appendLine('Effective POM: generated successfully.');
                                outputChannel.appendLine(`Effective declared dependencies: ${effectiveMavenProject.dependencies.length}`);
                                outputChannel.appendLine(`Effective managed dependencies: ${effectiveMavenProject.managedDependencies.length}`);

                                if (effectivePomResult.stdout.trim()) {
                                    outputChannel.appendLine(effectivePomResult.stdout.trimEnd());
                                }

                                if (effectivePomResult.stderr.trim()) {
                                    outputChannel.appendLine('Effective POM diagnostics:');
                                    outputChannel.appendLine(effectivePomResult.stderr.trimEnd());
                                }
                            } catch (error: unknown) {
                                outputChannel.appendLine('Effective POM generation: failed.');
                                outputChannel.appendLine(`Error: ${error instanceof Error ? error.message : String(error)}`);

                                if (error instanceof MavenExecutionError) {
                                    outputChannel.appendLine(`Exit code: ${error.exitCode ?? '(not available)'}`);

                                    if (error.timedOut) {
                                        outputChannel.appendLine('Reason: Effective POM generation timed out.');
                                    }

                                    if (error.stdout.trim()) {
                                        outputChannel.appendLine(error.stdout.trimEnd());
                                    }

                                    if (error.stderr.trim()) {
                                        outputChannel.appendLine(error.stderr.trimEnd());
                                    }
                                }
                            }

                            try {
                                const dependencyTreeResult = await generateMavenDependencyTree(mavenEnvironment, projectDirectory);

                                dependencyTree = dependencyTreeResult.tree;
                                const directDependencies = dependencyTree.children ?? [];
                                const totalDependencyEntries = countDependencyTreeEntries(dependencyTree);
                                const transitiveDependencyEntries = totalDependencyEntries - directDependencies.length;

                                outputChannel.appendLine('Dependency tree: generated successfully.');
                                outputChannel.appendLine(`Resolved project: ${dependencyTree.groupId}:${dependencyTree.artifactId}:${dependencyTree.version ?? '(no version)'}`);
                                outputChannel.appendLine(`Direct dependency entries: ${directDependencies.length}`);
                                outputChannel.appendLine(`Transitive dependency entries: ${transitiveDependencyEntries}`);
                                outputChannel.appendLine(`Total dependency entries: ${totalDependencyEntries}`);

                                outputChannel.appendLine('Resolved direct dependencies:');

                                for (const dependency of directDependencies) {
                                    outputChannel.appendLine(`${dependency.groupId}:${dependency.artifactId}:${dependency.version ?? '(no version)'} [${dependency.scope || 'scope not reported'}]`);
                                }

                                if (dependencyTreeResult.stdout.trim()) {
                                    outputChannel.appendLine('Maven dependency tree output:');
                                    outputChannel.appendLine(dependencyTreeResult.stdout.trimEnd());
                                }

                                if (dependencyTreeResult.stderr.trim()) {
                                    outputChannel.appendLine('Maven dependency tree diagnostics:');
                                    outputChannel.appendLine(dependencyTreeResult.stderr.trimEnd());
                                }
                            } catch (error: unknown) {
                                outputChannel.appendLine('Dependency tree generation: failed.');
                                outputChannel.appendLine(`Error: ${error instanceof Error ? error.message : String(error)}`);

                                if (error instanceof MavenExecutionError) {
                                    outputChannel.appendLine(`Exit code: ${error.exitCode ?? '(not available)'}`);

                                    if (error.timedOut) {
                                        outputChannel.appendLine('Reason: Dependency tree generation timed out.');
                                    }

                                    if (error.stdout.trim()) {
                                        outputChannel.appendLine('Output before failure:');
                                        outputChannel.appendLine(error.stdout.trimEnd());
                                    }

                                    if (error.stderr.trim()) {
                                        outputChannel.appendLine('Diagnostic output:');
                                        outputChannel.appendLine(error.stderr.trimEnd());
                                    }
                                }
                            }
                        } else {
                            outputChannel.appendLine('Maven analysis: skipped or dismissed; using original POM information.');
                        }
                    } else {
                        outputChannel.appendLine('Maven environment: not found.');
                        outputChannel.appendLine('Effective POM: unavailable because Maven was not found.');
                        outputChannel.appendLine('Dependency tree: unavailable because Maven was not found.');
                    }

                    const projectContext = createMavenProjectContext(mavenProject, effectiveMavenProject, dependencyTree);
                    inspectedProjectContexts.set(pomFile.fsPath, projectContext);

                    outputChannel.appendLine('');
                    outputChannel.appendLine(`Project artifactId: ${mavenProject.artifactId}`);
                    outputChannel.appendLine(`Project groupId: ${mavenProject.groupId ?? '(not declared in this POM)'}`);
                    outputChannel.appendLine(`Project version: ${mavenProject.version ?? '(not declared in this POM)'}`);
                    outputChannel.appendLine(`Dependency analysis source: ${projectContext.dependencyAnalysisSource === 'effective-pom' ? 'Effective POM' : 'Original POM (fallback)'}`);

                    if (effectiveMavenProject) {
                        outputChannel.appendLine(`Effective managed dependencies: ${effectiveMavenProject.managedDependencies.length}`);
                    }

                    if (mavenProject.parent) {
                        outputChannel.appendLine(`Parent: ${mavenProject.parent.groupId}:${mavenProject.parent.artifactId}:${mavenProject.parent.version}`);
                    }

                    for (let index = 0; index < projectContext.analyzedDependencies.length; index++) {
                        const analysis = projectContext.analyzedDependencies[index];
                        const dependency = mavenProject.dependencies[index];
                        const versionSelection = analysis.versionSelection;

                        const effectiveDependency = effectiveMavenProject
                            ? findManagedDependency(dependency, effectiveMavenProject.dependencies)
                            : undefined;

                        outputChannel.appendLine(`${dependency.groupId}:${dependency.artifactId}`);
                        outputChannel.appendLine(`Declared version: ${dependency.version ?? '(not declared)'}`);
                        outputChannel.appendLine(`Selected version: ${versionSelection.version ?? '(not resolved)'}`);
                        outputChannel.appendLine(`Version source: ${versionSelection.source}`);
                        outputChannel.appendLine(`Resolved version: ${analysis.resolvedDependency?.version ?? '(not available)'}`);
                        outputChannel.appendLine(`Scope: ${effectiveDependency?.scope ?? dependency.scope ?? 'compile (Maven default)'}`);

                        if (analysis.transitiveDependencies === undefined) {
                            outputChannel.appendLine('Transitive dependency analysis: unavailable');
                        } else {
                            outputChannel.appendLine(`Transitive dependency occurrences: ${analysis.transitiveDependencies.length}`);

                            for (const transitiveAnalysis of analysis.transitiveDependencies) {
                                const dependencyPath = transitiveAnalysis.dependencyPath;

                                if (dependencyPath.length === 0) {
                                    continue;
                                }

                                const transitiveDependency = dependencyPath[dependencyPath.length - 1];
                                const formattedPath = dependencyPath.map((pathDependency) => `${pathDependency.groupId}:${pathDependency.artifactId}:${pathDependency.version ?? '(no version)'}`).join(' -> ');

                                outputChannel.appendLine(`  ${transitiveDependency.groupId}:${transitiveDependency.artifactId}:${transitiveDependency.version ?? '(no version)'}`);
                                outputChannel.appendLine(`    Dependency path: ${formattedPath}`);
                            }
                        }                        
                    }

                    outputChannel.appendLine('');
                }
            }

            projectContextStore.replace(inspectedProjectContexts);

            const showInspectionOutput = vscode.workspace.getConfiguration('dependencyAdvisor').get<boolean>('showInspectionOutput', false);

            if (showInspectionOutput) {
                outputChannel.show(true);
            }

            vscode.window.showInformationMessage(`Dependency Advisor found ${workspaceFolders.length} workspace folder(s).`);
        }
    );

    context.subscriptions.push(inspectProjectCommand);

    context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(triggerAutomaticInspection));

    triggerAutomaticInspection(vscode.window.activeTextEditor);
}

export function deactivate(): void {}