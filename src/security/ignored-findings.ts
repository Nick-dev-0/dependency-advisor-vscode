import type { StateStore } from '../ai/ai-consent';
import type { VulnerabilityReport } from './vulnerability-check';

const STATE_KEY = 'dependencyAdvisor.ignoredFindings';
export const MAX_IGNORED_FINDINGS = 500;

// One vulnerability of one library, which the person decided to accept. It applies to every version of the library.
export interface IgnoredFinding {
    groupId: string;
    artifactId: string;
    id: string;
}

export function findingKey(finding: IgnoredFinding): string {
    return `${finding.groupId}:${finding.artifactId}:${finding.id}`;
}

function isFinding(value: unknown): value is IgnoredFinding {
    const finding = value as Partial<IgnoredFinding> | null;

    return typeof finding === 'object' && finding !== null
        && typeof finding.groupId === 'string' && typeof finding.artifactId === 'string' && typeof finding.id === 'string';
}

export class IgnoredFindings {
    public onChange: (() => void) | undefined;

    public constructor(private readonly state: StateStore) {}

    public list(): IgnoredFinding[] {
        const stored = this.state.get<unknown>(STATE_KEY, []);

        return Array.isArray(stored) ? stored.filter(isFinding) : [];
    }

    public async add(findings: readonly IgnoredFinding[]): Promise<void> {
        const all = new Map([...this.list(), ...findings].map((finding) => [findingKey(finding), finding]));

        await this.state.update(STATE_KEY, [...all.values()].slice(-MAX_IGNORED_FINDINGS));
        this.onChange?.();
    }

    public async remove(findings: readonly IgnoredFinding[]): Promise<void> {
        const removed = new Set(findings.map(findingKey));

        await this.state.update(STATE_KEY, this.list().filter((finding) => !removed.has(findingKey(finding))));
        this.onChange?.();
    }
}

// Takes the ignored vulnerabilities out of a report, and counts how many there were.
export function withoutIgnored(report: VulnerabilityReport, ignored: readonly IgnoredFinding[]): { report: VulnerabilityReport; hidden: number } {
    const keys = new Set(ignored.map(findingKey));
    let hidden = 0;
    const checks = report.checks.map((check) => {
        if (check.status !== 'checked') {
            return check;
        }

        const { groupId, artifactId } = check.coordinate;
        const vulnerabilities = check.vulnerabilities.filter((info) => !keys.has(findingKey({ groupId, artifactId, id: info.id })));

        hidden += check.vulnerabilities.length - vulnerabilities.length;

        return { ...check, vulnerabilities };
    });

    return { report: { checks }, hidden };
}
