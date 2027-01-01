import type { DepsDevLookup } from '../health/deps-dev-client';
import { isNpmPackage, libraryLabel, libraryName } from '../security/vulnerability-types';
import { mapWithConcurrency } from '../recommend/concurrency';
import type { ProjectDependencyRef } from '../security/project-dependencies';
import type { DeclaredLicense } from './pom-license';
import { findLicenseClash } from './license-clash';

export type PomLicenseReader = (groupId: string, artifactId: string, version: string, signal?: AbortSignal) => Promise<DeclaredLicense[]>;

// How much a license asks of a project that uses the library. A higher number asks more.
export type LicenseLevel = 'permissive' | 'weak' | 'strong' | 'network';

const RANK: Record<LicenseLevel, number> = { permissive: 0, weak: 1, strong: 2, network: 3 };

export const MAX_LICENSE_LOOKUPS = 500;
const CONCURRENT_LOOKUPS = 6;

// The order matters. LGPL and the classpath exception have to be read before plain GPL.
const LEVELS: ReadonlyArray<[RegExp, LicenseLevel]> = [
    [/^(AGPL|SSPL)-/i, 'network'],
    [/^LGPL-|classpath-exception/i, 'weak'],
    [/^(GPL|EUPL|OSL)-/i, 'strong'],
    [/^(MPL|EPL|CDDL|CPL)-/i, 'weak'],
    [/^(Apache|BSD|MIT|ISC|0BSD|BSL|Zlib|CC0|Unlicense|UPL|EDL|BlueOak|Python|WTFPL)(-|$)/i, 'permissive'],
    // Only plain attribution. The share alike and non commercial forms are not recognised.
    [/^CC-BY-\d\.\d$/i, 'permissive']
];

function levelOfId(id: string): LicenseLevel | undefined {
    return LEVELS.find(([pattern]) => pattern.test(id))?.[1];
}

// Reads one SPDX expression. With OR the person may choose, so the lightest counts. With AND all of them apply.
function levelOfExpression(expression: string): LicenseLevel | undefined {
    const choices = expression.replace(/[()]/g, ' ').split(/\s+OR\s+/i).map((choice) => {
        const levels = choice.split(/\s+AND\s+/i).map((part) => levelOfId(part.trim()));

        return levels.some((level) => level === undefined) ? undefined
            : (levels as LicenseLevel[]).reduce((worst, level) => RANK[level] > RANK[worst] ? level : worst);
    }).filter((level): level is LicenseLevel => level !== undefined);

    return choices.length === 0 ? undefined : choices.reduce((best, level) => RANK[level] < RANK[best] ? level : best);
}

// deps.dev does not say how several listed licenses relate, so the one that asks the most counts.
export function levelOfLicenses(licenses: readonly string[]): LicenseLevel | undefined {
    const levels = licenses.map(levelOfExpression);
    const known = levels.filter((level): level is LicenseLevel => level !== undefined);
    const worst = known.length === 0 ? undefined : known.reduce((left, right) => RANK[right] > RANK[left] ? right : left);

    // A license that is not recognised could ask for more, unless a recognised one already asks for a lot.
    return known.length < levels.length && (worst === undefined || RANK[worst] < RANK.strong) ? undefined : worst;
}

export interface ProjectLicense {
    name: string;
    level: LicenseLevel;
    // Identifiers that say exactly which license, when that is known. Used to find clashing pairs.
    ids: string[];
}

// Recognises the usual license texts by their title near the top of the file.
export function detectProjectLicense(text: string): ProjectLicense | undefined {
    const top = text.slice(0, 600).replace(/\s+/g, ' ');
    const titles: ReadonlyArray<[RegExp, string, LicenseLevel]> = [
        [/PolyForm/i, 'PolyForm', 'permissive'],
        [/GNU AFFERO GENERAL PUBLIC LICENSE/i, 'AGPL', 'network'],
        [/GNU LESSER GENERAL PUBLIC LICENSE/i, 'LGPL', 'weak'],
        [/GNU GENERAL PUBLIC LICENSE/i, 'GPL', 'strong'],
        [/Mozilla Public License/i, 'MPL', 'weak'],
        [/Eclipse Public License/i, 'EPL', 'weak'],
        [/Apache License/i, 'Apache', 'permissive'],
        [/MIT License|Permission is hereby granted, free of charge/i, 'MIT', 'permissive'],
        [/BSD \d-Clause|Redistribution and use in source and binary forms/i, 'BSD', 'permissive']
    ];
    const found = titles.find(([pattern]) => pattern.test(top));

    if (found === undefined) {
        return undefined;
    }

    // A license file holds the text of one version, but does not say whether later ones are allowed too.
    const version = /Version ([23]),/i.exec(top)?.[1];
    const ids = (found[1] === 'GPL' || found[1] === 'AGPL') && version !== undefined ? [`${found[1]}-${version}.0`] : [];

    return { name: found[1], level: found[2], ids };
}

