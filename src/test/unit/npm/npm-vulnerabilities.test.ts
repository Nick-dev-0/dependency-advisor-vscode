import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { ensureNpmRegistryConsent, NpmRegistryClient, readSuggestableVersions } from '../../../npm/npm-registry';
import { findDependencyInBuildFile } from '../../../security/build-file-locator';
import { planBuildFileWarnings } from '../../../security/build-file-warnings';
import { OsvClient, parseVulnerabilityDetail } from '../../../security/osv-client';
import type { OsvBatchEntry, OsvCoordinate, OsvLookup, OsvVulnerabilityDetail } from '../../../security/osv-client';
import type { ProjectDependencies } from '../../../security/project-dependencies';
import { adviseUpgrades } from '../../../security/upgrade-advice';
import { checkVulnerabilities, coordinateKey } from '../../../security/vulnerability-check';
import { createProjectView } from '../../../security/vulnerability-display';

const npm = (artifactId: string, version: string): OsvCoordinate => ({ groupId: '', artifactId, version });

// Finds a problem in the listed versions and nothing in any other.
function fakeOsv(affected: Record<string, string[]>, fixed: string): OsvLookup {
    return {
        queryBatch: async (coordinates): Promise<OsvBatchEntry[]> => coordinates.map((coordinate) => ({
            ids: (affected[coordinate.artifactId] ?? []).includes(coordinate.version) ? ['GHSA-test'] : [],
            truncated: false
        })),
        getVulnerability: async (id): Promise<OsvVulnerabilityDetail> => ({
            id, withdrawn: false, severity: 'high', summary: 'Bad', fixedByPackage: Object.fromEntries(Object.keys(affected).map((name) => [name, [fixed]]))
        })
    };
}

