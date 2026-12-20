import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { ProviderError } from '../../../ai/chat-provider';
import { StructuredOutputError } from '../../../ai/structured-output';
import { createDependencySnippet } from '../../../recommend/dependency-snippet';
import { createMavenProjectContext } from '../maven-project-context-fixture';
import type { MavenDependencyTreeNode, MavenManagedDependency, MavenProject } from '../../../models/maven';
import type { FittingVersion, JavaFit } from '../../../compatibility/java-fit';
import type { PackageHealthChecker } from '../../../health/package-health';
import type { JavaFitChecker } from '../../../compatibility/java-fit-checker';
import { AdvisorError, recommendDependencies } from '../../../recommend/dependency-advisor';
import { FakeChatProvider } from '../ai/fake-chat-provider';
import { artifact, FakeArtifactSearch } from './fake-artifact-search';

const NOW = Date.UTC(2025, 0, 15);

function createProject(managed: MavenManagedDependency[] = []): MavenProject {
    return {
        modelVersion: '4.0.0',
        groupId: 'org.example',
        artifactId: 'demo',
        version: '1.0.0',
        dependencies: [{ groupId: 'org.web', artifactId: 'starter', version: '1.0.0' }],
        managedDependencies: managed,
        javaCompatibility: { properties: { release: '17' } }
    };
}

function tree(children: MavenDependencyTreeNode[] = []): MavenDependencyTreeNode {
    return { groupId: 'org.example', artifactId: 'demo', version: '1.0.0', type: 'jar', children: [{ groupId: 'org.web', artifactId: 'starter', version: '1.0.0', type: 'jar', scope: 'compile', children }] };
}

function fullContext(managed: MavenManagedDependency[] = [], transitive: MavenDependencyTreeNode[] = []) {
    return createMavenProjectContext(createProject(managed), createProject(managed), tree(transitive));
}

const plan = (extra: Record<string, unknown> = {}): string => JSON.stringify({
    searchTerms: ['csv parser'],
    suggestedArtifacts: [{ groupId: 'org.apache.commons', artifactId: 'commons-csv' }],
    clarification: null,
    ...extra
});

const ranking = (recommendations: unknown[], summary = 'Use commons-csv.'): string => JSON.stringify({ summary, recommendations });

const pickOf = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> =>
    ({ id, scope: 'compile', reason: 'Small and well maintained.', tradeoffs: null, confidence: 'high', ...extra });

function createSearch(): FakeArtifactSearch {
    return new FakeArtifactSearch({
        'g:"org.apache.commons" AND a:"commons-csv"': [artifact('org.apache.commons', 'commons-csv', '1.12.0', { timestamp: Date.UTC(2024, 7, 2), versionCount: 25 })],
        'csv parser': [artifact('com.opencsv', 'opencsv', '5.9', { timestamp: Date.UTC(2024, 5, 1), versionCount: 40 })]
    });
}

