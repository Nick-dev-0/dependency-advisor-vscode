// Pairs that cannot be combined although neither license asks more than the other. They follow the
// GNU license list, https://www.gnu.org/licenses/license-list.html. Only the GPL side is covered.
type ProjectGpl = 'two' | 'two-or-later' | 'three';

// Undefined unless every license the project offers is a GPL or AGPL with a known version.
// With a choice of another license, the project is not bound by these rules.
function projectGpl(ids: readonly string[]): ProjectGpl | undefined {
    const kinds = ids.map((id): ProjectGpl | undefined => {
        if (/^A?GPL-3\.0(-only|-or-later|\+)?$/i.test(id)) {
            return 'three';
        }

        if (/^GPL-2\.0(-or-later|\+)$/i.test(id)) {
            return 'two-or-later';
        }

        return /^GPL-2\.0(-only)?$/i.test(id) ? 'two' : undefined;
    });

    return kinds.length > 0 && kinds.every((kind) => kind === kinds[0]) ? kinds[0] : undefined;
}

// The license with this id cannot be combined with the project. Undefined when it can, or when that is not known.
function clashOfId(id: string, project: ProjectGpl): string | undefined {
    if (/classpath-exception/i.test(id)) {
        return undefined;
    }

    // EPL 2.0 can name the GPL as a second license, which the identifier does not show.
    const neverWithGpl = /^(EPL|CDDL|CPL)-|^MPL-1\./i.test(id);
    const clashes = neverWithGpl
        || (project === 'two' && /^(Apache-2\.0$|L?GPL-3\.0)/i.test(id))
        || (project === 'three' && /^GPL-2\.0(-only)?$/i.test(id));

    return clashes ? `${id} does not usually combine with GPL ${project === 'three' ? '3' : '2'}.` : undefined;
}

// With OR the person may choose, so every choice has to clash. With AND one part is enough.
function clashOfExpression(expression: string, project: ProjectGpl): string | undefined {
    const reasons = expression.replace(/[()]/g, ' ').split(/\s+OR\s+/i)
        .map((choice) => choice.split(/\s+AND\s+/i).map((part) => clashOfId(part.trim(), project)).find((reason) => reason !== undefined));

    return reasons.every((reason) => reason !== undefined) ? reasons[0] : undefined;
}

// Several listed licenses are often a choice, so only a library where all of them clash is named.
export function findLicenseClash(projectIds: readonly string[], licenses: readonly string[]): string | undefined {
    const project = projectGpl(projectIds);

    if (project === undefined) {
        return undefined;
    }

    const reasons = licenses.map((license) => clashOfExpression(license, project));

    return reasons.length > 0 && reasons.every((reason) => reason !== undefined) ? reasons[0] : undefined;
}
