(function () {
    'use strict';

    const vscode = acquireVsCodeApi();
    const byId = (id) => document.getElementById(id);

    const elements = {
        headline: byId('status-headline'),
        details: byId('status-details'),
        setUp: byId('set-up'),
        testConnection: byId('test-connection'),
        removeKey: byId('remove-key'),
        openSettings: byId('open-settings'),
        question: byId('question'),
        ask: byId('ask-button'),
        cancel: byId('cancel-button'),
        startOver: byId('start-over'),
        busyText: byId('busy-text'),
        message: byId('message'),
        results: byId('results'),
        checkProject: byId('check-project'),
        checkLicenses: byId('check-licenses'),
        licenseCheck: byId('license-check'),
        checkAllProjects: byId('check-all-projects'),
        projectCheck: byId('project-check'),
        buildToolSection: byId('build-tool-section'),
        buildTool: byId('build-tool')
    };

    const BUILD_TOOL_LABELS = { maven: 'Maven', gradle: 'Gradle', npm: 'npm' };

    let ready = false;
    let busy = false;
    let canStartOver = false;
    let checking = false;
    // The place for the vulnerability result of each card. It is emptied together with the cards.
    const cardSlots = new Map();

    // Everything that comes from the extension is shown as plain text. Nothing is ever
    // written as HTML, so text from the model or from Maven Central cannot add markup.
    function create(tag, className, text) {
        const node = document.createElement(tag);

        if (className) {
            node.className = className;
        }

        if (text !== undefined) {
            node.textContent = text;
        }

        return node;
    }

    function updateControls() {
        elements.ask.disabled = !ready || busy || checking;
        elements.ask.hidden = busy;
        elements.cancel.hidden = !busy;
        elements.startOver.hidden = busy || !canStartOver;
        elements.busyText.hidden = !busy;
        elements.question.readOnly = busy;
        elements.setUp.disabled = busy;
        elements.openSettings.disabled = busy;
        elements.checkProject.disabled = busy || checking;
        elements.checkAllProjects.disabled = busy || checking;
        elements.checkLicenses.disabled = busy || checking;
        elements.buildTool.disabled = busy || checking;

        for (const button of document.querySelectorAll('.check-button')) {
            button.disabled = busy || checking;
        }
    }

    function showMessage(text, isProblem) {
        elements.message.textContent = text;
        elements.message.className = isProblem ? 'message problem' : 'message';
        elements.message.hidden = false;
    }

    function clearMessage() {
        elements.message.textContent = '';
        elements.message.hidden = true;
    }

    // The choice is only shown when the workspace uses more than one build tool.
    function renderBuildTools(buildTools, selected) {
        const tools = Array.isArray(buildTools) ? buildTools.filter((tool) => BUILD_TOOL_LABELS[tool] !== undefined) : [];

        elements.buildToolSection.hidden = tools.length < 2;

        // The list is only rebuilt when it changed, so the dropdown keeps its focus while the page updates.
        if (tools.join() !== Array.from(elements.buildTool.options, (option) => option.value).join()) {
            elements.buildTool.replaceChildren(...tools.map((tool) => {
                const option = create('option', undefined, BUILD_TOOL_LABELS[tool]);

                option.value = tool;

                return option;
            }));
        }

        if (selected !== undefined && tools.includes(selected)) {
            elements.buildTool.value = selected;
        }
    }

    function renderState(status, isBusy, hasConversation, buildTools, buildTool) {
        ready = status.ready;
        busy = isBusy;
        canStartOver = hasConversation === true;

        elements.headline.textContent = status.headline;
        elements.details.replaceChildren(...status.details.map((line) => create('li', undefined, line)));
        elements.setUp.textContent = status.setUpLabel;
        elements.testConnection.disabled = !status.canTest || isBusy;
        elements.removeKey.disabled = !status.canRemoveKey || isBusy;
        renderBuildTools(buildTools, buildTool);
        updateControls();
    }

    function renderCard(card) {
        const node = create('article', 'card');
        const title = create('h3', 'card-title', card.title);

        title.appendChild(create('span', 'badge', card.confidence));
        node.appendChild(title);
        node.appendChild(create('p', 'card-meta', card.versionLine));
        node.appendChild(create('p', undefined, card.reason));

        if (card.tradeoffs) {
            const downside = create('p', 'downside');

            downside.appendChild(create('strong', undefined, 'Downside. '));
            downside.appendChild(document.createTextNode(card.tradeoffs));
            node.appendChild(downside);
        }

        node.appendChild(create('ul', 'facts')).replaceChildren(...card.facts.map((fact) => create('li', undefined, fact)));
        const more = create('details', 'more-info');

        more.appendChild(create('summary', undefined, 'View more info'));

        for (const group of card.details) {
            if (group.heading) {
                more.appendChild(create('p', 'detail-heading', group.heading));
            }

            more.appendChild(create('ul', 'facts')).replaceChildren(...group.lines.map((line) => create('li', undefined, line)));
        }

        node.appendChild(more);
        node.appendChild(create('pre', 'snippet', card.snippet));

        const copy = create('button', undefined, card.copyLabel || 'Copy dependency');

        copy.type = 'button';
        copy.addEventListener('click', () => vscode.postMessage({ type: 'copy', index: card.index }));
        node.appendChild(copy);

        const check = create('button', 'secondary check-button', 'Check for vulnerabilities');
        const slot = create('div', 'vulnerabilities');

        check.type = 'button';
        check.disabled = busy || checking;
        check.addEventListener('click', () => {
            if (!busy && !checking) {
                vscode.postMessage({ type: 'checkCard', index: card.index });
            }
        });
        node.appendChild(check);
        node.appendChild(slot);
        cardSlots.set(card.index, slot);

        return node;
    }

    function renderFootnotes(result) {
        const notes = create('div', 'footnotes');
        const lines = [];

        if (result.considered) {
            lines.push(result.considered);
        }

        if (result.notRecommended) {
            lines.push('Not recommended. ' + result.notRecommended);
        }

        if (result.notFound) {
            lines.push('Not found on ' + (result.fromNpm ? 'the npm registry' : 'Maven Central') + '. ' + result.notFound);
        }

        for (const line of result.searched || []) {
            lines.push(line);
        }

        for (const warning of result.warnings || []) {
            lines.push('Warning. ' + warning);
        }

        if (result.projectNote) {
            lines.push(result.projectNote);
        }

        if (result.timing) {
            lines.push(result.timing);
        }

        if (result.usage) {
            lines.push(result.usage);
        }

        notes.replaceChildren(...lines.map((line) => create('p', undefined, line)));

        return notes;
    }

    // canIgnore is set for the project check, where an accepted finding can be hidden.
    function renderVulnerabilityView(view, canIgnore) {
        const nodes = [create('p', 'summary', view.headline)];

        let group;

        for (const [entryIndex, entry] of view.entries.entries()) {
            if (entry.group !== group) {
                group = entry.group;
                nodes.push(create('h3', 'project-group', group));
            }

            const node = create('article', 'vulnerability-entry');

            node.appendChild(create('h4', undefined, entry.title));

            if (entry.detail) {
                node.appendChild(create('p', 'card-meta', entry.detail));
            }

            if (entry.advice && entry.advice.length > 0) {
                node.appendChild(create('p', 'upgrade-advice', entry.advice.join(' ')));
            }

            const list = create('ul', 'vulnerability-items');

            for (const [itemIndex, item] of entry.items.entries()) {
                const line = create('li');

                // The address is built by the extension. The page still only follows it when it points to OSV.
                if (typeof item.url === 'string' && item.url.startsWith('https://osv.dev/vulnerability/')) {
                    const link = create('a', undefined, item.id);

                    link.href = item.url;
                    link.rel = 'noopener noreferrer';
                    line.appendChild(link);
                } else {
                    line.appendChild(create('strong', undefined, item.id));
                }

                line.appendChild(document.createTextNode(', ' + item.severity + '. ' + (item.summary ? item.summary + ' ' : '') + item.fixedIn));

                if (canIgnore) {
                    const ignore = create('button', 'secondary check-button ignore-button', 'Ignore');

                    ignore.type = 'button';
                    ignore.title = 'Hide ' + item.id + ' for this library in this workspace';
                    ignore.addEventListener('click', () => {
                        if (!busy && !checking) {
                            vscode.postMessage({ type: 'ignoreFinding', entry: entryIndex, item: itemIndex });
                        }
                    });
                    line.appendChild(ignore);
                }

                list.appendChild(line);
            }

            node.appendChild(list);

            if (entry.more) {
                node.appendChild(create('p', 'muted', entry.more));
            }

            nodes.push(node);
        }

        for (const note of view.notes) {
            nodes.push(create('p', 'muted', note));
        }

        return nodes;
    }

    // The findings of the project check can be long and sit above the question box, so they can be folded away.
    // The headline stays in view and opens them again.
    function renderFoldableView(view) {
        const nodes = renderVulnerabilityView(view, true);

        if (view.entries.length === 0) {
            return nodes;
        }

        const fold = create('details', 'findings');

        fold.open = true;
        fold.appendChild(create('summary', 'summary', view.headline));

        // The first node is the headline, which the summary now shows.
        for (const node of nodes.slice(1)) {
            fold.appendChild(node);
        }

        return [fold];
    }

    // Called when a question is asked, so the answer is not pushed out of sight by the findings.
    function foldFindings() {
        for (const slot of [elements.projectCheck, elements.licenseCheck]) {
            const fold = slot.querySelector('details.findings');

            if (fold) {
                fold.open = false;
            }
        }
    }

    // The headline stays in view. Only the libraries that need a look are listed under it.
    function renderLicenseView(view) {
        const nodes = [create('p', 'muted', view.projectLicense)];

        for (const group of view.groups) {
            const list = create('ul', 'facts');

            list.replaceChildren(...group.items.map((item) => create('li', undefined, item)));
            nodes.push(create('h4', 'license-group', group.title), list);
        }

        nodes.push(...view.notes.map((note) => create('p', 'muted', note)));

        if (view.groups.length === 0) {
            return [create('p', 'summary', view.headline), ...nodes];
        }

        const fold = create('details', 'findings');

        fold.open = true;
        fold.replaceChildren(create('summary', 'summary', view.headline), ...nodes);

        return [fold];
    }

    function showLicenses(message) {
        checking = message.state === 'checking';

        if (message.state === 'checking') {
            elements.licenseCheck.replaceChildren(create('p', 'muted', 'Checking licenses.'));
        } else if (message.state === 'done') {
            elements.licenseCheck.replaceChildren(...renderLicenseView(message.view));
        } else if (message.state === 'failed') {
            elements.licenseCheck.replaceChildren(create('p', 'vulnerability-problem', message.message));
        } else {
            elements.licenseCheck.replaceChildren();
        }

        updateControls();
    }

    function showVulnerabilities(message) {
        const slot = message.target.kind === 'project' ? elements.projectCheck : cardSlots.get(message.target.index);

        if (!slot) {
            return;
        }

        if (message.state === 'checking') {
            checking = true;
            slot.replaceChildren(create('p', 'muted', 'Checking OSV. This usually takes a few seconds.'));
        } else {
            checking = false;

            if (message.state === 'done') {
                slot.replaceChildren(...(message.target.kind === 'project'
                    ? renderFoldableView(message.view)
                    : renderVulnerabilityView(message.view, false)));
            } else if (message.state === 'failed') {
                slot.replaceChildren(create('p', 'vulnerability-problem', message.message));
            } else {
                slot.replaceChildren();
            }
        }

        updateControls();
    }

    function renderResult(result) {
        const nodes = [];
        cardSlots.clear();

        if (result.kind === 'recommendations') {
            nodes.push(create('p', 'summary', result.summary));
            nodes.push(...result.cards.map(renderCard));
        } else if (result.kind === 'clarification') {
            nodes.push(create('p', 'summary', 'The model needs more detail. ' + result.message));
        } else if (result.kind === 'covered') {
            nodes.push(create('p', 'summary', result.headline));

            if (result.note) {
                nodes.push(create('p', undefined, result.note));
            }

            const list = create('ul', 'facts');

            list.replaceChildren(...result.items.map((item) => create('li', undefined, item)));
            nodes.push(list);

            const alternatives = create('button', 'secondary', 'Show alternatives');

            alternatives.type = 'button';
            alternatives.addEventListener('click', () => {
                if (ready && !busy) {
                    clearMessage();
                    foldFindings();
                    vscode.postMessage({ type: 'ask', question: result.alternativesQuestion });
                }
            });
            nodes.push(alternatives);
        } else {
            nodes.push(create('p', 'summary', result.message));
        }

        nodes.push(renderFootnotes(result));
        elements.results.replaceChildren(...nodes);
    }

    function submitQuestion() {
        const question = elements.question.value;

        if (ready && !busy && question.trim() !== '') {
            clearMessage();
            foldFindings();
            vscode.postMessage({ type: 'ask', question });
        }
    }

    elements.setUp.addEventListener('click', () => vscode.postMessage({ type: 'setUp' }));
    elements.testConnection.addEventListener('click', () => vscode.postMessage({ type: 'testConnection' }));
    elements.removeKey.addEventListener('click', () => vscode.postMessage({ type: 'removeKey' }));
    elements.openSettings.addEventListener('click', () => vscode.postMessage({ type: 'openSettings' }));
    elements.ask.addEventListener('click', submitQuestion);
    elements.cancel.addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));

    elements.checkProject.addEventListener('click', () => {
        if (!busy && !checking) {
            vscode.postMessage({ type: 'checkProject' });
        }
    });
    elements.checkLicenses.addEventListener('click', () => {
        if (!busy && !checking) {
            vscode.postMessage({ type: 'checkLicenses' });
        }
    });
    elements.checkAllProjects.addEventListener('click', () => {
        if (!busy && !checking) {
            vscode.postMessage({ type: 'checkAllProjects' });
        }
    });
    elements.startOver.addEventListener('click', () => vscode.postMessage({ type: 'startOver' }));
    elements.buildTool.addEventListener('change', () => vscode.postMessage({ type: 'setBuildTool', buildTool: elements.buildTool.value }));

    elements.question.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            submitQuestion();
        }
    });

    window.addEventListener('message', (event) => {
        const message = event.data;

        if (!message || typeof message.type !== 'string') {
            return;
        }

        if (message.type === 'state') {
            renderState(message.status, message.busy, message.canStartOver, message.buildTools, message.buildTool);
        } else if (message.type === 'result') {
            clearMessage();
            renderResult(message.result);

            // A question from the model is answered in the same box, so the box is emptied for the reply.
            if (message.result.kind === 'clarification' || message.result.kind === 'covered') {
                elements.question.value = '';
            }
        } else if (message.type === 'vulnerabilities') {
            showVulnerabilities(message);
        } else if (message.type === 'licenses') {
            showLicenses(message);
        } else if (message.type === 'clearResults') {
            elements.results.replaceChildren();
            cardSlots.clear();
        } else if (message.type === 'reset') {
            clearMessage();
            elements.results.replaceChildren();
            cardSlots.clear();
            elements.question.value = '';
        } else if (message.type === 'problem') {
            showMessage(message.message, true);
        } else if (message.type === 'note') {
            showMessage(message.message, false);
        }
    });

    vscode.postMessage({ type: 'ready' });
})();
