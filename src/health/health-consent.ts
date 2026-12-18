import { REPOSITORY_URL } from '../ai/ai-consent';
import type { AiConsent, AiDisclosure } from '../ai/ai-consent';
import { DEPS_DEV_HOST } from './deps-dev-client';

export function createHealthDisclosure(): AiDisclosure {
    return {
        message: 'Look up package health with deps.dev?',
        detail: `This sends the group, name and version of each recommended library to ${DEPS_DEV_HOST}, a free service run by Google that publishes license and security practice information. Nothing else about your project is sent and no AI model is involved. You are only asked once. You can turn this off in the settings.`,
        repositoryUrl: REPOSITORY_URL
    };
}

let declinedThisSession = false;

// A refusal is only remembered until VS Code closes, so the question does not come back with every request.
export async function ensureHealthConsent(consent: Pick<AiConsent, 'has' | 'grant'>, confirm: (disclosure: AiDisclosure) => Promise<boolean>): Promise<boolean> {
    if (consent.has(DEPS_DEV_HOST)) {
        return true;
    }

    if (declinedThisSession) {
        return false;
    }

    if (!await confirm(createHealthDisclosure())) {
        declinedThisSession = true;

        return false;
    }

    await consent.grant(DEPS_DEV_HOST);

    return true;
}

export function resetHealthConsentForTests(): void {
    declinedThisSession = false;
}
