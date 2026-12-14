import { DEFAULT_MAX_SUMMARY_DEPENDENCIES } from '../ai/project-summary';
import type { ProjectSummary } from '../ai/project-summary';

export const MAX_SUMMARY_DEPENDENCIES_SETTING = 500;

// A rough rule for English and code text. It is only used to give the person an idea of the cost.
const CHARACTERS_PER_TOKEN = 4;

/**
 * Turns the raw setting value into a usable limit. Anything that is not a number falls back to
 * the default, and numbers are rounded down and kept within the range the setting allows.
 */
export function resolveSummaryLimit(value: unknown): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return DEFAULT_MAX_SUMMARY_DEPENDENCIES;
    }

    return Math.min(MAX_SUMMARY_DEPENDENCIES_SETTING, Math.max(0, Math.floor(value)));
}

/**
 * Estimates how many tokens a text uses. The result is rounded to the nearest ten so it does
 * not look more precise than it is.
 */
export function estimateTokens(text: string): number {
    const estimate = Math.ceil(text.length / CHARACTERS_PER_TOKEN);

    return Math.max(10, Math.round(estimate / 10) * 10);
}

export function describeSummarySize(summary: ProjectSummary, formattedSummary: string): string {
    const total = summary.dependencies.length + summary.omittedDependencyCount;
    const tokens = estimateTokens(formattedSummary);

    const sentence = `The model sees ${summary.dependencies.length} of ${total} direct dependencies, about ${tokens} tokens per request.`;

    return summary.omittedDependencyCount > 0 ? `${sentence} Run the Open AI Settings command to include more.` : sentence;
}
