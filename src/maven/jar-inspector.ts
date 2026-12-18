import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import * as yauzl from 'yauzl';
import type { Entry, ZipFile } from 'yauzl';
import { BufferZipReader } from './buffer-zip-reader';

export interface JavaClassFileVersion {
    majorVersion: number;
    minorVersion: number;
    javaVersion?: number;
    previewFeatures: boolean;
}

export interface MavenJarVersionedClassSummary {
    javaRelease: number;
    classCount: number;
    highestClassVersion?: JavaClassFileVersion;
}

export interface MavenJarTargetCompatibilitySummary {
    targetJavaVersion: number;
    selectedClassCount: number;
    highestSelectedClassVersion?: JavaClassFileVersion;
    classFilesExceedingTarget: number;
    previewClassCount: number;
    previewClassVersionMismatchCount: number;
}

export interface JarClassIndexStore {
    get(sha256: string): Promise<JarClassIndex | undefined>;
    set(sha256: string, index: JarClassIndex): Promise<void>;
}

export interface MavenJarInspectionOptions {
    targetJavaVersion?: number;
    indexCache?: JarClassIndexStore;
    /** JARs larger than this are read with yauzl's streaming reader instead of being loaded into memory. */
    maxBufferedJarBytes?: number;
    /** Class entries larger than this are streamed instead of being inflated in memory. */
    maxInMemoryEntryBytes?: number;
}

export interface MavenJarInspectionResult {
    jarPath: string;
    isMultiRelease: boolean;
    classCount: number;
    baseClassCount: number;
    highestBaseClassVersion?: JavaClassFileVersion;
    versionedClassVersions: MavenJarVersionedClassSummary[];
    targetCompatibility?: MavenJarTargetCompatibilitySummary;
    invalidClassEntries: string[];
}

export type JarClassVersionCount = [majorVersion: number, minorVersion: number, classCount: number];

export type JarClassVariant = [javaRelease: number, majorVersion: number, minorVersion: number];

export interface JarClassIndex {
    schemaVersion: number;
    isMultiRelease: boolean;
    singleClasses: JarClassVersionCount[];
    classGroups: JarClassVariant[][];
    /** Every variant of the root module-info.class, kept apart because Java ignores it below release 9. */
    moduleDescriptors: JarClassVariant[];
    invalidClassEntries: string[];
}

interface JavaClassEntry {
    entry: Entry;
    logicalName: string;
    javaRelease?: number;
}

class InvalidJavaClassFileError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'InvalidJavaClassFileError';
    }
}

const JAVA_CLASS_FILE_MAGIC = 0xCAFEBABE;
const JAVA_CLASS_FILE_HEADER_SIZE = 8;
const MAX_MANIFEST_SIZE_BYTES = 1024 * 1024;
// Above these limits we fall back to yauzl's streaming reader, which uses constant memory.
const DEFAULT_MAX_BUFFERED_JAR_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_IN_MEMORY_ENTRY_BYTES = 8 * 1024 * 1024;
const MULTI_RELEASE_DIRECTORY = 'META-INF/versions/';
const BASE_JAVA_RELEASE = 0;
const MODULE_DESCRIPTOR_NAME = 'module-info.class';
const FIRST_MODULE_AWARE_JAVA_RELEASE = 9;

// Increment when the scanning rules change, so that indexes stored by older versions are ignored.
export const JAR_CLASS_INDEX_SCHEMA_VERSION = 2;

export function parseJavaClassFileVersion(header: Buffer): JavaClassFileVersion {
    if (header.length < JAVA_CLASS_FILE_HEADER_SIZE) {
        throw new InvalidJavaClassFileError('Java class file header is shorter than 8 bytes.');
    }

    if (header.readUInt32BE(0) !== JAVA_CLASS_FILE_MAGIC) {
        throw new InvalidJavaClassFileError('Java class file has an invalid magic number.');
    }

    return createJavaClassFileVersion(header.readUInt16BE(6), header.readUInt16BE(4));
}

