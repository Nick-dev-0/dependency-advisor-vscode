import * as assert from 'assert';
import { detectProjectLicense, formatLicenseReport, levelOfLicenses, lookUpLicenses } from '../../../license/license-check';
import { matchLicense, readPomLicenses } from '../../../license/pom-license';
import type { ProjectDependencyRef } from '../../../security/project-dependencies';

const ref = (artifactId: string, scope = 'compile'): ProjectDependencyRef => ({ groupId: 'demo', artifactId, version: '1.0', scope, direct: true });

suite('License check', () => {
    test('sorts licenses by how much they ask', () => {
        assert.strictEqual(levelOfLicenses(['Apache-2.0']), 'permissive');
        assert.strictEqual(levelOfLicenses(['LGPL-2.1']), 'weak');
        assert.strictEqual(levelOfLicenses(['GPL-2.0-with-classpath-exception']), 'weak');
        assert.strictEqual(levelOfLicenses(['GPL-3.0']), 'strong');
        assert.strictEqual(levelOfLicenses(['AGPL-3.0']), 'network');
        assert.strictEqual(levelOfLicenses(['GPL-2.0 OR Apache-2.0']), 'permissive');
        assert.strictEqual(levelOfLicenses(['MIT AND GPL-3.0']), 'strong');
    });

    test('takes the one that asks the most when the relation is not known', () => {
        assert.strictEqual(levelOfLicenses(['Apache-2.0', 'GPL-3.0']), 'strong');
        assert.strictEqual(levelOfLicenses(['non-standard', 'GPL-3.0']), 'strong');
    });

    test('does not guess an unknown license', () => {
        assert.strictEqual(levelOfLicenses([]), undefined);
        assert.strictEqual(levelOfLicenses(['non-standard']), undefined);
        assert.strictEqual(levelOfLicenses(['Apache-2.0', 'non-standard']), undefined);
    });

    test('matches the license names that POMs use', () => {
        const id = (name: string, url?: string) => matchLicense(name, url)?.id;

        assert.strictEqual(id('Eclipse Public License - v 1.0'), 'EPL-2.0');
        assert.strictEqual(id('Eclipse Public License v2.0'), 'EPL-2.0');
        assert.strictEqual(id('GNU Lesser General Public License'), 'LGPL-2.1');
        assert.strictEqual(id('The Apache Software License, Version 2.0'), 'Apache-2.0');
        assert.strictEqual(id('The MIT License'), 'MIT');
        assert.strictEqual(id('GPL2 w/ CPE', 'https://openjdk.org/legal/gplv2+ce.html'), 'GPL-2.0-with-classpath-exception');
        assert.strictEqual(id('GNU General Public License, version 2 with the GNU Classpath Exception'), 'GPL-2.0-with-classpath-exception');
        assert.strictEqual(id('Our own terms', 'https://example.org/terms'), undefined);
    });

    test('takes the license from the parent POM when a library has none', async () => {
        const poms: Record<string, string> = {
            'demo/child/1.0/child-1.0.pom': '<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>2</version></parent></project>',
            'demo/parent/2/parent-2.pom': '<project><licenses><license><name>Eclipse Public License - v 1.0</name></license><license><name>GNU Lesser General Public License</name></license></licenses></project>'
        };
        const fetched = (async (url: string) => {
            const pom = poms[url.replace('https://repo1.maven.org/maven2/', '')];

            return new Response(pom ?? '', { status: pom === undefined ? 404 : 200 });
        }) as typeof fetch;
        const reader = (group: string, artifact: string, version: string) => readPomLicenses(group, artifact, version, fetched);
        const [checked] = await lookUpLicenses({ getVersion: async () => ({ licenses: ['non-standard'], deprecated: false, projectIds: [] }) },
            [ref('child')], undefined, undefined, reader);

        assert.strictEqual(checked.level, 'weak');
        assert.deepStrictEqual(checked.licenses, ['Eclipse Public License - v 1.0', 'GNU Lesser General Public License']);
        assert.strictEqual(detectProjectLicense('# PolyForm Noncommercial License 1.0.0')?.name, 'PolyForm');
    });

    test('recognises the license file of a project', () => {
        assert.strictEqual(detectProjectLicense('                    Apache License\n  Version 2.0')?.name, 'Apache');
        assert.strictEqual(detectProjectLicense('GNU LESSER GENERAL PUBLIC LICENSE')?.level, 'weak');
        assert.strictEqual(detectProjectLicense('All rights reserved.'), undefined);
    });

    test('lists what needs a look and counts the rest', async () => {
        const licenses: Record<string, string[]> = { plain: ['MIT'], copyleft: ['GPL-3.0'], testing: ['EPL-2.0'], blank: [] };
        const checked = await lookUpLicenses({
            getVersion: async (_group, artifactId) => {
                if (artifactId === 'broken') {
                    throw new Error('no network');
                }

                return { licenses: licenses[artifactId], deprecated: false, projectIds: [] };
            }
        }, [ref('plain'), ref('copyleft'), ref('testing', 'test'), ref('blank'), ref('broken')]);
        const report = formatLicenseReport(checked, undefined, 5).join('\n');

        assert.match(report, /Needs review.*\n {2}demo:copyleft 1\.0\. GPL-3\.0\./);
        assert.match(report, /Worth a look.*\n {2}demo:testing .*Used by tests only\./);
        assert.match(report, /Unknown.*\n {2}demo:blank/);
        assert.match(report, /Could not be looked up.*\n {2}demo:broken/);
        assert.match(report, /1 of 5 libraries/);

        assert.doesNotMatch(formatLicenseReport(checked, { name: 'GPL', level: 'strong', ids: [] }, 5).join('\n'), /Needs review/);
    });
});
