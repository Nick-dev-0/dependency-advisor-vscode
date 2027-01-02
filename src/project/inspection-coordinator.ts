import type { BuildTool } from '../models/project-context';
import { BUILD_TOOLS } from './build-tool-choice';
import type { ProjectContextStore } from './project-context-store';

export interface InspectionRequest {
    // The build tools that are needed. All of them when left out.
    buildTools?: readonly BuildTool[];
    // Inspect again even when the projects were read before.
    force?: boolean;
    // Passed on so the person can be told what was found.
    showCompletionMessage?: boolean;
    // Set for an inspection nobody asked for, which shows no messages.
    quiet?: boolean;
}

// False when the inspection was cancelled. Build tools in retry could not be read, so the next request reads them again.
export type InspectionOutcome = boolean | { retry: readonly BuildTool[] };

export type InspectBuildTools = (buildTools: BuildTool[], showCompletionMessage: boolean, quiet: boolean) => Promise<InspectionOutcome>;

/**
 * Decides what still has to be inspected. Build tools are tracked one by one, so reading
 * Gradle does not repeat Maven and a change to a pom.xml does not repeat Gradle.
 * Only one inspection runs at a time.
 */
export class InspectionCoordinator {
    private readonly completed = new Set<BuildTool>();
    private readonly revisions: Record<BuildTool, number> = { maven: 0, gradle: 0, npm: 0 };
    private running: { promise: Promise<boolean>; buildTools: readonly BuildTool[]; quiet: boolean } | undefined;

    public constructor(
        private readonly store: ProjectContextStore,
        private readonly inspect: InspectBuildTools,
        // Called when a build file changed while the inspection ran, so its results were thrown away.
        private readonly discarded: () => void
    ) {}

    // A build file changed. The projects of that build tool are forgotten, or all of them without a build tool.
    public invalidate(buildTool?: BuildTool): void {
        for (const tool of buildTool === undefined ? BUILD_TOOLS : [buildTool]) {
            this.revisions[tool]++;
            this.completed.delete(tool);
            this.store.clearBuildTool(tool);
        }
    }

    public async ensure(request: InspectionRequest = {}): Promise<boolean> {
        const wanted = request.buildTools ?? BUILD_TOOLS;
        // The build tools that a run which was already going has just read, so a forced request does not repeat them.
        const justRead = new Set<BuildTool>();

        while (this.running !== undefined) {
            const { promise, buildTools, quiet } = this.running;
            const succeeded = await promise;

            // A background read shows no messages, so it does not answer for a request somebody made.
            if (quiet && request.quiet !== true) {
                // The owner of the run only clears it after this, so it is cleared here as well.
                if (this.running?.promise === promise) {
                    this.running = undefined;
                }

                continue;
            }

            buildTools.forEach((tool) => justRead.add(tool));

            // A run that failed or was cancelled for the build tools that are needed is not asked again straight away.
            if (!succeeded && buildTools.some((tool) => wanted.includes(tool) && !this.completed.has(tool))) {
                return false;
            }
        }

        const pending = wanted.filter((tool) => !justRead.has(tool) && (request.force === true || !this.completed.has(tool)));

        if (pending.length === 0) {
            return true;
        }

        const quiet = request.quiet === true;
        const run = { promise: this.run(pending, request.showCompletionMessage === true, quiet), buildTools: pending, quiet };

        this.running = run;

        try {
            return await run.promise;
        } finally {
            if (this.running === run) {
                this.running = undefined;
            }
        }
    }

    private async run(pending: BuildTool[], showCompletionMessage: boolean, quiet: boolean): Promise<boolean> {
        const revisionsAtStart = { ...this.revisions };

        pending.forEach((tool) => this.completed.delete(tool));

        const outcome = await this.inspect(pending, showCompletionMessage, quiet);

        if (outcome === false) {
            return false;
        }

        const retry: readonly BuildTool[] = outcome === true ? [] : outcome.retry;

        // A build tool whose file changed during the run is read again next time. The others are fine.
        const changed = pending.filter((tool) => this.revisions[tool] !== revisionsAtStart[tool]);

        pending.filter((tool) => !changed.includes(tool) && !retry.includes(tool)).forEach((tool) => this.completed.add(tool));

        if (changed.length > 0) {
            changed.forEach((tool) => this.store.clearBuildTool(tool));
            if (!quiet) {
                this.discarded();
            }

            return false;
        }

        return true;
    }
}
