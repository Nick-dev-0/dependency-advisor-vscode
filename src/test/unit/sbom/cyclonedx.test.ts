import * as assert from 'node:assert/strict';
import type { ProjectContext } from '../../../models/project-context';
import { createSbom } from '../../../sbom/cyclonedx';

const OPTIONS = { toolVersion: '0.0.1', serialNumber: 'urn:uuid:3e671687-395b-41f5-a30f-a58921a69b79', timestamp: '2026-12-30T00:00:00.000Z' };

function context(overrides: Partial<ProjectContext>): ProjectContext {
    return {
        buildTool: 'npm',
        project: { name: 'demo' },
        importedPlatforms: [],
        declaredDependencies: [],
        knownDirectDependencies: [],
        managedVersions: new Map(),
        managedDependencyCount: 0,
        javaConfiguration: 'unavailable',
        warnings: [],
        snippetStyle: { buildTool: 'npm' },
        ...overrides
    };
}

type Entry = Record<string, unknown>;

function parts(document: Record<string, unknown>): { components: Entry[]; dependencies: Array<{ ref: string; dependsOn: string[] }> } {
    return document as unknown as { components: Entry[]; dependencies: Array<{ ref: string; dependsOn: string[] }> };
}

suite('CycloneDX export', () => {
    test('writes scoped npm packages with their package URL, scope and license', () => {
        const { document, componentCount, complete } = createSbom(context({
            dependencyTree: {
                groupId: '',
                artifactId: '',
                children: [{ groupId: '', artifactId: '@types/node', version: '22.0.0+build', scope: 'dev' }]
            }
        }), { ...OPTIONS, licenses: new Map([[':@types/node@22.0.0+build', ['MIT']]]), projectLicenses: ['UNLICENSED'] });

        assert.equal(componentCount, 1);
        assert.equal(complete, true);
        assert.deepEqual(parts(document).components[0], {
            type: 'library',
            'bom-ref': 'pkg:npm/%40types/node@22.0.0%2Bbuild',
            group: '@types',
            name: 'node',
            version: '22.0.0+build',
            scope: 'excluded',
            purl: 'pkg:npm/%40types/node@22.0.0%2Bbuild',
            licenses: [{ license: { id: 'MIT' } }]
        });
        assert.deepEqual((document.metadata as { component: Entry }).component.licenses, [{ license: { name: 'UNLICENSED' } }]);
        assert.equal(document.compositions, undefined);
    });

    test('lists a shared library once, with every link to it and the most needed scope', () => {
        const shared = { groupId: 'org.demo', artifactId: 'shared', version: '1.0' };
        const { document, componentCount } = createSbom(context({
            buildTool: 'maven',
            dependencyTree: {
                groupId: 'org.demo',
                artifactId: 'app',
                children: [
                    { groupId: 'org.demo', artifactId: 'testing', version: '2.0', scope: 'test', children: [{ ...shared, scope: 'test' }] },
                    { groupId: 'org.demo', artifactId: 'web', version: '3.0', scope: 'compile', children: [{ ...shared, scope: 'compile' }] }
                ]
            }
        }), OPTIONS);
        const { components, dependencies } = parts(document);
        const ref = 'pkg:maven/org.demo/shared@1.0';

        assert.equal(componentCount, 3);
        assert.equal(components.find((component) => component['bom-ref'] === ref)?.scope, 'required');
        assert.deepEqual(dependencies.find((entry) => entry.ref === 'project')?.dependsOn, ['pkg:maven/org.demo/testing@2.0', 'pkg:maven/org.demo/web@3.0']);
        assert.equal(dependencies.filter((entry) => entry.dependsOn.includes(ref)).length, 2);
        assert.deepEqual(dependencies.find((entry) => entry.ref === ref)?.dependsOn, []);
    });

    test('says the list is incomplete without a dependency tree and leaves out unresolved versions', () => {
        const { document, complete } = createSbom(context({
            buildTool: 'maven',
            declaredDependencies: [{ groupId: 'org.demo', artifactId: 'web', version: '${web.version}', versionManaged: false }]
        }), OPTIONS);

        assert.equal(complete, false);
        assert.equal(parts(document).components[0].version, undefined);
        assert.equal(parts(document).components[0].purl, 'pkg:maven/org.demo/web');
        assert.deepEqual(document.compositions, [{ aggregate: 'incomplete', dependencies: ['project'] }]);
    });

    test('keeps a license it does not know as a name and a clear choice as an expression', () => {
        const licensesOf = (license: string): unknown => parts(createSbom(context({
            dependencyTree: { groupId: '', artifactId: '', children: [{ groupId: '', artifactId: 'a', version: '1.0.0' }] }
        }), { ...OPTIONS, licenses: new Map([[':a@1.0.0', [license]]]) }).document).components[0].licenses;

        assert.deepEqual(licensesOf('(MIT OR Apache-2.0)'), [{ expression: '(MIT OR Apache-2.0)' }]);
        assert.deepEqual(licensesOf('SEE LICENSE IN LICENSE.txt'), [{ license: { name: 'SEE LICENSE IN LICENSE.txt' } }]);
    });
});
