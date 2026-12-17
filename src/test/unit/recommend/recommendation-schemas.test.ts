import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { createRankingValidator, MAX_RECOMMENDATIONS, MAX_SEARCH_TERMS, MAX_SUGGESTED_ARTIFACTS, MAX_TEXT_LENGTH, RANKING_SCHEMA, SEARCH_PLAN_SCHEMA, validateSearchPlan } from '../../../recommend/recommendation-schemas';

const validate = createRankingValidator(new Set(['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7']));

function pick(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return { id, scope: 'compile', reason: 'It fits.', tradeoffs: null, confidence: 'high', ...overrides };
}

suite('Search plan validation', () => {
    test('accepts a complete plan', () => {
        const result = validateSearchPlan({
            searchTerms: [' csv parser ', 'csv'],
            suggestedArtifacts: [{ groupId: ' org.apache.commons ', artifactId: 'commons-csv' }],
            clarification: null
        });

        assert.deepStrictEqual(result, {
            ok: true,
            value: { searchTerms: ['csv parser', 'csv'], suggestedArtifacts: [{ groupId: 'org.apache.commons', artifactId: 'commons-csv' }] }
        });
    });

    test('keeps a clarification question', () => {
        const result = validateSearchPlan({ searchTerms: [], suggestedArtifacts: [], clarification: '  What kind of\nfile?  ' });

        assert.ok(result.ok);
        assert.strictEqual(result.value.clarification, 'What kind of file?');
    });

    test('treats an empty clarification as none', () => {
        const result = validateSearchPlan({ searchTerms: ['a b'], suggestedArtifacts: [], clarification: '   ' });

        assert.ok(result.ok);
        assert.ok(!('clarification' in result.value));
    });

    test('limits the number of terms and suggestions and drops empty terms', () => {
        const result = validateSearchPlan({
            searchTerms: ['', '  ', 'one', 'two', 'three', 'four', 'five'],
            suggestedArtifacts: Array.from({ length: 9 }, (_, index) => ({ groupId: 'org.x', artifactId: `a${index}` })),
            clarification: null
        });

        assert.ok(result.ok);
        assert.strictEqual(result.value.searchTerms.length, MAX_SEARCH_TERMS);
        assert.strictEqual(result.value.suggestedArtifacts.length, MAX_SUGGESTED_ARTIFACTS);
        assert.strictEqual(result.value.searchTerms[0], 'one');
    });

    test('does not let a repeated search term take the place of a different one', () => {
        const result = validateSearchPlan({ searchTerms: ['spring', 'Spring', 'spring!', 'jdbc', 'mockito', 'junit'], suggestedArtifacts: [] });

        assert.ok(result.ok);
        assert.deepStrictEqual(result.value.searchTerms, ['spring', 'jdbc', 'mockito', 'junit']);
    });

    test('does not let a repeated suggestion take the place of a different one', () => {
        const repeated = Array.from({ length: 6 }, () => ({ groupId: 'g', artifactId: 'same' }));
        const result = validateSearchPlan({ searchTerms: [], suggestedArtifacts: [...repeated, { groupId: 'g', artifactId: 'other' }, { groupId: 'other', artifactId: 'same' }] });

        assert.ok(result.ok);
        assert.deepStrictEqual(result.value.suggestedArtifacts, [{ groupId: 'g', artifactId: 'same' }, { groupId: 'g', artifactId: 'other' }, { groupId: 'other', artifactId: 'same' }]);
    });

    test('drops suggestions that cannot be real Maven coordinates', () => {
        const result = validateSearchPlan({
            searchTerms: [],
            suggestedArtifacts: [
                { groupId: 'org.good', artifactId: 'lib' },
                { groupId: 'org" OR a:"*', artifactId: 'lib' },
                { groupId: 'org.space', artifactId: 'two words' },
                { groupId: '', artifactId: 'lib' }
            ],
            clarification: null
        });

        assert.ok(result.ok);
        assert.deepStrictEqual(result.value.suggestedArtifacts, [{ groupId: 'org.good', artifactId: 'lib' }]);
    });

    test('rejects replies with the wrong shape and says why', () => {
        const cases: unknown[] = [
            null,
            [],
            'text',
            { suggestedArtifacts: [], clarification: null },
            { searchTerms: 'csv', suggestedArtifacts: [], clarification: null },
            { searchTerms: [1], suggestedArtifacts: [], clarification: null },
            { searchTerms: [], clarification: null },
            { searchTerms: [], suggestedArtifacts: [{ groupId: 'g' }], clarification: null },
            { searchTerms: [], suggestedArtifacts: ['g:a'], clarification: null },
            { searchTerms: [], suggestedArtifacts: [], clarification: 5 }
        ];

        for (const value of cases) {
            const result = validateSearchPlan(value);

            assert.ok(!result.ok, JSON.stringify(value));
            assert.ok(result.errors.length > 0);
        }
    });

    test('keeps the artifacts that are said to cover the request, without repeats or unusable names', () => {
        const junit = { groupId: 'org.junit.jupiter', artifactId: 'junit-jupiter' };
        const result = validateSearchPlan({ searchTerms: [], suggestedArtifacts: [], coveredBy: [junit, junit, 'x', { groupId: 'a b', artifactId: 'c' }], coveredNote: ' It runs\ntests. ' });

        assert.deepStrictEqual(result, { ok: true, value: { searchTerms: [], suggestedArtifacts: [], coveredBy: [junit], coveredNote: 'It runs tests.' } });
    });

    test('drops the note when nothing is named as covering the request', () => {
        const result = validateSearchPlan({ searchTerms: ['a b'], suggestedArtifacts: [], coveredBy: [], coveredNote: 'Covered.' });

        assert.deepStrictEqual(result, { ok: true, value: { searchTerms: ['a b'], suggestedArtifacts: [] } });
    });

    test('accepts a missing clarification', () => {
        assert.ok(validateSearchPlan({ searchTerms: ['a b'], suggestedArtifacts: [] }).ok);
    });
});

