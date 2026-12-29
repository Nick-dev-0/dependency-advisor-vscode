import type { ChatJsonSchema } from '../ai/chat-provider';
import type { ValidationResult } from '../ai/structured-output';
import { isRecommendablePackageName } from '../npm/npm-candidate-retrieval';
import { isValidCoordinatePart, sanitizeSearchTerm } from './candidate-retrieval';
import type { SuggestedArtifact } from './candidate-retrieval';

export const MAX_SEARCH_TERMS = 4;
export const MAX_SUGGESTED_ARTIFACTS = 6;
export const MAX_RECOMMENDATIONS = 5;
export const MAX_TEXT_LENGTH = 600;

export const DEPENDENCY_SCOPES = ['compile', 'runtime', 'provided', 'test'] as const;
export const CONFIDENCE_LEVELS = ['high', 'medium', 'low'] as const;

export type DependencyScope = typeof DEPENDENCY_SCOPES[number];
export type Confidence = typeof CONFIDENCE_LEVELS[number];

export interface SearchPlan {
    searchTerms: string[];
    suggestedArtifacts: SuggestedArtifact[];
    clarification?: string;
    // Artifacts that the model believes already cover the request. They are checked against the project before use.
    coveredBy?: SuggestedArtifact[];
    coveredNote?: string;
}

export interface RankedPick {
    id: string;
    scope: DependencyScope;
    reason: string;
    tradeoffs?: string;
    confidence: Confidence;
}

export interface Ranking {
    summary: string;
    picks: RankedPick[];
}

export const SEARCH_PLAN_SCHEMA: ChatJsonSchema = {
    name: 'search_plan',
    schema: {
        type: 'object',
        additionalProperties: false,
        required: ['searchTerms', 'suggestedArtifacts', 'clarification', 'coveredBy', 'coveredNote'],
        properties: {
            searchTerms: { type: 'array', items: { type: 'string' } },
            suggestedArtifacts: {
                type: 'array',
                items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['groupId', 'artifactId'],
                    properties: {
                        groupId: { type: 'string' },
                        artifactId: { type: 'string' }
                    }
                }
            },
            clarification: { type: ['string', 'null'] },
            coveredBy: {
                type: 'array',
                items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['groupId', 'artifactId'],
                    properties: {
                        groupId: { type: 'string' },
                        artifactId: { type: 'string' }
                    }
                }
            },
            coveredNote: { type: ['string', 'null'] }
        }
    }
};

// npm packages have one name, so the lists are lists of names.
export const NPM_SEARCH_PLAN_SCHEMA: ChatJsonSchema = {
    name: 'search_plan',
    schema: {
        type: 'object',
        additionalProperties: false,
        required: ['searchTerms', 'suggestedPackages', 'clarification', 'coveredBy', 'coveredNote'],
        properties: {
            searchTerms: { type: 'array', items: { type: 'string' } },
            suggestedPackages: { type: 'array', items: { type: 'string' } },
            clarification: { type: ['string', 'null'] },
            coveredBy: { type: 'array', items: { type: 'string' } },
            coveredNote: { type: ['string', 'null'] }
        }
    }
};

export const RANKING_SCHEMA: ChatJsonSchema = {
    name: 'ranking',
    schema: {
        type: 'object',
        additionalProperties: false,
        required: ['summary', 'recommendations'],
        properties: {
            summary: { type: 'string' },
            recommendations: {
                type: 'array',
                items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['id', 'scope', 'reason', 'tradeoffs', 'confidence'],
                    properties: {
                        id: { type: 'string' },
                        scope: { type: 'string', enum: [...DEPENDENCY_SCOPES] },
                        reason: { type: 'string' },
                        tradeoffs: { type: ['string', 'null'] },
                        confidence: { type: 'string', enum: [...CONFIDENCE_LEVELS] }
                    }
                }
            }
        }
    }
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanText(value: string): string {
    const singleLine = value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();

    return singleLine.length > MAX_TEXT_LENGTH ? `${singleLine.slice(0, MAX_TEXT_LENGTH - 3)}...` : singleLine;
}

