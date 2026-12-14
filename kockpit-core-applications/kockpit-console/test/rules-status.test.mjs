import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const vite = await createServer({
    configFile: false,
    appType: 'custom',
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, ws: false },
});
after(() => vite.close());

test('a warning step has a WARNING badge in the rules details header', async () => {
    const { default: DetailsPanel } = await vite.ssrLoadModule('/src/audits/tabs/rules/DetailsPanel.jsx');
    const step = { key: 'warn', name: 'Warn about missing information', error: 'WARNING' };
    const rule = { key: 'rule', name: 'Verify information', steps: [step] };
    const markup = renderToStaticMarkup(createElement(DetailsPanel, {
        node: { kind: 'step', step, rule, index: 0 },
    }));

    // The first span after the heading is the status badge, above the step details.
    const badge = markup.match(/<\/h3>(?:<\/div>|<div[^>]*>)*<span[^>]*>(.*?)<\/span>/);
    assert.ok(badge, 'the details header should contain a status badge');
    assert.match(badge[1], />WARNING$/);
});

test('a mixed Rules Map execution marks both its badge and duration bar as failed', async () => {
    const { default: MapView } = await vite.ssrLoadModule('/src/audits/tabs/rules/MapView.jsx');
    const steps = [
        { key: 'warn', name: 'Warn about missing information', error: 'WARNING' },
        { key: 'fail', name: 'Stop processing', error: 'ERROR' },
    ];
    const rule = { key: 'rule', name: 'Verify information', error: 'WARNING', steps, time: 10, date: 1000 };
    const execution = { key: 'flow', name: 'Mixed execution', error: 'WARNING', rules: [rule], time: 10, date: 1000 };
    const markup = renderToStaticMarkup(createElement(MapView, {
        executions: [execution],
        nodes: new Map(),
        timeWindow: { start: 1000, span: 10 },
    }));

    assert.match(markup, />Mixed execution<\/span>[\s\S]*?<\/svg>ERROR<\/span>/);
    assert.match(
        markup,
        /title="\+0ms → 10ms \(10ms\) · failed"><div class="[^"]*bg-red-600"/,
        'the flow duration should be red and report failure',
    );
});

test('a warning-only Rules Map execution keeps the warning badge and has no failure in its duration', async () => {
    const { default: MapView } = await vite.ssrLoadModule('/src/audits/tabs/rules/MapView.jsx');
    const step = { key: 'warn', name: 'Warn about missing information', error: 'WARNING' };
    const rule = { key: 'rule', name: 'Verify information', error: 'WARNING', steps: [step], time: 10, date: 1000 };
    const execution = { key: 'flow', name: 'Warning execution', error: 'WARNING', rules: [rule], time: 10, date: 1000 };
    const markup = renderToStaticMarkup(createElement(MapView, {
        executions: [execution],
        nodes: new Map(),
        timeWindow: { start: 1000, span: 10 },
    }));

    assert.match(markup, />Warning execution<\/span>[\s\S]*?<\/svg>WARNING<\/span>/);
    assert.ok(markup.includes('title="+0ms → 10ms (10ms)"'));
    assert.ok(!markup.includes('title="+0ms → 10ms (10ms) · failed"'));
});
