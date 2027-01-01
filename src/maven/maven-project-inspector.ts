
import * as vscode from 'vscode';
import * as path from 'node:path';
import type { MavenDependencyTreeNode, MavenResolvedArtifact } from '../models/maven';
import type { MavenJavaCompatibilityAnalysis, MavenProjectContext } from '../models/maven-project-context';
import { parseMavenPom } from './parser';
import { findManagedDependency } from './dependency-management';
import { createProjectContextFromMaven } from './maven-project-adapter';
import type { ProjectContext } from '../models/project-context';
import { createMavenProjectContext, getMavenJavaBytecodeTargetVersion } from './maven-project-context';
import { findMavenEnvironment } from './maven-environment';
import { MavenExecutionError, runMavenVersion } from './maven-runner';
import { generateEffectivePom } from './effective-pom';
import { generateMavenDependencyTree } from './dependency-tree';
import { findMavenReactorModule, listMavenReactorArtifacts } from './maven-reactor';
import { generateMavenDependencyClasspath, hasOwnModuleDependency } from './dependency-classpath';
import { ProjectContextStore } from '../project/project-context-store';
import { inspectMavenDependencyJars } from './maven-dependency-jar-inspector';
import { JarIndexCache } from './jar-index-cache';
import { describeLeftOut, withoutExcluded } from '../project/vscode-excluded-folders';

export interface MavenProjectInspectionOptions {
    showCompletionMessage?: boolean;
    cacheDirectory?: string;
    // False keeps what is already in the Output channel.
    clearOutput?: boolean;
}

type MavenAnalysisApprovalChoice = 'run' | 'skip' | 'cancel';

interface MavenAnalysisApprovalQuickPickItem extends vscode.QuickPickItem {
    choice: 'run' | 'skip';
}

function countDependencyTreeEntries(node: MavenDependencyTreeNode): number {
    return (node.children ?? []).reduce((total, child) => total + 1 + countDependencyTreeEntries(child), 0);
}

async function requestMavenAnalysisApproval(): Promise<MavenAnalysisApprovalChoice> {
    const selectedItem = await vscode.window.showQuickPick<MavenAnalysisApprovalQuickPickItem>(
        [
            {
                label: '$(shield-check) Run Maven Analysis',
                description: 'Generate Effective POM and resolved dependency tree',
                detail: 'Maven may execute project plugins and download artifacts. Only proceed in workspaces you trust.',
                choice: 'run'
            },
            {
                label: '$(search) Search Without Maven Analysis',
                description: 'Use available POM declarations',
                detail: 'Inherited versions and transitive dependency information may be unavailable.',
                choice: 'skip'
            }
        ],
        {
            title: 'Prepare Maven Project Context',
            placeHolder: 'Choose how to prepare this workspace...',
            matchOnDescription: true,
            matchOnDetail: true
        }
    );

    return selectedItem?.choice ?? 'cancel';
}

function parseJavaTargetVersion(value: string | undefined): number | undefined {
    if (value === undefined) {
        return undefined;
    }

    const trimmedValue = value.trim();
    const legacyVersionMatch = /^1\.(\d+)$/.exec(trimmedValue);
    const normalizedValue = legacyVersionMatch?.[1] ?? trimmedValue;

    if (!/^\d+$/.test(normalizedValue)) {
        return undefined;
    }

    const javaVersion = Number(normalizedValue);

    return Number.isSafeInteger(javaVersion) && javaVersion > 0 ? javaVersion : undefined;
}

function getJavaBytecodeTargetVersion(analysis: MavenJavaCompatibilityAnalysis): number | undefined {
    if (analysis.status === 'release-configured') {
        return parseJavaTargetVersion(analysis.configuredRelease);
    }

    if (analysis.status === 'source-and-target-configured' || analysis.status === 'partial-configuration') {
        return parseJavaTargetVersion(analysis.configuredTarget);
    }

    return undefined;
}

function formatMavenArtifactCoordinates(artifact: MavenResolvedArtifact): string {
    const classifier = artifact.classifier === undefined ? '' : `:${artifact.classifier}`;

    return `${artifact.groupId}:${artifact.artifactId}:${artifact.type}${classifier}:${artifact.version}`;
}