function createJavaClassFileVersion(majorVersion: number, minorVersion: number): JavaClassFileVersion {
    if (majorVersion < 45) {
        throw new InvalidJavaClassFileError(`Java class file has an unsupported major version: ${majorVersion}.`);
    }

    if (majorVersion >= 56 && minorVersion !== 0 && minorVersion !== 65535) {
        throw new InvalidJavaClassFileError(`Java class file has an invalid minor version ${minorVersion} for major version ${majorVersion}.`);
    }

    return {
        majorVersion,
        minorVersion,
        ...(majorVersion >= 46 ? { javaVersion: majorVersion - 44 } : {}),
        previewFeatures: majorVersion >= 56 && minorVersion === 65535
    };
}

function isPreviewClassFileVersion(majorVersion: number, minorVersion: number): boolean {
    return majorVersion >= 56 && minorVersion === 65535;
}

function isHigherClassFileVersion(candidateMajor: number, candidateMinor: number, currentMajor: number, currentMinor: number): boolean {
    return candidateMajor > currentMajor
        || (candidateMajor === currentMajor && candidateMinor > currentMinor);
}

function isMultiReleaseJarManifest(manifestText: string): boolean {
    const physicalLines = manifestText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    const mainSectionLines: string[] = [];

    for (const line of physicalLines) {
        if (line.length === 0) {
            break;
        }

        if (line.startsWith(' ') && mainSectionLines.length > 0) {
            const lastLineIndex = mainSectionLines.length - 1;
            mainSectionLines[lastLineIndex] += line.slice(1);
        } else {
            mainSectionLines.push(line);
        }
    }

    return mainSectionLines.some((line) => {
        const separatorIndex = line.indexOf(':');

        if (separatorIndex < 0) {
            return false;
        }

        const attributeName = line.slice(0, separatorIndex).trim().toLowerCase();
        const attributeValue = line.slice(separatorIndex + 1).trim().toLowerCase();

        return attributeName === 'multi-release' && attributeValue === 'true';
    });
}

function getJavaClassEntry(entry: Entry, isMultiRelease: boolean): JavaClassEntry | undefined {
    const entryName = entry.fileName;

    if (!entryName.startsWith(MULTI_RELEASE_DIRECTORY)) {
        return entryName.toLowerCase().endsWith('.class')
            ? { entry, logicalName: entryName }
            : undefined;
    }

    if (!isMultiRelease) {
        return undefined;
    }

    const versionedPath = entryName.slice(MULTI_RELEASE_DIRECTORY.length);
    const separatorIndex = versionedPath.indexOf('/');

    if (separatorIndex < 0) {
        return undefined;
    }

    const releaseText = versionedPath.slice(0, separatorIndex);

    if (!/^[1-9]\d*$/.test(releaseText)) {
        return undefined;
    }

    const javaRelease = Number(releaseText);
    const logicalName = versionedPath.slice(separatorIndex + 1);

    if (!Number.isSafeInteger(javaRelease) || javaRelease < 9) {
        return undefined;
    }

    if (!logicalName.toLowerCase().endsWith('.class') || logicalName.toUpperCase().startsWith('META-INF/')) {
        return undefined;
    }

    return {
        entry,
        logicalName,
        javaRelease
    };
}

async function readEntryText(zipFile: ZipFile, entry: Entry): Promise<string> {
    if (entry.uncompressedSize > MAX_MANIFEST_SIZE_BYTES) {
        throw new Error(`JAR manifest exceeds the ${MAX_MANIFEST_SIZE_BYTES}-byte size limit.`);
    }

    const readStream = await zipFile.openReadStreamPromise(entry);
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    for await (const chunk of readStream) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buffer.length;

        if (totalBytes > MAX_MANIFEST_SIZE_BYTES) {
            throw new Error(`JAR manifest exceeds the ${MAX_MANIFEST_SIZE_BYTES}-byte size limit.`);
        }

        chunks.push(buffer);
    }

    return Buffer.concat(chunks, totalBytes).toString('utf8');
}

