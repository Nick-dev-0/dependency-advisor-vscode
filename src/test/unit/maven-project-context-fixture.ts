import { createProjectContextFromMaven } from '../../maven/maven-project-adapter';
import { createMavenProjectContext as buildMavenProjectContext } from '../../maven/maven-project-context';
import type { ProjectContext } from '../../models/project-context';

// Builds a project context the way the Maven inspection does, so tests cover the Maven data end to end.
export function createMavenProjectContext(...args: Parameters<typeof buildMavenProjectContext>): ProjectContext {
    return createProjectContextFromMaven(buildMavenProjectContext(...args));
}
