import type { ChatMessage } from '../ai/chat-provider';
import type { CandidateFacts } from './candidate-facts';
import { MAX_RECOMMENDATIONS, MAX_SEARCH_TERMS, MAX_SUGGESTED_ARTIFACTS } from './recommendation-schemas';

export const MAX_QUESTION_LENGTH = 1000;

const PLAN_INSTRUCTIONS = [
    'You help a Java developer choose Maven dependencies.',
    'Read the project summary and the request, then reply with JSON only.',
    `Give 1 to ${MAX_SEARCH_TERMS} short search terms made of plain keywords, for example "csv parser".`,
    `Also list up to ${MAX_SUGGESTED_ARTIFACTS} well known artifacts that you are sure exist on Maven Central, as groupId and artifactId. Never guess a version.`,
    'Each name will be checked against Maven Central, and names that do not exist are discarded.',
    'If the request is too vague to search for, or is not about adding a dependency, leave both lists empty and put one short question in "clarification". Otherwise set "clarification" to null.'
].join(' ');

const RANKING_INSTRUCTIONS = [
    'You recommend Maven dependencies for the project described below.',
    'Choose only from the candidates and refer to them by their id.',
    `Pick the best 1 to ${MAX_RECOMMENDATIONS} for the request, best first.`,
    'Use only the facts given. Do not invent versions, dates, features or compatibility.',
    'Prefer libraries that are maintained, suit the project Java version and fit the stack the project already uses.',
    'If a candidate is already in the project, say so in the reason instead of recommending it as new.',
    'Choose the scope the dependency needs, for example test for a testing library.',
    'Keep every reason under 250 characters. Use "tradeoffs" for a real downside, or null.',
    'If no candidate fits, return an empty list and explain in "summary".',
    'Reply with JSON only.'
].join(' ');

export function normalizeQuestion(question: string): string {
    return question.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_QUESTION_LENGTH).trim();
}

export function createPlanMessages(projectSummary: string, question: string): ChatMessage[] {
    return [
        { role: 'system', content: PLAN_INSTRUCTIONS },
        { role: 'user', content: `Project\n${projectSummary}\n\nRequest\n${question}` }
    ];
}

function describePresence(facts: CandidateFacts): string {
    switch (facts.presence) {
        case 'direct':
            return facts.presentVersion === undefined ? 'already a direct dependency' : `already a direct dependency at ${facts.presentVersion}`;
        case 'transitive':
            return facts.transitiveVia === undefined ? 'already present as a transitive dependency' : `already present through ${facts.transitiveVia}`;
        case 'not-found':
            return 'not in the project';
        default:
            return 'project presence unknown';
    }
}

export function formatCandidate(facts: CandidateFacts): string {
    const parts = [
        `${facts.id} ${facts.groupId}:${facts.artifactId}`,
        `version ${facts.version}${facts.versionManaged ? ' (version managed by the project)' : ''}`
    ];

    if (facts.lastReleased !== undefined) {
        parts.push(`last released ${facts.lastReleased}${facts.monthsSinceRelease === undefined ? '' : ` (${facts.monthsSinceRelease} months ago)`}`);
    }

    if (facts.versionCount !== undefined) {
        parts.push(`${facts.versionCount} releases`);
    }

    parts.push(describePresence(facts));

    return parts.join(', ');
}

export function createRankingMessages(projectSummary: string, question: string, candidates: readonly CandidateFacts[]): ChatMessage[] {
    return [
        { role: 'system', content: RANKING_INSTRUCTIONS },
        { role: 'user', content: `Project\n${projectSummary}\n\nRequest\n${question}\n\nCandidates\n${candidates.map(formatCandidate).join('\n')}` }
    ];
}
