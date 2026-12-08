import type { MavenProjectContext } from '../models/maven-project-context';

export class MavenProjectContextStore {
    private projectContexts = new Map<string, MavenProjectContext>();

    public replace(projectContexts: ReadonlyMap<string, MavenProjectContext>): void {
        this.projectContexts = new Map(projectContexts);
    }

    public getAll(): ReadonlyMap<string, MavenProjectContext> {
        return new Map(this.projectContexts);
    }

    public clear(): void {
        this.projectContexts.clear();
    }
}