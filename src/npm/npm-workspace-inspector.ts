import * as vscode from 'vscode';
import type { ProjectContext } from '../models/project-context';
import { NPM_IGNORED_GLOB } from '../project/build-tool-choice';
import type { ProjectContextStore } from '../project/project-context-store';
import { describeLeftOut, withoutExcluded } from '../project/vscode-excluded-folders';
import { readNpmProjects } from './npm-project-reader';
import type { NpmProblem } from './npm-project-reader';

// Replaces the npm projects in the store. Only files are read, so this needs no approval and no trust.
export async function inspectNpmWorkspace(outputChannel: vscode.OutputChannel, projectContextStore: ProjectContextStore): Promise<NpmProblem[]> {
    const found = await vscode.workspace.findFiles('**/package.json', NPM_IGNORED_GLOB);
    const packageFiles = withoutExcluded(found);
    const result = await readNpmProjects(packageFiles.flatMap((uri) => {
        const folder = vscode.workspace.getWorkspaceFolder(uri);

        return folder === undefined ? [] : [{ packageFile: uri.fsPath, root: folder.uri.fsPath }];
    }));

    projectContextStore.replaceBuildTool('npm', new Map<string, ProjectContext>(result.projects.map((project) => [project.packageFile, project.context])));

    for (const project of result.projects) {
        outputChannel.appendLine(`npm package file. ${project.packageFile}`);
        project.description.forEach((line) => outputChannel.appendLine(line));
        outputChannel.appendLine('');
    }

    for (const problem of result.problems) {
        outputChannel.appendLine(`npm package file. ${problem.file}`);
        outputChannel.appendLine(`  ${problem.message}`);
        outputChannel.appendLine('');
    }

    result.notes.forEach((note) => outputChannel.appendLine(note));

    if (packageFiles.length < found.length) {
        outputChannel.appendLine(describeLeftOut(found.length - packageFiles.length, 'package.json file'));
    }

    return result.problems;
}
