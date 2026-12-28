import * as vscode from 'vscode';
import { hasNpmDependencies } from '../npm/npm-project-reader';
import type { BuildTool } from '../models/project-context';
import { NPM_IGNORED_GLOB } from './build-tool-choice';

const IGNORED = '**/{node_modules,.gradle,build,buildSrc}/**';

// A quick look at the files only. Nothing is run, so this needs no approval.
export async function detectWorkspaceBuildTools(): Promise<BuildTool[]> {
    const [pom, gradle, packages] = await Promise.all([
        vscode.workspace.findFiles('**/pom.xml', '**/node_modules/**', 1),
        vscode.workspace.findFiles('**/{settings.gradle,settings.gradle.kts,build.gradle,build.gradle.kts}', IGNORED, 1),
        vscode.workspace.findFiles('**/package.json', NPM_IGNORED_GLOB, 200)
    ]);
    const npm = await hasNpmDependencies(packages.map((file) => file.fsPath));

    return [...(pom.length > 0 ? ['maven' as const] : []), ...(gradle.length > 0 ? ['gradle' as const] : []), ...(npm ? ['npm' as const] : [])];
}