suite('Ranking validation', () => {
    test('accepts picks from the candidates and cleans their text', () => {
        const result = validate({
            summary: ' Two good options.\n',
            recommendations: [pick('c2', { scope: 'test', reason: ' Great\nfit ', tradeoffs: ' Heavy ', confidence: 'medium' }), pick('c1')]
        });

        assert.deepStrictEqual(result, {
            ok: true,
            value: {
                summary: 'Two good options.',
                picks: [
                    { id: 'c2', scope: 'test', reason: 'Great fit', tradeoffs: 'Heavy', confidence: 'medium' },
                    { id: 'c1', scope: 'compile', reason: 'It fits.', confidence: 'high' }
                ]
            }
        });
    });

    test('accepts an empty list of picks', () => {
        const result = validate({ summary: 'Nothing fits.', recommendations: [] });

        assert.ok(result.ok);
        assert.deepStrictEqual(result.value.picks, []);
    });

    test('rejects an id that is not a candidate and tells the model to choose from the list', () => {
        const result = validate({ summary: 's', recommendations: [pick('c1'), pick('c99')] });

        assert.ok(!result.ok);
        assert.strictEqual(result.errors.length, 1);
        assert.ok(result.errors[0].includes('"c99" is not one of the candidate ids'));
    });

    test('rejects a coordinate given in place of an id', () => {
        const result = validate({ summary: 's', recommendations: [pick('org.apache.commons:commons-csv')] });

        assert.ok(!result.ok);
    });

    test('rejects the same candidate listed twice', () => {
        const result = validate({ summary: 's', recommendations: [pick('c1'), pick('c1')] });

        assert.ok(!result.ok);
        assert.ok(result.errors[0].includes('more than once'));
    });

    test('rejects a pick without a reason, scope or confidence', () => {
        for (const overrides of [{ reason: '' }, { reason: '   ' }, { reason: 4 }, { scope: 'global' }, { scope: undefined }, { confidence: 'certain' }, { confidence: undefined }]) {
            const result = validate({ summary: 's', recommendations: [pick('c1', overrides)] });

            assert.ok(!result.ok, JSON.stringify(overrides));
        }
    });

    test('reports every problem in one go', () => {
        const result = validate({ summary: 's', recommendations: [pick('c8'), pick('c1', { reason: '' }), pick('c2')] });

        assert.ok(!result.ok);
        assert.strictEqual(result.errors.length, 2);
    });

    test('rejects replies with the wrong shape', () => {
        for (const value of [null, [], { recommendations: [] }, { summary: 1, recommendations: [] }, { summary: 's' }, { summary: 's', recommendations: [1] }, { summary: 's', recommendations: [{ reason: 'x' }] }]) {
            assert.ok(!validate(value).ok, JSON.stringify(value));
        }
    });

    test('keeps only the best picks when there are too many', () => {
        const result = validate({ summary: 's', recommendations: ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7'].map((id) => pick(id)) });

        assert.ok(result.ok);
        assert.deepStrictEqual(result.value.picks.map((entry) => entry.id), ['c1', 'c2', 'c3', 'c4', 'c5']);
        assert.strictEqual(result.value.picks.length, MAX_RECOMMENDATIONS);
    });

    test('shortens very long text', () => {
        const result = validate({ summary: 'x'.repeat(2000), recommendations: [pick('c1', { reason: 'y'.repeat(2000), tradeoffs: 'z'.repeat(2000) })] });

        assert.ok(result.ok);
        assert.strictEqual(result.value.summary.length, MAX_TEXT_LENGTH);
        assert.strictEqual(result.value.picks[0].reason.length, MAX_TEXT_LENGTH);
        assert.strictEqual(result.value.picks[0].tradeoffs?.length, MAX_TEXT_LENGTH);
    });

    test('leaves out empty trade-offs', () => {
        const result = validate({ summary: 's', recommendations: [pick('c1', { tradeoffs: '  ' }), pick('c2', { tradeoffs: undefined })] });

        assert.ok(result.ok);
        assert.ok(result.value.picks.every((entry) => !('tradeoffs' in entry)));
    });
});

suite('Reply schemas', () => {
    function collectObjects(value: unknown, found: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> {
        if (Array.isArray(value)) {
            value.forEach((item) => collectObjects(item, found));
        } else if (typeof value === 'object' && value !== null) {
            const record = value as Record<string, unknown>;

            if (record.type === 'object') {
                found.push(record);
            }

            Object.values(record).forEach((item) => collectObjects(item, found));
        }

        return found;
    }

    for (const [name, schema] of [['search plan', SEARCH_PLAN_SCHEMA], ['ranking', RANKING_SCHEMA]] as const) {
        test(`the ${name} schema is accepted by OpenAI strict mode`, () => {
            assert.match(schema.name, /^[A-Za-z0-9_-]{1,64}$/);

            for (const object of collectObjects(schema.schema)) {
                const properties = Object.keys(object.properties as Record<string, unknown>).sort();

                assert.strictEqual(object.additionalProperties, false);
                assert.deepStrictEqual([...(object.required as string[])].sort(), properties);
            }
        });
    }
});
