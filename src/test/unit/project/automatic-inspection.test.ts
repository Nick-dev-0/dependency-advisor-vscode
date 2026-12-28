import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { AutomaticInspectionTracker } from '../../../project/automatic-inspection';

suite('Automatic inspection tracker', () => {
    test('starts once for each build tool', () => {
        const tracker = new AutomaticInspectionTracker();

        assert.strictEqual(tracker.decide('maven', true).start, true);
        assert.strictEqual(tracker.decide('maven', true).start, false);
        assert.strictEqual(tracker.decide('gradle', true).start, true);
        assert.strictEqual(tracker.decide('gradle', true).start, false);
    });

    test('does not start in an untrusted workspace and tells the person once', () => {
        const tracker = new AutomaticInspectionTracker();

        assert.deepStrictEqual(tracker.decide('maven', false), { start: false, showUntrustedNotice: true });
        assert.deepStrictEqual(tracker.decide('gradle', false), { start: false, showUntrustedNotice: false });
        assert.deepStrictEqual(tracker.decide('maven', false), { start: false, showUntrustedNotice: false });
    });

    test('starts npm without trust, because nothing is run', () => {
        assert.deepStrictEqual(new AutomaticInspectionTracker().decide('npm', false), { start: true, showUntrustedNotice: false });
    });

    test('still starts for every build tool once the workspace is trusted', () => {
        const tracker = new AutomaticInspectionTracker();

        tracker.decide('maven', false);

        assert.strictEqual(tracker.decide('maven', true).start, true);
        assert.strictEqual(tracker.decide('gradle', true).start, true);
    });

    test('does not start again after an inspection was asked for by hand', () => {
        const tracker = new AutomaticInspectionTracker();

        tracker.markAllStarted();

        assert.strictEqual(tracker.decide('maven', true).start, false);
        assert.strictEqual(tracker.decide('gradle', true).start, false);
    });
});
