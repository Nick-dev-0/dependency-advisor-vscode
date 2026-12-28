// Finds the line of a build file that declares a dependency. The text is only read, never run or changed.
export type BuildFileKind = 'pom' | 'gradle' | 'catalog' | 'package';

export interface TextSpan {
    // Counted from zero, as the editor does.
    line: number;
    start: number;
    end: number;
}

export interface WantedDependency {
    groupId: string;
    artifactId: string;
    // The part after libs. when the Gradle version catalog has the library.
    catalogAccessor?: string;
    // True for a module of the same build, which Gradle declares by its project path.
    ownModule?: boolean;
}

const escapeForPattern = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const blank = (text: string): string => text.replace(/[^\n]/g, ' ');

// Replaces comments with spaces so that every position stays the same. Quoted text is left alone.
function maskComments(text: string, lineComment: string, blockComments: boolean): string {
    let result = '';
    let quote: string | undefined;
    let index = 0;

    while (index < text.length) {
        const character = text[index];

        if (quote !== undefined) {
            if (character === '\\') {
                result += text.slice(index, index + 2);
                index += 2;
                continue;
            }

            if (character === quote || character === '\n') {
                quote = undefined;
            }
        } else if (character === '"' || character === "'") {
            quote = character;
        } else if (text.startsWith(lineComment, index) || (blockComments && text.startsWith('/*', index))) {
            const isBlock = !text.startsWith(lineComment, index);
            const found = text.indexOf(isBlock ? '*/' : '\n', index + 2);
            const end = found === -1 ? text.length : found + (isBlock ? 2 : 0);

            result += blank(text.slice(index, end));
            index = end;
            continue;
        }

        result += character;
        index++;
    }

    return result;
}

function spanAt(text: string, offset: number, length: number): TextSpan {
    const before = text.slice(0, offset);
    const line = before.split('\n').length - 1;
    const start = offset - (before.lastIndexOf('\n') + 1);

    return { line, start, end: start + length };
}

function findInPom(text: string, wanted: WantedDependency): TextSpan | undefined {
    // Plugins have dependencies of their own and exclusions name what is left out, so neither declares it.
    const masked = text
        .replace(/<!--[\s\S]*?-->/g, blank)
        .replace(/<plugin>[\s\S]*?<\/plugin>/g, blank)
        .replace(/<exclusions>[\s\S]*?<\/exclusions>/g, blank);
    const managed = [...masked.matchAll(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/g)].map((match) => [match.index, match.index + match[0].length]);
    let fallback: TextSpan | undefined;

    for (const block of masked.matchAll(/<dependency>[\s\S]*?<\/dependency>/g)) {
        const artifact = new RegExp(`<artifactId>\\s*(${escapeForPattern(wanted.artifactId)})\\s*</artifactId>`).exec(block[0]);
        const group = /<groupId>\s*([^<]*?)\s*<\/groupId>/.exec(block[0])?.[1];

        // A group written as a property cannot be compared, so the artifact name decides.
        if (artifact === null || group === undefined || (group !== wanted.groupId && !group.includes('${'))) {
            continue;
        }

        const span = spanAt(text, block.index + artifact.index + artifact[0].indexOf(artifact[1], '<artifactId>'.length), artifact[1].length);

        if (!managed.some(([start, end]) => block.index >= start && block.index < end)) {
            return span;
        }

        fallback ??= span;
    }

    return fallback;
}

const NPM_SECTIONS = new Set(['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']);

// Only an entry of a dependency section counts, not a script or an override with the same name.
function findInPackageJson(text: string, name: string): TextSpan | undefined {
    const tokens = /"(?:[^"\\\n]|\\.)*"|[{}[\]:,]/g;
    const stack: string[] = [];
    let last = '';
    let key = '';
    let afterColon = false;
    let entry: { name: string; span: TextSpan } | undefined;

    for (const match of text.matchAll(tokens)) {
        const token = match[0];
        const inSection = stack.length === 2 && NPM_SECTIONS.has(stack[1]);

        if (token === '{' || token === '[') {
            stack.push(afterColon ? key : '');
            afterColon = false;
        } else if (token === '}' || token === ']') {
            stack.pop();
        } else if (token === ':') {
            afterColon = true;
        } else if (token === ',') {
            // A number, true or false is not matched, so the comma ends its value.
            afterColon = false;
        } else {
            last = token.slice(1, -1);

            if (!afterColon) {
                key = last;
                entry = inSection ? { name: key, span: spanAt(text, match.index + 1, key.length) } : undefined;
            } else {
                // An alias is written as another name with npm:name@version as its value.
                if (inSection && entry !== undefined && (last.startsWith(`npm:${name}@`) || last === `npm:${name}` || (entry.name === name && !last.startsWith('npm:')))) {
                    return entry.span;
                }

                afterColon = false;
            }
        }
    }

    return undefined;
}

function findByLine(text: string, masked: string, patterns: ReadonlyArray<(line: string) => [number, number] | undefined>): TextSpan | undefined {
    const lines = masked.split('\n');

    for (const pattern of patterns) {
        for (const [line, content] of lines.entries()) {
            const found = pattern(content);

            if (found !== undefined) {
                return { line, start: found[0], end: found[0] + found[1] };
            }
        }
    }

    return undefined;
}

function matching(pattern: RegExp): (line: string) => [number, number] | undefined {
    return (line) => {
        const match = pattern.exec(line);

        return match === null ? undefined : [match.index, match[0].length];
    };
}

// Both the group and the name written next to each other, as in group: 'a', name: 'b'.
function mapNotation(wanted: WantedDependency): (line: string) => [number, number] | undefined {
    const group = new RegExp(`\\bgroup\\s*[:=]\\s*["']${escapeForPattern(wanted.groupId)}["']`);
    const name = new RegExp(`\\bname\\s*[:=]\\s*["']${escapeForPattern(wanted.artifactId)}["']`);

    return (line) => {
        const match = name.exec(line);

        return match === null || !group.test(line) ? undefined : [match.index, match[0].length];
    };
}

export function findDependencyInBuildFile(text: string, kind: BuildFileKind, wanted: WantedDependency): TextSpan | undefined {
    if (kind === 'pom') {
        return findInPom(text, wanted);
    }

    if (kind === 'package') {
        return findInPackageJson(text, wanted.artifactId);
    }

    const coordinate = `${escapeForPattern(wanted.groupId)}:${escapeForPattern(wanted.artifactId)}`;
    const written = matching(new RegExp(`(?<=["'])${coordinate}(?=[:@"'])`));

    if (kind === 'catalog') {
        return findByLine(text, maskComments(text, '#', false), [written, mapNotation(wanted)]);
    }

    const accessor = wanted.catalogAccessor === undefined
        ? []
        : [matching(new RegExp(`\\blibs\\.${escapeForPattern(wanted.catalogAccessor)}(?!\\w|\\.(?!get\\b)\\w)`))];

    const project = wanted.ownModule === true
        ? [matching(new RegExp(`\\bproject\\s*\\(\\s*(?:path\\s*[:=]\\s*)?["'](?::[\\w.-]+)*:${escapeForPattern(wanted.artifactId)}["']`))]
        : [];

    return findByLine(text, maskComments(text, '//', true), [...project, written, mapNotation(wanted), ...accessor]);
}
