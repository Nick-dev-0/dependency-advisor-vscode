import type { BuildTool, ProjectContext } from '../models/project-context';
import { BUILD_TOOLS } from './build-tool-choice';

export class ProjectContextStore {
    private projectContexts = new Map<string, ProjectContext>();

    public replace(projectContexts: ReadonlyMap<string, ProjectContext>): void {
        this.projectContexts = new Map(projectContexts);
    }

    // Replaces the projects of one build tool and leaves the others as they are.
    public replaceBuildTool(buildTool: BuildTool, projectContexts: ReadonlyMap<string, ProjectContext>): void {
        this.clearBuildTool(buildTool);

        for (const [key, projectContext] of projectContexts) {
            this.projectContexts.set(key, projectContext);
        }
    }

    public clearBuildTool(buildTool: BuildTool): void {
        for (const [key, projectContext] of [...this.projectContexts]) {
            if (projectContext.buildTool === buildTool) {
                this.projectContexts.delete(key);
            }
        }
    }

    public add(key: string, projectContext: ProjectContext): void {
        this.projectContexts.set(key, projectContext);
    }

    public getAll(): ReadonlyMap<string, ProjectContext> {
        return new Map(this.projectContexts);
    }

    // The build tools that have at least one inspected project, in a fixed order.
    public getBuildTools(): BuildTool[] {
        const found = new Set([...this.projectContexts.values()].map((projectContext) => projectContext.buildTool));

        return BUILD_TOOLS.filter((buildTool) => found.has(buildTool));
    }

    public clear(): void {
        this.projectContexts.clear();
    }
}