suite('Dependency advisor', () => {
    test('recommends a verified artifact with the facts from Maven Central and the project', async () => {
        const provider = new FakeChatProvider([plan(), { content: ranking([pickOf('c1')]), usage: { inputTokens: 300, outputTokens: 50 } }]);

        const result = await recommendDependencies({ provider, search: createSearch(), now: () => NOW }, fullContext(), 'I need to parse CSV files');

        assert.strictEqual(result.kind, 'recommendations');
        assert.ok(result.kind === 'recommendations');
        assert.strictEqual(result.summary, 'Use commons-csv.');
        assert.strictEqual(result.recommendations.length, 1);
        assert.deepStrictEqual(result.recommendations[0], {
            groupId: 'org.apache.commons',
            artifactId: 'commons-csv',
            version: '1.12.0',
            versionManaged: false,
            scope: 'compile',
            presence: 'not-found',
            lastReleased: '2024-08-02',
            monthsSinceRelease: 5,
            versionCount: 25,
            reason: 'Small and well maintained.',
            confidence: 'high',
            snippet: '<dependency>\n    <groupId>org.apache.commons</groupId>\n    <artifactId>commons-csv</artifactId>\n    <version>1.12.0</version>\n</dependency>'
        });
        assert.deepStrictEqual(result.warnings, []);
    });

    test('adds up the token use of both model calls', async () => {
        const provider = new FakeChatProvider([
            { content: plan(), usage: { inputTokens: 100, outputTokens: 20 } },
            { content: ranking([pickOf('c1')]), usage: { inputTokens: 300, outputTokens: 50 } }
        ]);

        const result = await recommendDependencies({ provider, search: createSearch(), now: () => NOW }, fullContext(), 'parse csv');

        assert.deepStrictEqual(result.usage, { inputTokens: 400, outputTokens: 70 });
    });

    test('shows the model the project summary and the real candidates', async () => {
        const provider = new FakeChatProvider([plan(), ranking([pickOf('c1')])]);

        await recommendDependencies({ provider, search: createSearch(), now: () => NOW }, fullContext(), 'I need to parse CSV files');

        const planPrompt = provider.requests[0].messages[1].content;
        const rankingPrompt = provider.requests[1].messages[1].content;

        assert.ok(planPrompt.includes('Java target: 17 (release-configured)'));
        assert.ok(planPrompt.includes('org.web:starter 1.0.0'));
        assert.ok(planPrompt.endsWith('Request\nI need to parse CSV files'));
        assert.ok(rankingPrompt.includes('c1 org.apache.commons:commons-csv, version 1.12.0'));
        assert.ok(rankingPrompt.includes('c2 com.opencsv:opencsv, version 5.9'));
    });

    test('gives both model calls the earlier exchange', async () => {
        const provider = new FakeChatProvider([plan(), ranking([pickOf('c1')])]);
        const history = [{ question: 'i need to read files', reply: 'What kind of files?' }];

        await recommendDependencies({ provider, search: createSearch(), now: () => NOW, history }, fullContext(), 'csv');

        for (const request of provider.requests) {
            assert.ok(request.messages[1].content.includes('You replied. What kind of files?'));
        }
    });

    test('asks for structured replies from the model', async () => {
        const provider = new FakeChatProvider([plan(), ranking([pickOf('c1')])]);

        await recommendDependencies({ provider, search: createSearch(), now: () => NOW, maxOutputTokens: 1234 }, fullContext(), 'parse csv');

        assert.deepStrictEqual(provider.requests.map((request) => [request.jsonSchema?.name, request.maxOutputTokens]), [['search_plan', 1234], ['ranking', 1234]]);
    });

    test('uses the version the project manages and leaves it out of the snippet', async () => {
        const provider = new FakeChatProvider([plan(), ranking([pickOf('c1')])]);
        const context = fullContext([{ groupId: 'org.apache.commons', artifactId: 'commons-csv', version: '1.10.0' }]);

        const result = await recommendDependencies({ provider, search: createSearch(), now: () => NOW }, context, 'parse csv');

        assert.ok(result.kind === 'recommendations');
        assert.strictEqual(result.recommendations[0].version, '1.10.0');
        assert.strictEqual(result.recommendations[0].versionManaged, true);
        assert.ok(!result.recommendations[0].snippet.includes('<version>'));
    });

    test('names the newest release when the project manages an older version', async () => {
        const provider = new FakeChatProvider([plan(), ranking([pickOf('c1')])]);
        const context = fullContext([{ groupId: 'org.apache.commons', artifactId: 'commons-csv', version: '1.10.0' }]);

        const result = await recommendDependencies({ provider, search: createSearch(), now: () => NOW }, context, 'parse csv');

        assert.ok(result.kind === 'recommendations');
        assert.strictEqual(result.recommendations[0].newestVersion, '1.12.0');
    });

    test('does not add a newest release when the version shown is the newest', async () => {
        const provider = new FakeChatProvider([plan(), ranking([pickOf('c1')])]);

        const result = await recommendDependencies({ provider, search: createSearch(), now: () => NOW }, fullContext(), 'parse csv');

        assert.ok(result.kind === 'recommendations');
        assert.ok(!('newestVersion' in result.recommendations[0]));
    });

    test('reports Maven Central requests that were slow', async () => {
        const provider = new FakeChatProvider([plan(), ranking([pickOf('c1')])]);
        let now = 0;

        const result = await recommendDependencies({ provider, search: createSearch(), now: () => NOW, retrieval: { timer: () => (now += 5000) } }, fullContext(), 'parse csv');

        assert.ok(result.kind === 'recommendations');
        assert.deepStrictEqual(result.slowRequests?.map((request) => request.label).sort(), ['Lookup of org.apache.commons:commons-csv', 'Search for "csv parser"']);
    });

    test('reports slow requests when nothing was found', async () => {
        const provider = new FakeChatProvider([plan()]);
        let now = 0;

        const result = await recommendDependencies({ provider, search: new FakeArtifactSearch(), now: () => NOW, retrieval: { timer: () => (now += 5000) } }, fullContext(), 'parse csv');

        assert.ok(result.kind === 'no-candidates');
        assert.strictEqual(result.slowRequests?.length, 2);
    });

    test('leaves slow requests out when every request was quick', async () => {
        const provider = new FakeChatProvider([plan(), ranking([pickOf('c1')])]);

        const result = await recommendDependencies({ provider, search: createSearch(), now: () => NOW }, fullContext(), 'parse csv');

        assert.ok(result.kind === 'recommendations');
        assert.ok(!('slowRequests' in result));
    });

    test('marks a recommendation that the project already has transitively', async () => {
        const provider = new FakeChatProvider([plan(), ranking([pickOf('c1', { reason: 'Already here.' })])]);
        const transitive: MavenDependencyTreeNode[] = [{ groupId: 'org.apache.commons', artifactId: 'commons-csv', version: '1.9.0', type: 'jar', scope: 'compile' }];

        const result = await recommendDependencies({ provider, search: createSearch(), now: () => NOW }, fullContext([], transitive), 'parse csv');

        assert.ok(result.kind === 'recommendations');
        assert.strictEqual(result.recommendations[0].presence, 'transitive');
        assert.strictEqual(result.recommendations[0].transitiveVia, 'org.web:starter');
    });

    test('includes the scope and trade-offs the model chose', async () => {
        const provider = new FakeChatProvider([plan(), ranking([pickOf('c2', { scope: 'test', tradeoffs: 'Larger jar.', confidence: 'low' })])]);

        const result = await recommendDependencies({ provider, search: createSearch(), now: () => NOW }, fullContext(), 'parse csv');

        assert.ok(result.kind === 'recommendations');
        assert.strictEqual(result.recommendations[0].artifactId, 'opencsv');
        assert.strictEqual(result.recommendations[0].tradeoffs, 'Larger jar.');
        assert.strictEqual(result.recommendations[0].confidence, 'low');
        assert.ok(result.recommendations[0].snippet.includes('<scope>test</scope>'));
    });

    test('asks the model again when it picks something that is not a candidate', async () => {
        const provider = new FakeChatProvider([plan(), ranking([pickOf('c9')]), ranking([pickOf('c1')])]);

        const result = await recommendDependencies({ provider, search: createSearch(), now: () => NOW }, fullContext(), 'parse csv');

        assert.ok(result.kind === 'recommendations');
        assert.strictEqual(result.recommendations[0].artifactId, 'commons-csv');
        assert.strictEqual(provider.requests.length, 3);
        assert.ok(provider.requests[2].messages.at(-1)?.content.includes('is not one of the candidate ids'));
    });

    test('fails instead of showing a pick that is not a candidate', async () => {
        const provider = new FakeChatProvider([plan(), ranking([pickOf('c9')]), ranking([pickOf('org.made.up:library')])]);

        await assert.rejects(
            recommendDependencies({ provider, search: createSearch(), now: () => NOW }, fullContext(), 'parse csv'),
            StructuredOutputError
        );
    });

    test('returns the model\'s question when the request is too vague', async () => {
        const provider = new FakeChatProvider([{ content: plan({ searchTerms: [], suggestedArtifacts: [], clarification: 'What kind of files?' }), usage: { inputTokens: 90, outputTokens: 10 } }]);
        const search = createSearch();

        const clock = [0, 40];
        let reads = 0;

        const result = await recommendDependencies({ provider, search, now: () => NOW, timer: () => clock[reads++] }, fullContext(), 'something with files');

        assert.deepStrictEqual(result, { kind: 'clarification', message: 'What kind of files?', timings: { planMs: 40, totalMs: 40 }, usage: { inputTokens: 90, outputTokens: 10 } });
        assert.deepStrictEqual(search.queries, []);
        assert.strictEqual(provider.requests.length, 1);
    });

    test('explains when the plan has nothing to search for and no question', async () => {
        const provider = new FakeChatProvider([plan({ searchTerms: [], suggestedArtifacts: [] })]);

        const result = await recommendDependencies({ provider, search: createSearch(), now: () => NOW }, fullContext(), 'hello');

        assert.ok(result.kind === 'clarification');
        assert.ok(result.message.includes('Try describing'));
    });

    test('reports when nothing suitable is found', async () => {
        const provider = new FakeChatProvider([plan()]);
        const search = new FakeArtifactSearch();

        const result = await recommendDependencies({ provider, search, now: () => NOW }, fullContext(), 'parse csv');

        assert.ok(result.kind === 'no-candidates');
        assert.strictEqual(provider.requests.length, 1);
    });

    test('fails clearly when Maven Central cannot be reached at all', async () => {
        const provider = new FakeChatProvider([plan()]);
        const search = new FakeArtifactSearch({
            'g:"org.apache.commons" AND a:"commons-csv"': new Error('Maven Central search request failed: offline'),
            'csv parser': new Error('Maven Central search request failed: offline')
        });

        await assert.rejects(
            recommendDependencies({ provider, search, now: () => NOW }, fullContext(), 'parse csv'),
            (error: unknown) => error instanceof AdvisorError && error.message.startsWith('Maven Central could not be searched.') && error.message.includes('offline')
        );
    });

    test('carries on with a warning when one search fails', async () => {
        const provider = new FakeChatProvider([plan(), ranking([pickOf('c1')])]);
        const search = new FakeArtifactSearch({
            'g:"org.apache.commons" AND a:"commons-csv"': [artifact('org.apache.commons', 'commons-csv', '1.12.0')],
            'csv parser': new Error('HTTP 429')
        });

        const result = await recommendDependencies({ provider, search, now: () => NOW }, fullContext(), 'parse csv');

        assert.ok(result.kind === 'recommendations');
        assert.strictEqual(result.warnings.length, 1);
        assert.ok(result.warnings[0].includes('HTTP 429'));
    });

    test('warns when the effective POM or dependency tree was not available', async () => {
        const provider = new FakeChatProvider([plan(), ranking([pickOf('c1')])]);
        const context = createMavenProjectContext(createProject());

        const result = await recommendDependencies({ provider, search: createSearch(), now: () => NOW }, context, 'parse csv');

        assert.ok(result.kind === 'recommendations');
        assert.strictEqual(result.warnings.length, 2);
        assert.ok(result.warnings[0].includes('effective POM'));
        assert.ok(result.warnings[1].includes('dependency tree'));
        assert.strictEqual(result.recommendations[0].presence, 'unknown');
    });

    test('rejects an empty question without calling the model', async () => {
        const provider = new FakeChatProvider([]);

        await assert.rejects(recommendDependencies({ provider, search: createSearch() }, fullContext(), ' \n '), AdvisorError);
        assert.strictEqual(provider.requests.length, 0);
    });

    test('passes model errors through unchanged', async () => {
        const error = new ProviderError('authentication', 'Rejected.');
        const provider = new FakeChatProvider([error]);

        await assert.rejects(
            recommendDependencies({ provider, search: createSearch() }, fullContext(), 'parse csv'),
            (thrown: unknown) => thrown === error
        );
    });

    test('stops between the steps when the request is cancelled', async () => {
        const controller = new AbortController();
        const provider = new FakeChatProvider([() => {
            controller.abort();
            return plan();
        }]);
        const search = createSearch();

        await assert.rejects(
            recommendDependencies({ provider, search, now: () => NOW }, fullContext(), 'parse csv', controller.signal),
            (error: unknown) => error instanceof ProviderError && error.kind === 'cancelled'
        );
        assert.deepStrictEqual(search.queries, []);
    });

    test('only offers real artifacts, even when the model suggests made up ones', async () => {
        const provider = new FakeChatProvider([
            plan({ suggestedArtifacts: [{ groupId: 'org.made.up', artifactId: 'csv-magic' }] }),
            ranking([pickOf('c1')])
        ]);
        const search = new FakeArtifactSearch({ 'csv parser': [artifact('com.opencsv', 'opencsv', '5.9')] });

        const result = await recommendDependencies({ provider, search, now: () => NOW }, fullContext(), 'parse csv');

        assert.ok(result.kind === 'recommendations');
        assert.strictEqual(result.recommendations[0].artifactId, 'opencsv');
        assert.ok(!provider.requests[1].messages[1].content.includes('csv-magic'));
    });
});

