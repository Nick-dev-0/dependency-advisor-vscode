import * as path from 'node:path';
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

export interface MavenJarInspectionResult {
    jarPath: string;
    isMultiRelease: boolean;
    classCount: number;
    baseClassCount: number;
    highestBaseClassVersion?: JavaClassFileVersion;
    versionedClassVersions: MavenJarVersionedClassSummary[];
    invalidClassEntries: string[];
}

interface ScannedJavaClass {
    entryName: string;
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

async function readJavaClassFileHeader(zipFile: ZipFile, entry: Entry): Promise<Buffer> {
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

function findHighestClassVersion(classes: ScannedJavaClass[]): JavaClassFileVersion | undefined {
    let highestVersion: JavaClassFileVersion | undefined;

    for (const scannedClass of classes) {
        const currentVersion = scannedClass.version;

        if (
            !highestVersion
            || currentVersion.majorVersion > highestVersion.majorVersion
            || (currentVersion.majorVersion === highestVersion.majorVersion && currentVersion.minorVersion > highestVersion.minorVersion)
        ) {
            highestVersion = currentVersion;
        }
    }

    return highestVersion;
}

async function inspectClassEntries(zipFile: ZipFile, entries: Entry[]): Promise<{ classes: ScannedJavaClass[]; invalidClassEntries: string[] }> {
    const classes: ScannedJavaClass[] = [];
    const invalidClassEntries: string[] = [];

    for (const entry of entries) {
        const header = await readJavaClassFileHeader(zipFile, entry);

        try {
            classes.push({
                entryName: entry.fileName,
                version: parseJavaClassFileVersion(header)
            });
        } catch (error: unknown) {
            if (error instanceof InvalidJavaClassFileError) {
                invalidClassEntries.push(entry.fileName);
                continue;
            }

            throw error;
        }
    }

    return { classes, invalidClassEntries };
}

export async function inspectMavenJar(jarPath: string): Promise<MavenJarInspectionResult> {
    const zipFile = await yauzl.openPromise(jarPath, {
        autoClose: false,
        validateEntrySizes: true
    });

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

        const relevantClassEntries = classEntries.filter((entry) => {
            if (!entry.fileName.startsWith('META-INF/versions/')) {
                return true;
            }

            const versionedEntry = /^META-INF\/versions\/(\d+)\/.+\.class$/i.exec(entry.fileName);

            if (!isMultiRelease || !versionedEntry) {
                return false;
            }

            const javaRelease = Number(versionedEntry[1]);

            return Number.isSafeInteger(javaRelease) && javaRelease >= 9;
        });

        const { classes, invalidClassEntries } = await inspectClassEntries(zipFile, relevantClassEntries);

        const baseClasses: ScannedJavaClass[] = [];
        const versionedClasses = new Map<number, ScannedJavaClass[]>();

        for (const scannedClass of classes) {
            const versionedEntry = /^META-INF\/versions\/(\d+)\/.+\.class$/i.exec(scannedClass.entryName);

            if (!versionedEntry) {
                baseClasses.push(scannedClass);
                continue;
            }

            const javaRelease = Number(versionedEntry[1]);
            const releaseClasses = versionedClasses.get(javaRelease) ?? [];

            releaseClasses.push(scannedClass);
            versionedClasses.set(javaRelease, releaseClasses);
        }

        const versionedClassVersions: MavenJarVersionedClassSummary[] = [...versionedClasses.entries()]
            .sort(([firstRelease], [secondRelease]) => firstRelease - secondRelease)
            .map(([javaRelease, releaseClasses]) => ({
                javaRelease,
                classCount: releaseClasses.length,
                ...(findHighestClassVersion(releaseClasses) === undefined ? {} : {
                    highestClassVersion: findHighestClassVersion(releaseClasses)
                })
            }));

        const baseClassVersion = findHighestClassVersion(baseClasses);

        return {
            jarPath: path.resolve(jarPath),
            isMultiRelease,
            classCount: classes.length,
            baseClassCount: baseClasses.length,
            ...(baseClassVersion === undefined ? {} : { highestBaseClassVersion: baseClassVersion }),
            versionedClassVersions,
            invalidClassEntries
        };
    } finally {
        zipFile.close();
    }
}