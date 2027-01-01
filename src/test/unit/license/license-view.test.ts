import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { createLicenseView } from '../../../license/license-check';
import type { CheckedLicense } from '../../../license/license-check';

const library = (artifactId: string, licenses: string[], level?: CheckedLicense['level']): CheckedLicense =>
    ({ ref: { groupId: '', artifactId, version: '1.0.0', direct: true }, licenses, ...(level === undefined ? {} : { level }), failed: false });

suite('license view for the panel', () => {
    test('counts what needs no attention and lists only the rest', () => {
        const view = createLicenseView('app', [library('fine', ['MIT'], 'permissive'), library('copyleft', ['GPL-3.0'], 'strong')], undefined, 2);

        assert.strictEqual(view.headline, 'app. 1 of 2 libraries need no attention for your project license.');
        assert.strictEqual(view.groups.length, 1);
        assert.match(view.groups[0].title, /Needs review/);
        assert.match(view.groups[0].items.join(' '), /^copyleft 1\.0\.0\. GPL-3\.0\./);
    });

    test('cuts a long group short and says where the rest is', () => {
        const unknown = Array.from({ length: 25 }, (_, index) => library(`lib${index}`, []));
        const [group] = createLicenseView('app', unknown, undefined, unknown.length).groups;

        assert.strictEqual(group.items.length, 21);
        assert.strictEqual(group.items[20], 'And 5 more. The Output channel lists them all.');
    });
});