function formatJavaCompilerSettings(settings: { release?: string; source?: string; target?: string }): string {
    const configuredSettings = [
        settings.release === undefined ? undefined : `release=${settings.release}`,
        settings.source === undefined ? undefined : `source=${settings.source}`,
        settings.target === undefined ? undefined : `target=${settings.target}`
    ];

    return configuredSettings.filter((setting): setting is string => setting !== undefined).join(', ');
}

function logJavaCompatibilityAnalysis(outputChannel: vscode.OutputChannel, analysis: MavenJavaCompatibilityAnalysis): void {
    const sourceLabels: Record<MavenJavaCompatibilityAnalysis['source'], string> = {
        'effective-pom': 'Effective POM',
        'original-pom': 'Original POM',
        unavailable: 'Unavailable'
    };

    const statusLabels: Record<MavenJavaCompatibilityAnalysis['status'], string> = {
        'release-configured': 'Java release configured',
        'source-and-target-configured': 'Java source and target configured',
        'partial-configuration': 'Partial compiler configuration',
        'plugin-management-only': 'Plugin management settings only',
        'conflicting-configuration': 'Conflicting compiler configuration',
        'unresolved-configuration': 'Unresolved Maven property reference',
        unavailable: 'No Java compiler settings detected'
    };

    outputChannel.appendLine('Java compatibility analysis:');
    outputChannel.appendLine(`Configuration source: ${sourceLabels[analysis.source]}`);
    outputChannel.appendLine(`Status: ${statusLabels[analysis.status]}`);

    if (analysis.configuredRelease !== undefined) {
        outputChannel.appendLine(`Java release setting: ${analysis.configuredRelease}`);
    }

    if (analysis.configuredSource !== undefined) {
        outputChannel.appendLine(`Java source setting: ${analysis.configuredSource}`);
    }

    if (analysis.configuredTarget !== undefined) {
        outputChannel.appendLine(`Java target setting: ${analysis.configuredTarget}`);
    }

    if (analysis.settings?.properties) {
        outputChannel.appendLine(`Maven properties: ${formatJavaCompilerSettings(analysis.settings.properties)}`);
    }

    if (analysis.settings?.compilerPlugin) {
        outputChannel.appendLine(`Compiler Plugin: ${formatJavaCompilerSettings(analysis.settings.compilerPlugin)}`);
    }

    if (analysis.settings?.compilerPluginManagement) {
        outputChannel.appendLine(`Compiler Plugin Management: ${formatJavaCompilerSettings(analysis.settings.compilerPluginManagement)}`);
    }

    if (analysis.status === 'plugin-management-only') {
        outputChannel.appendLine('Note: Plugin management settings do not by themselves confirm that this configuration is active.');
    }

    if (analysis.status === 'conflicting-configuration') {
        outputChannel.appendLine('Note: Review the configuration locations above for conflicting compiler settings.');
    }

    if (analysis.status === 'unresolved-configuration') {
        outputChannel.appendLine('Note: One or more settings still contain unresolved Maven property references.');
    }
}

