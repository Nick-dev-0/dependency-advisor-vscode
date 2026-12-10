export interface MavenDependency {
    groupId: string;
    artifactId: string;
    version?: string;
    scope?: string;
    type?: string;
    classifier?: string;
}

export interface MavenResolvedArtifact extends MavenDependency {
    type: string;
    version: string;
    scope: string;
    filePath?: string;
    optional?: boolean;
}

export interface MavenManagedDependency {
    groupId: string;
    artifactId: string;
    version?: string;
    scope?: string;
    type?: string;
    classifier?: string;
}

export interface MavenParent {
    groupId: string;
    artifactId: string;
    version: string;
    relativePath?: string;
}

export interface MavenJavaCompilerSettings {
    release?: string;
    source?: string;
    target?: string;
}

export interface MavenJavaCompatibility {
    properties?: MavenJavaCompilerSettings;
    compilerPlugin?: MavenJavaCompilerSettings;
    compilerPluginManagement?: MavenJavaCompilerSettings;
}

export interface MavenProject {
    modelVersion: string;
    groupId?: string;
    artifactId: string;
    version?: string;
    parent?: MavenParent;
    dependencies: MavenDependency[];
    managedDependencies: MavenManagedDependency[];
    javaCompatibility?: MavenJavaCompatibility;
}

export interface MavenDependencyVersionSelection {
    version: string | undefined;
    source: 'declared' | 'managed' | 'unresolved';
}

export interface MavenDependencyAnalysis {
    declaredDependency: MavenDependency;
    versionSelection: MavenDependencyVersionSelection;
    resolvedDependency?: MavenDependencyTreeNode;
    transitiveDependencies?: MavenTransitiveDependencyAnalysis[];
}

export interface MavenDependencyTreeNode extends MavenDependency {
    optional?: string;
    children?: MavenDependencyTreeNode[];
}

export interface MavenTransitiveDependencyAnalysis {
    dependencyPath: MavenDependencyTreeNode[];
}