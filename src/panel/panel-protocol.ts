import type { LicenseView } from '../license/license-check';
import type { BuildTool } from '../models/project-context';
import { isBuildTool } from '../project/build-tool-choice';
import type { VulnerabilityView } from '../security/vulnerability-display';

export const MAX_PANEL_QUESTION_INPUT_LENGTH = 10_000;
export const MAX_PANEL_CARDS = 20;
const MAX_PANEL_ENTRIES = 5_000;

/**
 * Messages the panel page sends to the extension. The page is treated as untrusted input,
 * so every message is checked before it is used.
 */
export type WebviewMessage =
    | { type: 'ready' }
    | { type: 'setUp' }
    | { type: 'removeKey' }
    | { type: 'testConnection' }
    | { type: 'openSettings' }
    | { type: 'ask'; question: string }
    | { type: 'cancel' }
    | { type: 'startOver' }
    | { type: 'checkCard'; index: number }
    | { type: 'checkProject' }
    | { type: 'checkLicenses' }
    | { type: 'checkAllProjects' }
    | { type: 'setBuildTool'; buildTool: BuildTool }
    | { type: 'copy'; index: number }
    // Which item of which entry of the project check.
    | { type: 'ignoreFinding'; entry: number; item: number };

const SIMPLE_MESSAGES = ['ready', 'setUp', 'removeKey', 'testConnection', 'openSettings', 'cancel', 'startOver', 'checkProject', 'checkAllProjects', 'checkLicenses'] as const;

type SimpleMessageType = typeof SIMPLE_MESSAGES[number];

export function parseWebviewMessage(raw: unknown): WebviewMessage | undefined {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        return undefined;
    }

    const message = raw as Record<string, unknown>;
    const type = message.type;

    if ((SIMPLE_MESSAGES as readonly unknown[]).includes(type)) {
        return { type: type as SimpleMessageType };
    }

    if (type === 'ask') {
        if (typeof message.question !== 'string' || message.question.length > MAX_PANEL_QUESTION_INPUT_LENGTH) {
            return undefined;
        }

        return { type: 'ask', question: message.question };
    }

    if (type === 'setBuildTool') {
        return isBuildTool(message.buildTool) ? { type: 'setBuildTool', buildTool: message.buildTool } : undefined;
    }

    if (type === 'copy' || type === 'checkCard') {
        const index = message.index;

        if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= MAX_PANEL_CARDS) {
            return undefined;
        }

        return { type, index };
    }

    if (type === 'ignoreFinding') {
        const { entry, item } = message;
        const isPosition = (value: unknown, limit: number): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < limit;

        return isPosition(entry, MAX_PANEL_ENTRIES) && isPosition(item, MAX_PANEL_ENTRIES) ? { type, entry, item } : undefined;
    }

    return undefined;
}

export interface AiStatusView {
    ready: boolean;
    headline: string;
    details: string[];
    setUpLabel: string;
    canTest: boolean;
    canRemoveKey: boolean;
}

export interface ResultCardView {
    index: number;
    title: string;
    confidence: string;
    versionLine: string;
    facts: string[];
    // Shown under a "View more info" toggle.
    details: { heading?: string; lines: string[] }[];
    reason: string;
    tradeoffs?: string;
    snippet: string;
    // Replaces the usual wording of the copy button.
    copyLabel?: string;
}

export type PanelResultView =
    | {
        kind: 'recommendations';
        summary: string;
        cards: ResultCardView[];
        considered: string;
        // Set for npm packages, so the page names the right registry.
        fromNpm?: boolean;
        notRecommended?: string;
        notFound?: string;
        searched?: string[];
        warnings: string[];
        projectNote?: string;
        timing?: string;
        usage?: string;
    }
    | { kind: 'clarification'; message: string; projectNote?: string; timing?: string; usage?: string }
    | { kind: 'covered'; headline: string; note?: string; items: string[]; alternativesQuestion: string; projectNote?: string; timing?: string; usage?: string }
    | { kind: 'no-candidates'; message: string; fromNpm?: boolean; notFound?: string; searched?: string[]; warnings: string[]; projectNote?: string; timing?: string; usage?: string };

/** Where a vulnerability result belongs on the page. */
export type VulnerabilityTarget = { kind: 'card'; index: number } | { kind: 'project' };

export type VulnerabilityUpdate =
    | { state: 'checking' }
    | { state: 'done'; view: VulnerabilityView }
    | { state: 'failed'; message: string }
    // The check did not run, for example because the person did not agree to it.
    | { state: 'idle' };

export type LicenseUpdate =
    | { state: 'checking' }
    | { state: 'done'; view: LicenseView }
    | { state: 'failed'; message: string }
    // The check did not run, for example because the person did not agree to it.
    | { state: 'idle' };

/** Messages the extension sends to the panel page. */
export type PanelMessage =
    // buildTools has more than one entry only when the workspace uses several, and then buildTool is the one in use.
    | { type: 'state'; status: AiStatusView; busy: boolean; canStartOver: boolean; buildTools: BuildTool[]; buildTool?: BuildTool }
    | { type: 'reset' }
    | { type: 'clearResults' }
    | ({ type: 'vulnerabilities'; target: VulnerabilityTarget } & VulnerabilityUpdate)
    | ({ type: 'licenses' } & LicenseUpdate)
    | { type: 'result'; result: PanelResultView }
    | { type: 'problem'; message: string }
    | { type: 'note'; message: string };
