import { REPOSITORY_URL } from '../ai/ai-consent';
import type { AiConsent, AiDisclosure } from '../ai/ai-consent';
import { OSV_HOST } from './osv-client';

// A new name, so that someone who agreed before checks could run by themselves is asked again.
export const OSV_CONSENT = `${OSV_HOST}#automatic`;

export function createOsvDisclosure(): AiDisclosure {
    return {
        message: 'Check your dependencies with OSV?',
        detail: `This sends the group, name and version of the dependencies you check, and of newer versions that could fix a problem, to ${OSV_HOST}, a free public vulnerability database. Nothing else about your project is sent and no AI model is involved. After you agree, checks also run by themselves when a project is read, unless you turn that off in the settings. You are only asked once.`,
        repositoryUrl: REPOSITORY_URL
    };
}

// The answer is remembered together with the hosts of the AI providers, so each address is only asked about once.
export async function ensureOsvConsent(consent: Pick<AiConsent, 'has' | 'grant'>, confirm: (disclosure: AiDisclosure) => Promise<boolean>): Promise<boolean> {
    if (consent.has(OSV_CONSENT)) {
        return true;
    }

    if (!await confirm(createOsvDisclosure())) {
        return false;
    }

    await consent.grant(OSV_CONSENT);

    return true;
}
