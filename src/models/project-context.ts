export type BuildTool = 'maven' | 'gradle' | 'npm';

export interface NpmLicenses {
    // The folder of the lockfile.
    root: string;
    // By name@version. The folder is where the package is installed, relative to root.
    packages: ReadonlyMap<string, { licenses: readonly string[]; folder: string }>;
    // What package.json says about the project itself.
    project: readonly string[];
    // Set for pnpm and Yarn. The folders whose node_modules are searched, since their lockfiles do not say where a package is.
    installedFolders?: readonly string[];
    // Set for Yarn 2 and newer. Folders with the zips of the packages, for those that are not in node_modules.
    archiveFolders?: readonly string[];
}

// A dependency tree entry. The Maven tree node type fits this shape, so Maven trees can be used as they are.
export interface ProjectDependencyNode {
    groupId: string;
    artifactId: string;
    version?: string;
    scope?: string;
    children?: ProjectDependencyNode[];
}

export interface ProjectCoordinate {
    groupId?: string;
    artifactId: string;
    version?: string;
}

// A dependency the project declares itself.
export interface DeclaredProjectDependency {
    groupId: string;
    artifactId: string;
    version?: string;
    scope?: string;
    // True when the version comes from a BOM, a platform or a dependency management section and is not written next to the dependency.
    versionManaged: boolean;
}

// A direct dependency as it can be found in the project, with the version and where that version came from.
export interface KnownDirectDependency {
    groupId: string;
    artifactId: string;
    version?: string;
    versionSource?: string;
}

// How a recommended dependency is written for this project.
export type SnippetStyle =
    | { buildTool: 'maven' }
    | { buildTool: 'gradle'; dsl: 'kotlin' | 'groovy'; versionCatalog: boolean }
    // The same packages can be installed by npm, pnpm or Yarn, which add them with different commands.
    | { buildTool: 'npm'; manager?: 'pnpm' | 'yarn'; workspaceRoot?: boolean };

// A library that other modules of the same build use and this one does not declare.
export interface SiblingDependency {
    groupId: string;
    artifactId: string;
    version: string;
    modules: string[];
}

export interface CatalogLibrary {
    // The part after libs. in a build file.
    accessor: string;
    version?: string;
}

// What the recommendation pipeline needs to know about a project, whatever build tool it uses.
export interface ProjectContext {
    buildTool: BuildTool;
    project: { groupId?: string; name: string };
    parent?: ProjectCoordinate;
    // BOMs for Maven, platforms for Gradle.
    importedPlatforms: ProjectCoordinate[];
    declaredDependencies: DeclaredProjectDependency[];
    knownDirectDependencies: KnownDirectDependency[];
    // The root has the direct dependencies as its children. Missing when the tree could not be read.
    dependencyTree?: ProjectDependencyNode;
    // Versions the build tool manages, keyed by groupId:artifactId. Only versions that are fully resolved are listed.
    managedVersions: ReadonlyMap<string, string>;
    managedDependencyCount: number;
    // Set for npm. The Node versions package.json says the project supports.
    nodeRange?: string;
    javaTargetVersion?: number;
    javaConfiguration: string;
    // Facts that were not available, written as sentences for the person.
    warnings: string[];
    snippetStyle: SnippetStyle;
    // The groupId:artifactId of the modules of this build. They are the person's own code, not libraries.
    ownModules?: readonly string[];
    // Only for builds with several modules.
    siblingDependencies?: SiblingDependency[];
    // Libraries the Gradle version catalog already has, keyed by groupId:artifactId.
    catalogLibraries?: ReadonlyMap<string, CatalogLibrary>;
    // Only npm states licenses in the files that are already read.
    npmLicenses?: NpmLicenses;
}
