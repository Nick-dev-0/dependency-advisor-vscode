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
}

export type InspectBuildTools = (buildTools: BuildTool[], showCompletionMessage: boolean) => Promise<boolean>;

/**
 * Decides what still has to be inspected. Build tools are tracked one by one, so reading
 * Gradle does not repeat Maven and a change to a pom.xml does not repeat Gradle.
 * Only one inspection runs at a time.
 */
export class InspectionCoordinator {
    private readonly completed = new Set<BuildTool>();
    private readonly revisions: Record<BuildTool, number> = { maven: 0, gradle: 0 };
    private running: Promise<boolean> | undefined;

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
        let force = request.force === true;

        // A run that is already going decides the outcome for everyone who asked while it ran.
        while (this.running !== undefined) {
            if (!await this.running) {
                return false;
            }

            force = false;
        }

        const wanted = request.buildTools ?? BUILD_TOOLS;
        const pending = force ? [...wanted] : wanted.filter((tool) => !this.completed.has(tool));

        if (pending.length === 0) {
            return true;
        }

        const run = this.run(pending, request.showCompletionMessage === true);

        this.running = run;

        try {
            return await run;
        } finally {
            if (this.running === run) {
                this.running = undefined;
            }
        }
    }

    private async run(pending: BuildTool[], showCompletionMessage: boolean): Promise<boolean> {
        const revisionsAtStart = { ...this.revisions };

        pending.forEach((tool) => this.completed.delete(tool));

        if (!await this.inspect(pending, showCompletionMessage)) {
            return false;
        }

        const changed = pending.filter((tool) => this.revisions[tool] !== revisionsAtStart[tool]);

        if (changed.length > 0) {
            changed.forEach((tool) => this.store.clearBuildTool(tool));
            this.discarded();

            return false;
        }

        pending.forEach((tool) => this.completed.add(tool));

        return true;
    }
}
