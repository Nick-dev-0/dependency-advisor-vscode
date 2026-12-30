import type { ProjectContext, ProjectDependencyNode } from '../models/project-context';
import { isCheckableCoordinate } from '../security/osv-client';

// Builds a CycloneDX 1.6 document, https://cyclonedx.org/docs/1.6/json/. The package URLs follow
// https://github.com/package-url/purl-spec.

const ROOT_REF = 'project';

// Exact identifiers that may be written as SPDX ones. Anything else is kept as a name, which is always allowed.
const SPDX_IDS = new Set([
    '0BSD', 'AGPL-3.0-only', 'AGPL-3.0-or-later', 'Apache-1.1', 'Apache-2.0', 'Artistic-2.0', 'BlueOak-1.0.0',
    'BSD-2-Clause', 'BSD-3-Clause', 'BSL-1.0', 'CC0-1.0', 'CC-BY-3.0', 'CC-BY-4.0', 'CDDL-1.0', 'CDDL-1.1', 'EPL-1.0',
    'EPL-2.0', 'GPL-2.0-only', 'GPL-2.0-or-later', 'GPL-3.0-only', 'GPL-3.0-or-later', 'ISC', 'LGPL-2.1-only',
    'LGPL-2.1-or-later', 'LGPL-3.0-only', 'LGPL-3.0-or-later', 'MIT', 'MIT-0', 'MPL-1.1', 'MPL-2.0', 'Python-2.0',
    'Unlicense', 'WTFPL', 'Zlib',
    // Older identifiers that are still on the SPDX list and common in packages.
    'AGPL-3.0', 'GPL-2.0', 'GPL-3.0', 'LGPL-2.1', 'LGPL-3.0'
]);

type CycloneDxScope = 'required' | 'optional' | 'excluded';
type LicenseChoice = { license: { id: string } | { name: string } } | { expression: string };

interface Component {
    type: 'application' | 'library';
    'bom-ref': string;
    group?: string;
    name: string;
    version?: string;
    scope?: CycloneDxScope;
    purl?: string;
    licenses?: LicenseChoice[];
}

export interface SbomOptions {
    // Licenses that are already known, by groupId:artifactId@version.
    licenses?: ReadonlyMap<string, readonly string[]>;
    projectLicenses?: readonly string[];
    toolVersion: string;
    serialNumber: string;
    timestamp: string;
}

export interface Sbom {
    document: Record<string, unknown>;
    componentCount: number;
    // False when only the dependencies written in the project could be listed.
    complete: boolean;
}

// The most needed use of a library decides its scope.
const SCOPE_RANK: Record<CycloneDxScope, number> = { required: 0, optional: 1, excluded: 2 };

function cycloneDxScope(scope: string | undefined): CycloneDxScope {
    return scope === 'test' || scope === 'dev' ? 'excluded' : scope === 'optional' ? 'optional' : 'required';
}

function encode(part: string): string {
    return encodeURIComponent(part).replace(/%3A/g, ':');
}

// npm packages have an empty groupId. Their scope, such as @types, is the namespace.
function packageUrl(groupId: string, artifactId: string, version: string | undefined): string {
    const suffix = version === undefined ? '' : `@${encode(version)}`;

    if (groupId === '') {
        return `pkg:npm/${artifactId.split('/').map(encode).join('/')}${suffix}`;
    }

    // Without a type, a Maven package URL means a jar.
    return `pkg:maven/${encode(groupId)}/${encode(artifactId)}${suffix}`;
}

function licenseChoices(licenses: readonly string[]): LicenseChoice[] {
    if (licenses.length === 1) {
        const words = licenses[0].replace(/[()]/g, ' ').trim().split(/\s+/);
        const isExpression = words.length > 2 && words.every((word, index) => index % 2 === 0 ? SPDX_IDS.has(word) : word === 'OR' || word === 'AND');

        if (isExpression) {
            return [{ expression: licenses[0] }];
        }
    }

    return licenses.map((license) => ({ license: SPDX_IDS.has(license) ? { id: license } : { name: license } }));
}

export function createSbom(projectContext: ProjectContext, options: SbomOptions): Sbom {
    const components = new Map<string, Component>();
    const edges = new Map<string, Set<string>>([[ROOT_REF, new Set()]]);

    const add = (node: { groupId: string; artifactId: string; version?: string; scope?: string }, parent: string): string => {
        // A version the build file leaves to a property is not a version, so it is left out.
        const version = node.version !== undefined && isCheckableCoordinate({ groupId: node.groupId, artifactId: node.artifactId, version: node.version })
            ? node.version
            : undefined;
        const ref = packageUrl(node.groupId, node.artifactId, version);
        const scope = cycloneDxScope(node.scope);
        const known = components.get(ref);

        if (known === undefined) {
            const slash = node.groupId === '' && node.artifactId.startsWith('@') ? node.artifactId.indexOf('/') : -1;
            const group = node.groupId !== '' ? node.groupId : slash > 0 ? node.artifactId.slice(0, slash) : undefined;
            const licenses = options.licenses?.get(`${node.groupId}:${node.artifactId}@${node.version ?? ''}`) ?? [];

            components.set(ref, {
                type: 'library',
                'bom-ref': ref,
                ...(group === undefined ? {} : { group }),
                name: slash > 0 ? node.artifactId.slice(slash + 1) : node.artifactId,
                ...(version === undefined ? {} : { version }),
                scope,
                purl: ref,
                ...(licenses.length === 0 ? {} : { licenses: licenseChoices(licenses) })
            });
            edges.set(ref, new Set());
        } else if (known.scope !== undefined && SCOPE_RANK[scope] < SCOPE_RANK[known.scope]) {
            known.scope = scope;
        }

        edges.get(parent)?.add(ref);

        return ref;
    };

    const walk = (nodes: readonly ProjectDependencyNode[], parent: string): void => {
        for (const node of nodes) {
            walk(node.children ?? [], add(node, parent));
        }
    };

    const tree = projectContext.dependencyTree;

    if (tree === undefined) {
        projectContext.declaredDependencies.forEach((dependency) => add(dependency, ROOT_REF));
    } else {
        walk(tree.children ?? [], ROOT_REF);
    }

    const { groupId, name } = projectContext.project;
    const projectLicenses = options.projectLicenses ?? [];
    const project: Component = {
        type: 'application',
        'bom-ref': ROOT_REF,
        ...(groupId === undefined ? {} : { group: groupId }),
        name,
        ...(projectLicenses.length === 0 ? {} : { licenses: licenseChoices(projectLicenses) })
    };

    return {
        document: {
            $schema: 'http://cyclonedx.org/schema/bom-1.6.schema.json',
            bomFormat: 'CycloneDX',
            specVersion: '1.6',
            serialNumber: options.serialNumber,
            version: 1,
            metadata: {
                timestamp: options.timestamp,
                tools: { components: [{ type: 'application', name: 'Dependency Advisor', version: options.toolVersion }] },
                component: project
            },
            components: [...components.values()],
            dependencies: [...edges].map(([ref, dependsOn]) => ({ ref, dependsOn: [...dependsOn] })),
            ...(tree === undefined ? { compositions: [{ aggregate: 'incomplete', dependencies: [ROOT_REF] }] } : {})
        },
        componentCount: components.size,
        complete: tree !== undefined
    };
}
