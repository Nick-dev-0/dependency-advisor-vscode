import { XMLParser } from 'fast-xml-parser';
import { cleanText } from '../health/deps-dev-client';
import { MAVEN_CENTRAL_REPOSITORY_URL } from '../maven/maven-metadata-client';
import { isValidCoordinatePart, isValidVersionText } from '../recommend/candidate-retrieval';

const TIMEOUT_MS = 8_000;
const MAX_POM_BYTES = 500_000;
const MAX_PARENTS = 5;
const MAX_LICENSES = 4;

const xmlParser = new XMLParser({ processEntities: false, parseTagValue: false });

export interface DeclaredLicense {
    // As the POM writes it, or its address when it has no name.
    name: string;
    // The standard identifier, when the name or address is recognised.
    id?: string;
}

// The order matters. The longer GNU names and the classpath exception have to be read before plain GPL.
const KNOWN: ReadonlyArray<[RegExp, string]> = [
    [/affero|\bagpl/i, 'AGPL-3.0'],
    [/lesser general public|library general public|\blgpl/i, 'LGPL-2.1'],
    [/classpath[ -]exception|gpl.*(\+ ?ce\b|w\/ ?cpe\b)/i, 'GPL-2.0-with-classpath-exception'],
    [/general public licen|\bgpl/i, 'GPL-3.0'],
    [/eclipse distribution|\bedl\b|edl-v10/i, 'BSD-3-Clause'],
    [/eclipse public|\bepl\b|epl-v?[12]0|epl-[12]\.0/i, 'EPL-2.0'],
    [/mozilla public|\bmpl\b/i, 'MPL-2.0'],
    [/common development and distribution|\bcddl/i, 'CDDL-1.0'],
    [/apache( software)? licen|apache[ -]2|apache\.org\/licenses/i, 'Apache-2.0'],
    [/\bmit\b/i, 'MIT'],
    [/\bbsd\b/i, 'BSD-3-Clause']
];

export function matchLicense(name: string | undefined, url: string | undefined): DeclaredLicense | undefined {
    const shown = cleanText(name) ?? cleanText(url);

    if (shown === undefined) {
        return undefined;
    }

    // The name says more than the address, so the address is only used when the name is not recognised.
    const id = [name, url].map((text) => text === undefined ? undefined : KNOWN.find(([pattern]) => pattern.test(text))?.[1]).find((found) => found !== undefined);

    return { name: shown, ...(id === undefined ? {} : { id }) };
}

async function readPom(path: string, fetchImplementation: typeof fetch, signal: AbortSignal): Promise<string | undefined> {
    const response = await fetchImplementation(`${MAVEN_CENTRAL_REPOSITORY_URL}/${path}`, { method: 'GET', redirect: 'error', signal });

    if (!response.ok || response.body === null) {
        await response.body?.cancel();

        return undefined;
    }

    const chunks: Uint8Array[] = [];
    let received = 0;

    for await (const chunk of response.body) {
        received += chunk.byteLength;

        if (received > MAX_POM_BYTES) {
            return undefined;
        }

        chunks.push(chunk);
    }

    return Buffer.concat(chunks).toString('utf8');
}

// Reads what a library says about itself. Many POMs leave the license to their parent POM.
export async function readPomLicenses(groupId: string, artifactId: string, version: string, fetchImplementation: typeof fetch = fetch, userSignal?: AbortSignal): Promise<DeclaredLicense[]> {
    let next: { groupId: unknown; artifactId: unknown; version: unknown } | undefined = { groupId, artifactId, version };

    for (let depth = 0; depth <= MAX_PARENTS && next !== undefined; depth++) {
        const { groupId: group, artifactId: artifact, version: release }: { groupId: unknown; artifactId: unknown; version: unknown } = next;

        if (typeof group !== 'string' || typeof artifact !== 'string' || typeof release !== 'string'
            || !isValidCoordinatePart(group) || !isValidCoordinatePart(artifact) || !isValidVersionText(release) || group.includes('..')) {
            break;
        }

        const timeout = AbortSignal.timeout(TIMEOUT_MS);
        const signal = userSignal === undefined ? timeout : AbortSignal.any([userSignal, timeout]);
        const text = await readPom(`${group.split('.').join('/')}/${artifact}/${release}/${artifact}-${release}.pom`, fetchImplementation, signal);
        const project = text === undefined ? undefined : xmlParser.parse(text)?.project;
        const declared = [project?.licenses?.license ?? []].flat()
            .map((license) => matchLicense(license?.name, license?.url))
            .filter((license): license is DeclaredLicense => license !== undefined);

        if (declared.length > 0) {
            return declared.slice(0, MAX_LICENSES);
        }

        next = project?.parent;
    }

    return [];
}