suite('Dependency snippet', () => {
    test('writes a dependency with a version', () => {
        assert.strictEqual(
            createDependencySnippet('org.lib', 'a', '1.0', 'compile'),
            '<dependency>\n    <groupId>org.lib</groupId>\n    <artifactId>a</artifactId>\n    <version>1.0</version>\n</dependency>'
        );
    });

    test('leaves out the version when it is managed and adds a scope that is not the default', () => {
        assert.strictEqual(
            createDependencySnippet('org.lib', 'a', undefined, 'test'),
            '<dependency>\n    <groupId>org.lib</groupId>\n    <artifactId>a</artifactId>\n    <scope>test</scope>\n</dependency>'
        );
    });

    test('escapes characters that have a meaning in XML', () => {
        assert.ok(createDependencySnippet('a&b', 'c<d>', '1', 'runtime').includes('<groupId>a&amp;b</groupId>'));
        assert.ok(createDependencySnippet('a&b', 'c<d>', '1', 'runtime').includes('<artifactId>c&lt;d&gt;</artifactId>'));
    });

    test('replaces internal candidate ids in the text the model wrote', async () => {
        const provider = new FakeChatProvider([
            plan(),
            ranking(
                [pickOf('c1', { reason: 'Lighter than c2.', tradeoffs: 'Its release is older than c2\'s.' })],
                'Pick c1 for plain parsing, or c2 for bean mapping.'
            )
        ]);

        const result = await recommendDependencies({ provider, search: createSearch(), now: () => NOW }, fullContext(), 'parse csv');

        assert.ok(result.kind === 'recommendations');
        assert.strictEqual(result.summary, 'Pick commons-csv for plain parsing, or opencsv for bean mapping.');
        assert.strictEqual(result.recommendations[0].reason, 'Lighter than opencsv.');
        assert.strictEqual(result.recommendations[0].tradeoffs, 'Its release is older than opencsv\'s.');
    });

    test('lists every artifact that was considered and marks the ones recommended', async () => {
        const provider = new FakeChatProvider([plan(), ranking([pickOf('c2')])]);

        const result = await recommendDependencies({ provider, search: createSearch(), now: () => NOW }, fullContext(), 'parse csv');

        assert.ok(result.kind === 'recommendations');
        assert.deepStrictEqual(result.considered, [
            { groupId: 'org.apache.commons', artifactId: 'commons-csv', version: '1.12.0', recommended: false },
            { groupId: 'com.opencsv', artifactId: 'opencsv', version: '5.9', recommended: true }
        ]);
    });

    test('reports suggestions from the model that Maven Central does not have', async () => {
        const provider = new FakeChatProvider([
            plan({ suggestedArtifacts: [{ groupId: 'org.apache.commons', artifactId: 'commons-csv' }, { groupId: 'org.made.up', artifactId: 'csv' }] }),
            ranking([pickOf('c1')])
        ]);

        const result = await recommendDependencies({ provider, search: createSearch(), now: () => NOW }, fullContext(), 'parse csv');

        assert.ok(result.kind === 'recommendations');
        assert.deepStrictEqual(result.unverifiedSuggestions, ['org.made.up:csv']);
    });

    test('reports unverified suggestions when nothing was found', async () => {
        const provider = new FakeChatProvider([plan()]);

        const result = await recommendDependencies({ provider, search: new FakeArtifactSearch(), now: () => NOW }, fullContext(), 'parse csv');

        assert.ok(result.kind === 'no-candidates');
        assert.deepStrictEqual(result.unverifiedSuggestions, ['org.apache.commons:commons-csv']);
    });

    test('lists only as many dependencies as the summary limit allows', async () => {
        const provider = new FakeChatProvider([plan(), ranking([pickOf('c1')])]);
        const project: MavenProject = {
            ...createProject(),
            dependencies: Array.from({ length: 5 }, (_value, index) => ({ groupId: 'org.dep', artifactId: `lib${index}`, version: '1.0.0' }))
        };
        const context = createMavenProjectContext(project, project, tree());

        await recommendDependencies({ provider, search: createSearch(), now: () => NOW, maxSummaryDependencies: 2 }, context, 'parse csv');

        const planPrompt = provider.requests[0].messages[1].content;

        assert.ok(planPrompt.includes('Direct dependencies (5)'));
        assert.ok(planPrompt.includes('org.dep:lib1'));
        assert.ok(!planPrompt.includes('org.dep:lib2'));
        assert.ok(planPrompt.includes('and 3 more not shown'));
    });

    test('lists up to eighty dependencies when no limit is given', async () => {
        const provider = new FakeChatProvider([plan(), ranking([pickOf('c1')])]);
        const project: MavenProject = {
            ...createProject(),
            dependencies: Array.from({ length: 85 }, (_value, index) => ({ groupId: 'org.dep', artifactId: `lib${index}`, version: '1.0.0' }))
        };

        await recommendDependencies({ provider, search: createSearch(), now: () => NOW }, createMavenProjectContext(project, project, tree()), 'parse csv');

        const planPrompt = provider.requests[0].messages[1].content;

        assert.ok(planPrompt.includes('org.dep:lib79'));
        assert.ok(!planPrompt.includes('org.dep:lib80'));
    });

    test('reports what was searched for', async () => {
        const provider = new FakeChatProvider([plan({ searchTerms: ['csv parser', 'bean mapping'] }), ranking([pickOf('c1')])]);

        const result = await recommendDependencies({ provider, search: createSearch(), now: () => NOW }, fullContext(), 'parse csv');

        assert.ok(result.kind === 'recommendations');
        assert.deepStrictEqual(result.searched, { terms: ['csv parser', 'bean mapping'], suggested: ['org.apache.commons:commons-csv'] });
    });

    test('reports what was searched for when nothing was found', async () => {
        const provider = new FakeChatProvider([plan()]);

        const result = await recommendDependencies({ provider, search: new FakeArtifactSearch(), now: () => NOW }, fullContext(), 'parse csv');

        assert.ok(result.kind === 'no-candidates');
        assert.deepStrictEqual(result.searched, { terms: ['csv parser'], suggested: ['org.apache.commons:commons-csv'] });
    });

    test('times the planning, the Maven Central search and the ranking', async () => {
        const provider = new FakeChatProvider([plan(), ranking([pickOf('c1')])]);
        const clock = [1000, 3100, 6500, 10600];
        let reads = 0;

        const result = await recommendDependencies({ provider, search: createSearch(), now: () => NOW, timer: () => clock[reads++] }, fullContext(), 'parse csv');

        assert.ok(result.kind === 'recommendations');
        assert.deepStrictEqual(result.timings, { planMs: 2100, searchMs: 3400, rankMs: 4100, totalMs: 9600 });
    });

    test('times the planning alone when the model asks a question', async () => {
        const provider = new FakeChatProvider([plan({ searchTerms: [], suggestedArtifacts: [], clarification: 'What kind of files?' })]);
        const clock = [10, 1510];
        let reads = 0;

        const result = await recommendDependencies({ provider, search: createSearch(), now: () => NOW, timer: () => clock[reads++] }, fullContext(), 'files');

        assert.ok(result.kind === 'clarification');
        assert.deepStrictEqual(result.timings, { planMs: 1500, totalMs: 1500 });
    });

    test('times an empty search', async () => {
        const provider = new FakeChatProvider([plan()]);
        const clock = [0, 1000, 1700];
        let reads = 0;

        const result = await recommendDependencies({ provider, search: new FakeArtifactSearch(), now: () => NOW, timer: () => clock[reads++] }, fullContext(), 'parse csv');

        assert.ok(result.kind === 'no-candidates');
        assert.deepStrictEqual(result.timings, { planMs: 1000, searchMs: 700, totalMs: 1700 });
    });
});

