import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { runWithClarifications } from '../../../commands/clarification-loop';

suite('Clarification loop', () => {
    async function play(first: string | undefined, followUps: (string | undefined)[], answers: (string | undefined)[]) {
        const searched: string[] = [];
        let asked = 0;
        let gaveUp = 0;

        await runWithClarifications(first, 3, {
            run: async (question) => {
                searched.push(question);
                return followUps[searched.length - 1];
            },
            ask: async () => answers[asked++],
            giveUp: () => {
                gaveUp++;
            }
        });

        return { searched, asked, gaveUp };
    }

    test('searches once when no clarification is needed', async () => {
        assert.deepStrictEqual(await play('csv', [undefined], []), { searched: ['csv'], asked: 0, gaveUp: 0 });
    });

    test('searches for the last answer that it asked for', async () => {
        assert.deepStrictEqual(await play('a', ['?', '?', '?', undefined], ['b', 'c', 'd']), { searched: ['a', 'b', 'c', 'd'], asked: 3, gaveUp: 0 });
    });

    test('does not ask again when the answer could not be searched for', async () => {
        assert.deepStrictEqual(await play('a', ['?', '?', '?', '?'], ['b', 'c', 'd', 'e']), { searched: ['a', 'b', 'c', 'd'], asked: 3, gaveUp: 1 });
    });

    test('stops when the person closes a follow-up prompt', async () => {
        assert.deepStrictEqual(await play('a', ['?'], [undefined]), { searched: ['a'], asked: 1, gaveUp: 0 });
    });

    test('does nothing when the first prompt is closed', async () => {
        assert.deepStrictEqual(await play(undefined, [], []), { searched: [], asked: 0, gaveUp: 0 });
    });
});