export interface CheckedLicense {
    ref: ProjectDependencyRef;
    licenses: string[];
    level?: LicenseLevel;
    // Set when the shown names are not identifiers. These are used to find clashing pairs instead.
    ids?: string[];
    // True when deps.dev could not be asked.
    failed: boolean;
    // Set when the package is not installed, so there was nothing to read a license from.
    absent?: boolean;
}

export async function lookUpLicenses(lookup: Pick<DepsDevLookup, 'getVersion'>, refs: readonly ProjectDependencyRef[], signal?: AbortSignal, onProgress?: (done: number, total: number) => void, readPom?: PomLicenseReader): Promise<CheckedLicense[]> {
    let done = 0;

    return mapWithConcurrency(refs.slice(0, MAX_LICENSE_LOOKUPS), CONCURRENT_LOOKUPS, async (ref): Promise<CheckedLicense> => {
        let checked: CheckedLicense = { ref, licenses: [], failed: true };

        if (!signal?.aborted) {
            try {
                const licenses = (await lookup.getVersion(ref.groupId, ref.artifactId, ref.version, signal))?.licenses ?? [];
                let shown = licenses;
                let level = levelOfLicenses(licenses);
                let ids: string[] | undefined;

                // deps.dev says non-standard when it cannot match the name, so the POM is read for it.
                if (level === undefined && readPom !== undefined) {
                    const declared = await readPom(ref.groupId, ref.artifactId, ref.version, signal).catch(() => []);

                    if (declared.length > 0) {
                        shown = declared.map((license) => license.name);
                        level = levelOfLicenses(declared.map((license) => license.id ?? 'non-standard'));
                        // A POM name that only says GPL is read as version 3, which is too unsure to compare.
                        ids = declared.every((license) => license.id !== undefined && license.id !== 'GPL-3.0')
                            ? declared.flatMap((license) => license.id ?? [])
                            : [];
                    }
                }

                checked = { ref, licenses: shown, ...(level === undefined ? {} : { level }), ...(ids === undefined ? {} : { ids }), failed: false };
            } catch {
                // It is listed as not looked up.
            }
        }

        onProgress?.(++done, Math.min(refs.length, MAX_LICENSE_LOOKUPS));

        return checked;
    });
}

function describe({ ref, licenses }: CheckedLicense): string {
    const through = ref.direct || ref.via === undefined ? '' : ` Through ${libraryName(ref.via)}.`;
    const use = ref.scope === 'test' ? ' Used by tests only.' : isNpmPackage(ref) && ref.scope === 'dev' ? ' Used for development only.' : '';

    return `${libraryLabel(ref)} ${ref.version}. ${licenses.length === 0 ? 'No license found' : licenses.join(', ')}.${through}${use}`;
}

function isForDevelopment({ ref }: CheckedLicense): boolean {
    return ref.scope === 'test' || (isNpmPackage(ref) && ref.scope === 'dev');
}

export interface SortedLicenses {
    review: CheckedLicense[];
    clashes: Array<{ entry: CheckedLicense; reason: string }>;
    look: CheckedLicense[];
    unknown: CheckedLicense[];
    absent: CheckedLicense[];
    failed: CheckedLicense[];
}

