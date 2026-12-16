import * as vscode from 'vscode';
import { AiConsent } from './ai-consent';
import type { AiDisclosure } from './ai-consent';
import type { AiSettings } from './ai-connection';
import { removeAiApiKey, setUpAiProvider } from './ai-setup';
import type { AiConfigurationStore, AiConfigurationValues, AiSetupDependencies, AiSetupUi } from './ai-setup';
import { ApiKeyStore } from './api-key-store';
import { checkAiConnection } from './connection-check';

const CONFIGURATION_SECTION = 'dependencyAdvisor.ai';

function createConfigurationStore(): AiConfigurationStore {
    return {
        read(): AiSettings {
            const configuration = vscode.workspace.getConfiguration(CONFIGURATION_SECTION);

            return {
                provider: configuration.get<string>('provider'),
                model: configuration.get<string>('model'),
                baseUrl: configuration.get<string>('baseUrl'),
                reasoningEffort: configuration.get<string>('reasoningEffort')
            };
        },
        async write(values: AiConfigurationValues): Promise<void> {
            const configuration = vscode.workspace.getConfiguration(CONFIGURATION_SECTION);

            await configuration.update('provider', values.provider, vscode.ConfigurationTarget.Global);
            await configuration.update('model', values.model, vscode.ConfigurationTarget.Global);

            if (values.baseUrl !== undefined) {
                await configuration.update('baseUrl', values.baseUrl, vscode.ConfigurationTarget.Global);
            }
        }
    };
}

async function showDisclosure(disclosure: AiDisclosure): Promise<boolean> {
    for (;;) {
        const choice = await vscode.window.showInformationMessage(
            disclosure.message,
            { modal: true, detail: disclosure.detail },
            'Continue',
            'View Repository'
        );

        if (choice === 'Continue') {
            return true;
        }

        if (choice !== 'View Repository') {
            return false;
        }

        await vscode.env.openExternal(vscode.Uri.parse(disclosure.repositoryUrl));
    }
}

function createUi(): AiSetupUi {
    return {
        async pickProvider(providers, currentId) {
            const selection = await vscode.window.showQuickPick(
                providers.map((provider) => ({
                    label: provider.label,
                    description: provider.id === currentId ? 'current' : undefined,
                    detail: provider.description,
                    id: provider.id
                })),
                { title: 'Dependency Advisor: AI Provider', placeHolder: 'Choose the AI provider', ignoreFocusOut: true }
            );

            return selection?.id;
        },
        async inputBaseUrl(initialValue, example, validate) {
            return await vscode.window.showInputBox({
                title: 'Dependency Advisor: Server Address',
                prompt: 'Address of the OpenAI-compatible server',
                placeHolder: example,
                value: initialValue,
                ignoreFocusOut: true,
                validateInput: validate
            });
        },
        async inputModel(initialValue, validate) {
            return await vscode.window.showInputBox({
                title: 'Dependency Advisor: Model',
                prompt: 'Model name, exactly as your provider lists it',
                value: initialValue,
                ignoreFocusOut: true,
                validateInput: validate
            });
        },
        confirmDisclosure: showDisclosure,
        async inputApiKey(prompt, validate) {
            const instructions = prompt.hasStoredKey
                ? 'A key is already stored. Press Enter to keep it, or enter a new one.'
                : prompt.required
                    ? 'Paste your API key. It is stored encrypted on this computer.'
                    : 'Paste an API key if the server needs one. Leave this empty if it does not.';

            return await vscode.window.showInputBox({
                title: `Dependency Advisor: ${prompt.providerLabel} API Key`,
                prompt: instructions,
                password: true,
                ignoreFocusOut: true,
                validateInput: validate
            });
        },
        async confirmRemoval(providerLabel) {
            const choice = await vscode.window.showWarningMessage(
                `Remove the stored API key for ${providerLabel}?`,
                { modal: true, detail: 'You will need to enter it again to use this provider.' },
                'Remove'
            );

            return choice === 'Remove';
        },
        showInformation(message) {
            void vscode.window.showInformationMessage(`Dependency Advisor: ${message}`);
        }
    };
}

async function testAiConnection(dependencies: AiSetupDependencies): Promise<void> {
    const result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Dependency Advisor: Testing the AI connection', cancellable: true },
        async (_progress, token) => {
            const controller = new AbortController();
            const subscription = token.onCancellationRequested(() => controller.abort());

            try {
                return await checkAiConnection({ settings: dependencies.configuration.read(), keys: dependencies.keys }, controller.signal);
            } finally {
                subscription.dispose();
            }
        }
    );

    if (result.cancelled) {
        return;
    }

    if (result.ok) {
        void vscode.window.showInformationMessage(`Dependency Advisor: ${result.message}`);
    } else {
        void vscode.window.showErrorMessage(`Dependency Advisor: The connection test failed. ${result.message}`);
    }
}

export function registerAiSetupCommands(context: vscode.ExtensionContext): AiSetupDependencies {
    const dependencies: AiSetupDependencies = {
        ui: createUi(),
        configuration: createConfigurationStore(),
        keys: new ApiKeyStore(context.secrets),
        consent: new AiConsent(context.globalState)
    };

    const run = async (action: () => Promise<unknown>, failureMessage: string): Promise<void> => {
        try {
            await action();
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);

            vscode.window.showErrorMessage(`Dependency Advisor: ${failureMessage} ${reason}`);
        }
    };

    context.subscriptions.push(
        vscode.commands.registerCommand('dependency-advisor.setUpAiProvider', () =>
            run(() => setUpAiProvider(dependencies), 'The AI provider could not be set up.')
        ),
        vscode.commands.registerCommand('dependency-advisor.removeAiApiKey', () =>
            run(() => removeAiApiKey(dependencies), 'The API key could not be removed.')
        ),
        vscode.commands.registerCommand('dependency-advisor.testAiConnection', () =>
            run(() => testAiConnection(dependencies), 'The connection test could not run.')
        )
    );

    return dependencies;
}
