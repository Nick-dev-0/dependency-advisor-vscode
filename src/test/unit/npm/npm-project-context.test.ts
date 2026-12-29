import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import type { ProjectDependencyNode } from '../../../models/project-context';
import { parseNpmLockfile, parseNpmManifest } from '../../../npm/npm-lockfile';
import { createNpmProject } from '../../../npm/npm-project-context';
import { collectProjectDependencies } from '../../../security/project-dependencies';

function read(manifest: object, packages: Record<string, object>, projectKey = '') {
    const parsed = parseNpmManifest(JSON.stringify(manifest));
    const lockfile = parseNpmLockfile(JSON.stringify({ lockfileVersion: 3, packages }));

    assert.ok(parsed !== undefined && lockfile.ok);

    return createNpmProject({ manifest: parsed, folderName: 'folder', entries: lockfile.entries, projectKey, lockfileName: 'package-lock.json', lockfileFolder: '/folder' });
}

// Writes a tree as one line per node, indented by its depth.
function lines(node: ProjectDependencyNode | undefined, depth = 0): string[] {
    return (node?.children ?? []).flatMap((child) => [
        `${'  '.repeat(depth)}${child.artifactId}@${child.version ?? ''}${child.scope === undefined ? '' : ` ${child.scope}`}`,
        ...lines(child, depth + 1)
    ]);
}

// A project whose lockfile has the same declarations as its package.json.
function simple(manifest: object, installed: Record<string, object>) {
    return read(manifest, { '': manifest, ...installed });
}

suite('npm lockfile', () => {
    test('refuses old, unknown and broken lockfiles', () => {
        const problem = (text: string) => {
            const lockfile = parseNpmLockfile(text);

            return lockfile.ok ? undefined : lockfile.problem;
        };

        assert.match(problem('{"lockfileVersion":1,"dependencies":{}}') ?? '', /npm 6 or older/);
        assert.match(problem('{"lockfileVersion":4,"packages":{}}') ?? '', /not supported/);
        assert.match(problem('{"lockfileVersion":3}') ?? '', /not supported/);
        assert.match(problem('not json') ?? '', /not valid JSON/);
    });

    test('leaves out names and versions that are not real ones', () => {
        const { context } = simple({ dependencies: { 'ok': '1', '../bad': '1', 'odd': '1' } }, {
            'node_modules/ok': { version: '1.0.0\u001b[31m' },
            'node_modules/odd': { name: 'a b', version: 'latest' }
        });

        assert.deepStrictEqual(lines(context.dependencyTree), ['ok@', 'odd@']);
    });
});

