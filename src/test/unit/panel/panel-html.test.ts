import * as assert from 'node:assert/strict';
import { suite, test } from 'mocha';
import { createContentSecurityPolicy, createNonce, createPanelHtml } from '../../../panel/panel-html';

const options = { cspSource: 'https://webview.example', nonce: 'abc123', scriptUri: 'https://webview.example/panel.js', styleUri: 'https://webview.example/panel.css' };

suite('Panel page', () => {
    test('only allows the script that carries the nonce', () => {
        const policy = createContentSecurityPolicy('https://webview.example', 'abc123');

        assert.ok(policy.includes("default-src 'none'"));
        assert.ok(policy.includes("script-src 'nonce-abc123'"));
        assert.ok(policy.includes('style-src https://webview.example'));
        assert.ok(!policy.includes('unsafe-inline'));
        assert.ok(!policy.includes('unsafe-eval'));
    });

    test('puts the policy, the script and the style sheet in the page', () => {
        const html = createPanelHtml(options);

        assert.ok(html.includes('http-equiv="Content-Security-Policy"'));
        assert.ok(html.includes('<script nonce="abc123" src="https://webview.example/panel.js"></script>'));
        assert.ok(html.includes('<link rel="stylesheet" href="https://webview.example/panel.css">'));
    });

    test('has no inline script and no inline style', () => {
        const html = createPanelHtml(options);

        assert.strictEqual((html.match(/<script/g) ?? []).length, 1);
        assert.ok(!/<script(?![^>]*\ssrc=)/.test(html));
        assert.ok(!/\sstyle=/.test(html));
        assert.ok(!/\son[a-z]+=/i.test(html));
    });

    test('escapes values placed in attributes', () => {
        const html = createPanelHtml({ ...options, scriptUri: 'https://x/a.js"><script>alert(1)</script>', nonce: 'n"x' });

        assert.ok(!html.includes('<script>alert(1)'));
        assert.ok(html.includes('&quot;'));
    });

    test('has the controls the script looks for', () => {
        const html = createPanelHtml(options);

        for (const id of ['status-headline', 'status-details', 'set-up', 'test-connection', 'remove-key', 'open-settings', 'question', 'ask-button', 'cancel-button', 'busy-text', 'message', 'results', 'check-project', 'project-check', 'check-licenses', 'license-check']) {
            assert.ok(html.includes(`id="${id}"`), id);
        }
    });

    test('makes a different nonce every time', () => {
        const nonces = new Set(Array.from({ length: 20 }, () => createNonce()));

        assert.strictEqual(nonces.size, 20);
        assert.ok([...nonces].every((nonce) => /^[0-9a-f]{32}$/.test(nonce)));
    });
});
