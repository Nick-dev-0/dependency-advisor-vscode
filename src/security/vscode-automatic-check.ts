import * as path from 'node:path';
import * as vscode from 'vscode';
import type { AiConsent } from '../ai/ai-consent';
import type { BuildTool } from '../models/project-context';
import type { ProjectContextStore } from '../project/project-context-store';
import { createRunner, describeStatus } from './automatic-check';
import type { CheckStatus } from './automatic-check';
import { listProjects, reportForProject, uniqueCoordinates } from './check-all-projects';
import type { IgnoredFindings } from './ignored-findings';
import { OSV_HOST, OsvClient } from './osv-client';
import type { OsvLookup } from './osv-client';
import { readSharedIgnoreList } from './shared-ignore-list';
import { sharedIgnoreFolder } from './vscode-build-file-warnings';
import type { BuildFileWarnings } from './vscode-build-file-warnings';
import type { VulnerabilityCache } from './vulnerability-cache';
import { checkVulnerabilities, coordinateKey } from './vulnerability-check';
import type { VulnerabilityReport } from './vulnerability-check';

export const AUTOMATIC_CHECK_SETTING = 'dependencyAdvisor.ai.checkVulnerabilitiesAutomatically';
const OPEN_COMMAND = 'dependency-advisor.showVulnerabilityStatus';
const DELAY_MS = 1_000;

export interface AutomaticCheckOptions {
    projectContextStore: ProjectContextStore;
    consent: Pick<AiConsent, 'has'>;
    cache: VulnerabilityCache;
    ignoredFindings: IgnoredFindings;
    buildFileWarnings: BuildFileWarnings;
    outputChannel: vscode.OutputChannel;
    // Opens the panel and checks there, which is where the results are shown.
    showResults: () => Promise<void>;
}

export function isAutomaticCheckOn(): boolean {
    return vscode.workspace.getConfiguration().get<boolean>(AUTOMATIC_CHECK_SETTING, true);
}

// Used when automatic checks are off, so only remembered answers are counted and nothing is sent.
const OFFLINE: OsvLookup = {
    queryBatch: () => Promise.reject(new Error('Automatic checks are off.')),
    getVulnerability: () => Promise.reject(new Error('Automatic checks are off.'))
};

// Keeps the status bar up to date, and checks the inspected projects when that is allowed.
export function registerAutomaticCheck(context: vscode.ExtensionContext, options: AutomaticCheckOptions): { request: () => void; changed: (buildTool: BuildTool) => void } {
    const { projectContextStore, cache } = options;
    const osv = new OsvClient();
    const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
    // Build tools whose files changed since their projects were last read.
    const outdated = new Set<BuildTool>();

    item.name = 'Dependency Advisor';
    item.command = OPEN_COMMAND;

    const show = (status: CheckStatus): void => {
        const text = describeStatus(status);

        if (text === undefined) {
            item.hide();
            return;
        }

        item.text = text.text;
        item.tooltip = text.tooltip;
        item.backgroundColor = text.attention ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
        item.show();
    };

    const run = async (): Promise<void> => {
        projectContextStore.getBuildTools().forEach((tool) => outdated.delete(tool));

        const contexts = projectContextStore.getAll();
        const projects = listProjects(contexts, (buildFile) => vscode.workspace.asRelativePath(path.dirname(buildFile)));
        const coordinates = uniqueCoordinates(projects);

        if (coordinates.length === 0) {
            show(outdated.size > 0 ? { kind: 'outdated' } : { kind: 'hidden' });
            return;
        }

        if (!options.consent.has(OSV_HOST)) {
            show({ kind: 'not-checked' });
            return;
        }

        const on = isAutomaticCheckOn();

        if (on) {
            show({ kind: 'checking' });
        }

        let found: VulnerabilityReport;

        try {
            found = await checkVulnerabilities(on ? osv : OFFLINE, coordinates, { cache });
        } catch (error) {
            // With automatic checks off, this only means that nothing is remembered.
            if (!on) {
                show({ kind: 'not-checked' });
                return;
            }

            throw error;
        }

        const own = options.ignoredFindings.list();
        const vulnerable = new Set<string>();
        const unknown = new Set<string>();

        for (const { buildFile, context: projectContext, project } of projects) {
            const shared = await readSharedIgnoreList(sharedIgnoreFolder(buildFile), vscode.workspace.isTrusted);
            const { report } = reportForProject(found, project, shared.findings, own);

            for (const check of report.checks) {
                if (check.status === 'unknown') {
                    unknown.add(coordinateKey(check.coordinate));
                } else if (check.vulnerabilities.length > 0) {
                    vulnerable.add(coordinateKey(check.coordinate));
                }
            }

            // A check by hand also gives upgrade advice, so its warnings are not replaced.
            const current = projectContextStore.getAll().get(buildFile) === projectContext;

            const answered = report.checks.some((check) => check.status === 'checked');

            if (on && current && answered && !options.buildFileWarnings.has(projectContext)) {
                await options.buildFileWarnings.show(buildFile, projectContext, project, report);
            }
        }

        if (unknown.size === coordinates.length) {
            show({ kind: on ? 'failed' : 'not-checked' });
            return;
        }

        show({ kind: 'checked', vulnerable: vulnerable.size, unknown: unknown.size, outdated: outdated.size > 0 });
    };

    const runner = createRunner(async () => {
        try {
            await run();
        } catch (error) {
            options.outputChannel.appendLine(`Automatic vulnerability check failed. ${error instanceof Error ? error.message : String(error)}`);
            show({ kind: 'failed' });
        }
    }, DELAY_MS);

    context.subscriptions.push(
        item,
        runner,
        vscode.commands.registerCommand(OPEN_COMMAND, () => options.showResults()),
        vscode.workspace.onDidChangeConfiguration((event) => {
            if (event.affectsConfiguration(AUTOMATIC_CHECK_SETTING)) {
                runner.request();
            }
        })
    );

    return {
        request: runner.request,
        changed: (buildTool) => {
            if (projectContextStore.getBuildTools().includes(buildTool)) {
                outdated.add(buildTool);
                runner.request();
            }
        }
    };
}
