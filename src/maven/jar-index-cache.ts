import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { isJarClassIndex } from './jar-inspector';
import type { JarClassIndex, JarClassIndexStore } from './jar-inspector';

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const INDEX_FILE_PATTERN = /^[0-9a-f]{64}\.json$/;
const MAX_INDEX_FILE_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_ENTRY_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const STALE_TEMPORARY_FILE_AGE_MS = 60 * 60 * 1000;

export class JarIndexCache implements JarClassIndexStore {
    hits = 0;
    misses = 0;
    writeFailures = 0;

    constructor(private readonly directory: string) {}

    private getIndexPath(sha256: string): string | undefined {
        return SHA256_PATTERN.test(sha256) ? path.join(this.directory, `${sha256}.json`) : undefined;
    }

    async get(sha256: string): Promise<JarClassIndex | undefined> {
        const indexPath = this.getIndexPath(sha256);

        if (indexPath !== undefined) {
            try {
                if ((await stat(indexPath)).size <= MAX_INDEX_FILE_BYTES) {
                    const stored: unknown = JSON.parse(await readFile(indexPath, 'utf8'));

                    if (isJarClassIndex(stored)) {
                        this.hits++;
                        await this.markUsed(indexPath);

                        return stored;
                    }
                }
            } catch {
                // A missing, unreadable or corrupt file is treated as a cache miss.
            }
        }

        this.misses++;

        return undefined;
    }

    async set(sha256: string, index: JarClassIndex): Promise<void> {
        const indexPath = this.getIndexPath(sha256);

        if (indexPath === undefined) {
            this.writeFailures++;
            return;
        }

        const temporaryPath = `${indexPath}.${randomBytes(6).toString('hex')}.tmp`;

        try {
            await mkdir(this.directory, { recursive: true });
            // Write to a temporary file first so a reader never sees a partially written index.
            await writeFile(temporaryPath, JSON.stringify(index), 'utf8');

            try {
                await rename(temporaryPath, indexPath);
            } catch (error) {
                // On Windows, renaming onto a file that another writer or reader has open can fail. A file that
                // is already in place is a complete index for the same JAR contents, so the write is not lost.
                if (!(await this.isStoredFile(indexPath))) {
                    throw error;
                }

                await rm(temporaryPath, { force: true }).catch(() => undefined);
            }
        } catch {
            this.writeFailures++;
            await rm(temporaryPath, { force: true }).catch(() => undefined);
        }
    }

    async prune(maxEntryAgeMs: number = DEFAULT_MAX_ENTRY_AGE_MS): Promise<number> {
        let fileNames: string[];

        try {
            fileNames = await readdir(this.directory);
        } catch {
            return 0;
        }

        const now = Date.now();
        let removedFiles = 0;

        for (const fileName of fileNames) {
            const isIndexFile = INDEX_FILE_PATTERN.test(fileName);

            if (!isIndexFile && !fileName.endsWith('.tmp')) {
                continue;
            }

            const filePath = path.join(this.directory, fileName);
            const maxAgeMs = isIndexFile ? maxEntryAgeMs : STALE_TEMPORARY_FILE_AGE_MS;

            try {
                if (now - (await stat(filePath)).mtimeMs > maxAgeMs) {
                    await rm(filePath, { force: true });
                    removedFiles++;
                }
            } catch {
                // The file may have been removed by another window in the meantime.
            }
        }

        return removedFiles;
    }

    private async isStoredFile(indexPath: string): Promise<boolean> {
        try {
            return (await stat(indexPath)).isFile();
        } catch {
            return false;
        }
    }

    // Entries that are still in use have their modification time refreshed, so pruning only removes unused ones.
    private async markUsed(indexPath: string): Promise<void> {
        const now = new Date();

        await utimes(indexPath, now, now).catch(() => undefined);
    }
}

export async function clearJarIndexCache(directory: string): Promise<void> {
    await rm(directory, { recursive: true, force: true });
}
