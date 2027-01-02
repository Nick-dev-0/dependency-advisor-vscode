import * as vscode from 'vscode';
import { inspectGradleWorkspace } from '../gradle/gradle-workspace-inspector';
import { inspectMavenWorkspace } from '../maven/maven-project-inspector';
import type { MavenProjectInspectionOptions } from '../maven/maven-project-inspector';
import type { BuildTool } from '../models/project-context';
import { inspectNpmWorkspace } from '../npm/npm-workspace-inspector';
import type { NpmProblem } from '../npm/npm-project-reader';
import type { InspectionOutcome } from './inspection-coordinator';
import { BUILD_TOOL_LABELS, BUILD_TOOLS } from './build-tool-choice';
import type { ProjectContextStore } from './project-context-store';

export interface WorkspaceInspectionOptions extends MavenProjectInspectionOptions {
    // The build tools to inspect. All of them when left out. The projects of the others stay as they are.
    buildTools?: readonly BuildTool[];
    // Leaves the problems of npm projects to the Output channel.
    quiet?: boolean;
}

const LOCKFILES = { npm: 'package-lock.json', pnpm: 'pnpm-lock.yaml', yarn: 'yarn.lock' };
const PROJECT_KINDS = { npm: 'an npm', pnpm: 'a pnpm', yarn: 'a Yarn' };

function describeNpmProblems(problems: readonly NpmProblem[]): string {
    const waiting = problems.filter((problem) => problem.needsInstall);
    const tools = new Set((waiting.length === 0 ? problems : waiting).map((problem) => problem.tool));
    const [tool] = tools;

    if (waiting.length === 0) {
        const what = tools.size === 1 ? `${PROJECT_KINDS[tool]} project` : 'some projects';

        return `Dependency Advisor could not read ${what}. See the Dependency Advisor Output channel for the reason.`;
    }

    return tools.size === 1
        ? `Dependency Advisor needs an up to date ${LOCKFILES[tool]} to read ${PROJECT_KINDS[tool]} project. Run ${tool} install, then inspect again.`
        : 'Dependency Advisor needs up to date lockfiles to read these projects. See the Dependency Advisor Output channel for what to run.';
}

// Reads the Maven projects first, then the Gradle projects and then the npm projects.
export async function inspectWorkspace(outputChannel: vscode.OutputChannel, projectContextStore: ProjectContextStore, options: WorkspaceInspectionOptions = {}): Promise<InspectionOutcome> {
    const buildTools = options.buildTools ?? BUILD_TOOLS;
    // An inspection of one build tool adds to the Output channel, so what the other one reported stays readable.
    const clearOutput = BUILD_TOOLS.every((tool) => buildTools.includes(tool));
    const failed: BuildTool[] = [];

    if (buildTools.includes('maven')) {
        if (!await inspectMavenWorkspace(outputChannel, projectContextStore, { ...(options.cacheDirectory === undefined ? {} : { cacheDirectory: options.cacheDirectory }), showCompletionMessage: false, clearOutput })) {
            return false;
        }
    } else {
        // The Maven inspection writes the header. Without it, this does.
        outputChannel.appendLine('');
        outputChannel.appendLine('Dependency Advisor - Current Workspace');
        outputChannel.appendLine('');
    }

    if (buildTools.includes('gradle')) {
        const result = await inspectGradleWorkspace(outputChannel, projectContextStore, options.cacheDirectory);

        if (result === 'cancelled') {
            return false;
        }

        if (result === 'failed') {
            failed.push('gradle');
        }
    }

    let npmProblems: NpmProblem[] = [];

    if (buildTools.includes('npm')) {
        npmProblems = await inspectNpmWorkspace(outputChannel, projectContextStore);
    }

    // Shown here, after every build tool was read, so it also opens for a workspace that only uses Gradle.
    if (vscode.workspace.getConfiguration('dependencyAdvisor').get<boolean>('showInspectionOutput', false)) {
        outputChannel.show(true);
    }

    const folderCount = vscode.workspace.workspaceFolders?.length ?? 0;

    if (options.showCompletionMessage !== false && folderCount > 0) {
        const tools = projectContextStore.getBuildTools().filter((tool) => buildTools.includes(tool));
        const names = (list: readonly BuildTool[], last: string): string => list.map((tool) => BUILD_TOOL_LABELS[tool]).join(', ').replace(/, ([^,]*)$/, ` ${last} $1`);
        const found = tools.length === 0 ? `no ${names(buildTools, 'or')} project` : `${names(tools, 'and')} project(s)`;

        if (failed.length > 0) {
            void vscode.window.showWarningMessage('Dependency Advisor could not read the Gradle project. See the Dependency Advisor Output channel for the reason.');
        } else if (tools.length > 0 || npmProblems.length === 0) {
            void vscode.window.showInformationMessage(`Dependency Advisor checked ${folderCount} workspace folder(s) and found ${found}.`);
        }

        if (npmProblems.length > 0) {
            if (!options.quiet) {
                void vscode.window.showWarningMessage(describeNpmProblems(npmProblems));
            }
        }
    }

    return failed.length > 0 ? { retry: failed } : true;
}