suite('Dependency advisor when the project already covers the request', () => {
    const junit = { groupId: 'org.junit.jupiter', artifactId: 'junit-jupiter' };
    const withJunit = () => fullContext([], [{ ...junit, version: '5.11.0', type: 'jar', scope: 'test', children: [] }]);
    const covered = (coveredBy: unknown[], extra: Record<string, unknown> = {}): string =>
        plan({ searchTerms: [], suggestedArtifacts: [], coveredBy, coveredNote: 'JUnit 5 runs unit tests.', ...extra });

    test('answers from the project when a claimed artifact arrives transitively, without searching', async () => {
        const provider = new FakeChatProvider([covered([junit])]);
        const search = createSearch();

        const result = await recommendDependencies({ provider, search, now: () => NOW, timer: () => 0 }, withJunit(), 'i want to test my java code');

        assert.deepStrictEqual(result, {
            kind: 'covered',
            artifacts: [{ ...junit, presence: 'transitive', transitiveVia: 'org.web:starter' }],
            note: 'JUnit 5 runs unit tests.',
            timings: { planMs: 0, totalMs: 0 }
        });
        assert.deepStrictEqual(search.queries, []);
        assert.strictEqual(provider.requests.length, 1);
    });

    test('recognises a direct dependency', async () => {
        const provider = new FakeChatProvider([covered([{ groupId: 'org.web', artifactId: 'starter' }])]);

        const result = await recommendDependencies({ provider, search: createSearch(), now: () => NOW }, fullContext(), 'a web app');

        assert.ok(result.kind === 'covered');
        assert.deepStrictEqual(result.artifacts, [{ groupId: 'org.web', artifactId: 'starter', presence: 'direct', presentVersion: '1.0.0' }]);
    });

    test('shows only the claims that are true', async () => {
        const provider = new FakeChatProvider([covered([junit, { groupId: 'org.made', artifactId: 'up' }])]);

        const result = await recommendDependencies({ provider, search: createSearch(), now: () => NOW }, withJunit(), 'testing');

        assert.ok(result.kind === 'covered');
        assert.deepStrictEqual(result.artifacts.map((artifact) => artifact.artifactId), ['junit-jupiter']);
    });

    test('looks the artifact up instead when the claim is false', async () => {
        const provider = new FakeChatProvider([covered([{ groupId: 'org.apache.commons', artifactId: 'commons-csv' }]), ranking([pickOf('c1')])]);

        const result = await recommendDependencies({ provider, search: createSearch(), now: () => NOW }, fullContext(), 'parse csv');

        assert.ok(result.kind === 'recommendations');
        assert.strictEqual(result.recommendations[0].presence, 'not-found');
    });

    test('does not believe a claim that cannot be checked', async () => {
        const provider = new FakeChatProvider([covered([junit])]);
        const context = createMavenProjectContext(createProject());

        const result = await recommendDependencies({ provider, search: createSearch(), now: () => NOW }, context, 'testing');

        assert.strictEqual(result.kind, 'no-candidates');
    });

    test('still searches with the plan\'s own terms when the claim is false', async () => {
        const provider = new FakeChatProvider([plan({ coveredBy: [junit] }), ranking([pickOf('c1')])]);
        const search = createSearch();

        await recommendDependencies({ provider, search, now: () => NOW }, fullContext(), 'parse csv');

        assert.ok(search.queries.includes('csv parser'));
        assert.ok(!search.queries.some((query) => query.includes('junit')));
    });
});

