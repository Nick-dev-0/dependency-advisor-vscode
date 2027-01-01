import { randomBytes } from 'node:crypto';

export interface PanelHtmlOptions {
    cspSource: string;
    nonce: string;
    scriptUri: string;
    styleUri: string;
}

export function createNonce(): string {
    return randomBytes(16).toString('hex');
}

function escapeAttribute(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function createContentSecurityPolicy(cspSource: string, nonce: string): string {
    return [
        "default-src 'none'",
        `style-src ${cspSource}`,
        `script-src 'nonce-${nonce}'`,
        `img-src ${cspSource} data:`
    ].join('; ');
}

export function createPanelHtml(options: PanelHtmlOptions): string {
    const policy = escapeAttribute(createContentSecurityPolicy(options.cspSource, options.nonce));

    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy" content="${policy}">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <link rel="stylesheet" href="${escapeAttribute(options.styleUri)}">
    <title>Dependency Advisor</title>
</head>
<body>
    <section class="status" aria-labelledby="status-heading">
        <h2 id="status-heading" class="visually-hidden">AI provider</h2>
        <p id="status-headline" class="status-headline">Loading</p>
        <ul id="status-details" class="status-details"></ul>
        <div class="button-row">
            <button id="set-up" type="button">Set up</button>
            <button id="test-connection" type="button" class="secondary" disabled>Test connection</button>
            <button id="remove-key" type="button" class="secondary" disabled>Remove key</button>
            <button id="open-settings" type="button" class="secondary">Settings</button>
        </div>
    </section>

    <section id="build-tool-section" class="build-tool" aria-labelledby="build-tool-heading" hidden>
        <h2 id="build-tool-heading">Build tool</h2>
        <p class="muted">This workspace has more than one build tool. Choose the one to use for recommendations and checks.</p>
        <label for="build-tool" class="visually-hidden">Build tool</label>
        <select id="build-tool"></select>
    </section>

    <section class="security" aria-labelledby="security-heading">
        <h2 id="security-heading">Check your dependencies</h2>
        <p class="muted">Checks the dependencies your project already has. OSV and deps.dev only get the group, name and version of each one. npm, pnpm and Yarn licenses are read from your own files.</p>
        <div class="button-row">
            <button id="check-project" type="button" class="secondary">Check vulnerabilities</button>
            <button id="check-licenses" type="button" class="secondary">Check licenses</button>
            <button id="check-all-projects" type="button" class="secondary">Vulnerabilities in all projects</button>
        </div>
        <div id="project-check" class="vulnerabilities" aria-live="polite"></div>
        <div id="license-check" class="vulnerabilities" aria-live="polite"></div>
    </section>

    <section class="ask" aria-labelledby="ask-heading">
        <h2 id="ask-heading">What do you need a dependency for?</h2>
        <label for="question" class="visually-hidden">Describe what you need</label>
        <textarea id="question" rows="3" maxlength="1000" placeholder="For example, parse CSV files, or retry failed HTTP calls"></textarea>
        <div class="button-row">
            <button id="ask-button" type="button" disabled>Find dependencies</button>
            <button id="cancel-button" type="button" class="secondary" hidden>Cancel</button>
            <button id="start-over" type="button" class="secondary" hidden>Start over</button>
        </div>
        <p id="busy-text" class="muted" hidden>Reading the project and asking the model. This can take a minute.</p>
    </section>

    <div id="message" class="message" role="status" aria-live="polite" hidden></div>
    <section id="results" class="results" aria-live="polite"></section>

    <script nonce="${escapeAttribute(options.nonce)}" src="${escapeAttribute(options.scriptUri)}"></script>
</body>
</html>
`;
}