async function streamJavaClassFileHeader(zipFile: ZipFile, entry: Entry): Promise<Buffer> {
    const readStream = await zipFile.openReadStreamPromise(entry);
    const header = Buffer.alloc(JAVA_CLASS_FILE_HEADER_SIZE);
    let headerBytesRead = 0;

    for await (const chunk of readStream) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remainingBytes = JAVA_CLASS_FILE_HEADER_SIZE - headerBytesRead;
        const bytesToCopy = Math.min(buffer.length, remainingBytes);

        if (bytesToCopy > 0) {
            buffer.copy(header, headerBytesRead, 0, bytesToCopy);
            headerBytesRead += bytesToCopy;
        }
    }

    return header.subarray(0, headerBytesRead);
}

async function readJavaClassFileHeader(zipFile: ZipFile, jar: Buffer | undefined, entry: Entry, maxInMemoryEntryBytes: number): Promise<Buffer> {
    if (jar === undefined || entry.uncompressedSize > maxInMemoryEntryBytes) {
        return streamJavaClassFileHeader(zipFile, entry);
    }

    // Parity with openReadStream(): refuse what yauzl would refuse.
    if (entry.isEncrypted()) {
        throw new Error(`Encrypted class entry is not supported: ${entry.fileName}`);
    }

    if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
        throw new Error(`unsupported compression method: ${entry.compressionMethod}`);
    }

    // yauzl checks the local header signature and that the data lies inside the file.
    const { fileDataStart } = await zipFile.readLocalFileHeaderPromise(entry, { minimal: true });
    const raw = jar.subarray(fileDataStart, fileDataStart + entry.compressedSize);
    const data = entry.compressionMethod === 0
        ? raw
        : zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, entry.uncompressedSize) });

    // Same guarantee as validateEntrySizes: no more and no fewer bytes than declared.
    if (data.length !== entry.uncompressedSize) {
        throw new Error(`Size mismatch for ${entry.fileName}: expected ${entry.uncompressedSize}, got ${data.length}.`);
    }

    return data.subarray(0, JAVA_CLASS_FILE_HEADER_SIZE);
}

function isUint16(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xFFFF;
}

function isValidClassFileVersionNumbers(majorVersion: unknown, minorVersion: unknown): boolean {
    if (!isUint16(majorVersion) || !isUint16(minorVersion) || majorVersion < 45) {
        return false;
    }

    return majorVersion < 56 || minorVersion === 0 || minorVersion === 65535;
}

function isValidClassVariant(row: unknown): boolean {
    return Array.isArray(row)
        && row.length === 3
        && Number.isSafeInteger(row[0])
        && row[0] >= 0
        && isValidClassFileVersionNumbers(row[1], row[2]);
}

export function isJarClassIndex(value: unknown): value is JarClassIndex {
    if (typeof value !== 'object' || value === null) {
        return false;
    }

    const index = value as Partial<Record<keyof JarClassIndex, unknown>>;

    if (index.schemaVersion !== JAR_CLASS_INDEX_SCHEMA_VERSION || typeof index.isMultiRelease !== 'boolean') {
        return false;
    }

    if (!Array.isArray(index.singleClasses) || !Array.isArray(index.classGroups) || !Array.isArray(index.moduleDescriptors) || !Array.isArray(index.invalidClassEntries)) {
        return false;
    }

    const validSingleClasses = index.singleClasses.every((row: unknown) =>
        Array.isArray(row)
        && row.length === 3
        && isValidClassFileVersionNumbers(row[0], row[1])
        && Number.isSafeInteger(row[2])
        && row[2] > 0
    );

    const validClassGroups = index.classGroups.every((group: unknown) =>
        Array.isArray(group)
        && group.length > 0
        && group.every(isValidClassVariant)
    );

    return validSingleClasses
        && validClassGroups
        && index.moduleDescriptors.every(isValidClassVariant)
        && index.invalidClassEntries.every((entryName: unknown) => typeof entryName === 'string');
}

