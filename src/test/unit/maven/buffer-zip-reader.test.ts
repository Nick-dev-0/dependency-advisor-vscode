import * as assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import * as yauzl from 'yauzl';
import { BufferZipReader } from '../../../maven/buffer-zip-reader';
import { inspectMavenJar } from '../../../maven/jar-inspector';
import { createClassFile, createStoredZip } from './test-jars';

interface ReadResult {
    error: Error | null;
    bytesRead: number | undefined;
}

function readRange(reader: BufferZipReader, length: number, offset: number, position: number, target: Buffer): Promise<ReadResult> {
    return new Promise((resolve) => {
        const callback = (error: Error | null, bytesRead?: number): void => resolve({ error, bytesRead });

        reader.read(target, offset, length, position, callback as (error: Error | null) => void);
    });
}

suite('Maven JAR in-memory ZIP reader', () => {
    test('copies the requested range into the target buffer', async () => {
        const reader = new BufferZipReader(Buffer.from('0123456789'));
        const target = Buffer.alloc(6, 0x2e);
        const result = await readRange(reader, 4, 1, 3, target);

        assert.strictEqual(result.error, null);
        assert.strictEqual(result.bytesRead, 4);
        assert.strictEqual(target.toString(), '.3456.');
    });

    test('clamps reads that run past the end of the content or the target buffer', async () => {
        const reader = new BufferZipReader(Buffer.from('0123456789'));
        const pastContent = await readRange(reader, 8, 0, 6, Buffer.alloc(8));
        const pastTarget = await readRange(reader, 8, 3, 0, Buffer.alloc(5));
        const beyondContent = await readRange(reader, 4, 0, 12, Buffer.alloc(4));

        assert.strictEqual(pastContent.bytesRead, 4);
        assert.strictEqual(pastTarget.bytesRead, 2);
        assert.strictEqual(beyondContent.bytesRead, 0);
    });

    test('rejects a negative position and an offset outside the target buffer', () => {
        const reader = new BufferZipReader(Buffer.from('0123456789'));
        const callback = (): void => assert.fail('The callback must not run for an invalid read.');

        assert.throws(() => reader.read(Buffer.alloc(4), 0, 4, -1, callback), RangeError);
        assert.throws(() => reader.read(Buffer.alloc(4), 5, 1, 0, callback), RangeError);
        assert.throws(() => reader.read(Buffer.alloc(4), -1, 1, 0, callback), RangeError);
    });

    test('returns correct data across many consecutive reads, including the ones that yield', async () => {
        const content = Buffer.from(Array.from({ length: 1000 }, (_, index) => index % 251));
        const reader = new BufferZipReader(content);

        for (let position = 0; position < 1000; position++) {
            const target = Buffer.alloc(1);
            const result = await readRange(reader, 1, 0, position, target);

            assert.strictEqual(result.bytesRead, 1);
            assert.strictEqual(target[0], content[position]);
        }
    });

    test('lets other work run while a long sequence of reads is in progress', async () => {
        const reader = new BufferZipReader(Buffer.alloc(16));
        let otherWorkRan = false;

        setImmediate(() => {
            otherWorkRan = true;
        });

        const pending = (async () => {
            let ranBeforeFinishing = false;

            for (let index = 0; index < 500; index++) {
                await readRange(reader, 1, 0, 0, Buffer.alloc(1));
            }

            ranBeforeFinishing = otherWorkRan;

            return ranBeforeFinishing;
        })();

        assert.strictEqual(await pending, true);
    });

    test('provides the byte range for entries that are read as a stream', async () => {
        const jar = createStoredZip([{ name: 'a/One.class', data: createClassFile(61) }]);
        const zipFile = await yauzl.fromRandomAccessReaderPromise(new BufferZipReader(jar), jar.length, { autoClose: false });

        try {
            const entries: yauzl.Entry[] = [];

            for await (const entry of zipFile.eachEntry()) {
                entries.push(entry);
            }

            const stream = await zipFile.openReadStreamPromise(entries[0]);
            const chunks: Buffer[] = [];

            for await (const chunk of stream) {
                chunks.push(chunk as Buffer);
            }

            assert.deepStrictEqual(Buffer.concat(chunks), createClassFile(61));
        } finally {
            zipFile.close();
        }
    });

    test('inspects a JAR with thousands of entries', async () => {
        const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'dependency-advisor-jar-test-'));
        const jarPath = path.join(temporaryDirectory, 'large.jar');
        const entries = Array.from({ length: 3000 }, (_, index) => ({
            name: `pkg${index % 7}/Class${index}.class`,
            data: createClassFile(index % 2 === 0 ? 61 : 65)
        }));

        try {
            await writeFile(jarPath, createStoredZip(entries));

            const result = await inspectMavenJar(jarPath);

            assert.strictEqual(result.classCount, 3000);
            assert.strictEqual(result.baseClassCount, 3000);
            assert.strictEqual(result.invalidClassEntries.length, 0);
        } finally {
            await rm(temporaryDirectory, { recursive: true, force: true });
        }
    });
});
