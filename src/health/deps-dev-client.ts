import { isValidCoordinatePart, isValidVersionText } from '../recommend/candidate-retrieval';

export const DEPS_DEV_HOST = 'api.deps.dev';
export const DEFAULT_DEPS_DEV_TIMEOUT_MS = 8_000;
export const DEFAULT_MAX_DEPS_DEV_BYTES = 1_000_000;

const MAX_TEXT_LENGTH = 120;
const MAX_LICENSES = 4;
const PROJECT_ID = /^(?:github\.com|gitlab\.com|bitbucket\.org)\/[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

export class DepsDevError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'DepsDevError';
    }
}

export interface DepsDevVersion {
    licenses: string[];
    deprecated: boolean;
    deprecatedReason?: string;
    // The source repositories the version is linked to, such as github.com/owner/name.
    projectIds: string[];
}

export interface DepsDevScorecard {
    score: number;
    date?: string;
}

export interface DepsDevProject {
    stars?: number;
    openIssues?: number;
    scorecard?: DepsDevScorecard;
}

export interface DepsDevLookup {
    // Both return undefined when deps.dev has no record.
    getVersion(groupId: string, artifactId: string, version: string, signal?: AbortSignal): Promise<DepsDevVersion | undefined>;
    getProject(projectId: string, signal?: AbortSignal): Promise<DepsDevProject | undefined>;
}

function isProjectId(value: string): boolean {
    return PROJECT_ID.test(value) && !value.split('/').some((part) => part === '.' || part === '..');
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function cleanText(value: unknown): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }

    const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();

    if (cleaned.length === 0) {
        return undefined;
    }

    return cleaned.length > MAX_TEXT_LENGTH ? `${cleaned.slice(0, MAX_TEXT_LENGTH - 3)}...` : cleaned;
}

function readCount(value: unknown): number | undefined {
    const count = typeof value === 'string' && /^\d{1,10}$/.test(value) ? Number(value) : value;

    return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}

export function parseVersion(raw: unknown): DepsDevVersion | undefined {
    if (!isRecord(raw)) {
        return undefined;
    }

    const licenses = Array.isArray(raw.licenses)
        ? [...new Set(raw.licenses.map(cleanText).filter((license): license is string => license !== undefined))].slice(0, MAX_LICENSES)
        : [];
    const related = Array.isArray(raw.relatedProjects) ? raw.relatedProjects.filter(isRecord) : [];
    const sourceFirst = [...related].sort((left, right) => Number(right.relationType === 'SOURCE_REPO') - Number(left.relationType === 'SOURCE_REPO'));
    const projectIds = [...new Set(sourceFirst
        .map((entry) => (isRecord(entry.projectKey) && typeof entry.projectKey.id === 'string' ? entry.projectKey.id : undefined))
        .filter((id): id is string => id !== undefined && isProjectId(id)))];
    const reason = cleanText(raw.deprecatedReason);

    return {
        licenses,
        deprecated: raw.isDeprecated === true,
        ...(reason === undefined ? {} : { deprecatedReason: reason }),
        projectIds
    };
}

export function parseProject(raw: unknown): DepsDevProject | undefined {
    if (!isRecord(raw)) {
        return undefined;
    }

    const stars = readCount(raw.starsCount);
    const openIssues = readCount(raw.openIssuesCount);
    const card = isRecord(raw.scorecard) ? raw.scorecard : undefined;
    const score = card !== undefined && typeof card.overallScore === 'number' && Number.isFinite(card.overallScore) && card.overallScore >= 0 && card.overallScore <= 10
        ? Math.round(card.overallScore * 10) / 10
        : undefined;
    const date = typeof card?.date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(card.date) ? card.date.slice(0, 10) : undefined;

    return {
        ...(stars === undefined ? {} : { stars }),
        ...(openIssues === undefined ? {} : { openIssues }),
        ...(score === undefined ? {} : { scorecard: { score, ...(date === undefined ? {} : { date }) } })
    };
}

export class DepsDevClient implements DepsDevLookup {
    public constructor(
        private readonly fetchImplementation: typeof fetch = fetch,
        private readonly timeoutMs: number = DEFAULT_DEPS_DEV_TIMEOUT_MS,
        private readonly maxBytes: number = DEFAULT_MAX_DEPS_DEV_BYTES
    ) {}

    public async getVersion(groupId: string, artifactId: string, version: string, signal?: AbortSignal): Promise<DepsDevVersion | undefined> {
        if (!isValidCoordinatePart(groupId) || !isValidCoordinatePart(artifactId) || !isValidVersionText(version)) {
            return undefined;
        }

        const raw = await this.get(`/v3/systems/maven/packages/${encodeURIComponent(`${groupId}:${artifactId}`)}/versions/${encodeURIComponent(version)}`, signal);

        return raw === undefined ? undefined : parseVersion(raw);
    }

    public async getProject(projectId: string, signal?: AbortSignal): Promise<DepsDevProject | undefined> {
        if (!isProjectId(projectId)) {
            return undefined;
        }

        const raw = await this.get(`/v3/projects/${encodeURIComponent(projectId)}`, signal);

        return raw === undefined ? undefined : parseProject(raw);
    }

    private async get(path: string, userSignal: AbortSignal | undefined): Promise<unknown> {
        const timeout = AbortSignal.timeout(this.timeoutMs);
        const signal = userSignal === undefined ? timeout : AbortSignal.any([userSignal, timeout]);

        try {
            const response = await this.fetchImplementation(`https://${DEPS_DEV_HOST}${path}`, { method: 'GET', headers: { accept: 'application/json' }, redirect: 'error', signal });

            if (response.status === 404) {
                await response.body?.cancel();

                return undefined;
            }

            if (response.status === 429) {
                await response.body?.cancel();
                throw new DepsDevError('deps.dev is limiting requests right now. Try again in a minute.');
            }

            if (!response.ok) {
                await response.body?.cancel();
                throw new DepsDevError(`deps.dev returned HTTP ${response.status}.`);
            }

            const text = await this.readLimitedText(response);

            try {
                return JSON.parse(text) as unknown;
            } catch {
                throw new DepsDevError('deps.dev sent an answer that could not be read.');
            }
        } catch (error) {
            if (error instanceof DepsDevError) {
                throw error;
            }

            if (userSignal?.aborted) {
                throw new DepsDevError('The check was cancelled.');
            }

            if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
                throw new DepsDevError(`deps.dev took longer than ${Number((this.timeoutMs / 1000).toFixed(1))} seconds to answer.`);
            }

            throw new DepsDevError('deps.dev could not be reached.');
        }
    }

    private async readLimitedText(response: Response): Promise<string> {
        const declared = Number(response.headers.get('content-length'));

        if (Number.isFinite(declared) && declared > this.maxBytes) {
            await response.body?.cancel();
            throw new DepsDevError('deps.dev sent more data than expected.');
        }

        if (response.body === null) {
            return '';
        }

        const reader = response.body.getReader();
        const chunks: Buffer[] = [];
        let received = 0;

        for (;;) {
            const { done, value } = await reader.read();

            if (done) {
                break;
            }

            received += value.byteLength;

            if (received > this.maxBytes) {
                await reader.cancel();
                throw new DepsDevError('deps.dev sent more data than expected.');
            }

            chunks.push(Buffer.from(value));
        }

        return Buffer.concat(chunks).toString('utf8');
    }
}
