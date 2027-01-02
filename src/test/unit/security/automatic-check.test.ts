import * as assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { suite, test } from 'mocha';
import { createRunner, describeStatus, OutdatedBuildTools } from '../../../security/automatic-check';

suite('automatic vulnerability check', () => {
    test('says in the status bar what is known', () => {
        const text = (vulnerable: number, unknown = 0, outdated = false) => describeStatus({ kind: 'checked', vulnerable, unknown, outdated });

        assert.strictEqual(describeStatus({ kind: 'hidden' }), undefined);
        assert.deepStrictEqual([text(2)?.text, text(2)?.attention], ['$(warning) 2 vulnerable', true]);
        assert.strictEqual(text(0)?.text, '$(shield) No known vulnerabilities');
        assert.strictEqual(text(0, 3)?.text, '$(shield) Partly checked');
        assert.match(text(1, 0, true)?.tooltip ?? '', /1 library has known vulnerabilities\. Some build files changed since/);
    });

    test('joins requests and runs once more for one made during a run', async () => {
        let runs = 0;
        let running = 0;
        let most = 0;
        const runner = createRunner(async () => {
            runs++;
            most = Math.max(most, ++running);
            await wait(20);
            running--;
        }, 1);

        runner.request();
        runner.request();
        await wait(10);
        runner.request();
        await wait(80);
        runner.dispose();
        runner.request();
        await wait(20);

        assert.deepStrictEqual([runs, most], [2, 1]);
    });

    test('knows which projects changed since they were read', () => {
        const outdated = new OutdatedBuildTools();

        outdated.changed('npm');
        assert.strictEqual(outdated.any, false);

        outdated.reading(['npm'])(['npm']);
        outdated.changed('npm');
        assert.strictEqual(outdated.any, true);

        // Reading after the file was deleted finds nothing, which is also up to date.
        outdated.reading(['npm'])([]);
        assert.strictEqual(outdated.any, false);

        outdated.reading(['maven'])(['maven']);
        const done = outdated.reading(['maven']);

        outdated.changed('maven');
        done(['maven']);
        assert.strictEqual(outdated.any, true);
    });
});
