import test from 'node:test';
import assert from 'node:assert/strict';
import { createRewriteRouter, applyActiveConnection } from '../transport.js';
import { REWRITE_REQUEST } from '../rewrite/routing.js';

const SOURCES = { CUSTOM: 'custom', CLAUDE: 'claude' };

function makeStore() {
    return {
        enabled: true,
        viewMode: 'cxh',
        selectedConnectionId: 'main',
        connections: [
            {
                id: 'main',
                name: '主连接 OpenAI',
                format: 'openai',
                endpoint: 'https://main.invalid/v1',
                apiKey: 'sk-main-secret',
                model: 'main-model',
                includeBody: '',
                excludeBody: '',
                includeHeaders: '',
                excludeChecks: [],
                promptPostProcessing: '',
            },
            {
                id: 'second',
                name: '第二连接 Claude',
                format: 'claude',
                endpoint: 'https://claude.invalid',
                apiKey: 'sk-claude-secret',
                model: 'claude-rewrite',
                includeBody: '',
                excludeBody: '',
                includeHeaders: '',
                excludeChecks: [],
                promptPostProcessing: '',
            },
        ],
    };
}

test('armed rewrite applies on CHAT_COMPLETION_SETTINGS_READY and exposes conn/model', () => {
    const store = makeStore();
    const oaiSettings = { chat_completion_source: 'custom', custom_model: 'main-model' };
    const router = createRewriteRouter({ oaiSettings, sources: SOURCES });

    const route = router.begin({ conn: store.connections[1], model: 'rewrite-model', automatic: false });
    assert.equal(route.conn.name, '第二连接 Claude');
    assert.equal(route.model, 'rewrite-model');
    assert.equal(oaiSettings.chat_completion_source, 'claude');
    assert.equal(oaiSettings.claude_model, 'rewrite-model');

    const body = {
        chat_completion_source: 'custom',
        custom_url: 'https://main.invalid/v1',
        custom_include_headers: 'Authorization: "Bearer sk-main-secret"',
        model: 'main-model',
    };
    assert.equal(applyActiveConnection(body, { store, router, sources: SOURCES }), true);
    assert.equal(body.chat_completion_source, 'claude');
    assert.equal(body.reverse_proxy, 'https://claude.invalid');
    assert.equal(body.proxy_password, 'sk-claude-secret');
    assert.equal(body.model, 'rewrite-model');
    assert.equal(Object.hasOwn(body, 'custom_url'), false);
    assert.equal(Object.hasOwn(body, 'custom_include_headers'), false);

    route.release();
    assert.equal(router.armedId, null);
    assert.equal(oaiSettings.chat_completion_source, 'custom');
    assert.equal(oaiSettings.claude_model, undefined);
});

test('released rewrite cannot hijack a later ordinary request', () => {
    const store = makeStore();
    const oaiSettings = { chat_completion_source: 'custom', custom_model: 'main-model' };
    const router = createRewriteRouter({ oaiSettings, sources: SOURCES });

    const route = router.begin({ conn: store.connections[1], model: 'rewrite-model' });
    route.release();

    const body = { chat_completion_source: 'custom', model: 'old' };
    assert.equal(applyActiveConnection(body, { store, router, sources: SOURCES }), true);
    assert.equal(body.chat_completion_source, 'custom');
    assert.equal(body.custom_url, 'https://main.invalid/v1');
    assert.equal(body.model, 'main-model');
    assert.equal(Object.hasOwn(body, 'reverse_proxy'), false);
});

test('starting a second route cleanly releases the first without corrupting original oai_settings', () => {
    const store = makeStore();
    const oaiSettings = { chat_completion_source: 'custom', custom_model: 'orig-model' };
    const router = createRewriteRouter({ oaiSettings, sources: SOURCES });

    const first = router.begin({ id: 'first', conn: store.connections[1], model: 'claude-a' });
    const second = router.begin({ id: 'second', conn: store.connections[0], model: 'openai-b' });
    assert.equal(first.released, true);
    assert.equal(router.armedId, 'second');
    assert.equal(oaiSettings.chat_completion_source, 'custom');
    assert.equal(oaiSettings.custom_model, 'openai-b');

    second.release();
    assert.equal(router.armedId, null);
    assert.equal(oaiSettings.chat_completion_source, 'custom');
    assert.equal(oaiSettings.custom_model, 'orig-model');
});

test('explicit quiet requests and suspended routes are never hijacked by armedRewriteId', () => {
    const store = makeStore();
    const oaiSettings = { chat_completion_source: 'custom', custom_model: 'main-model' };
    const router = createRewriteRouter({ oaiSettings, sources: SOURCES });

    const route = router.begin({ conn: store.connections[1], model: 'claude-rewrite' });

    // 1. Explicit quiet request must fall through to main connection rather than rewrite route.
    const quietBody = { chat_completion_source: 'custom', type: 'quiet', quiet_prompt: 'summarize', model: 'old' };
    applyActiveConnection(quietBody, { store, router, sources: SOURCES });
    assert.equal(quietBody.chat_completion_source, 'custom');
    assert.equal(quietBody.custom_url, 'https://main.invalid/v1');
    assert.equal(quietBody.model, 'main-model');
    assert.equal(Object.hasOwn(quietBody, 'reverse_proxy'), false);

    // 2. Suspending the route restores oai_settings and disarms armedRewriteId temporarily.
    route.suspend();
    assert.equal(router.armedId, null);
    assert.equal(oaiSettings.chat_completion_source, 'custom');
    const ordinaryWhileSuspended = { chat_completion_source: 'custom', model: 'old' };
    applyActiveConnection(ordinaryWhileSuspended, { store, router, sources: SOURCES });
    assert.equal(ordinaryWhileSuspended.custom_url, 'https://main.invalid/v1');

    // 3. Resuming re-arms the route cleanly.
    route.resume();
    assert.equal(router.armedId, route.id);
    assert.equal(oaiSettings.chat_completion_source, 'claude');
    const rewriteBody = { chat_completion_source: 'claude', model: 'old' };
    applyActiveConnection(rewriteBody, { store, router, sources: SOURCES });
    assert.equal(rewriteBody.reverse_proxy, 'https://claude.invalid');
    assert.equal(rewriteBody.model, 'claude-rewrite');

    route.release();
});

test('stale explicit REWRITE_REQUEST marker fails explicitly instead of falling back', () => {
    const store = makeStore();
    const oaiSettings = { chat_completion_source: 'custom' };
    const router = createRewriteRouter({ oaiSettings, sources: SOURCES });

    const body = { chat_completion_source: 'custom', [REWRITE_REQUEST]: { id: 'expired-id' } };
    assert.throws(() => applyActiveConnection(body, { store, router, sources: SOURCES }), /重写请求路由已失效/);
});
