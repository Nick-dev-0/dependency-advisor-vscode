import { isProviderError } from '../ai/chat-provider';
import type { ChatUsage } from '../ai/chat-provider';
import { describeProviderError } from '../ai/provider-messages';
import { StructuredOutputError } from '../ai/structured-output';
import { AdvisorError } from '../recommend/dependency-advisor';
import type { AdvisorResult, Recommendation } from '../recommend/dependency-advisor';

export function describePresence(recommendation: Recommendation): string {
    switch (recommendation.presence) {
        case 'direct':
            return recommendation.presentVersion === undefined ? 'already a direct dependency' : `already a direct dependency at ${recommendation.presentVersion}`;
        case 'transitive':
            return recommendation.transitiveVia === undefined ? 'already a transitive dependency' : `already included through ${recommendation.transitiveVia}`;
        case 'not-found':
            return 'not in the project';
        default:
            return 'presence in the project is unknown';
    }
}

export function describeRelease(recommendation: Recommendation): string | undefined {
    if (recommendation.lastReleased === undefined) {
        return undefined;
    }

    const age = recommendation.monthsSinceRelease === undefined ? '' : ` (${recommendation.monthsSinceRelease} months ago)`;
    const count = recommendation.versionCount === undefined ? '' : `, ${recommendation.versionCount} releases`;

    return `Last release ${recommendation.lastReleased}${age}${count}`;
}

export interface RecommendationQuickPickData {
    label: string;
    description: string;
    detail: string;
}

export function createRecommendationQuickPickData(recommendation: Recommendation): RecommendationQuickPickData {
    const version = recommendation.versionManaged ? `${recommendation.version} (managed)` : recommendation.version;

    return {
        label: `${recommendation.groupId}:${recommendation.artifactId}`,
        description: `${version}, ${describePresence(recommendation)}`,
        detail: recommendation.tradeoffs === undefined ? recommendation.reason : `${recommendation.reason} Downside. ${recommendation.tradeoffs}`
    };
}

export function formatUsage(usage: ChatUsage | undefined): string | undefined {
    if (usage === undefined || (usage.inputTokens === undefined && usage.outputTokens === undefined)) {
        return undefined;
    }

    return `Token use: ${usage.inputTokens ?? 0} input, ${usage.outputTokens ?? 0} output`;
}

export function formatResultForOutput(question: string, result: AdvisorResult): string[] {
    const lines = [`Recommend Dependencies`, `Request: ${question}`];

    if (result.kind === 'clarification') {
        lines.push(`The model needs more detail. ${result.message}`);
    } else if (result.kind === 'no-candidates') {
        lines.push(result.message);
        lines.push(...result.warnings.map((warning) => `Warning. ${warning}`));
    } else {
        lines.push(`Summary. ${result.summary}`);

        result.recommendations.forEach((recommendation, index) => {
            lines.push('');
            lines.push(`${index + 1}. ${recommendation.groupId}:${recommendation.artifactId} ${recommendation.version} (${recommendation.confidence} confidence)`);
            lines.push(`   Why. ${recommendation.reason}`);

            if (recommendation.tradeoffs !== undefined) {
                lines.push(`   Downside. ${recommendation.tradeoffs}`);
            }

            lines.push(`   Project. ${describePresence(recommendation)}`);
            lines.push(`   Version. ${recommendation.versionManaged ? 'managed by the project' : 'latest stable release'}`);

            const release = describeRelease(recommendation);

            if (release !== undefined) {
                lines.push(`   ${release}`);
            }

            lines.push(...recommendation.snippet.split('\n').map((line) => `   ${line}`));
        });

        lines.push(...result.warnings.map((warning) => `Warning. ${warning}`));
    }

    const usage = formatUsage(result.usage);

    if (usage !== undefined) {
        lines.push(usage);
    }

    return lines;
}

export function describeAdvisorError(error: unknown): string {
    if (error instanceof AdvisorError) {
        return error.message;
    }

    if (error instanceof StructuredOutputError) {
        return 'The model did not give an answer that could be used. Try again, or try a different model.';
    }

    if (isProviderError(error)) {
        return describeProviderError(error);
    }

    return error instanceof Error ? `Something went wrong. ${error.message}` : 'Something went wrong.';
}
