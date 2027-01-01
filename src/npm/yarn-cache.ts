// Yarn 2 and newer keep every package as a zip file, and with Plug'n'Play there is no node_modules.
// The licenses are read from the package.json inside those zips. Nothing is unpacked to disk.
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';
import * as yauzl from 'yauzl';
import { MAX_MANIFEST_BYTES } from './npm-lockfile';

const MAX_CANDIDATES = 20;

// The cache inside the project, and the one Yarn shares between projects, where its own defaults put it.
export function yarnArchiveFolders(lockfileFolder: string, env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): string[] {
    const global = platform === 'win32'
        ? path.join(env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'Yarn', 'Berry')
        : env.XDG_DATA_HOME ? path.join(env.XDG_DATA_HOME, 'yarn', 'berry') : path.join(homedir(), '.yarn', 'berry');

    return [path.join(lockfileFolder, '.yarn', 'cache'), path.join(global, 'cache')];
}

// One file of a zip as text. Nothing when the zip or the file cannot be read, or the file is too large.
function readFromZip(archive: string, wanted: string): Promise<string | undefined> {
    return new Promise((resolve) => {
        yauzl.open(archive, { lazyEntries: true }, (openError, zip) => {
            if (openError || zip === undefined) {
                resolve(undefined);
                return;
            }

            const finish = (text: string | undefined): void => {
                zip.close();
                resolve(text);
            };

            zip.on('error', () => finish(undefined));
            zip.on('end', () => finish(undefined));
            zip.on('entry', (entry: yauzl.Entry) => {
                if (entry.fileName !== wanted) {
                    zip.readEntry();
                    return;
                }

                if (entry.uncompressedSize > MAX_MANIFEST_BYTES) {
                    finish(undefined);
                    return;
                }

                zip.openReadStream(entry, (streamError, stream) => {
                    if (streamError || stream === undefined) {
                        finish(undefined);
                        return;
                    }

                    const chunks: Buffer[] = [];

                    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
                    stream.on('error', () => finish(undefined));
                    stream.on('end', () => finish(Buffer.concat(chunks).toString('utf8')));
                });
            });
            zip.readEntry();
        });
    });
}

// Nothing when a zip or its package.json is broken, which leaves the license unknown.
function parseManifest(text: string | undefined): Record<string, unknown> | undefined {
    try {
        const manifest: unknown = JSON.parse(text ?? '');

        return typeof manifest === 'object' && manifest !== null ? manifest as Record<string, unknown> : undefined;
    } catch {
        return undefined;
    }
}

// The package.json of each wanted package that has a zip, by name@version. Yarn names a zip
// after the package and version, then two hashes, such as ms-npm-2.1.3-81ff3cfac1-10c0.zip.
export async function readArchivedManifests(
    folders: readonly string[],
    wanted: ReadonlyArray<{ name: string; version: string }>
): Promise<Map<string, Record<string, unknown>>> {
    const manifests = new Map<string, Record<string, unknown>>();

    for (const folder of folders) {
        let files: string[];

        try {
            files = await readdir(folder);
        } catch {
            continue;
        }

        // By the part before the two hashes.
        const archives = new Map<string, string[]>();

        for (const file of files) {
            const start = /^(.+)-[0-9a-f]{10}-[0-9a-z]+\.zip$/.exec(file)?.[1];

            if (start !== undefined) {
                archives.set(start, [...archives.get(start) ?? [], file]);
            }
        }

        for (const { name, version } of wanted) {
            const id = `${name}@${version}`;
            const slug = name.replace('/', '-');
            // A tarball from a folder or a URL has no version in its name, and the cache can still
            // hold older ones. Each is opened until the package.json inside is the wanted one.
            const candidates = [`${slug}-npm-${version}`, `${slug}-file`, `${slug}-https`]
                .flatMap((start) => archives.get(start) ?? [])
                .slice(0, MAX_CANDIDATES);

            for (const file of manifests.has(id) ? [] : candidates) {
                const manifest = parseManifest(await readFromZip(path.join(folder, file), `node_modules/${name}/package.json`));

                if (manifest?.name === name && manifest.version === version) {
                    manifests.set(id, manifest);
                    break;
                }
            }
        }
    }

    return manifests;
}