suite('Dependency advisor Java compatibility', () => {
    function stubChecker(fit: JavaFit, fitting?: FittingVersion) {
        const seen: { target?: number | undefined; coordinates: string[] } = { coordinates: [] };
        const checker = {
            check: async (coordinate: { version: string }, target: number | undefined) => {
                seen.target = target;
                seen.coordinates.push(coordinate.version);

                return fit;
            },
            findFittingVersion: async () => fitting
        } as unknown as JavaFitChecker;

        return { checker, seen };
    }

    test('adds how the version fits the Java version of the project', async () => {
        const { checker, seen } = stubChecker({ status: 'too-new', builtFor: 21, target: 17, tooNew: 4, total: 4 }, { version: '1.11.0', builtFor: 8 });
        const provider = new FakeChatProvider([plan(), ranking([pickOf('c1')])]);

        const result = await recommendDependencies({ provider, search: createSearch(), now: () => NOW, javaFit: checker }, fullContext(), 'I need to parse CSV files');

        assert.ok(result.kind === 'recommendations');
        assert.deepStrictEqual(result.recommendations[0].javaFit, { status: 'too-new', builtFor: 21, target: 17, tooNew: 4, total: 4 });
        assert.deepStrictEqual(result.recommendations[0].fittingVersion, { version: '1.11.0', builtFor: 8 });
        assert.strictEqual(seen.target, 17);
        assert.deepStrictEqual(seen.coordinates, ['1.12.0']);
    });

    test('checks the version the project manages, not the newest one', async () => {
        const { checker, seen } = stubChecker({ status: 'fits', builtFor: 8, target: 17 });
        const provider = new FakeChatProvider([plan(), ranking([pickOf('c1')])]);
        const managed = [{ groupId: 'org.apache.commons', artifactId: 'commons-csv', version: '1.9.0' }];

        await recommendDependencies({ provider, search: createSearch(), now: () => NOW, javaFit: checker }, fullContext(managed), 'I need to parse CSV files');

        assert.deepStrictEqual(seen.coordinates, ['1.9.0']);
    });

    test('adds what deps.dev knows when the health check is given', async () => {
        const health = { check: async () => ({ status: 'found', health: { licenses: ['Apache-2.0'], deprecated: false } }) } as unknown as PackageHealthChecker;
        const provider = new FakeChatProvider([plan(), ranking([pickOf('c1')])]);

        const result = await recommendDependencies({ provider, search: createSearch(), now: () => NOW, health }, fullContext(), 'I need to parse CSV files');

        assert.ok(result.kind === 'recommendations');
        assert.deepStrictEqual(result.recommendations[0].health, { status: 'found', health: { licenses: ['Apache-2.0'], deprecated: false } });
        assert.strictEqual('javaFit' in result.recommendations[0], false);
    });

    test('adds nothing when the check is not turned on', async () => {
        const provider = new FakeChatProvider([plan(), ranking([pickOf('c1')])]);

        const result = await recommendDependencies({ provider, search: createSearch(), now: () => NOW }, fullContext(), 'I need to parse CSV files');

        assert.ok(result.kind === 'recommendations');
        assert.strictEqual('javaFit' in result.recommendations[0], false);
        assert.strictEqual('health' in result.recommendations[0], false);
    });
});