async function scanClassEntries(zipFile: ZipFile, jar: Buffer | undefined, entries: JavaClassEntry[], maxInMemoryEntryBytes: number): Promise<{ classGroups: Map<string, JarClassVariant[]>; invalidClassEntries: string[] }> {
    const classGroups = new Map<string, JarClassVariant[]>();
    const invalidClassEntries: string[] = [];

    for (const classEntry of entries) {
        const header = await readJavaClassFileHeader(zipFile, jar, classEntry.entry, maxInMemoryEntryBytes);

        try {
            const version = parseJavaClassFileVersion(header);
            const variant: JarClassVariant = [classEntry.javaRelease ?? BASE_JAVA_RELEASE, version.majorVersion, version.minorVersion];
            const group = classGroups.get(classEntry.logicalName);

            if (group === undefined) {
                classGroups.set(classEntry.logicalName, [variant]);
            } else {
                group.push(variant);
            }
        } catch (error: unknown) {
            if (error instanceof InvalidJavaClassFileError) {
                invalidClassEntries.push(classEntry.entry.fileName);
                continue;
            }

            throw error;
        }
    }

    return { classGroups, invalidClassEntries };
}

function createJarClassIndex(isMultiRelease: boolean, classGroups: Map<string, JarClassVariant[]>, invalidClassEntries: string[]): JarClassIndex {
    // A class name that exists only as a base class needs no per-class record, just a count per bytecode version.
    const singleClassCounts = new Map<string, JarClassVersionCount>();
    const multiVariantGroups: JarClassVariant[][] = [];

    for (const [logicalName, group] of classGroups) {
        if (logicalName === MODULE_DESCRIPTOR_NAME) {
            continue;
        }

        const [javaRelease, majorVersion, minorVersion] = group[0];

        if (group.length === 1 && javaRelease === BASE_JAVA_RELEASE) {
            const key = `${majorVersion}.${minorVersion}`;
            const existing = singleClassCounts.get(key);

            if (existing === undefined) {
                singleClassCounts.set(key, [majorVersion, minorVersion, 1]);
            } else {
                existing[2]++;
            }
        } else {
            multiVariantGroups.push(group);
        }
    }

    const singleClasses = [...singleClassCounts.values()]
        .sort((first, second) => first[0] - second[0] || first[1] - second[1]);

    return {
        schemaVersion: JAR_CLASS_INDEX_SCHEMA_VERSION,
        isMultiRelease,
        singleClasses,
        classGroups: multiVariantGroups,
        moduleDescriptors: classGroups.get(MODULE_DESCRIPTOR_NAME) ?? [],
        invalidClassEntries
    };
}

function assertValidTargetJavaVersion(targetJavaVersion: number | undefined): void {
    if (targetJavaVersion !== undefined && (!Number.isSafeInteger(targetJavaVersion) || targetJavaVersion < 1)) {
        throw new RangeError('Target Java version must be a positive integer.');
    }
}

function createTargetCompatibilitySummary(index: JarClassIndex, targetJavaVersion: number): MavenJarTargetCompatibilitySummary {
    let selectedClassCount = 0;
    let classFilesExceedingTarget = 0;
    let previewClassCount = 0;
    let previewClassVersionMismatchCount = 0;
    let highestMajorVersion: number | undefined;
    let highestMinorVersion = 0;

    const countSelectedClasses = (majorVersion: number, minorVersion: number, classCount: number): void => {
        selectedClassCount += classCount;

        if (majorVersion > targetJavaVersion + 44) {
            classFilesExceedingTarget += classCount;
        }

        if (isPreviewClassFileVersion(majorVersion, minorVersion)) {
            previewClassCount += classCount;

            if (majorVersion - 44 !== targetJavaVersion) {
                previewClassVersionMismatchCount += classCount;
            }
        }

        if (highestMajorVersion === undefined || isHigherClassFileVersion(majorVersion, minorVersion, highestMajorVersion, highestMinorVersion)) {
            highestMajorVersion = majorVersion;
            highestMinorVersion = minorVersion;
        }
    };

    for (const [majorVersion, minorVersion, classCount] of index.singleClasses) {
        countSelectedClasses(majorVersion, minorVersion, classCount);
    }

    // Java ignores module-info.class below release 9, so it only takes part in the comparison for later targets.
    const selectableGroups = targetJavaVersion >= FIRST_MODULE_AWARE_JAVA_RELEASE && index.moduleDescriptors.length > 0
        ? [...index.classGroups, index.moduleDescriptors]
        : index.classGroups;

    // Same rule as the Java runtime: the highest release that does not exceed the target wins, and the first entry wins a tie.
    for (const group of selectableGroups) {
        let selectedVariant: JarClassVariant | undefined;

        for (const variant of group) {
            if (variant[0] > targetJavaVersion) {
                continue;
            }

            if (selectedVariant === undefined || variant[0] > selectedVariant[0]) {
                selectedVariant = variant;
            }
        }

        if (selectedVariant !== undefined) {
            countSelectedClasses(selectedVariant[1], selectedVariant[2], 1);
        }
    }

    const highestSelectedClassVersion = highestMajorVersion === undefined
        ? undefined
        : createJavaClassFileVersion(highestMajorVersion, highestMinorVersion);

    return {
        targetJavaVersion,
        selectedClassCount,
        ...(highestSelectedClassVersion === undefined ? {} : { highestSelectedClassVersion }),
        classFilesExceedingTarget,
        previewClassCount,
        previewClassVersionMismatchCount
    };
}

