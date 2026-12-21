import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import type { BuildTool, ProjectContext } from '../../../models/project-context';
import { InspectionCoordinator } from '../../../project/inspection-coordinator';
import { ProjectContextStore } from '../../../project/project-context-store';
import { createMavenProjectContext } from '../maven-project-context-fixture';

const MAVEN: ProjectContext = createMavenProjectContext({ modelVersion: '4.0.0', artifactId: 'm', dependencies: [], managedDependencies: [] });
const GRADLE: ProjectContext = { ...MAVEN, buildTool: 'gradle' };

class Harness {
    public readonly store = new ProjectContextStore();
    public readonly runs: Array<{ buildTools: BuildTool[]; message: boolean }> = [];
    public discardedCount = 0;
    public result = true;
    public duringRun: () => Promise<void> = async () => undefined;

    public readonly coordinator = new InspectionCoordinator(
        this.store,
        async (buildTools, message) => {
            this.runs.push({ buildTools, message });

            if (buildTools.includes('maven')) {
                this.store.add('pom.xml', MAVEN);
            }

            if (buildTools.includes('gradle')) {
                this.store.add('build.gradle', GRADLE);
            }

            await this.duringRun();

            return this.result;
        },
        () => {
            this.discardedCount++;
        }
    );
}

suite('Inspection coordinator', () => {
    test('inspects every build tool when none is asked for', async () => {
        const harness = new Harness();

        assert.strictEqual(await harness.coordinator.ensure(), true);
        assert.deepStrictEqual(harness.runs, [{ buildTools: ['maven', 'gradle'], message: false }]);
    });

    test('inspects only the build tool that is asked for', async () => {
        const harness = new Harness();

        await harness.coordinator.ensure({ buildTools: ['gradle'] });

        assert.deepStrictEqual(harness.runs, [{ buildTools: ['gradle'], message: false }]);
        assert.deepStrictEqual(harness.store.getBuildTools(), ['gradle']);
    });

    test('does not inspect a build tool again once it was read', async () => {
        const harness = new Harness();

        await harness.coordinator.ensure({ buildTools: ['gradle'] });
        await harness.coordinator.ensure({ buildTools: ['gradle'] });
        await harness.coordinator.ensure({ buildTools: ['maven'] });
        await harness.coordinator.ensure();

        assert.deepStrictEqual(harness.runs.map((run) => run.buildTools), [['gradle'], ['maven']]);
    });

    test('inspects again when forced and passes the message flag on', async () => {
        const harness = new Harness();

        await harness.coordinator.ensure({ buildTools: ['maven'] });
        await harness.coordinator.ensure({ buildTools: ['maven'], force: true, showCompletionMessage: true });

        assert.deepStrictEqual(harness.runs, [{ buildTools: ['maven'], message: false }, { buildTools: ['maven'], message: true }]);
    });

    test('inspects again only the build tool whose file changed', async () => {
        const harness = new Harness();

        await harness.coordinator.ensure();
        harness.coordinator.invalidate('maven');

        assert.deepStrictEqual(harness.store.getBuildTools(), ['gradle']);

        await harness.coordinator.ensure();

        assert.deepStrictEqual(harness.runs.map((run) => run.buildTools), [['maven', 'gradle'], ['maven']]);
    });

    test('forgets everything when no build tool is given', async () => {
        const harness = new Harness();

        await harness.coordinator.ensure();
        harness.coordinator.invalidate();

        assert.deepStrictEqual(harness.store.getBuildTools(), []);

        await harness.coordinator.ensure();

        assert.strictEqual(harness.runs.length, 2);
    });

    test('shares a run that is already going', async () => {
        const harness = new Harness();
        let release: () => void = () => undefined;

        harness.duringRun = () => new Promise((resolve) => {
            release = resolve;
        });

        const first = harness.coordinator.ensure({ buildTools: ['gradle'] });
        const second = harness.coordinator.ensure({ buildTools: ['gradle'] });

        release();

        assert.deepStrictEqual(await Promise.all([first, second]), [true, true]);
        assert.strictEqual(harness.runs.length, 1);
    });

    test('inspects what a waiting request needs after the running one ends', async () => {
        const harness = new Harness();
        let release: () => void = () => undefined;

        harness.duringRun = () => new Promise((resolve) => {
            release = resolve;
        });

        const first = harness.coordinator.ensure({ buildTools: ['gradle'] });
        const second = harness.coordinator.ensure({ buildTools: ['maven'] });

        release();
        await first;
        harness.duringRun = async () => undefined;
        release();
        await second;

        assert.deepStrictEqual(harness.runs.map((run) => run.buildTools), [['gradle'], ['maven']]);
    });

    test('reports a failed inspection and tries again next time', async () => {
        const harness = new Harness();

        harness.result = false;

        assert.strictEqual(await harness.coordinator.ensure({ buildTools: ['gradle'] }), false);

        harness.result = true;

        assert.strictEqual(await harness.coordinator.ensure({ buildTools: ['gradle'] }), true);
        assert.strictEqual(harness.runs.length, 2);
    });

    test('throws the results away when a build file changed during the inspection', async () => {
        const harness = new Harness();

        harness.duringRun = async () => harness.coordinator.invalidate('gradle');

        assert.strictEqual(await harness.coordinator.ensure(), false);
        assert.strictEqual(harness.discardedCount, 1);
        // Maven did not change, so its project is kept but the Gradle one is gone.
        assert.deepStrictEqual(harness.store.getBuildTools(), ['maven']);

        harness.duringRun = async () => undefined;

        assert.strictEqual(await harness.coordinator.ensure(), true);
        assert.deepStrictEqual(harness.runs.map((run) => run.buildTools), [['maven', 'gradle'], ['maven', 'gradle']]);
    });
});
