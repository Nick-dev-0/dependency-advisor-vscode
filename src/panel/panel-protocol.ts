export const MAX_PANEL_QUESTION_INPUT_LENGTH = 10_000;
export const MAX_PANEL_CARDS = 20;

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
    | { type: 'copy'; index: number };

const SIMPLE_MESSAGES = ['ready', 'setUp', 'removeKey', 'testConnection', 'openSettings', 'cancel', 'startOver'] as const;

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

    if (type === 'copy') {
        const index = message.index;

        if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= MAX_PANEL_CARDS) {
            return undefined;
        }

        return { type: 'copy', index };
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
    reason: string;
    tradeoffs?: string;
    snippet: string;
}

export type PanelResultView =
    | {
        kind: 'recommendations';
        summary: string;
        cards: ResultCardView[];
        considered: string;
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
    | { kind: 'no-candidates'; message: string; notFound?: string; searched?: string[]; warnings: string[]; projectNote?: string; timing?: string; usage?: string };

/** Messages the extension sends to the panel page. */
export type PanelMessage =
    | { type: 'state'; status: AiStatusView; busy: boolean; canStartOver: boolean }
    | { type: 'reset' }
    | { type: 'clearResults' }
    | { type: 'result'; result: PanelResultView }
    | { type: 'problem'; message: string }
    | { type: 'note'; message: string };