export function summarizeJarClassIndex(jarPath: string, index: JarClassIndex, options: { targetJavaVersion?: number } = {}): MavenJarInspectionResult {
    const targetJavaVersion = options.targetJavaVersion;

    assertValidTargetJavaVersion(targetJavaVersion);

    let classCount = 0;
    let baseClassCount = 0;
    let highestBaseMajorVersion: number | undefined;
    let highestBaseMinorVersion = 0;
    const versionedReleases = new Map<number, { classCount: number; highestMajorVersion: number; highestMinorVersion: number }>();

    const countBaseClasses = (majorVersion: number, minorVersion: number, count: number): void => {
        baseClassCount += count;

        if (highestBaseMajorVersion === undefined || isHigherClassFileVersion(majorVersion, minorVersion, highestBaseMajorVersion, highestBaseMinorVersion)) {
            highestBaseMajorVersion = majorVersion;
            highestBaseMinorVersion = minorVersion;
        }
    };

    for (const [majorVersion, minorVersion, count] of index.singleClasses) {
        classCount += count;
        countBaseClasses(majorVersion, minorVersion, count);
    }

    const variantGroups = index.moduleDescriptors.length > 0
        ? [...index.classGroups, index.moduleDescriptors]
        : index.classGroups;

    for (const group of variantGroups) {
        for (const [javaRelease, majorVersion, minorVersion] of group) {
            classCount++;

            if (javaRelease === BASE_JAVA_RELEASE) {
                countBaseClasses(majorVersion, minorVersion, 1);
                continue;
            }

            const release = versionedReleases.get(javaRelease);

            if (release === undefined) {
                versionedReleases.set(javaRelease, { classCount: 1, highestMajorVersion: majorVersion, highestMinorVersion: minorVersion });
                continue;
            }

            release.classCount++;

            if (isHigherClassFileVersion(majorVersion, minorVersion, release.highestMajorVersion, release.highestMinorVersion)) {
                release.highestMajorVersion = majorVersion;
                release.highestMinorVersion = minorVersion;
            }
        }
    }

    const versionedClassVersions: MavenJarVersionedClassSummary[] = [...versionedReleases.entries()]
        .sort(([firstRelease], [secondRelease]) => firstRelease - secondRelease)
        .map(([javaRelease, release]) => ({
            javaRelease,
            classCount: release.classCount,
            highestClassVersion: createJavaClassFileVersion(release.highestMajorVersion, release.highestMinorVersion)
        }));

    const highestBaseClassVersion = highestBaseMajorVersion === undefined
        ? undefined
        : createJavaClassFileVersion(highestBaseMajorVersion, highestBaseMinorVersion);

    const targetCompatibility = targetJavaVersion === undefined
        ? undefined
        : createTargetCompatibilitySummary(index, targetJavaVersion);

    return {
        jarPath: path.resolve(jarPath),
        isMultiRelease: index.isMultiRelease,
        classCount,
        baseClassCount,
        ...(highestBaseClassVersion === undefined ? {} : { highestBaseClassVersion }),
        versionedClassVersions,
        ...(targetCompatibility === undefined ? {} : { targetCompatibility }),
        invalidClassEntries: index.invalidClassEntries
    };
}

