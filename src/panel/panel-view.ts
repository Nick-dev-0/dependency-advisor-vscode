import type { AiSettings } from '../ai/ai-connection';
import { resolveAiConnection } from '../ai/ai-connection';
import { ALTERNATIVES_QUESTION, COVERED_HEADLINE, describeConsidered, describeCoveringArtifact, describeDetails, describeVersionOrigin, describePresence, describeRelease, describeSearch, describeTimings, formatUsage } from '../commands/recommendation-display';
import type { AdvisorResult, Recommendation } from '../recommend/dependency-advisor';
import { isNpmPackage, libraryLabel } from '../security/vulnerability-types';
import type { AiStatusView, PanelResultView, ResultCardView } from './panel-protocol';
import { MAX_PANEL_CARDS } from './panel-protocol';

export interface AiStatusInput {
    settings: AiSettings;
    hasStoredKey: boolean;
}

export function createAiStatusView(input: AiStatusInput): AiStatusView {
    const resolved = resolveAiConnection(input.settings);

    if (!resolved.ok) {
        const configured = (input.settings.model ?? '').trim() !== '';

        return {
            ready: false,
            headline: configured ? 'The AI settings need attention.' : 'The AI provider is not set up yet.',
            details: configured ? resolved.problems : ['Choose a provider, a model and, if it needs one, an API key.'],
            setUpLabel: configured ? 'Fix the setup' : 'Set up',
            canTest: false,
            canRemoveKey: input.hasStoredKey
        };
    }

    const { connection } = resolved;
    const missingKey = connection.provider.requiresApiKey && !input.hasStoredKey;
    const keyLine = input.hasStoredKey
        ? 'An API key is stored on this computer.'
        : connection.provider.requiresApiKey ? 'No API key is stored yet.' : 'This server does not need an API key.';
    const destination = connection.isLocal
        ? `Requests go to ${connection.host}, which is on your own computer.`
        : `Requests go straight to ${connection.host}.`;

    return {
        ready: !missingKey,
        headline: `${connection.provider.label}, model ${connection.model}`,
        details: [keyLine, destination, ...(connection.reasoningEffort === undefined ? [] : [`Reasoning effort is set to ${connection.reasoningEffort}.`])],
        setUpLabel: missingKey ? 'Add the API key' : 'Change provider',
        canTest: !missingKey,
        canRemoveKey: input.hasStoredKey
    };
}

function createCard(recommendation: Recommendation, index: number): ResultCardView {
    const release = describeRelease(recommendation);

    return {
        index,
        title: libraryLabel(recommendation),
        confidence: `${recommendation.confidence} confidence`,
        versionLine: `${recommendation.version} ${describeVersionOrigin(recommendation)}`,
        facts: [describePresence(recommendation), ...(release === undefined ? [] : [release])],
        details: describeDetails(recommendation),
        reason: recommendation.reason,
        ...(recommendation.tradeoffs === undefined ? {} : { tradeoffs: recommendation.tradeoffs }),
        snippet: recommendation.snippet,
        ...(isNpmPackage(recommendation) ? { copyLabel: 'Copy install command' } : {})
    };
}

function searchedLines(searched: Parameters<typeof describeSearch>[0]): { searched?: string[] } {
    const lines = describeSearch(searched);

    return lines.length === 0 ? {} : { searched: lines };
}

function notFoundLine(unverifiedSuggestions: readonly string[]): { notFound?: string } {
    return unverifiedSuggestions.length === 0 ? {} : { notFound: unverifiedSuggestions.join(', ') };
}

export function createResultView(result: AdvisorResult, projectNote?: string): PanelResultView {
    const timing = describeTimings(result.timings);
    const common = {
        ...(projectNote === undefined ? {} : { projectNote }),
        ...(timing === undefined ? {} : { timing }),
        ...(formatUsage(result.usage) === undefined ? {} : { usage: formatUsage(result.usage) as string })
    };

    if (result.kind === 'clarification') {
        return { kind: 'clarification', message: result.message, ...common };
    }

    if (result.kind === 'covered') {
        return {
            kind: 'covered',
            headline: COVERED_HEADLINE,
            ...(result.note === undefined ? {} : { note: result.note }),
            items: result.artifacts.map(describeCoveringArtifact),
            alternativesQuestion: ALTERNATIVES_QUESTION,
            ...common
        };
    }

    if (result.kind === 'no-candidates') {
        return { kind: 'no-candidates', message: result.message, ...(result.fromNpm === true ? { fromNpm: true } : {}), ...notFoundLine(result.unverifiedSuggestions), ...searchedLines(result.searched), warnings: result.warnings, ...common };
    }

    const notRecommended = result.considered
        .filter((artifact) => !artifact.recommended)
        .map((artifact) => `${libraryLabel(artifact)} ${artifact.version}`);

    return {
        kind: 'recommendations',
        summary: result.summary,
        cards: result.recommendations.slice(0, MAX_PANEL_CARDS).map(createCard),
        considered: describeConsidered(result.considered, result.fromNpm),
        ...(result.fromNpm === true ? { fromNpm: true } : {}),
        ...(notRecommended.length === 0 ? {} : { notRecommended: notRecommended.join(', ') }),
        ...notFoundLine(result.unverifiedSuggestions),
        ...searchedLines(result.searched),
        warnings: result.warnings,
        ...common
    };
}