export async function inspectMavenWorkspace(outputChannel: vscode.OutputChannel, projectContextStore: ProjectContextStore, options: MavenProjectInspectionOptions = {}): Promise<boolean> {
    const inspectedProjectContexts = new Map<string, ProjectContext>();

    projectContextStore.replaceBuildTool('maven', inspectedProjectContexts);

    const workspaceFolders = vscode.workspace.workspaceFolders;

    if (!workspaceFolders || workspaceFolders.length === 0) {
        if (options.showCompletionMessage !== false) {
            vscode.window.showInformationMessage('No workspace folder is currently open. Open a project folder and try again.');
        }

        return true;
    }

    const foundPomFiles = await vscode.workspace.findFiles('**/pom.xml');
    const pomFiles = withoutExcluded(foundPomFiles);

    if (options.clearOutput === false) {
        outputChannel.appendLine('');
    } else {
        outputChannel.clear();
    }

    outputChannel.appendLine('Dependency Advisor - Current Workspace');
    outputChannel.appendLine(`Detected ${workspaceFolders.length} workspace folder(s).`);
    outputChannel.appendLine('');

    for (const folder of workspaceFolders) {
        outputChannel.appendLine(`Name: ${folder.name}`);
        outputChannel.appendLine(`Path: ${folder.uri.fsPath}`);
        outputChannel.appendLine('');
    }

    if (pomFiles.length < foundPomFiles.length) {
        outputChannel.appendLine(describeLeftOut(foundPomFiles.length - pomFiles.length, 'pom.xml file'));
    }

    if (pomFiles.length === 0) {
        outputChannel.appendLine(foundPomFiles.length === 0 ? 'No pom.xml files found.' : 'There are no other pom.xml files.');
    } else {
        outputChannel.appendLine(`Found ${pomFiles.length} pom.xml file(s).`);

        const mavenVersionChecks = new Map<string, Promise<{ stdout: string; stderr: string }>>();
        let mavenAnalysisApproval: Promise<MavenAnalysisApprovalChoice> | undefined;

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
            const settings = vscode.workspace.getConfiguration('dependencyAdvisor');
            const configuredMaven = settings.get<string>('maven.path', '').trim();
            const mavenEnvironment = await findMavenEnvironment(projectDirectory, workspaceFolder.uri.fsPath, process.env.PATH,
                { path: configuredMaven, extraArguments: settings.get<string[]>('maven.arguments', []) });

            let effectiveMavenProject: ReturnType<typeof parseMavenPom> | undefined;
            let dependencyTree: MavenDependencyTreeNode | undefined;
            let repositories: string | undefined;
            const reactorModule = await findMavenReactorModule(projectDirectory, workspaceFolder.uri.fsPath);
            const ownModules = reactorModule === undefined ? [] : await listMavenReactorArtifacts(reactorModule.rootDirectory);
            let projectContext: MavenProjectContext | undefined;

            if (mavenEnvironment) {
                outputChannel.appendLine('Maven environment:');
                outputChannel.appendLine(`Source: ${mavenEnvironment.source}`);
                outputChannel.appendLine(`Executable: ${mavenEnvironment.executable}`);

                if (mavenEnvironment.extraArguments !== undefined) {
                    outputChannel.appendLine(`Extra arguments from your settings: ${mavenEnvironment.extraArguments.length}`);
                }

                if (!mavenAnalysisApproval) {
                    mavenAnalysisApproval = requestMavenAnalysisApproval();
                }

                const approvalChoice = await mavenAnalysisApproval;

                if (approvalChoice === 'cancel') {
                    return false;
                }

                if (approvalChoice === 'run') {
                    await vscode.window.withProgress(
                        {
                            location: vscode.ProgressLocation.Notification,
                            title: `Dependency Advisor: Analyzing ${mavenProject.artifactId}`,
                            cancellable: false
                        },
                        async (progress) => {
                            progress.report({
                                message: 'Checking Maven installation...'
                            });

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

                            progress.report({
                                message: 'Generating effective POM...'
                            });

                            try {
                                const effectivePomResult = await generateEffectivePom(mavenEnvironment, projectDirectory);
                                effectiveMavenProject = parseMavenPom(effectivePomResult.pomText);
                                repositories = /<repositories>[\s\S]*?<\/repositories>/.exec(effectivePomResult.pomText)?.[0];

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

                            progress.report({
                                message: 'Resolving Maven dependency tree...'
                            });

                            try {
                                const dependencyTreeResult = await generateMavenDependencyTree(mavenEnvironment, projectDirectory,
                                    reactorModule === undefined ? {} : { reactor: { ...reactorModule, artifactId: mavenProject.artifactId } });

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

                            progress.report({
                                message: 'Resolving Maven dependency artifacts...'
                            });

                            try {
                                const usesOwnModules = dependencyTree !== undefined && hasOwnModuleDependency(dependencyTree, ownModules);
                                const dependencyClasspathResult = await generateMavenDependencyClasspath(mavenEnvironment, projectDirectory,
                                    dependencyTree !== undefined && usesOwnModules
                                        ? { externalOnly: { tree: dependencyTree, ownModules, ...(repositories === undefined ? {} : { repositories }) } }
                                        : {});

                                if (usesOwnModules) {
                                    outputChannel.appendLine('Your own modules are not built here, so the Java check covers outside libraries only.');
                                }

                                projectContext = createMavenProjectContext(mavenProject, effectiveMavenProject, dependencyTree);

                                const targetJavaVersion = getMavenJavaBytecodeTargetVersion(projectContext.javaCompatibilityAnalysis);

                                outputChannel.appendLine('Dependency classpath: generated successfully.');
                                outputChannel.appendLine(`Resolved classpath entries: ${dependencyClasspathResult.artifactPaths.length}`);

                                if (dependencyClasspathResult.artifactPaths.length > 0) {
                                    outputChannel.appendLine('Example dependency artifact paths:');

                                    for (const artifactPath of dependencyClasspathResult.artifactPaths.slice(0, 5)) {
                                        outputChannel.appendLine(artifactPath);
                                    }

                                    if (dependencyClasspathResult.artifactPaths.length > 5) {
                                        outputChannel.appendLine(`...and ${dependencyClasspathResult.artifactPaths.length - 5} additional path(s).`);
                                    }
                                } else {
                                    outputChannel.appendLine('No dependency artifact paths were returned.');
                                }

                                const jarCount = new Set(
                                    dependencyClasspathResult.artifactPaths.filter(
                                        (artifactPath) => path.extname(artifactPath).toLowerCase() === '.jar'
                                    )
                                ).size;

                                progress.report({
                                    message: jarCount > 0
                                        ? `Inspecting dependency JARs (0/${jarCount})...`
                                        : 'No dependency JARs found. Finalizing Maven analysis...'
                                });

                                try {
                                    const jarInspectionTimings: Array<{
                                        jarPath: string;
                                        durationMs: number;
                                        failed: boolean;
                                    }> = [];

                                    const jarIndexCache = options.cacheDirectory === undefined
                                        ? undefined
                                        : new JarIndexCache(options.cacheDirectory);

                                    const jarInspectionSummary = await inspectMavenDependencyJars(
                                        dependencyClasspathResult.artifactPaths,
                                        {
                                            maxConcurrency: 4,
                                            ...(targetJavaVersion === undefined ? {} : { targetJavaVersion }),
                                            ...(jarIndexCache === undefined ? {} : { indexCache: jarIndexCache }),
                                            resolvedArtifacts: dependencyClasspathResult.artifacts,
                                            onProgress: ({ completedJars, totalJars, failedJars }) => {
                                                const failureMessage = failedJars > 0 ? `, ${failedJars} failed` : '';

                                                progress.report({
                                                    message: `Inspecting dependency JARs (${completedJars}/${totalJars})${failureMessage}...`
                                                });
                                            },
                                            onJarTiming: (timing) => {
                                                jarInspectionTimings.push(timing);
                                            }
                                        }
                                    );

                                    const slowestJarInspections = [...jarInspectionTimings]
                                        .sort((first, second) => second.durationMs - first.durationMs)
                                        .slice(0, 10);

                                    outputChannel.appendLine('Last 10 JARs to finish:');

                                    for (const timing of jarInspectionTimings.slice(-10)) {
                                        outputChannel.appendLine(
                                            `${timing.durationMs.toFixed(2)} ms: ${timing.jarPath}`
                                        );
                                    }

                                    outputChannel.appendLine('Slowest individual JAR inspections:');

                                    for (const timing of slowestJarInspections) {
                                        outputChannel.appendLine(
                                            `${timing.durationMs.toFixed(2)} ms${timing.failed ? ' (failed)' : ''}: ${timing.jarPath}`
                                        );
                                    }

                                    progress.report({
                                        message: 'JAR inspection complete. Preparing compatibility report...'
                                    });

                                    outputChannel.appendLine('Dependency JAR inspection: completed.');
                                    outputChannel.appendLine(`Inspection duration: ${jarInspectionSummary.durationMs.toFixed(2)} ms`);

                                    if (jarIndexCache !== undefined) {
                                        const unsavedIndexes = jarIndexCache.writeFailures > 0 ? `, ${jarIndexCache.writeFailures} could not be saved` : '';

                                        outputChannel.appendLine(`JAR inspection cache: ${jarIndexCache.hits} reused, ${jarIndexCache.misses} inspected${unsavedIndexes}.`);

                                        await jarIndexCache.prune();
                                    }
                                    outputChannel.appendLine(`JAR artifacts found: ${jarInspectionSummary.totalJars}`);

                                    const mappedJars = jarInspectionSummary.inspections.filter((inspection) => inspection.artifact !== undefined);

                                    outputChannel.appendLine(`JARs matched to Maven coordinates: ${mappedJars.length}`);
                                    outputChannel.appendLine(`JARs without coordinate mapping: ${jarInspectionSummary.totalJars - mappedJars.length}`);

                                    outputChannel.appendLine(`Successfully inspected JARs: ${jarInspectionSummary.inspectedJars}`);
                                    outputChannel.appendLine(`Failed JAR inspections: ${jarInspectionSummary.failedJars}`);
                                    outputChannel.appendLine(`Valid class files inspected: ${jarInspectionSummary.totalClassFiles}`);
                                    outputChannel.appendLine(`Base class files: ${jarInspectionSummary.totalBaseClassFiles}`);
                                    outputChannel.appendLine(`Multi-release JARs: ${jarInspectionSummary.multiReleaseJars}`);
                                    outputChannel.appendLine(`Invalid class entries: ${jarInspectionSummary.totalInvalidClassEntries}`);

                                    if (jarInspectionSummary.compatibility) {
                                        const compatibility = jarInspectionSummary.compatibility;

                                        outputChannel.appendLine('Java bytecode compatibility:');
                                        outputChannel.appendLine(`Comparison target: Java ${compatibility.targetJavaVersion}`);
                                        outputChannel.appendLine(`Selected class files evaluated: ${compatibility.totalSelectedClassFiles}`);
                                        outputChannel.appendLine(`JARs with bytecode above target: ${compatibility.jarsWithBytecodeAboveTarget}`);
                                        outputChannel.appendLine(`Class files above target: ${compatibility.classFilesExceedingTarget}`);
                                        outputChannel.appendLine(`JARs containing preview class files: ${compatibility.jarsWithPreviewClasses}`);
                                        outputChannel.appendLine(`Preview class files: ${compatibility.previewClassFiles}`);
                                        outputChannel.appendLine(`JARs with preview class version mismatch: ${compatibility.jarsWithPreviewClassVersionMismatch}`);

                                        const potentiallyIncompatibleJars = jarInspectionSummary.inspections.filter(
                                            (inspection) => (inspection.inspection?.targetCompatibility?.classFilesExceedingTarget ?? 0) > 0
                                        );

                                        if (potentiallyIncompatibleJars.length > 0) {
                                            outputChannel.appendLine('Potential bytecode incompatibility candidates:');

                                            for (const inspection of potentiallyIncompatibleJars.slice(0, 5)) {
                                                const exceedingClassFiles = inspection.inspection?.targetCompatibility?.classFilesExceedingTarget ?? 0;
                                                const artifactLabel = inspection.artifact ? formatMavenArtifactCoordinates(inspection.artifact) : inspection.jarPath;

                                                outputChannel.appendLine(`${artifactLabel}: ${exceedingClassFiles} class file(s) above target.`);
                                            }

                                            if (potentiallyIncompatibleJars.length > 5) {
                                                outputChannel.appendLine(`...and ${potentiallyIncompatibleJars.length - 5} additional candidate(s).`);
                                            }
                                        }

                                        if (compatibility.previewClassFiles > 0) {
                                            outputChannel.appendLine('Note: Preview class files may require --enable-preview on their matching Java release.');
                                        }
                                    } else {
                                        outputChannel.appendLine('Java bytecode compatibility comparison: skipped; no unambiguous numeric release or target was available.');
                                    }

                                    if (jarInspectionSummary.highestBaseClassVersion) {
                                        const highestVersion = jarInspectionSummary.highestBaseClassVersion;
                                        const javaVersion = highestVersion.javaVersion === undefined ? 'unknown Java release' : `Java ${highestVersion.javaVersion}`;

                                        outputChannel.appendLine(`Highest base bytecode version across JARs: ${highestVersion.majorVersion} (${javaVersion})`);

                                        if (jarInspectionSummary.highestBaseClassVersionJarPath) {
                                            outputChannel.appendLine(`Highest version found in: ${jarInspectionSummary.highestBaseClassVersionJarPath}`);
                                        }
                                    } else {
                                        outputChannel.appendLine('Highest base bytecode version: unavailable.');
                                    }

                                    if (jarInspectionSummary.highestSelectedClassVersion) {
                                        const selectedVersion = jarInspectionSummary.highestSelectedClassVersion;
                                        const javaVersion = selectedVersion.javaVersion === undefined ? 'unknown Java release' : `Java ${selectedVersion.javaVersion}`;

                                        outputChannel.appendLine(`Highest selected bytecode version: ${selectedVersion.majorVersion} (${javaVersion})`);

                                        const selectedVersionJar = jarInspectionSummary.inspections.find(
                                            (inspection) => inspection.jarPath === jarInspectionSummary.highestSelectedClassVersionJarPath
                                        );

                                        if (selectedVersionJar?.artifact) {
                                            outputChannel.appendLine(`Highest selected version dependency: ${formatMavenArtifactCoordinates(selectedVersionJar.artifact)}`);
                                        }

                                        if (jarInspectionSummary.highestSelectedClassVersionJarPath) {
                                            outputChannel.appendLine(`Highest selected version JAR path: ${jarInspectionSummary.highestSelectedClassVersionJarPath}`);
                                        }
                                    } else {
                                        outputChannel.appendLine('Highest selected bytecode version: unavailable.');
                                    }

                                    const failedInspections = jarInspectionSummary.inspections.filter((inspection) => inspection.error !== undefined);

                                    if (failedInspections.length > 0) {
                                        outputChannel.appendLine('JAR inspection failures:');

                                        for (const failedInspection of failedInspections.slice(0, 5)) {
                                            outputChannel.appendLine(`${failedInspection.jarPath}: ${failedInspection.error}`);
                                        }

                                        if (failedInspections.length > 5) {
                                            outputChannel.appendLine(`...and ${failedInspections.length - 5} additional failure(s).`);
                                        }
                                    }
                                } catch (error: unknown) {
                                    outputChannel.appendLine('Dependency JAR inspection: failed.');
                                    outputChannel.appendLine(`Error: ${error instanceof Error ? error.message : String(error)}`);
                                }

                                if (dependencyClasspathResult.stdout.trim()) {
                                    outputChannel.appendLine('Dependency classpath Maven output:');
                                    outputChannel.appendLine(dependencyClasspathResult.stdout.trimEnd());
                                }

                                if (dependencyClasspathResult.stderr.trim()) {
                                    outputChannel.appendLine('Dependency classpath diagnostics:');
                                    outputChannel.appendLine(dependencyClasspathResult.stderr.trimEnd());
                                }
                            } catch (error: unknown) {
                                outputChannel.appendLine('Dependency classpath generation: failed.');
                                outputChannel.appendLine(`Error: ${error instanceof Error ? error.message : String(error)}`);

                                if (error instanceof MavenExecutionError) {
                                    outputChannel.appendLine(`Exit code: ${error.exitCode ?? '(not available)'}`);

                                    if (error.timedOut) {
                                        outputChannel.appendLine('Reason: Dependency classpath generation timed out.');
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
                        }
                    );
                } else {
                    outputChannel.appendLine('Maven analysis: skipped or dismissed; using original POM information.');
                }
            } else {
                outputChannel.appendLine(configuredMaven === ''
                    ? 'Maven environment: not found.'
                    : `Maven environment: the path in your settings is not a file that can be run. ${configuredMaven}`);
                outputChannel.appendLine('Effective POM: unavailable because Maven was not found.');
                outputChannel.appendLine('Dependency tree: unavailable because Maven was not found.');
            }

            projectContext ??= createMavenProjectContext(mavenProject, effectiveMavenProject, dependencyTree);
            inspectedProjectContexts.set(pomFile.fsPath, { ...createProjectContextFromMaven(projectContext), ownModules });

            outputChannel.appendLine('');
            outputChannel.appendLine(`Project artifactId: ${mavenProject.artifactId}`);
            // A module usually leaves these to its parent.
            const inherited = (value: string | undefined, fromParent: string | undefined): string =>
                value ?? (fromParent === undefined ? '(not declared in this POM)' : `${fromParent}, from the parent`);

            outputChannel.appendLine(`Project groupId: ${inherited(mavenProject.groupId, mavenProject.parent?.groupId)}`);
            outputChannel.appendLine(`Project version: ${inherited(mavenProject.version, mavenProject.parent?.version)}`);
            outputChannel.appendLine(`Dependency analysis source: ${projectContext.dependencyAnalysisSource === 'effective-pom' ? 'Effective POM' : 'Original POM (fallback)'}`);

            logJavaCompatibilityAnalysis(outputChannel, projectContext.javaCompatibilityAnalysis);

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

    projectContextStore.replaceBuildTool('maven', inspectedProjectContexts);

    if (options.showCompletionMessage !== false) {
        vscode.window.showInformationMessage(`Dependency Advisor found ${workspaceFolders.length} workspace folder(s).`);
    }

    return true;
}