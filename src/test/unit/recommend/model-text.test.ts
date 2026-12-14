import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { createCandidateNames, replaceCandidateIds } from '../../../recommend/model-text';

const names = new Map([['c1', 'commons-csv'], ['c2', 'opencsv'], ['c10', 'jackson-core']]);

suite('Candidate ids in model text', () => {
    test('replaces an id with the artifact name', () => {
        assert.strictEqual(replaceCandidateIds('Its listed release is older than c2.', names), 'Its listed release is older than opencsv.');
    });

    test('replaces an id that has a possessive ending', () => {
        assert.strictEqual(replaceCandidateIds("Older than c2's release.", names), "Older than opencsv's release.");
    });

    test('replaces every id in the text', () => {
        assert.strictEqual(replaceCandidateIds('c1 is lighter than c2, and c1 is newer.', names), 'commons-csv is lighter than opencsv, and commons-csv is newer.');
    });

    test('does not mix up c1 with c10', () => {
        assert.strictEqual(replaceCandidateIds('c10 and c1', names), 'jackson-core and commons-csv');
    });

    test('replaces an id written with a capital letter', () => {
        assert.strictEqual(replaceCandidateIds('Compared with C2.', names), 'Compared with opencsv.');
    });

    test('leaves ids that are not candidates alone', () => {
        assert.strictEqual(replaceCandidateIds('c99 is not known.', names), 'c99 is not known.');
    });

    test('leaves words that only start with an id alone', () => {
        assert.strictEqual(replaceCandidateIds('The c3p0 pool and c2x are different.', names), 'The c3p0 pool and c2x are different.');
    });

    test('leaves text without ids unchanged', () => {
        assert.strictEqual(replaceCandidateIds('A small library.', names), 'A small library.');
    });
});

suite('Candidate names', () => {
    test('uses the artifact id when it is unique', () => {
        const result = createCandidateNames([
            { id: 'c1', groupId: 'org.apache.commons', artifactId: 'commons-csv' },
            { id: 'c2', groupId: 'com.opencsv', artifactId: 'opencsv' }
        ]);

        assert.deepStrictEqual([...result], [['c1', 'commons-csv'], ['c2', 'opencsv']]);
    });

    test('adds the group id when two candidates share an artifact id', () => {
        const result = createCandidateNames([
            { id: 'c1', groupId: 'org.one', artifactId: 'client' },
            { id: 'c2', groupId: 'org.two', artifactId: 'client' },
            { id: 'c3', groupId: 'org.three', artifactId: 'other' }
        ]);

        assert.deepStrictEqual([...result], [['c1', 'org.one:client'], ['c2', 'org.two:client'], ['c3', 'other']]);
    });
});
