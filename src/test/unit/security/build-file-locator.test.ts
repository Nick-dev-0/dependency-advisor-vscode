import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { findDependencyInBuildFile } from '../../../security/build-file-locator';
import type { BuildFileKind, WantedDependency } from '../../../security/build-file-locator';
import { planBuildFileWarnings } from '../../../security/build-file-warnings';

const LIB: WantedDependency = { groupId: 'org.demo', artifactId: 'lib' };

// The text that would be underlined, with its line.
function marked(text: string, kind: BuildFileKind, wanted: WantedDependency = LIB): string | undefined {
    const span = findDependencyInBuildFile(text, kind, wanted);

    return span === undefined ? undefined : `${span.line} ${text.split('\n')[span.line].slice(span.start, span.end)}`;
}

suite('Build file locator', () => {
    test('finds the dependency of a POM and not a plugin, comment, exclusion or managed entry', () => {
        const entry = '<dependency><groupId>org.demo</groupId><artifactId>lib</artifactId></dependency>';
        const pom = [
            '<project>',
            `<!-- ${entry} -->`,
            `<dependencyManagement><dependencies>${entry}</dependencies></dependencyManagement>`,
            `<build><plugins><plugin><dependencies>${entry}</dependencies></plugin></plugins></build>`,
            '<dependencies>',
            '<dependency><groupId>a</groupId><artifactId>other</artifactId><exclusions><exclusion><groupId>org.demo</groupId><artifactId>lib</artifactId></exclusion></exclusions></dependency>',
            entry,
            '</dependencies></project>'
        ].join('\n');

        assert.strictEqual(marked(pom, 'pom'), '6 lib');
    });

    test('accepts a group written as a property and falls back to a managed entry', () => {
        const pom = '<dependencyManagement>\n<dependency>\n<groupId>${demo.group}</groupId>\n<artifactId>lib</artifactId>\n</dependency>\n</dependencyManagement>';

        assert.strictEqual(marked(pom, 'pom'), '3 lib');
    });

    test('finds Gradle notations and skips comments', () => {
        assert.strictEqual(marked('// implementation "org.demo:lib:1"\n/* "org.demo:lib:1" */\nurl = "https://x"\nimplementation("org.demo:lib:1.0")', 'gradle'), '3 org.demo:lib');
        assert.strictEqual(marked("implementation group: 'org.demo', name: 'lib', version: '1'", 'gradle'), "0 name: 'lib'");
        assert.strictEqual(marked('implementation "org.demo:library:1"', 'gradle'), undefined);
    });

    test('finds a catalog accessor and not one that only starts the same', () => {
        const wanted = { ...LIB, catalogAccessor: 'demo.lib' };

        assert.strictEqual(marked('api libs.demo.lib.extra\napi libs.demo.library\napi libs.demo.lib', 'gradle', wanted), '2 libs.demo.lib');
    });

    test('finds a library of the version catalog', () => {
        assert.strictEqual(marked('[libraries]\n# x = "org.demo:lib:1"\nx = { module = "org.demo:lib", version = "1" }', 'catalog'), '2 org.demo:lib');
        assert.strictEqual(marked('[libraries]\nx = { group = "org.demo", name = "lib" }', 'catalog'), '1 name = "lib"');
    });
});

suite('Build file warnings', () => {
    test('puts a transitive finding on the line that brings it in and counts what has no line', () => {
        const coordinate = (artifactId: string) => ({ groupId: 'org.demo', artifactId, version: '1.0' });
        const refs = [{ ...coordinate('core'), direct: false, via: 'org.demo:lib' }, { ...coordinate('gone'), direct: true }];
        const plan = planBuildFileWarnings(
            [{ path: 'build.gradle', kind: 'gradle', text: 'implementation "org.demo:lib:1.0"' }],
            { dependencies: refs, includesTransitive: true, skipped: 0 },
            { checks: refs.map((ref) => ({ status: 'checked' as const, coordinate: coordinate(ref.artifactId), vulnerabilities: [{ id: 'GHSA-aaaa-aaaa-aaaa', severity: 'low' as const, fixedIn: [] }], truncated: false, detailsMissing: 0, fromCache: false })) }
        );

        assert.strictEqual(plan.notPlaced, 1);
        assert.strictEqual(plan.warnings.length, 1);
        assert.strictEqual(plan.warnings[0].message, 'org.demo:core 1.0 has 1 known vulnerability, the worst low. It comes in through org.demo:lib.');
        assert.strictEqual(plan.warnings[0].serious, false);
    });
});
