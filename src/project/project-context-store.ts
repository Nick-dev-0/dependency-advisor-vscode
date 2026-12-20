import type { ProjectContext } from '../models/project-context';

export class ProjectContextStore {
    private projectContexts = new Map<string, ProjectContext>();

    public replace(projectContexts: ReadonlyMap<string, ProjectContext>): void {
        this.projectContexts = new Map(projectContexts);
    }

    public getAll(): ReadonlyMap<string, ProjectContext> {
        return new Map(this.projectContexts);
    }

    public clear(): void {
        this.projectContexts.clear();
    }
}