// Repeats are removed before a list is cut to its limit, so they cannot take the place of a different entry.
function uniqueBy<T>(items: readonly T[], keyOf: (item: T) => string): T[] {
    const seen = new Map<string, T>();

    for (const item of items) {
        const key = keyOf(item);

        if (!seen.has(key)) {
            seen.set(key, item);
        }
    }

    return [...seen.values()];
}

export function validateSearchPlan(value: unknown): ValidationResult<SearchPlan> {
    if (!isRecord(value)) {
        return { ok: false, errors: ['The reply must be a JSON object.'] };
    }

    if (!Array.isArray(value.searchTerms) || !value.searchTerms.every((term) => typeof term === 'string')) {
        return { ok: false, errors: ['"searchTerms" must be an array of strings.'] };
    }

    if (!Array.isArray(value.suggestedArtifacts)) {
        return { ok: false, errors: ['"suggestedArtifacts" must be an array.'] };
    }

    const suggestedArtifacts: SuggestedArtifact[] = [];

    for (const entry of value.suggestedArtifacts) {
        if (!isRecord(entry) || typeof entry.groupId !== 'string' || typeof entry.artifactId !== 'string') {
            return { ok: false, errors: ['Every item in "suggestedArtifacts" must have a "groupId" and an "artifactId" that are strings.'] };
        }

        // Malformed names are dropped, because they cannot be real Maven coordinates.
        if (isValidCoordinatePart(entry.groupId.trim()) && isValidCoordinatePart(entry.artifactId.trim())) {
            suggestedArtifacts.push({ groupId: entry.groupId.trim(), artifactId: entry.artifactId.trim() });
        }
    }

    if (value.clarification !== undefined && value.clarification !== null && typeof value.clarification !== 'string') {
        return { ok: false, errors: ['"clarification" must be a string or null.'] };
    }

    const clarification = typeof value.clarification === 'string' ? cleanText(value.clarification) : '';

    // These two are optional, because not every compatible server enforces the schema. Unusable entries are dropped.
    const coveredBy = uniqueBy(
        (Array.isArray(value.coveredBy) ? value.coveredBy as unknown[] : []).flatMap((entry): SuggestedArtifact[] => {
            if (!isRecord(entry) || typeof entry.groupId !== 'string' || typeof entry.artifactId !== 'string') {
                return [];
            }

            const artifact = { groupId: entry.groupId.trim(), artifactId: entry.artifactId.trim() };

            return isValidCoordinatePart(artifact.groupId) && isValidCoordinatePart(artifact.artifactId) ? [artifact] : [];
        }),
        (artifact) => `${artifact.groupId}:${artifact.artifactId}`
    ).slice(0, MAX_SUGGESTED_ARTIFACTS);
    const coveredNote = typeof value.coveredNote === 'string' ? cleanText(value.coveredNote) : '';

    return {
        ok: true,
        value: {
            searchTerms: uniqueBy(
                value.searchTerms.map((term) => term.trim()).filter((term) => term !== ''),
                (term) => (sanitizeSearchTerm(term) ?? term).toLowerCase()
            ).slice(0, MAX_SEARCH_TERMS),
            suggestedArtifacts: uniqueBy(suggestedArtifacts, (artifact) => `${artifact.groupId}:${artifact.artifactId}`).slice(0, MAX_SUGGESTED_ARTIFACTS),
            ...(clarification === '' ? {} : { clarification }),
            ...(coveredBy.length === 0 ? {} : { coveredBy }),
            ...(coveredBy.length === 0 || coveredNote === '' ? {} : { coveredNote })
        }
    };
}

// Malformed names are dropped, because they cannot be real npm packages.
function readPackageNames(value: unknown): SuggestedArtifact[] {
    const names = (Array.isArray(value) ? value as unknown[] : [])
        .flatMap((entry) => typeof entry === 'string' && isRecommendablePackageName(entry.trim()) ? [entry.trim()] : []);

    return [...new Set(names)].slice(0, MAX_SUGGESTED_ARTIFACTS).map((name) => ({ groupId: '', artifactId: name }));
}

