const CANDIDATE_ID = /\bc\d+\b/gi;

/**
 * The model chooses candidates by an internal id such as c2. People never see those ids,
 * so any id that slips into the model's own sentences is replaced with the artifact name.
 * Ids that do not belong to a candidate are left alone, because they may be ordinary words.
 */
export function replaceCandidateIds(text: string, namesById: ReadonlyMap<string, string>): string {
    return text.replace(CANDIDATE_ID, (match) => namesById.get(match.toLowerCase()) ?? match);
}

/**
 * Gives every candidate a short readable name. The artifact id is used on its own unless two
 * candidates share it, in which case the group id is added so the names stay distinct.
 */
export function createCandidateNames(candidates: ReadonlyArray<{ id: string; groupId: string; artifactId: string }>): Map<string, string> {
    const counts = new Map<string, number>();

    for (const candidate of candidates) {
        counts.set(candidate.artifactId, (counts.get(candidate.artifactId) ?? 0) + 1);
    }

    return new Map(candidates.map((candidate) => [
        candidate.id,
        (counts.get(candidate.artifactId) ?? 0) > 1 ? `${candidate.groupId}:${candidate.artifactId}` : candidate.artifactId
    ]));
}
