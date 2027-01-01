import * as assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, suite, test } from 'mocha';
import { readNpmLicenseChecks } from '../../../license/npm-license';
import type { ProjectDependencyNode } from '../../../models/project-context';
import { readNpmProjects } from '../../../npm/npm-project-reader';
import { parseBerryLockfile } from '../../../npm/yarn-berry-lockfile';
import { readArchivedManifests, yarnArchiveFolders } from '../../../npm/yarn-cache';
import { createDependencySnippet } from '../../../recommend/dependency-snippet';
import { collectProjectDependencies } from '../../../security/project-dependencies';
import { createStoredZip } from '../maven/test-jars';

// The shapes that Yarn 4 writes. Yarn 2 and 3 leave out npm: in most places.
interface Entry {
    version?: string;
    dependencies?: Record<string, string>;
    optional?: string[];
}

function lockfile(entries: Record<string, Entry & { resolution: string }>): string {
    const lines = ['__metadata:', '  version: 8', '  cacheKey: 10c0', ''];

    for (const [key, { resolution, version, dependencies, optional }] of Object.entries(entries)) {
        lines.push(`"${key}":`, `  version: ${version ?? resolution.split(':').at(-1)}`, `  resolution: "${resolution}"`);

        if (dependencies !== undefined) {
            lines.push('  dependencies:', ...Object.entries(dependencies).map(([name, spec]) => `    "${name}": "${spec}"`));
        }

        if (optional !== undefined) {
            lines.push('  dependenciesMeta:', ...optional.flatMap((name) => [`    ${name}:`, '      optional: true']));
        }

        lines.push('  linkType: hard', '');
    }

    return lines.join('\n');
}

const own = '0.0.0-use.local';
const registry = (name: string, version: string, dependencies?: Record<string, string>): Entry & { resolution: string } =>
    ({ resolution: `${name}@npm:${version}`, ...(dependencies === undefined ? {} : { dependencies }) });