suite('npm project context', () => {
    test('finds nested versions the way Node does', () => {
        const { context } = simple({ name: 'app', dependencies: { debug: '2.6.9', ms: '2.1.3', '@s/a': '1' } }, {
            'node_modules/debug': { version: '2.6.9', dependencies: { ms: '2.0.0' } },
            'node_modules/debug/node_modules/ms': { version: '2.0.0' },
            'node_modules/ms': { version: '2.1.3' },
            'node_modules/@s/a': { version: '1.0.0', dependencies: { ms: '^2' } }
        });

        assert.deepStrictEqual(lines(context.dependencyTree), ['debug@2.6.9', '  ms@2.0.0', 'ms@2.1.3', '@s/a@1.0.0', '  ms@2.1.3']);
        assert.deepStrictEqual(context.warnings, []);
        assert.strictEqual(context.buildTool, 'npm');
        assert.deepStrictEqual(context.declaredDependencies[2], { groupId: '', artifactId: '@s/a', version: '1.0.0', versionManaged: false });
    });

    test('marks what is only for development or optional, and counts shipped packages as shipped', () => {
        const { context, description } = simple({ dependencies: { a: '1' }, devDependencies: { t: '1', shared: '1' }, optionalDependencies: { o: '1' } }, {
            'node_modules/a': { version: '1.0.0', dependencies: { shared: '1' }, optionalDependencies: { extra: '1' } },
            'node_modules/shared': { version: '1.0.0' },
            'node_modules/t': { version: '1.0.0', dependencies: { only: '1' } },
            'node_modules/only': { version: '1.0.0' },
            'node_modules/o': { version: '1.0.0' },
            'node_modules/extra': { version: '1.0.0' }
        });

        assert.deepStrictEqual(lines(context.dependencyTree), ['a@1.0.0', '  shared@1.0.0', '  extra@1.0.0 optional', 'o@1.0.0 optional', 't@1.0.0 dev', '  only@1.0.0 dev', 'shared@1.0.0']);
        assert.strictEqual(context.declaredDependencies.find((dependency) => dependency.artifactId === 't')?.scope, 'dev');
        assert.ok(description.includes('  Dependencies. 4 direct and 6 installed in total, 2 of them only for development.'));
    });

    test('follows peer dependencies and does not warn when an optional one is left out', () => {
        const { context } = simple({ dependencies: { plugin: '1' }, peerDependencies: { absent: '*' } }, {
            'node_modules/plugin': { version: '1.0.0', peerDependencies: { host: '1', gone: '1' } },
            'node_modules/host': { version: '1.0.0', peer: true }
        });

        assert.deepStrictEqual(lines(context.dependencyTree), ['plugin@1.0.0', '  host@1.0.0']);
        assert.deepStrictEqual(context.warnings, []);
    });

    test('uses the real name of an alias', () => {
        const { context, description } = simple({ dependencies: { old: 'npm:ms@2.0.0' } }, {
            'node_modules/old': { name: 'ms', version: '2.0.0' }
        });

        assert.deepStrictEqual(lines(context.dependencyTree), ['ms@2.0.0']);
        assert.strictEqual(context.knownDirectDependencies[0].artifactId, 'ms');
        assert.ok(description.includes('    ms 2.0.0, written as old'));
    });

    test('ends at cycles', () => {
        const { context } = simple({ dependencies: { a: '1' } }, {
            'node_modules/a': { version: '1.0.0', dependencies: { b: '1' } },
            'node_modules/b': { version: '1.0.0', dependencies: { a: '1' } }
        });

        assert.deepStrictEqual(lines(context.dependencyTree), ['a@1.0.0', '  b@1.0.0', '    a@1.0.0']);
    });

    test('keeps a very long chain shallow enough to walk and keeps every package', () => {
        const installed: Record<string, object> = {};

        for (let index = 0; index < 20_000; index++) {
            installed[`node_modules/p${index}`] = { version: '1.0.0', dependencies: { [`p${index + 1}`]: '1' } };
        }

        installed['node_modules/p20000'] = { version: '1.0.0' };

        const { context } = simple({ dependencies: { p0: '1' } }, installed);

        assert.strictEqual(collectProjectDependencies(context).dependencies.length, 20_001);
    });

    test('reads a workspace member and keeps the modules of the person apart', () => {
        const member = { name: 'a', dependencies: { b: '*', ms: '2.0.0' } };
        const { context } = read(member, {
            '': { name: 'root', workspaces: ['packages/*'] },
            'node_modules/a': { resolved: 'packages/a', link: true },
            'node_modules/b': { resolved: 'packages/b', link: true },
            'node_modules/ms': { version: '2.1.3' },
            'node_modules/kind-of': { version: '6.0.3' },
            'node_modules/once': { version: '1.4.0' },
            'packages/a': member,
            'packages/a/node_modules/ms': { version: '2.0.0' },
            'packages/b': { name: 'b', version: '2.0.0', dependencies: { 'kind-of': '6' }, devDependencies: { once: '1' } }
        }, 'packages/a');

        assert.deepStrictEqual(lines(context.dependencyTree), ['b@2.0.0', '  kind-of@6.0.3', 'ms@2.0.0']);
        assert.deepStrictEqual([...context.ownModules ?? []].sort(), [':a', ':b']);
    });

    test('says when a linked folder outside the project has dependencies that are not listed', () => {
        const manifest = { dependencies: { lib: 'file:../lib' } };
        const { context } = read(manifest, {
            '': manifest,
            '../lib': { version: '1.0.0', dependencies: { ms: '2.1.3' } },
            'node_modules/ms': { version: '2.1.3' },
            'node_modules/lib': { resolved: '../lib', link: true }
        });

        assert.deepStrictEqual(lines(context.dependencyTree), ['lib@1.0.0']);
        assert.match(context.warnings.join(' '), /outside this project/);
    });

    test('warns when package.json changed after the lockfile or a dependency is missing', () => {
        const { context } = read({ dependencies: { a: '^2' } }, { '': { dependencies: { a: '^1' } } });

        assert.match(context.warnings[0], /do not match\. Run npm install/);
        assert.match(context.warnings[1], /1 dependency is not in package-lock\.json, for example a\./);
        assert.deepStrictEqual(context.declaredDependencies, [{ groupId: '', artifactId: 'a', versionManaged: false }]);
    });
});
