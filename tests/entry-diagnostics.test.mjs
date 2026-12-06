import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { clonePlain } from '../utils.js';
import * as storageMod from '../storage.js';
import * as transportMod from '../transport.js';

const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');

function stripModuleSyntax(raw) {
    const lines = raw.split(/\r?\n/);
    const out = [];
    let inImport = false;
    for (const line of lines) {
        if (!inImport && /^import\b/.test(line)) {
            if (/;\s*$/.test(line)) continue;
            inImport = true;
            continue;
        }
        if (inImport) {
            if (/;\s*$/.test(line)) inImport = false;
            continue;
        }
        out.push(line.replace(/^export\s+/, ''));
    }
    return out.join('\n');
}

const executable = stripModuleSyntax(source)
    .replace("await import('./diagnostics-panel.js')", 'await __loadDiagnostics()');

function setup({ failImport = false, failDispose = false } = {}) {
    const events = [];
    const removedListeners = [];
    const removedKeys = [];
    const jqueryOffCalls = [];
    const removedClasses = [];
    const removedNodes = [];
    let dropdownDisposes = 0;
    let roDisconnected = false;
    let rewriteDisabled = false;
    const fields = { '#cxh_conn_select': '', '#cxh_format': 'openai' };
    let initialization;
    let callbacks;
    let disposed = false;
    let settingsSaves = 0;
    const store = { enabled: true, viewMode: 'cxh', initialized: true, selectedConnectionId: null, connections: [] };
    const styleLink = { remove() { removedNodes.push('style-link'); } };
    const node = {
        style: {},
        dataset: {},
        addEventListener() {},
        removeEventListener() {},
        contains() { return false; },
        remove() { removedNodes.push('node'); },
    };
    const context = {
        ...storageMod,
        ...transportMod,
        clonePlain,
        createModelDropdown: () => ({
            setModels() {},
            open() {},
            hide() {},
            dispose() { dropdownDisposes++; },
        }),
        ResizeObserver: class {
            observe() {}
            disconnect() { roDisconnected = true; }
        },
        extension_settings: { connexHub: store },
        main_api: 'openai',
        oai_settings: {},
        chat_completion_sources: { CUSTOM: 'custom', CLAUDE: 'claude' },
        SECRET_KEYS: { CLAUDE: 'claude' },
        secret_state: {},
        deleteSecret() {},
        saveSettingsDebounced() { settingsSaves++; },
        getRequestHeaders: () => ({}),
        event_types: { CHAT_COMPLETION_SETTINGS_READY: 'settings_ready' },
        eventSource: {
            on: (...args) => events.push(['on', ...args]),
            makeLast: (...args) => events.push(['last', ...args]),
            removeListener: (...args) => removedListeners.push(['removeListener', ...args]),
        },
        createRewriteController: () => ({
            enable() {},
            disable() { rewriteDisabled = true; },
            refresh() {},
        }),
        console: { log() {}, error() {}, warn() {} },
        structuredClone,
        localStorage: { removeItem: key => removedKeys.push(key) },
        document: {
            body: { appendChild() {} },
            getElementById(id) {
                return { ...node, remove() { removedNodes.push(id); } };
            },
            querySelector() { return node; },
            querySelectorAll(selector) {
                return selector.includes('data-cxh-rewrite-style') ? [styleLink] : [];
            },
            addEventListener() {},
            removeEventListener() {},
        },
        window: {},
        renderExtensionTemplateAsync: async () => '<fixture/>',
        __loadDiagnostics: async () => {
            assert.ok(events.some(([method, name]) => method === 'on' && name === 'settings_ready'));
            if (failImport) throw new Error('module unavailable');
            return {
                mountDiagnosticsPanel(root, options) {
                    callbacks = options;
                    return {
                        dispose() {
                            disposed = true;
                            if (failDispose) throw new Error('broken UI');
                        },
                    };
                },
            };
        },
        jQuery: callback => { initialization = callback(); },
        $(selector) {
            const chain = {
                length: 0,
                val(value) { if (arguments.length) { fields[selector] = value; return chain; } return fields[selector]; },
                text(value) { fields[selector] = value; return chain; },
                prop(name, value) { fields[selector + ':' + name] = value; return chain; },
                each() {},
                on() { return chain; },
                off(ns) { jqueryOffCalls.push([selector, ns]); return chain; },
                trigger() { return chain; },
                prepend() { return chain; },
                append() { return chain; },
                children() { return chain; },
                not() { return chain; },
                addClass() { return chain; },
                removeClass(cls) { removedClasses.push([selector, cls]); return chain; },
                toggleClass() { return chain; },
                remove() { removedNodes.push(selector); return chain; },
                hide() { return chain; },
                show() { return chain; },
                attr() { return chain; },
            };
            return chain;
        },
    };
    vm.createContext(context);
    vm.runInContext(executable, context, { timeout: 1000 });
    store.selectedConnectionId = 'draft';
    store.connections.push({
        id: 'draft',
        name: '主力连接',
        format: 'openai',
        endpoint: 'https://provider.invalid/v1',
        apiKey: 'dummy-not-a-real-key',
        model: 'claude-opus-4-5',
    });
    return {
        context,
        ready: initialization,
        events,
        removedListeners,
        jqueryOffCalls,
        removedClasses,
        removedNodes,
        fields,
        store,
        removed: removedKeys,
        get callbacks() { return callbacks; },
        get disposed() { return disposed; },
        get settingsSaves() { return settingsSaves; },
        get dropdownDisposes() { return dropdownDisposes; },
        get roDisconnected() { return roDisconnected; },
        get rewriteDisabled() { return rewriteDisabled; },
    };
}