export async function scanMavenJar(jarPath: string, options: MavenJarInspectionOptions = {}): Promise<JarClassIndex> {
    return await scanJarSource({ path: jarPath }, options);
}

// For a JAR that was downloaded and is held in memory, so nothing has to be written to disk.
export async function scanMavenJarBuffer(jar: Buffer, options: Omit<MavenJarInspectionOptions, 'maxBufferedJarBytes'> = {}): Promise<JarClassIndex> {
    return await scanJarSource({ buffer: jar }, options);
}

async function scanJarSource(source: { path: string } | { buffer: Buffer }, options: MavenJarInspectionOptions): Promise<JarClassIndex> {
    const maxBufferedJarBytes = options.maxBufferedJarBytes ?? DEFAULT_MAX_BUFFERED_JAR_BYTES;
    const maxInMemoryEntryBytes = options.maxInMemoryEntryBytes ?? DEFAULT_MAX_IN_MEMORY_ENTRY_BYTES;

    if (!Number.isSafeInteger(maxBufferedJarBytes) || maxBufferedJarBytes < 0 || !Number.isSafeInteger(maxInMemoryEntryBytes) || maxInMemoryEntryBytes < 0) {
        throw new RangeError('JAR read limits must be non-negative integers.');
    }

    const zipOptions = { autoClose: false, validateEntrySizes: true };
    // Reading the JAR once avoids two threadpool reads per central directory entry.
    const jar = 'buffer' in source
        ? source.buffer
        : (await stat(source.path)).size <= maxBufferedJarBytes ? await readFile(source.path) : undefined;

    // Indexes are stored by the SHA-256 of the JAR contents. JARs above the buffering limit are never cached.
    const cacheEntry = jar !== undefined && options.indexCache !== undefined
        ? { store: options.indexCache, sha256: createHash('sha256').update(jar).digest('hex') }
        : undefined;

    if (cacheEntry !== undefined) {
        const cachedIndex = await cacheEntry.store.get(cacheEntry.sha256);

        if (cachedIndex !== undefined) {
            return cachedIndex;
        }
    }

    const zipFile = jar === undefined
        ? await yauzl.openPromise((source as { path: string }).path, zipOptions)
        : await yauzl.fromRandomAccessReaderPromise(new BufferZipReader(jar), jar.length, zipOptions);

    try {
        const classEntries: Entry[] = [];
        let manifestEntry: Entry | undefined;

        for await (const entry of zipFile.eachEntry()) {
            if (entry.fileName.toUpperCase() === 'META-INF/MANIFEST.MF') {
                manifestEntry = manifestEntry ?? entry;
            } else if (entry.fileName.toLowerCase().endsWith('.class')) {
                classEntries.push(entry);
            }
        }

        const manifestText = manifestEntry ? await readEntryText(zipFile, manifestEntry) : '';
        const isMultiRelease = isMultiReleaseJarManifest(manifestText);

        const javaClassEntries = classEntries
            .map((entry) => getJavaClassEntry(entry, isMultiRelease))
            .filter((entry): entry is JavaClassEntry => entry !== undefined);

        const { classGroups, invalidClassEntries } = await scanClassEntries(zipFile, jar, javaClassEntries, maxInMemoryEntryBytes);

        const index = createJarClassIndex(isMultiRelease, classGroups, invalidClassEntries);

        if (cacheEntry !== undefined) {
            await cacheEntry.store.set(cacheEntry.sha256, index);
        }

        return index;
    } finally {
        zipFile.close();
    }
}

export async function inspectMavenJar(jarPath: string, options: MavenJarInspectionOptions = {}): Promise<MavenJarInspectionResult> {
    const targetJavaVersion = options.targetJavaVersion;

    assertValidTargetJavaVersion(targetJavaVersion);

    const index = await scanMavenJar(jarPath, options);

    return summarizeJarClassIndex(jarPath, index, targetJavaVersion === undefined ? {} : { targetJavaVersion });
}