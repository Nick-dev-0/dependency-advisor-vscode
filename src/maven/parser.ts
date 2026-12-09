import { XMLParser } from 'fast-xml-parser';
import type { MavenDependency, MavenManagedDependency, MavenParent, MavenProject, MavenJavaCompilerSettings, MavenJavaCompatibility } from '../models/maven';
import { isMavenDependency, isMavenParent } from './validation';

const xmlParser = new XMLParser({ processEntities: false, parseTagValue: false });

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toArray(value: unknown): unknown[] {
    if (Array.isArray(value)) {
        return value;
    }

    return value === undefined || value === null ? [] : [value];
}

function readSetting(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function readCompilerConfiguration(value: unknown): MavenJavaCompilerSettings | undefined {
    if (!isRecord(value)) {
        return undefined;
    }

    const release = readSetting(value.release);
    const source = readSetting(value.source);
    const target = readSetting(value.target);

    if (release === undefined && source === undefined && target === undefined) {
        return undefined;
    }

    return {
        ...(release === undefined ? {} : { release }),
        ...(source === undefined ? {} : { source }),
        ...(target === undefined ? {} : { target })
    };
}

function readMavenCompilerProperties(properties: unknown): MavenJavaCompilerSettings | undefined {
    if (!isRecord(properties)) {
        return undefined;
    }

    return readCompilerConfiguration({
        release: properties['maven.compiler.release'],
        source: properties['maven.compiler.source'],
        target: properties['maven.compiler.target']
    });
}

function findMavenCompilerPluginConfiguration(plugins: unknown): MavenJavaCompilerSettings | undefined {
    const compilerPlugin = toArray(plugins).find((plugin) => {
        if (!isRecord(plugin)) {
            return false;
        }

        const groupId = readSetting(plugin.groupId) ?? 'org.apache.maven.plugins';

        return groupId === 'org.apache.maven.plugins'
            && plugin.artifactId === 'maven-compiler-plugin';
    });

    if (!isRecord(compilerPlugin)) {
        return undefined;
    }

    return readCompilerConfiguration(compilerPlugin.configuration);
}

function readMavenJavaCompatibility(project: unknown): MavenJavaCompatibility | undefined {
    if (!isRecord(project)) {
        return undefined;
    }

    const properties = readMavenCompilerProperties(project.properties);

    const build = isRecord(project.build) ? project.build : undefined;
    const plugins = isRecord(build?.plugins) ? build.plugins.plugin : undefined;
    const compilerPlugin = findMavenCompilerPluginConfiguration(plugins);

    const pluginManagement = isRecord(build?.pluginManagement) ? build.pluginManagement : undefined;
    const managedPlugins = isRecord(pluginManagement?.plugins) ? pluginManagement.plugins.plugin : undefined;
    const compilerPluginManagement = findMavenCompilerPluginConfiguration(managedPlugins);

    const javaCompatibility: MavenJavaCompatibility = {};

    if (properties) {
        javaCompatibility.properties = properties;
    }

    if (compilerPlugin) {
        javaCompatibility.compilerPlugin = compilerPlugin;
    }

    if (compilerPluginManagement) {
        javaCompatibility.compilerPluginManagement = compilerPluginManagement;
    }

    return Object.keys(javaCompatibility).length > 0 ? javaCompatibility : undefined;
}

export function parseMavenPom(pomText: string): MavenProject {
    const parsedPom = xmlParser.parse(pomText);
    const project = parsedPom.project;

    let parent: MavenParent | undefined;

    if (project.parent !== undefined) {
        if (!isMavenParent(project.parent)) {
            throw new Error('Invalid Maven parent declaration.');
        }

        parent = project.parent;
    }

    const rawManagedDependencies: unknown = project.dependencyManagement?.dependencies?.dependency;

    const managedDependencyElements = toArray(rawManagedDependencies);

    const managedDependencies: MavenManagedDependency[] = managedDependencyElements
        .filter(isMavenDependency)
        .map((dependency) => ({
            groupId: dependency.groupId,
            artifactId: dependency.artifactId,
            version: dependency.version,
            scope: dependency.scope,
            type: dependency.type,
            classifier: dependency.classifier
        }));

    const rawDependencies: unknown = project.dependencies?.dependency;

    const dependencyElements = toArray(rawDependencies);

    const dependencies: MavenDependency[] = dependencyElements
        .filter(isMavenDependency)
        .map((dependency) => ({
            groupId: dependency.groupId,
            artifactId: dependency.artifactId,
            version: dependency.version,
            scope: dependency.scope,
            type: dependency.type,
            classifier: dependency.classifier
        }));

    const javaCompatibility = readMavenJavaCompatibility(project);

    return {
        modelVersion: project.modelVersion,
        groupId: project.groupId,
        artifactId: project.artifactId,
        version: project.version,
        parent,
        dependencies,
        managedDependencies,
        ...(javaCompatibility === undefined ? {} : { javaCompatibility })
    };
}