// Each library is in one group at most. Those in none ask no more than the project's own license.
export function sortLicenses(checked: readonly CheckedLicense[], project: ProjectLicense | undefined): SortedLicenses {
    const own = project === undefined ? 0 : RANK[project.level];
    const asksMore = (entry: CheckedLicense): boolean => entry.level !== undefined && RANK[entry.level] > own;
    const review = checked.filter((entry) => asksMore(entry) && RANK[entry.level as LicenseLevel] >= RANK.strong && !isForDevelopment(entry));
    // Tools used only for development are not combined with what the project ships.
    const clashes = checked.filter((entry) => !review.includes(entry) && !isForDevelopment(entry)).flatMap((entry) => {
        const reason = findLicenseClash(project?.ids ?? [], entry.ids ?? entry.licenses);

        return reason === undefined ? [] : [{ entry, reason }];
    });
    const clashing = new Set(clashes.map(({ entry }) => entry));

    return {
        review,
        clashes,
        look: checked.filter((entry) => asksMore(entry) && !review.includes(entry) && !clashing.has(entry)),
        unknown: checked.filter((entry) => !entry.failed && !entry.absent && entry.level === undefined),
        absent: checked.filter((entry) => entry.absent),
        failed: checked.filter((entry) => entry.failed)
    };
}

const MAX_PANEL_ITEMS = 20;
const DEPS_DEV_SOURCE = 'Licenses come from deps.dev and from what each library declares in its POM.';
const NOT_ADVICE = 'This is a first look and not legal advice. Check the license of anything you rely on.';

export interface LicenseView {
    headline: string;
    projectLicense: string;
    groups: Array<{ title: string; items: string[] }>;
    notes: string[];
}

// What both the Output channel and the panel show. The libraries that need no attention are only counted.
function summarizeLicenses(checked: readonly CheckedLicense[], project: ProjectLicense | undefined, total: number): {
    projectLicense: string;
    groups: LicenseView['groups'];
    headline: string;
    cut: string[];
} {
    const { review, clashes, look, unknown, absent, failed } = sortLicenses(checked, project);
    const rest = checked.length - review.length - clashes.length - look.length - unknown.length - absent.length - failed.length;
    const groups = [
        { title: 'Needs review. These can require you to share your own source.', items: review.map(describe) },
        { title: 'Can clash with your license.', items: clashes.map(({ entry, reason }) => `${describe(entry)} ${reason}`) },
        { title: 'Worth a look. These have conditions of their own.', items: look.map(describe) },
        { title: 'Unknown. Check these yourself.', items: unknown.map(describe) },
        { title: 'Not installed here, so no license could be read. Builds for other operating systems are the usual reason.', items: absent.map(describe) },
        { title: 'Could not be looked up. Try again later.', items: failed.map(describe) }
    ];

    return {
        projectLicense: project === undefined
            ? 'No license was recognised for your project, so it is compared as a permissive one.'
            : `Your project looks like it uses the ${project.name} license.`,
        groups: groups.filter((group) => group.items.length > 0),
        headline: `${rest} of ${checked.length} libraries need no attention for your project license.`,
        cut: total > checked.length ? [`Only the first ${checked.length} of ${total} libraries were checked.`] : []
    };
}

// Puts what needs a look first.
export function formatLicenseReport(checked: readonly CheckedLicense[], project: ProjectLicense | undefined, total: number, source = DEPS_DEV_SOURCE): string[] {
    const { projectLicense, groups, headline, cut } = summarizeLicenses(checked, project, total);

    return [
        projectLicense,
        ...groups.flatMap((group) => ['', group.title, ...group.items.map((item) => `  ${item}`)]),
        '',
        headline,
        ...cut,
        source,
        NOT_ADVICE
    ];
}

// A long group is cut short in the panel. The Output channel has all of it.
export function createLicenseView(name: string, checked: readonly CheckedLicense[], project: ProjectLicense | undefined, total: number, source = DEPS_DEV_SOURCE): LicenseView {
    const { projectLicense, groups, headline, cut } = summarizeLicenses(checked, project, total);

    return {
        headline: `${name}. ${headline}`,
        projectLicense,
        groups: groups.map(({ title, items }) => ({
            title,
            items: items.length <= MAX_PANEL_ITEMS ? items
                : [...items.slice(0, MAX_PANEL_ITEMS), `And ${items.length - MAX_PANEL_ITEMS} more. The Output channel lists them all.`]
        })),
        notes: [...cut, source, NOT_ADVICE]
    };
}
