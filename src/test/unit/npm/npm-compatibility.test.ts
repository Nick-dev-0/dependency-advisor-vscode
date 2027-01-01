import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { describeNodeNeed, isEsmOnly, minimumNode } from '../../../npm/npm-compatibility';

suite('npm compatibility', () => {
    test('tells packages that only offer ES modules', () => {
        const esm = [
            { type: 'module' },
            { type: 'module', exports: './index.js' },
            { type: 'module', exports: { '.': { types: './i.d.ts', default: './i.js' } } },
            { exports: { import: './i.mjs' } },
            { main: './i.mjs' }
        ];
        const other = [
            {},
            { main: 'index.js' },
            { type: 'module', main: './i.cjs' },
            { type: 'module', exports: { '.': { import: './i.js', require: './i.cjs' } } },
            { type: 'module', exports: { '.': [{ node: { require: './i.cjs' } }, './i.js'] } },
            { type: 'module', exports: { './feature': './f.js' } },
            // The registry sorts the keys, which puts default before require.
            { type: 'module', exports: { '.': { default: { default: './i.js', require: './i.cjs' }, types: './i.d.ts' } } },
            // A package of type declarations.
            { main: '' }
        ];

        assert.deepStrictEqual(esm.map(isEsmOnly), esm.map(() => true));
        assert.deepStrictEqual(other.map(isEsmOnly), other.map(() => false));
    });

    test('finds the lowest Node a range allows', () => {
        assert.deepStrictEqual(['>=18', '^18.18.0 || >=20', '>= 14.6 < 23', '14 - 18', '18.x', '*'].map(minimumNode),
            [[18, 0, 0], [18, 18, 0], [14, 6, 0], [14, 0, 0], [18, 0, 0], [0, 0, 0]]);
        assert.strictEqual(minimumNode('lts/*'), undefined);
    });

    test('names the Node a package needs only when it matters', () => {
        assert.strictEqual(describeNodeNeed('>=18', '>=16'), 'Needs Node 18 or newer, but your package.json allows Node 16');
        assert.strictEqual(describeNodeNeed('>=18', '>=20'), undefined);
        assert.strictEqual(describeNodeNeed('^20.19.0 || >=22.12.0', undefined), 'Needs Node 20.19 or newer');
        assert.strictEqual(describeNodeNeed('>=12', undefined), undefined);
        assert.strictEqual(describeNodeNeed(undefined, '>=16'), undefined);
    });
});