suite('Yarn 2 and newer', () => {
    let root = '';

    beforeEach(async () => {
        root = await mkdtemp(path.join(tmpdir(), 'berry-'));
    });

    afterEach(async () => {
        await rm(root, { recursive: true, force: true });
    });

    const write = async (file: string, content: object | string | Buffer): Promise<void> => {
        const target = path.join(root, file);

        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content));
    };

    const readAll = (...files: string[]) => readNpmProjects(files.map((file) => ({ packageFile: path.join(root, file), root })));

    const flatten = (node: ProjectDependencyNode): string[] => (node.children ?? [])
        .flatMap((child) => [`${child.artifactId}@${child.version ?? ''}${child.scope === undefined ? '' : ` ${child.scope}`}`, ...flatten(child)]);

    const librariesOf = (context: Parameters<typeof collectProjectDependencies>[0]) =>
        collectProjectDependencies(context).dependencies.map((ref) => `${ref.artifactId}@${ref.version}`).sort();

    test('reads workspaces and leaves out the development dependencies of other folders', async () => {
        await write('package.json', { name: 'root', workspaces: ['packages/*'], devDependencies: { typescript: '5.4.5' } });
        await write('packages/app/package.json', {
            name: 'app', dependencies: { lib: 'workspace:^', aliased: 'npm:is-number@^6.0.0', linked: 'link:../../linked' }, optionalDependencies: { fsevents: '2.3.3' }
        });
        await write('packages/lib/package.json', { name: 'lib', version: '2.0.0', dependencies: { debug: '^4.3.0' }, devDependencies: { rimraf: '5.0.5' } });
        await write('yarn.lock', lockfile({
            'root@workspace:.': { resolution: 'root@workspace:.', version: own, dependencies: { typescript: 'npm:5.4.5' } },
            'app@workspace:packages/app': {
                resolution: 'app@workspace:packages/app', version: own, optional: ['fsevents'],
                dependencies: { lib: 'workspace:^', aliased: 'npm:is-number@^6.0.0', linked: 'link:../../linked', fsevents: 'npm:2.3.3' }
            },
            'lib@workspace:^, lib@workspace:packages/lib': {
                resolution: 'lib@workspace:packages/lib', version: own, dependencies: { debug: 'npm:^4.3.0', rimraf: 'npm:5.0.5' }
            },
            'aliased@npm:is-number@^6.0.0, is-number@npm:^6.0.0': registry('is-number', '6.0.0'),
            'debug@npm:^4.3.0': registry('debug', '4.4.3'),
            'fsevents@npm:2.3.3': registry('fsevents', '2.3.3'),
            'linked@link:../../linked::locator=app%40workspace%3Apackages%2Fapp': { resolution: 'linked@link:../../linked::locator=app%40workspace%3Apackages%2Fapp', version: own },
            'rimraf@npm:5.0.5': registry('rimraf', '5.0.5'),
            'typescript@npm:5.4.5': registry('typescript', '5.4.5')
        }));

        const { projects, problems } = await readAll('package.json', 'packages/app/package.json', 'packages/lib/package.json');
        const [rootProject, app, lib] = projects.map((project) => project.context);

        assert.deepStrictEqual(problems, []);
        assert.deepStrictEqual([rootProject.warnings, app.warnings, lib.warnings], [[], [], []]);
        assert.deepStrictEqual(librariesOf(app), ['debug@4.4.3', 'fsevents@2.3.3', 'is-number@6.0.0']);
        assert.deepStrictEqual(librariesOf(lib), ['debug@4.4.3', 'rimraf@5.0.5']);
        assert.deepStrictEqual(flatten(app.dependencyTree!), ['lib@2.0.0', 'debug@4.4.3', 'is-number@6.0.0', 'linked@', 'fsevents@2.3.3 optional']);
        assert.deepStrictEqual([...app.ownModules ?? []].sort(), [':lib', ':linked']);
        // Only Yarn 1 has the flag for the root of a workspace.
        assert.strictEqual(createDependencySnippet('', 'ms', '2.1.3', 'test', rootProject.snippetStyle), 'yarn add -D ms@2.1.3');
    });

    test('reads ranges that are written without npm:, as Yarn 2 and 3 do', async () => {
        await write('package.json', { name: 'app', dependencies: { debug: '^4.3.0', resolve: '^1.22.0' } });
        await write('yarn.lock', lockfile({
            'app@workspace:.': { resolution: 'app@workspace:.', version: own, dependencies: { debug: '^4.3.0', resolve: '^1.22.0' } },
            'debug@npm:^4.3.0': registry('debug', '4.4.3', { ms: '^2.1.3' }),
            'ms@npm:^2.1.3': registry('ms', '2.1.3'),
            // A patched package has its base entry without npm:.
            'resolve@^1.22.0': registry('resolve', '1.22.14')
        }));

        const { context } = (await readAll('package.json')).projects[0];

        assert.deepStrictEqual(context.warnings, []);
        assert.deepStrictEqual(librariesOf(context), ['debug@4.4.3', 'ms@2.1.3', 'resolve@1.22.14']);
    });

    test('puts in place what resolutions says, where the lockfile has it', async () => {
        await write('package.json', {
            name: 'app',
            dependencies: { debug: '4.3.4', 'loose-envify': '1.4.0', ms: '^2.1.3' },
            resolutions: { 'debug/ms': '2.1.2', 'ms@^2.1.3': '2.1.0', 'loose-envify/js-tokens': '9.9.9' }
        });
        await write('yarn.lock', lockfile({
            'app@workspace:.': { resolution: 'app@workspace:.', version: own, dependencies: { debug: 'npm:4.3.4', 'loose-envify': 'npm:1.4.0', ms: 'npm:^2.1.3' } },
            'debug@npm:4.3.4': registry('debug', '4.3.4', { ms: 'npm:2.1.3' }),
            'loose-envify@npm:1.4.0': registry('loose-envify', '1.4.0', { 'js-tokens': 'npm:^4.0.0' }),
            'js-tokens@npm:^4.0.0': registry('js-tokens', '4.0.0'),
            'ms@npm:2.1.0': registry('ms', '2.1.0'),
            'ms@npm:2.1.2': registry('ms', '2.1.2')
        }));

        const { context } = (await readAll('package.json')).projects[0];

        assert.deepStrictEqual(context.warnings, []);
        assert.deepStrictEqual(librariesOf(context), ['debug@4.3.4', 'js-tokens@4.0.0', 'loose-envify@1.4.0', 'ms@2.1.0', 'ms@2.1.2']);
    });

    test('tells apart local folders by who asks for them', async () => {
        const outer = 'outer@portal:./outer::locator=app%40workspace%3A.';
        const inner = `inner@portal:./inner::locator=${encodeURIComponent(outer)}`;

        await write('package.json', { name: 'app', dependencies: { outer: 'portal:./outer' } });
        await write('outer/package.json', { name: 'outer', dependencies: { inner: 'portal:./inner' } });
        await write('outer/inner/package.json', { name: 'inner', dependencies: { ms: '2.1.1' } });
        await write('yarn.lock', lockfile({
            'app@workspace:.': { resolution: 'app@workspace:.', version: own, dependencies: { outer: 'portal:./outer' } },
            [outer]: { resolution: outer, version: own, dependencies: { inner: 'portal:./inner' } },
            [inner]: { resolution: inner, version: own, dependencies: { ms: 'npm:2.1.1' } },
            'ms@npm:2.1.1': registry('ms', '2.1.1')
        }));

        const { projects, problems } = await readAll('package.json', 'outer/package.json', 'outer/inner/package.json');

        assert.deepStrictEqual(problems, []);
        assert.strictEqual(projects.length, 1);
        assert.deepStrictEqual(librariesOf(projects[0].context), ['ms@2.1.1']);
    });

    // Yarn 2 and 3 write a patch from resolutions this way.
    test('finds a patch with a relative path, which belongs to the root', async () => {
        const patch = 'ms@patch:ms@npm:2.1.3#./ms.patch::locator=app%40workspace%3A.';

        await write('package.json', { name: 'app', dependencies: { outer: 'portal:./outer' }, resolutions: { 'ms@2.1.3': 'patch:ms@npm:2.1.3#./ms.patch' } });
        await write('yarn.lock', lockfile({
            'app@workspace:.': { resolution: 'app@workspace:.', version: own, dependencies: { outer: 'portal:./outer' } },
            'outer@portal:./outer::locator=app%40workspace%3A.': { resolution: 'outer@portal:./outer::locator=app%40workspace%3A.', version: own, dependencies: { ms: '2.1.3' } },
            [patch]: { resolution: patch, version: '2.1.3' }
        }));

        const { context } = (await readAll('package.json')).projects[0];

        assert.deepStrictEqual(librariesOf(context), ['ms@2.1.3']);
    });

    test('says when package.json changed after the lockfile was written', async () => {
        await write('package.json', { name: 'app', dependencies: { debug: '^5.0.0' } });
        await write('yarn.lock', lockfile({ 'app@workspace:.': { resolution: 'app@workspace:.', version: own } }));

        const { context } = (await readAll('package.json')).projects[0];

        assert.strictEqual(context.warnings[0], 'package.json and yarn.lock do not match. Run yarn install, then inspect again.');

        // A dependency that was taken out of package.json.
        await write('package.json', { name: 'app', dependencies: { ms: '2.1.3' } });
        await write('yarn.lock', lockfile({
            'app@workspace:.': { resolution: 'app@workspace:.', version: own, dependencies: { debug: 'npm:4.3.4', ms: 'npm:2.1.3' } },
            'debug@npm:4.3.4': registry('debug', '4.3.4'),
            'ms@npm:2.1.3': registry('ms', '2.1.3')
        }));

        assert.match((await readAll('package.json')).projects[0].context.warnings.join(' '), /do not match/);
    });

    test('reads licenses from the zips of Yarn when nothing is in node_modules', async () => {
        await write('package.json', { name: 'app', dependencies: { '@made/up': '1.0.0', 'made-up-tarball': 'file:./made-up.tgz' } });
        await write('yarn.lock', lockfile({
            'app@workspace:.': { resolution: 'app@workspace:.', version: own, dependencies: { '@made/up': 'npm:1.0.0', 'made-up-tarball': 'file:./made-up.tgz' } },
            '@made/up@npm:1.0.0': registry('@made/up', '1.0.0'),
            'made-up-tarball@file:./made-up.tgz::locator=app%40workspace%3A.': {
                resolution: 'made-up-tarball@file:./made-up.tgz#./made-up.tgz::hash=1&locator=app%40workspace%3A.', version: '2.0.0'
            }
        }));

        const zip = (name: string, version: string) => createStoredZip([
            { name: `node_modules/${name}/package.json`, data: Buffer.from(JSON.stringify({ name, version, license: 'MIT' })) }
        ]);

        await write('.yarn/cache/@made-up-npm-1.0.0-0123456789-10c0.zip', zip('@made/up', '1.0.0'));
        await write('.yarn/cache/made-up-tarball-file-0123456789-10c0.zip', zip('made-up-tarball', '2.0.0'));

        const { context } = (await readAll('package.json')).projects[0];

        assert.ok(context.npmLicenses);

        const checked = await readNpmLicenseChecks(collectProjectDependencies(context).dependencies, context.npmLicenses);

        assert.deepStrictEqual(checked.map((each) => [each.licenses, each.absent]), [[['MIT'], undefined], [['MIT'], undefined]]);
    });

    test('tries every tarball zip of a name, since older ones stay in the cache', async () => {
        const zip = (version: string) => createStoredZip([
            { name: 'node_modules/made-up/package.json', data: Buffer.from(JSON.stringify({ name: 'made-up', version, license: 'MIT' })) }
        ]);

        await write('cache/made-up-file-0000000000-10c0.zip', zip('1.0.0'));
        await write('cache/made-up-file-ffffffffff-10c0.zip', zip('1.5.0'));
        await write('cache/made-up-https-0123456789-10c0.zip', zip('2.0.0'));

        const found = await readArchivedManifests([path.join(root, 'cache')], [{ name: 'made-up', version: '2.0.0' }]);

        assert.deepStrictEqual([...found.keys()], ['made-up@2.0.0']);
    });

    test('looks for the shared cache where Yarn puts it', () => {
        assert.strictEqual(yarnArchiveFolders('project', { LOCALAPPDATA: 'local' }, 'win32')[1], path.join('local', 'Yarn', 'Berry', 'cache'));
        assert.strictEqual(yarnArchiveFolders('project', { XDG_DATA_HOME: 'data' }, 'linux')[1], path.join('data', 'yarn', 'berry', 'cache'));
    });

    test('says why a lockfile cannot be read', () => {
        const problem = (text: string) => {
            const parsed = parseBerryLockfile(text);

            return parsed.ok ? undefined : parsed.problem;
        };

        assert.match(problem('__metadata:\n  version: 3\n') ?? '', /format that is not supported/);
        assert.match(problem('__metadata:\n  version: 8\n<<<<<<< HEAD\n') ?? '', /merge conflicts/);
        assert.match(problem('__metadata:\n\t- [') ?? '', /format that is not supported/);
    });
});
