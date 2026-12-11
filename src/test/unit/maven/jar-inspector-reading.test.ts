import * as assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { suite, test } from 'mocha';
import { inspectMavenJar, type MavenJarInspectionOptions, type MavenJarInspectionResult } from '../../../maven/jar-inspector';

interface TestZipEntry {
    name: string;
    data: Buffer;
    method?: number;
    /** Deflate the data even when the declared method is not 8, so only the method field is wrong. */
    deflate?: boolean;
    declaredSize?: number;
    flags?: number;
}

const FALLBACK_MODES: ReadonlyArray<{ label: string; options: MavenJarInspectionOptions }> = [
    { label: 'in-memory reading', options: {} },
    { label: 'per-entry streaming fallback', options: { maxInMemoryEntryBytes: 0 } },
    { label: 'whole-JAR streaming fallback', options: { maxBufferedJarBytes: 0 } }
];

function createClassFile(majorVersion: number): Buffer {
    const header = Buffer.alloc(8);

    header.writeUInt32BE(0xCAFEBABE, 0);
    header.writeUInt16BE(0, 4);
    header.writeUInt16BE(majorVersion, 6);

    return Buffer.concat([header, Buffer.from('constant pool and method bodies '.repeat(40))]);
}

function createZip(entries: readonly TestZipEntry[]): Buffer {
    const localParts: Buffer[] = [];
    const centralParts: Buffer[] = [];
    let offset = 0;

    for (const entry of entries) {
        const method = entry.method ?? 8;
        const flags = entry.flags ?? 0;
        const name = Buffer.from(entry.name);
        const stored = (entry.deflate ?? method === 8) ? zlib.deflateRawSync(entry.data) : entry.data;
        const declaredSize = entry.declaredSize ?? entry.data.length;
        const crc = zlib.crc32(entry.data);

        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(flags, 6);
        local.writeUInt16LE(method, 8);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(stored.length, 18);
        local.writeUInt32LE(declaredSize, 22);
        local.writeUInt16LE(name.length, 26);

        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(flags, 8);
        central.writeUInt16LE(method, 10);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(stored.length, 20);
        central.writeUInt32LE(declaredSize, 24);
        central.writeUInt16LE(name.length, 28);
        central.writeUInt32LE(offset, 42);

        localParts.push(local, name, stored);
        centralParts.push(central, name);
        offset += local.length + name.length + stored.length;
    }

    const centralDirectory = Buffer.concat(centralParts);
    const end = Buffer.alloc(22);

    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(centralDirectory.length, 12);
    end.writeUInt32LE(offset, 16);

    return Buffer.concat([...localParts, centralDirectory, end]);
}

async function inspectZip(entries: readonly TestZipEntry[], options: MavenJarInspectionOptions = {}): Promise<MavenJarInspectionResult> {
    const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'dependency-advisor-jar-test-'));
    const jarPath = path.join(temporaryDirectory, 'fixture.jar');

    try {
        await writeFile(jarPath, createZip(entries));
        return await inspectMavenJar(jarPath, options);
    } finally {
        await rm(temporaryDirectory, { recursive: true, force: true });
    }
}

suite('Maven JAR inspector reading safeguards', () => {
    for (const { label, options } of FALLBACK_MODES) {
        test(`reads deflated and stored class entries (${label})`, async () => {
            const result = await inspectZip([
                { name: 'a/Deflated.class', data: createClassFile(65) },
                { name: 'a/Stored.class', data: createClassFile(61), method: 0 }
            ], options);

            assert.strictEqual(result.classCount, 2);
            assert.strictEqual(result.baseClassCount, 2);
            assert.strictEqual(result.highestBaseClassVersion?.majorVersion, 65);
            assert.deepStrictEqual(result.invalidClassEntries, []);
        });

        test(`rejects a class entry whose declared size is too small (${label})`, async () => {
            const data = createClassFile(65);

            await assert.rejects(() => inspectZip([{ name: 'a/Lies.class', data, declaredSize: data.length - 1 }], options));
        });

        test(`rejects a class entry whose declared size is too large (${label})`, async () => {
            const data = createClassFile(65);

            await assert.rejects(() => inspectZip([{ name: 'a/Lies.class', data, declaredSize: data.length + 1 }], options));
        });

        test(`rejects an encrypted class entry (${label})`, async () => {
            await assert.rejects(() => inspectZip([{ name: 'a/Secret.class', data: createClassFile(65), flags: 1 }], options));
        });

        test(`rejects an unsupported compression method (${label})`, async () => {
            await assert.rejects(() => inspectZip([{ name: 'a/Odd.class', data: createClassFile(65), method: 12, deflate: true }], options));
        });
    }

    test('produces identical results in every reading mode', async () => {
        const entries: TestZipEntry[] = [
            { name: 'a/One.class', data: createClassFile(52) },
            { name: 'a/Two.class', data: createClassFile(68), method: 0 },
            { name: 'a/Bad.class', data: Buffer.from('not a class file at all') }
        ];

        // Each run writes its own temporary file, so only the path differs between runs.
        const [inMemory, perEntry, wholeJar] = (await Promise.all(
            FALLBACK_MODES.map(({ options }) => inspectZip(entries, { ...options, targetJavaVersion: 17 }))
        )).map(({ jarPath: _jarPath, ...inspection }) => inspection);

        assert.deepStrictEqual(perEntry, inMemory);
        assert.deepStrictEqual(wholeJar, inMemory);
        assert.deepStrictEqual(inMemory.invalidClassEntries, ['a/Bad.class']);
        assert.strictEqual(inMemory.targetCompatibility?.classFilesExceedingTarget, 1);
    });

    test('rejects invalid read limits', async () => {
        await assert.rejects(() => inspectZip([], { maxBufferedJarBytes: -1 }), RangeError);
        await assert.rejects(() => inspectZip([], { maxInMemoryEntryBytes: 1.5 }), RangeError);
    });
});
