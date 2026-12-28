import type { BuildTool } from '../models/project-context';
import { BUILD_TOOLS } from './build-tool-choice';

export interface AutomaticInspectionDecision {
    start: boolean;
    showUntrustedNotice: boolean;
}

/**
 * Decides when opening a build file starts an inspection. Each build tool starts one once,
 * so a pom.xml and a build.gradle in the same workspace each ask for their own approval.
 * Nothing is marked as done while the workspace is untrusted, so trust still leads to an inspection.
 */
export class AutomaticInspectionTracker {
    private readonly started = new Set<BuildTool>();
    private untrustedNoticeShown = false;

    public decide(buildTool: BuildTool, trusted: boolean): AutomaticInspectionDecision {
        if (this.started.has(buildTool)) {
            return { start: false, showUntrustedNotice: false };
        }

        // npm projects are only read from their files, so they do not wait for trust.
        if (!trusted && buildTool !== 'npm') {
            const showUntrustedNotice = !this.untrustedNoticeShown;

            this.untrustedNoticeShown = true;

            return { start: false, showUntrustedNotice };
        }

        this.started.add(buildTool);

        return { start: true, showUntrustedNotice: false };
    }

    // An inspection that was asked for by hand covers every build tool.
    public markAllStarted(): void {
        BUILD_TOOLS.forEach((tool) => this.started.add(tool));
    }
}
