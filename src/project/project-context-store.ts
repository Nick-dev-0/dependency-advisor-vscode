import type { BuildTool, ProjectContext } from '../models/project-context';

export class ProjectContextStore {
    private projectContexts = new Map<string, ProjectContext>();

    public replace(projectContexts: ReadonlyMap<string, ProjectContext>): void {
        this.projectContexts = new Map(projectContexts);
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

        return (['maven', 'gradle'] as const).filter((buildTool) => found.has(buildTool));
    }

    public clear(): void {
        this.projectContexts.clear();
    }
}
