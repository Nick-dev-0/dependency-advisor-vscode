// The parts of the automatic vulnerability check that do not need VS Code.
import type { BuildTool } from '../models/project-context';

export type CheckStatus =
    | { kind: 'hidden' }
    // Nothing was sent yet, or automatic checks are off and there is no remembered answer.
    | { kind: 'not-checked' }
    | { kind: 'checking' }
    | { kind: 'failed' }
    // Build files changed since the projects were read.
    | { kind: 'outdated' }
    | { kind: 'checked'; vulnerable: number; unknown: number; outdated: boolean };

export interface StatusText {
    text: string;
    tooltip: string;
    attention: boolean;
}

export function describeStatus(status: CheckStatus): StatusText | undefined {
    const plain = (text: string, tooltip: string, attention = false): StatusText => ({ text, tooltip: `Dependency Advisor. ${tooltip}`, attention });

    switch (status.kind) {
        case 'hidden':
            return undefined;
        case 'not-checked':
            return plain('$(shield) Not checked', 'Click to check for known vulnerabilities.');
        case 'checking':
            return plain('$(sync~spin) Checking', 'Checking for known vulnerabilities.');
        case 'failed':
            return plain('$(shield) Check failed', 'The vulnerability check could not be completed. Click to try again.');
        case 'outdated':
            return plain('$(shield) Check again', 'Your build files changed. Click to check for known vulnerabilities.');
        case 'checked': {
            const { vulnerable, unknown, outdated } = status;
            const changed = outdated ? ' Some build files changed since. Click to check again.' : ' Click to see the results.';
            const missed = unknown > 0 ? ` ${unknown} could not be checked.` : '';

            if (vulnerable > 0) {
                return plain(`$(warning) ${vulnerable} vulnerable`,
                    `${vulnerable} ${vulnerable === 1 ? 'library has' : 'libraries have'} known vulnerabilities.${missed}${changed}`, true);
            }

            return unknown > 0
                ? plain('$(shield) Partly checked', `No known vulnerabilities were found in the ones that could be checked.${missed}${changed}`)
                : plain('$(shield) No known vulnerabilities', `None of the checked libraries have known vulnerabilities.${changed}`);
        }
    }
}

// Remembers for which build tools the files changed since their projects were read.
export class OutdatedBuildTools {
    private readonly changes = new Map<BuildTool, number>();
    private readonly withProjects = new Set<BuildTool>();
    private readonly outdated = new Set<BuildTool>();

    public get any(): boolean {
        return this.outdated.size > 0;
    }

    public changed(buildTool: BuildTool): void {
        this.changes.set(buildTool, (this.changes.get(buildTool) ?? 0) + 1);

        if (this.withProjects.has(buildTool)) {
            this.outdated.add(buildTool);
        }
    }

    // Call when a read starts. Call the result with the build tools that have projects once it is done.
    public reading(buildTools: readonly BuildTool[]): (found: readonly BuildTool[]) => void {
        const before = new Map(buildTools.map((buildTool) => [buildTool, this.changes.get(buildTool) ?? 0]));

        return (found) => {
            for (const [buildTool, changes] of before) {
                const has = found.includes(buildTool);
                const changedSince = (this.changes.get(buildTool) ?? 0) !== changes;

                if (has) {
                    this.withProjects.add(buildTool);
                } else {
                    this.withProjects.delete(buildTool);
                }

                if (!changedSince) {
                    this.outdated.delete(buildTool);
                } else if (has) {
                    this.outdated.add(buildTool);
                }
            }
        };
    }
}

// Runs a little after the last request, never twice at once, and once more when asked during a run.
export function createRunner(run: () => Promise<void>, delayMs: number): { request: () => void; dispose: () => void } {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    let again = false;
    let disposed = false;

    const start = async (): Promise<void> => {
        if (running) {
            again = true;
            return;
        }

        running = true;

        try {
            await run();
        } finally {
            running = false;

            if (again) {
                again = false;
                request();
            }
        }
    };

    const request = (): void => {
        if (!disposed) {
            clearTimeout(timer);
            timer = setTimeout(() => void start(), delayMs);
        }
    };

    return {
        request,
        dispose: () => {
            disposed = true;
            clearTimeout(timer);
        }
    };
}
