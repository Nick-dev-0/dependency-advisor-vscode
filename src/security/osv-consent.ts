import { REPOSITORY_URL } from '../ai/ai-consent';
import type { AiConsent, AiDisclosure } from '../ai/ai-consent';
import { OSV_HOST } from './osv-client';

export function createOsvDisclosure(): AiDisclosure {
    return {
        message: `To check for known vulnerabilities, Dependency Advisor sends the group, name and version of the dependencies you ask about to ${OSV_HOST}. That is the free vulnerability database at osv.dev. Nothing else about your project is sent, and no AI model is involved.`,
        detail: 'The source code is available under the PolyForm Noncommercial License, so you can read exactly what is sent. You are only asked once.',
        repositoryUrl: REPOSITORY_URL
    };
}

// The answer is remembered together with the hosts of the AI providers, so each address is only asked about once.
export async function ensureOsvConsent(consent: Pick<AiConsent, 'has' | 'grant'>, confirm: (disclosure: AiDisclosure) => Promise<boolean>): Promise<boolean> {
    if (consent.has(OSV_HOST)) {
        return true;
    }

    if (!await confirm(createOsvDisclosure())) {
        return false;
    }

    await consent.grant(OSV_HOST);

    return true;
}
