import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { createProjectContextFromGradle } from '../../../gradle/gradle-project-context';
import type { GradleBuildStyle } from '../../../gradle/gradle-project-context';
import { parseGradleReport } from '../../../gradle/gradle-report';
import type { GradleReport } from '../../../gradle/gradle-report';
import { createProjectSummary, formatProjectSummary } from '../../../ai/project-summary';
import { findArtifactInProjectContext } from '../../../project/project-context-lookup';
import { collectProjectDependencies } from '../../../security/project-dependencies';
import { MULTI_MODULE_GRADLE_REPORT, SAMPLE_GRADLE_REPORT } from './gradle-report-fixture';

const STYLE: GradleBuildStyle = { dsl: 'kotlin', versionCatalog: false };

function sample(change: (report: GradleReport) => void = () => undefined): GradleReport {
    const report = parseGradleReport(SAMPLE_GRADLE_REPORT).modules[0];

    change(report);

    return report;
}

suite('Gradle project context', () => {
    test('describes the project and the build style', () => {
        const context = createProjectContextFromGradle(sample(), { dsl: 'groovy', versionCatalog: true });

        assert.strictEqual(context.buildTool, 'gradle');
        assert.deepStrictEqual(context.project, { groupId: 'org.lab', name: 'lab-app' });
        assert.deepStrictEqual(context.snippetStyle, { buildTool: 'gradle', dsl: 'groovy', versionCatalog: true });
    });

    test('maps configurations to scopes and resolves versions from the graph', () => {
        const context = createProjectContextFromGradle(sample(), STYLE);
        const byName = new Map(context.declaredDependencies.map((dependency) => [dependency.artifactId, dependency]));

        assert.deepStrictEqual(byName.get('lib-a'), { groupId: 'org.demo', artifactId: 'lib-a', version: '1.0', scope: 'compile', versionManaged: false });
        assert.deepStrictEqual(byName.get('extra'), { groupId: 'org.demo', artifactId: 'extra', version: '2.0', scope: 'provided', versionManaged: true });
        assert.strictEqual(byName.get('rt')?.scope, 'runtime');
        assert.strictEqual(byName.get('testkit')?.scope, 'test');
        assert.strictEqual(byName.get('core')?.versionManaged, true);
        assert.strictEqual(byName.has('demo-bom'), false);
    });

    test('lists the declared platform and its versions as managed', () => {
        const context = createProjectContextFromGradle(sample(), STYLE);

        assert.deepStrictEqual(context.importedPlatforms, [{ groupId: 'org.demo', artifactId: 'demo-bom', version: '1.0' }]);
        assert.strictEqual(context.managedVersions.get('org.demo:core'), '1.0');
        assert.strictEqual(context.managedVersions.get('org.demo:extra'), '2.0');
    });

    test('adds test dependencies to the tree with the test scope', () => {
        const context = createProjectContextFromGradle(sample(), STYLE);
        const names = (context.dependencyTree?.children ?? []).map((node) => node.artifactId).sort();

        assert.deepStrictEqual(names, ['core', 'extra', 'lib-a', 'rt', 'testkit']);
        assert.strictEqual(context.dependencyTree?.children?.find((node) => node.artifactId === 'testkit')?.scope, 'test');
        assert.strictEqual(findArtifactInProjectContext({ groupId: 'org.demo', artifactId: 'testkit' }, context).status, 'direct');
    });

    test('gives each tree entry a scope from where it is on the classpath', () => {
        const context = createProjectContextFromGradle(sample(), STYLE);
        const scopes = new Map((context.dependencyTree?.children ?? []).map((node) => [node.artifactId, node.scope]));

        assert.strictEqual(scopes.get('lib-a'), 'compile');
        assert.strictEqual(scopes.get('extra'), 'provided');
        assert.strictEqual(scopes.get('rt'), 'runtime');
    });

    test('finds a transitive dependency and the one that brings it in', () => {
        const context = createProjectContextFromGradle(sample((report) => {
            report.graphs.runtimeClasspath.children = [{ group: 'org.demo', name: 'lib-a', version: '1.0', children: [{ group: 'org.demo', name: 'utils', version: '1.0' }] }];
        }), STYLE);
        const presence = findArtifactInProjectContext({ groupId: 'org.demo', artifactId: 'utils' }, context);

        assert.strictEqual(presence.status, 'transitive');
    });

    test('reads the Java version from the compatibility settings', () => {
        const context = createProjectContextFromGradle(sample(), STYLE);

        assert.strictEqual(context.javaTargetVersion, 11);
        assert.strictEqual(context.javaConfiguration, 'compatibility-configured');
    });

    test('says when the Java version only matches the JDK that runs Gradle', () => {
        const context = createProjectContextFromGradle(sample((report) => { report.java = { sourceCompatibility: '21', targetCompatibility: '21', gradleJdk: 21 }; }), STYLE);

        assert.strictEqual(context.javaTargetVersion, 21);
        assert.strictEqual(context.javaConfiguration, 'compatibility-or-gradle-jdk');
    });

    test('prefers release over the toolchain and the toolchain over compatibility', () => {
        const release = createProjectContextFromGradle(sample((report) => { report.java = { release: 8, toolchain: 17, targetCompatibility: '11' }; }), STYLE);
        const toolchain = createProjectContextFromGradle(sample((report) => { report.java = { toolchain: 17, targetCompatibility: '11' }; }), STYLE);
        const legacy = createProjectContextFromGradle(sample((report) => { report.java = { targetCompatibility: '1.8' }; }), STYLE);

        assert.deepStrictEqual([release.javaTargetVersion, toolchain.javaTargetVersion, legacy.javaTargetVersion], [8, 17, 8]);
        assert.strictEqual(release.javaConfiguration, 'release-configured');
        assert.strictEqual(toolchain.javaConfiguration, 'toolchain-configured');
    });

    test('leaves the Java version unknown when nothing is set', () => {
        const context = createProjectContextFromGradle(sample((report) => { report.java = {}; }), STYLE);

        assert.strictEqual(context.javaTargetVersion, undefined);
        assert.strictEqual(context.javaConfiguration, 'unavailable');
    });

    test('says which project does not use the Java plugin', () => {
        const root = createProjectContextFromGradle(sample((report) => { report.javaProject = false; }), STYLE);
        const module = createProjectContextFromGradle(sample((report) => { report.javaProject = false; report.path = ':docs'; }), STYLE);

        assert.ok(root.warnings.some((warning) => warning.startsWith('The root Gradle project does not use the Java plugin')));
        assert.ok(module.warnings.some((warning) => warning.startsWith('The Gradle project :docs does not use the Java plugin')));
    });

    test('reads a module of a build with the dependencies of that module only', () => {
        const build = parseGradleReport(MULTI_MODULE_GRADLE_REPORT);
        const app = build.modules.find((module) => module.path === ':app') as GradleReport;
        const context = createProjectContextFromGradle(app, STYLE);

        assert.strictEqual(context.project.name, 'app');
        assert.deepStrictEqual(context.declaredDependencies.map((dependency) => dependency.artifactId).sort(), ['rt', 'testkit']);
        assert.deepStrictEqual((context.dependencyTree?.children ?? []).map((node) => node.artifactId), ['rt', 'testkit']);
    });

    test('warns and keeps going when a graph could not be resolved', () => {
        const context = createProjectContextFromGradle(sample((report) => { report.graphs.runtimeClasspath = { available: true, error: 'Cannot find a Java installation' }; }), STYLE);

        assert.ok(context.warnings.some((warning) => warning.includes('Cannot find a Java installation')));
        assert.ok(context.dependencyTree !== undefined);
    });

    test('lists the error of each graph when both failed with different reasons', () => {
        const context = createProjectContextFromGradle(sample((report) => {
            report.graphs.compileClasspath = { available: true, error: 'First reason.' };
            report.graphs.runtimeClasspath = { available: true, error: 'Second reason.' };
        }), STYLE);
        const warning = context.warnings.find((text) => text.includes('First reason.')) as string;

        assert.ok(warning.includes('Second reason.'));
    });

    test('says the reason once when both graphs failed for the same reason', () => {
        const context = createProjectContextFromGradle(sample((report) => {
            report.graphs.compileClasspath = { available: true, error: 'Same reason.' };
            report.graphs.runtimeClasspath = { available: true, error: 'Same reason.' };
        }), STYLE);

        assert.strictEqual(context.warnings.filter((text) => text.includes('Same reason.')).length, 1);
        assert.ok(!context.warnings.some((text) => text.includes('Same reason. Same reason.')));
    });

    test('reports a failure of the test classpath and keeps the declared versions', () => {
        const context = createProjectContextFromGradle(sample((report) => {
            report.graphs.testRuntimeClasspath = { available: true, error: 'Test classpath failed.' };
        }), STYLE);

        assert.ok(context.warnings.some((text) => text.includes('test classpath') && text.includes('Test classpath failed.')));
        assert.strictEqual(context.declaredDependencies.find((dependency) => dependency.artifactId === 'testkit')?.version, '1.0');
    });

    test('has no test classpath warning when it resolved', () => {
        assert.ok(!createProjectContextFromGradle(sample(), STYLE).warnings.some((text) => text.includes('test classpath')));
    });

    test('has no tree when both graphs failed', () => {
        const context = createProjectContextFromGradle(sample((report) => {
            report.graphs.compileClasspath = { available: true, error: 'x' };
            report.graphs.runtimeClasspath = { available: true, error: 'x' };
        }), STYLE);

        assert.strictEqual(context.dependencyTree, undefined);
        assert.strictEqual(findArtifactInProjectContext({ groupId: 'org.demo', artifactId: 'utils' }, context).status, 'unknown');
    });

    test('says when the root project is not a Java project', () => {
        const context = createProjectContextFromGradle(sample((report) => { report.javaProject = false; }), STYLE);

        assert.ok(context.warnings.some((warning) => warning.includes('Java plugin')));
    });

    test('works with the project summary and the vulnerability check', () => {
        const context = createProjectContextFromGradle(sample(), STYLE);
        const summary = createProjectSummary(context);
        const collected = collectProjectDependencies(context);

        assert.strictEqual(summary.project, 'org.lab:lab-app');
        assert.deepStrictEqual(summary.importedBoms, ['org.demo:demo-bom:1.0']);
        assert.strictEqual(summary.javaTargetVersion, 11);
        assert.strictEqual(collected.includesTransitive, true);
        assert.ok(collected.dependencies.some((dependency) => dependency.artifactId === 'rt' && dependency.direct));
        assert.ok(collected.dependencies.some((dependency) => dependency.artifactId === 'testkit' && dependency.scope === 'test'));
    });
});

suite('Gradle project summary text', () => {
    test('tells the model the build tool and calls the imported entries platforms', () => {
        const text = formatProjectSummary(createProjectSummary(createProjectContextFromGradle(sample(), STYLE)));

        assert.ok(text.includes('Build tool: Gradle'));
        assert.ok(text.includes('Platforms: org.demo:demo-bom:1.0'));
        assert.ok(!text.includes('Imported BOMs'));
        assert.ok(text.includes('org.demo:extra 2.0 [provided'));
    });
});