// The names are stored as artifacts with an empty group, the way npm packages are kept everywhere else.
export function validateNpmSearchPlan(value: unknown): ValidationResult<SearchPlan> {
    if (!isRecord(value)) {
        return { ok: false, errors: ['The reply must be a JSON object.'] };
    }

    if (!Array.isArray(value.searchTerms) || !value.searchTerms.every((term) => typeof term === 'string')) {
        return { ok: false, errors: ['"searchTerms" must be an array of strings.'] };
    }

    if (!Array.isArray(value.suggestedPackages) || !value.suggestedPackages.every((name) => typeof name === 'string')) {
        return { ok: false, errors: ['"suggestedPackages" must be an array of strings.'] };
    }

    if (value.clarification !== undefined && value.clarification !== null && typeof value.clarification !== 'string') {
        return { ok: false, errors: ['"clarification" must be a string or null.'] };
    }

    const clarification = typeof value.clarification === 'string' ? cleanText(value.clarification) : '';
    const coveredBy = readPackageNames(value.coveredBy);
    const coveredNote = typeof value.coveredNote === 'string' ? cleanText(value.coveredNote) : '';

    return {
        ok: true,
        value: {
            searchTerms: uniqueBy(
                value.searchTerms.map((term) => term.trim()).filter((term) => term !== ''),
                (term) => (sanitizeSearchTerm(term) ?? term).toLowerCase()
            ).slice(0, MAX_SEARCH_TERMS),
            suggestedArtifacts: readPackageNames(value.suggestedPackages),
            ...(clarification === '' ? {} : { clarification }),
            ...(coveredBy.length === 0 ? {} : { coveredBy }),
            ...(coveredBy.length === 0 || coveredNote === '' ? {} : { coveredNote })
        }
    };
}

export function createRankingValidator(candidateIds: ReadonlySet<string>): (value: unknown) => ValidationResult<Ranking> {
    return (value) => {
        if (!isRecord(value)) {
            return { ok: false, errors: ['The reply must be a JSON object.'] };
        }

        if (typeof value.summary !== 'string') {
            return { ok: false, errors: ['"summary" must be a string.'] };
        }

        if (!Array.isArray(value.recommendations)) {
            return { ok: false, errors: ['"recommendations" must be an array.'] };
        }

        const errors: string[] = [];
        const picks: RankedPick[] = [];
        const seen = new Set<string>();

        for (const entry of value.recommendations) {
            if (!isRecord(entry) || typeof entry.id !== 'string') {
                errors.push('Every recommendation needs an "id" that is a string.');
                continue;
            }

            const id = entry.id.trim();

            if (!candidateIds.has(id)) {
                errors.push(`"${cleanText(id).slice(0, 40)}" is not one of the candidate ids. Choose only from the candidates listed.`);
                continue;
            }

            if (seen.has(id)) {
                errors.push(`"${id}" is listed more than once.`);
                continue;
            }

            if (typeof entry.reason !== 'string' || cleanText(entry.reason) === '') {
                errors.push(`"${id}" needs a reason.`);
                continue;
            }

            if (!(DEPENDENCY_SCOPES as readonly unknown[]).includes(entry.scope)) {
                errors.push(`"${id}" needs a "scope" of ${DEPENDENCY_SCOPES.join(', ')}.`);
                continue;
            }

            if (!(CONFIDENCE_LEVELS as readonly unknown[]).includes(entry.confidence)) {
                errors.push(`"${id}" needs a "confidence" of ${CONFIDENCE_LEVELS.join(', ')}.`);
                continue;
            }

            const tradeoffs = typeof entry.tradeoffs === 'string' ? cleanText(entry.tradeoffs) : '';

            seen.add(id);
            picks.push({
                id,
                scope: entry.scope as DependencyScope,
                reason: cleanText(entry.reason),
                ...(tradeoffs === '' ? {} : { tradeoffs }),
                confidence: entry.confidence as Confidence
            });
        }

        if (errors.length > 0) {
            return { ok: false, errors };
        }

        return { ok: true, value: { summary: cleanText(value.summary), picks: picks.slice(0, MAX_RECOMMENDATIONS) } };
    };
}