test('actual entry loads diagnostics after chat hooks; only matching ConnexHub requests are observed', async () => {
    const f = setup();
    await f.ready;
    assert.equal(f.events.length, 2);
    f.fields['#cxh_endpoint'] = 'https://provider.invalid/v1#';
    f.fields['#cxh_apikey'] = 'dummy-not-a-real-key';
    f.fields['#cxh_model_input'] = 'claude-opus-4-5';
    f.fields['#cxh_format'] = 'openai';
    const body = {
        chat_completion_source: 'custom',
        custom_url: 'https://provider.invalid/v1',
        model: 'claude-opus-4-5',
        stream: true,
        messages: [],
    };
    assert.equal(f.callbacks.shouldRecord(body), true);
    assert.equal(f.callbacks.shouldRecord({ ...body, custom_url: 'https://other.invalid/v1' }), false);
    assert.equal(f.callbacks.shouldRecord({ ...body, chat_completion_source: 'claude' }), false);

    // Null selected connection must safely return false instead of throwing TypeError.
    const savedId = f.store.selectedConnectionId;
    f.store.selectedConnectionId = null;
    assert.equal(f.callbacks.shouldRecord(body), false);
    f.store.selectedConnectionId = savedId;

    // Normal request metadata includes real active connection name (not always "(未命名)").
    assert.deepEqual(f.callbacks.getRequestMetadata(body), { phase: 'initial', connectionName: '主力连接' });

    for (const toggle of ['enabled', 'viewMode']) {
        const old = f.store[toggle];
        f.store[toggle] = toggle === 'enabled' ? false : 'native';
        assert.equal(f.callbacks.shouldRecord(body), false);
        f.store[toggle] = old;
    }
    f.context.main_api = 'textgenerationwebui';
    assert.equal(f.callbacks.shouldRecord(body), false);
    f.context.main_api = 'openai';
    f.fields['#cxh_format'] = 'claude';
    f.fields['#cxh_endpoint'] = 'https://provider.invalid/v1';
    f.store.connections[0].format = 'claude';
    assert.equal(f.callbacks.shouldRecord({ chat_completion_source: 'claude', reverse_proxy: 'https://provider.invalid/v1' }), true);
    assert.equal(f.callbacks.getSecrets()[0], 'dummy-not-a-real-key');

    // Full cleanup unbinds eventSource, jQuery, dropdowns, ResizeObserver, restores native view, and never resurrects settings.
    await f.context.cleanupPluginData();
    assert.equal(f.disposed, true);
    assert.equal(f.rewriteDisabled, true);
    assert.equal(f.dropdownDisposes, 2);
    assert.equal(f.roDisconnected, true);
    assert.ok(f.removedListeners.some(([, ev]) => ev === 'settings_ready'));
    assert.ok(f.jqueryOffCalls.some(([, ns]) => String(ns).includes('.cxh')));
    assert.ok(f.removedClasses.some(([sel, cls]) => sel === '#rm_api_block' && cls === 'cxh-native-hidden'));
    assert.ok(f.removedNodes.includes('#cxh_api_panel'));
    assert.ok(f.removedNodes.includes('style-link'));
    assert.equal(f.context.extension_settings.connexHub, undefined);
    assert.ok(f.removed.includes('connexHub.diagnostics.logs.v1'));

    // Invoking the settings-ready handler after uninstall without page reload must NOT resurrect extension_settings.connexHub.
    const settingsReadyHandler = f.events[0][2];
    settingsReadyHandler({ chat_completion_source: 'custom' });
    assert.equal(f.context.extension_settings.connexHub, undefined);
    assert.equal(f.callbacks.shouldRecord(body), false);
});

test('a failed diagnostics module does not prevent original generation hooks or cleanup', async () => {
    const f = setup({ failImport: true });
    await f.ready;
    assert.equal(f.events[0][1], 'settings_ready');
    assert.equal(typeof f.events[0][2], 'function');
    assert.equal(f.fields['#cxh_diagnostics_enabled:disabled'], true);
    assert.match(f.fields['#cxh_diagnostics_status'], /加载失败/);
    await f.context.cleanupPluginData();
    assert.equal(f.context.extension_settings.connexHub, undefined);
    assert.equal(f.settingsSaves, 1);
});

test('rewrite protocol and model are borrowed for prompt assembly and restored afterwards', async () => {
    const f = setup();
    await f.ready;
    f.context.oai_settings.chat_completion_source = 'custom';
    f.context.oai_settings.custom_model = 'main-model';
    const route = f.context.beginRewriteRoute({ conn: { name: 'B', format: 'claude' }, model: 'rewrite-model' });
    assert.equal(f.context.oai_settings.chat_completion_source, 'claude');
    assert.equal(f.context.oai_settings.claude_model, 'rewrite-model');
    route.release();
    assert.equal(f.context.oai_settings.chat_completion_source, 'custom');
    assert.equal(f.context.oai_settings.claude_model, undefined);
    route.release();
    const same = f.context.beginRewriteRoute({ conn: { name: 'A', format: 'openai' }, model: 'rewrite-model' });
    assert.equal(f.context.oai_settings.custom_model, 'rewrite-model');
    same.release();
    assert.equal(f.context.oai_settings.custom_model, 'main-model');
});

test('diagnostics disposal failure cannot block plugin settings cleanup', async () => {
    const f = setup({ failDispose: true });
    await f.ready;
    await f.context.cleanupPluginData();
    assert.equal(f.context.extension_settings.connexHub, undefined);
    assert.ok(f.removed.includes('connexHub.diagnostics.logs.v1'));
});
