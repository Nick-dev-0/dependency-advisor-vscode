import * as path from 'node:path';
import * as vscode from 'vscode';
import { isInExcludedFolder, parseExcludedFolders } from './excluded-folders';

export const EXCLUDED_FOLDERS_SETTING = 'dependencyAdvisor.excludedFolders';

// Whether the file sits in a folder that the settings of its workspace folder leave out.
export function isExcludedFile(uri: vscode.Uri): boolean {
    const folder = vscode.workspace.getWorkspaceFolder(uri);

    if (folder === undefined) {
        return false;
    }

    const patterns = parseExcludedFolders(vscode.workspace.getConfiguration('dependencyAdvisor', folder.uri).get<unknown>('excludedFolders'));

    return patterns.length > 0 && isInExcludedFolder(path.relative(folder.uri.fsPath, path.dirname(uri.fsPath)), patterns, process.platform === 'win32');
}

export function withoutExcluded(files: readonly vscode.Uri[]): vscode.Uri[] {
    return files.filter((file) => !isExcludedFile(file));
}

// Said in the Output channel, so that nobody takes a folder that was left out for one that was checked.
export function describeLeftOut(count: number, what: string): string {
    return `${count} ${what}${count === 1 ? ' was' : 's were'} left out because of the excluded folders setting.`;
}
