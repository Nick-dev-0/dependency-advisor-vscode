import { readFile, stat } from 'node:fs/promises';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import * as yauzl from 'yauzl';
import type { Entry, ZipFile } from 'yauzl';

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

export interface MavenJarInspectionOptions {
    targetJavaVersion?: number;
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

interface JavaClassEntry {
    entry: Entry;
    logicalName: string;
    javaRelease?: number;
}

interface ScannedJavaClass {
    entryName: string;
    logicalName: string;
    javaRelease?: number;
    version: JavaClassFileVersion;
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

export function parseJavaClassFileVersion(header: Buffer): JavaClassFileVersion {
    if (header.length < JAVA_CLASS_FILE_HEADER_SIZE) {
        throw new InvalidJavaClassFileError('Java class file header is shorter than 8 bytes.');
    }

    if (header.readUInt32BE(0) !== JAVA_CLASS_FILE_MAGIC) {
        throw new InvalidJavaClassFileError('Java class file has an invalid magic number.');
    }

    const minorVersion = header.readUInt16BE(4);
    const majorVersion = header.readUInt16BE(6);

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

function isHigherClassFileVersion(candidate: JavaClassFileVersion, current: JavaClassFileVersion): boolean {
    return candidate.majorVersion > current.majorVersion
        || (candidate.majorVersion === current.majorVersion && candidate.minorVersion > current.minorVersion);
}

function findHighestClassVersion(classes: ScannedJavaClass[]): JavaClassFileVersion | undefined {
    let highestVersion: JavaClassFileVersion | undefined;

    for (const scannedClass of classes) {
        if (!highestVersion || isHigherClassFileVersion(scannedClass.version, highestVersion)) {
            highestVersion = scannedClass.version;
        }
    }

    return highestVersion;
}

async function inspectClassEntries(zipFile: ZipFile, jar: Buffer | undefined, entries: JavaClassEntry[], maxInMemoryEntryBytes: number): Promise<{ classes: ScannedJavaClass[]; invalidClassEntries: string[] }> {
    const classes: ScannedJavaClass[] = [];
    const invalidClassEntries: string[] = [];

    for (const classEntry of entries) {
        const header = await readJavaClassFileHeader(zipFile, jar, classEntry.entry, maxInMemoryEntryBytes);

        try {
            classes.push({
                entryName: classEntry.entry.fileName,
                logicalName: classEntry.logicalName,
                ...(classEntry.javaRelease === undefined ? {} : { javaRelease: classEntry.javaRelease }),
                version: parseJavaClassFileVersion(header)
            });
        } catch (error: unknown) {
            if (error instanceof InvalidJavaClassFileError) {
                invalidClassEntries.push(classEntry.entry.fileName);
                continue;
            }

            throw error;
        }
    }

    return { classes, invalidClassEntries };
}

function selectClassesForJavaRelease(classes: ScannedJavaClass[], targetJavaVersion: number): ScannedJavaClass[] {
    const selectedClasses = new Map<string, ScannedJavaClass>();

    for (const scannedClass of classes) {
        const classRelease = scannedClass.javaRelease ?? 0;

        if (classRelease > targetJavaVersion) {
            continue;
        }

        const currentlySelectedClass = selectedClasses.get(scannedClass.logicalName);
        const currentlySelectedRelease = currentlySelectedClass?.javaRelease ?? 0;

        if (!currentlySelectedClass || classRelease > currentlySelectedRelease) {
            selectedClasses.set(scannedClass.logicalName, scannedClass);
        }
    }

    return [...selectedClasses.values()];
}

function createTargetCompatibilitySummary(classes: ScannedJavaClass[], targetJavaVersion: number): MavenJarTargetCompatibilitySummary {
    const selectedClasses = selectClassesForJavaRelease(classes, targetJavaVersion);
    const highestSelectedClassVersion = findHighestClassVersion(selectedClasses);

    const classFilesExceedingTarget = selectedClasses.filter(
        (scannedClass) => scannedClass.version.majorVersion > targetJavaVersion + 44
    ).length;

    const previewClasses = selectedClasses.filter((scannedClass) => scannedClass.version.previewFeatures);

    const previewClassVersionMismatchCount = previewClasses.filter(
        (scannedClass) => scannedClass.version.javaVersion !== targetJavaVersion
    ).length;

    return {
        targetJavaVersion,
        selectedClassCount: selectedClasses.length,
        ...(highestSelectedClassVersion === undefined ? {} : { highestSelectedClassVersion }),
        classFilesExceedingTarget,
        previewClassCount: previewClasses.length,
        previewClassVersionMismatchCount
    };
}

export async function inspectMavenJar(jarPath: string, options: MavenJarInspectionOptions = {}): Promise<MavenJarInspectionResult> {
    const targetJavaVersion = options.targetJavaVersion;

    if (targetJavaVersion !== undefined && (!Number.isSafeInteger(targetJavaVersion) || targetJavaVersion < 1)) {
        throw new RangeError('Target Java version must be a positive integer.');
    }

    const maxBufferedJarBytes = options.maxBufferedJarBytes ?? DEFAULT_MAX_BUFFERED_JAR_BYTES;
    const maxInMemoryEntryBytes = options.maxInMemoryEntryBytes ?? DEFAULT_MAX_IN_MEMORY_ENTRY_BYTES;

    if (!Number.isSafeInteger(maxBufferedJarBytes) || maxBufferedJarBytes < 0 || !Number.isSafeInteger(maxInMemoryEntryBytes) || maxInMemoryEntryBytes < 0) {
        throw new RangeError('JAR read limits must be non-negative integers.');
    }

    const zipOptions = { autoClose: false, validateEntrySizes: true };
    // Reading the JAR once avoids two threadpool reads per central directory entry.
    const jar = (await stat(jarPath)).size <= maxBufferedJarBytes ? await readFile(jarPath) : undefined;
    const zipFile = jar === undefined
        ? await yauzl.openPromise(jarPath, zipOptions)
        : await yauzl.fromBufferPromise(jar, zipOptions);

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

        const { classes, invalidClassEntries } = await inspectClassEntries(zipFile, jar, javaClassEntries, maxInMemoryEntryBytes);

        const baseClasses = classes.filter((scannedClass) => scannedClass.javaRelease === undefined);
        const versionedClasses = new Map<number, ScannedJavaClass[]>();

        for (const scannedClass of classes) {
            if (scannedClass.javaRelease === undefined) {
                continue;
            }

            const releaseClasses = versionedClasses.get(scannedClass.javaRelease) ?? [];
            releaseClasses.push(scannedClass);
            versionedClasses.set(scannedClass.javaRelease, releaseClasses);
        }

        const versionedClassVersions: MavenJarVersionedClassSummary[] = [...versionedClasses.entries()]
            .sort(([firstRelease], [secondRelease]) => firstRelease - secondRelease)
            .map(([javaRelease, releaseClasses]) => {
                const highestClassVersion = findHighestClassVersion(releaseClasses);

                return {
                    javaRelease,
                    classCount: releaseClasses.length,
                    ...(highestClassVersion === undefined ? {} : { highestClassVersion })
                };
            });

        const highestBaseClassVersion = findHighestClassVersion(baseClasses);
        const targetCompatibility = targetJavaVersion === undefined
            ? undefined
            : createTargetCompatibilitySummary(classes, targetJavaVersion);

        return {
            jarPath: path.resolve(jarPath),
            isMultiRelease,
            classCount: classes.length,
            baseClassCount: baseClasses.length,
            ...(highestBaseClassVersion === undefined ? {} : { highestBaseClassVersion }),
            versionedClassVersions,
            ...(targetCompatibility === undefined ? {} : { targetCompatibility }),
            invalidClassEntries
        };
    } finally {
        zipFile.close();
    }
}