suite('npm vulnerabilities', () => {
    test('asks OSV with the npm ecosystem and the whole package name', async () => {
        let sent: unknown;
        const client = new OsvClient((async (_url: string, init: { body: string }) => {
            sent = JSON.parse(init.body);
            return new Response(JSON.stringify({ results: [{}, {}] }));
        }) as unknown as typeof fetch);

        await client.queryBatch([npm('@babel/core', '7.0.0'), { groupId: 'g', artifactId: 'a', version: '1' }]);

        assert.deepStrictEqual(sent, { queries: [
            { package: { name: '@babel/core', ecosystem: 'npm' }, version: '7.0.0' },
            { package: { name: 'g:a', ecosystem: 'Maven' }, version: '1' }
        ] });
    });

    test('refuses names and versions that npm cannot have', async () => {
        const report = await checkVulnerabilities(fakeOsv({}, '1.0.0'), [npm('ok', '1.0.0'), npm('a b', '1.0.0'), npm('ok', 'latest')]);

        assert.deepStrictEqual(report.checks.map((check) => check.status), ['checked', 'unknown', 'unknown']);
    });

    test('reads npm fixed versions and treats a malicious package as critical', () => {
        const detail = parseVulnerabilityDetail({ affected: [{ package: { ecosystem: 'npm', name: 'x' }, ranges: [{ events: [{ introduced: '0' }, { fixed: '1.2.3' }] }] }] }, 'MAL-2024-1');

        assert.strictEqual(detail?.severity, 'critical');
        assert.deepStrictEqual(detail.fixedByPackage.x, ['1.2.3']);
    });

    test('suggests only stable versions that are not deprecated and not above latest', () => {
        const versions = { '1.0.0': {}, '1.1.0': { deprecated: 'broken' }, '1.2.0': {}, '1.3.0-beta.1': {}, '2.0.0': {}, 'junk': {} };

        assert.deepStrictEqual(readSuggestableVersions({ 'dist-tags': { latest: '1.2.0' }, versions }), ['1.0.0', '1.2.0']);
        assert.deepStrictEqual(readSuggestableVersions({ versions: { '1.0.0': { deprecated: 'gone' } } }), ['1.0.0']);
        assert.strictEqual(readSuggestableVersions({ error: 'Not found' }), undefined);
    });

    test('reads the registry with a scoped name and limits what it accepts', async () => {
        const urls: string[] = [];
        const answer = (body: string, status = 200) => (async (url: string) => {
            urls.push(url);
            return new Response(body, { status });
        }) as unknown as typeof fetch;

        assert.deepStrictEqual(await new NpmRegistryClient(answer('{"versions":{"1.0.0":{}}}')).readVersions('@types/node'), ['1.0.0']);
        assert.deepStrictEqual(urls, ['https://registry.npmjs.org/@types%2Fnode']);
        assert.strictEqual(await new NpmRegistryClient(answer('', 404)).readVersions('gone'), undefined);
        await assert.rejects(new NpmRegistryClient(answer('', 500)).readVersions('x'), /HTTP 500/);
        await assert.rejects(new NpmRegistryClient(answer('{"versions":{}}'), 4).readVersions('x'), /more data/);
        await assert.rejects(new NpmRegistryClient(answer('{}')).readVersions('../x'), /not valid/);
    });

    test('asks once before using the registry', async () => {
        const granted = new Set<string>();
        const consent = { has: (host: string) => granted.has(host), grant: async (host: string) => { granted.add(host); } };
        let asked = 0;
        const confirm = async () => ++asked > 1;

        assert.strictEqual(await ensureNpmRegistryConsent(consent, confirm), false);
        assert.strictEqual(await ensureNpmRegistryConsent(consent, confirm), true);
        assert.strictEqual(await ensureNpmRegistryConsent(consent, confirm), true);
        assert.strictEqual(asked, 2);
    });

    test('advises a release, and warns about a major step only', async () => {
        const osv = fakeOsv({ a: ['1.0.0'], b: ['1.0.0'] }, '1.4.0');
        const report = await checkVulnerabilities(osv, [npm('a', '1.0.0'), npm('b', '1.0.0')]);
        const advice = await adviseUpgrades({ osv, readVersions: async (_group, name) => name === 'a' ? ['1.0.0', '1.4.0'] : ['2.0.0'] }, report, [
            { ...npm('a', '1.0.0'), direct: false, via: ':parent' }
        ]);

        assert.deepStrictEqual(advice.get(coordinateKey(npm('a', '1.0.0'))), ['Move to 1.4.0. OSV lists no known vulnerabilities for it.', 'It comes in through parent, so try updating that first.']);
        assert.match(advice.get(coordinateKey(npm('b', '1.0.0')))?.join(' ') ?? '', /2\.0\.0.*larger version step/);
    });

    test('shows npm names without the empty group', async () => {
        const project: ProjectDependencies = { dependencies: [{ ...npm('ms', '2.0.0'), direct: false, via: ':debug', scope: 'dev' }], includesTransitive: true, skipped: 0 };
        const report = await checkVulnerabilities(fakeOsv({ ms: ['2.0.0'] }, '2.1.3'), project.dependencies);
        const [entry] = createProjectView(project, report).entries;

        assert.strictEqual(entry.title, 'ms 2.0.0');
        assert.strictEqual(entry.detail, 'Through debug, only for development');

        const [warning] = planBuildFileWarnings([{ path: 'package.json', kind: 'package', text: '{"devDependencies":{"debug":"2.6.9"}}' }], project, report).warnings;

        assert.match(warning.message, /^ms 2\.0\.0 has 1 known vulnerability, the worst high\. It comes in through debug\.$/);
    });

    test('finds the line in package.json only in the dependency sections', () => {
        const text = [
            '{',
            '  "private": true, "scripts": { "ms": "x" },',
            '  "overrides": { "ms": "2.1.3" },',
            '  "keywords": ["dependencies", "ms"],',
            '  "dependencies": {',
            '    "ms-extra": "1.0.0",',
            '    "old": "npm:ms@2.0.0",',
            '    "@s/a": "^1"',
            '  },',
            '  "devDependencies": { "once": "1" }',
            '}'
        ].join('\n');
        const line = (artifactId: string) => findDependencyInBuildFile(text, 'package', { groupId: '', artifactId })?.line;

        assert.deepStrictEqual(['ms', '@s/a', 'once', 'old', 'x'].map(line), [6, 7, 9, undefined, undefined]);
    });
});
