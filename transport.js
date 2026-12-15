/**
 * Request routing, active connection injection, rewrite route arming,
 * model fetching, and connection test messaging.
 * Zero SillyTavern core imports — all runtime dependencies are injected.
 */

import {
    FORMATS,
    PROTECTED_KEYS,
    CLAUDE_ALLOWED_EXTRA_BODY,
    TRANSPORT_FIELDS,
    getSelectedConnection,
    getExcludeKeys,
} from './storage.js';
import {
    parseYamlObject,
    mergeYamlHeaders,
    serializeYamlHeaders,
    serializeYamlList,
} from './yaml.js';
import { briefError } from './utils.js';
import { REWRITE_REQUEST, applyRewriteMetadata, rewriteDiagnosticMetadata } from './rewrite/routing.js';
import { stripAnalysisFromMessages, applyRewritePromptOverride } from './rewrite/analysis.js';

export function isQuietGenerateData(generateData) {
    return Boolean(generateData && (generateData.type === 'quiet' || generateData.quiet_prompt));
}

export function clearTransportFields(target) {
    for (const field of TRANSPORT_FIELDS) delete target[field];
}

function buildOpenAiHeaders(conn) {
    let yaml = '';
    const hasKey = Boolean(conn.apiKey);
    if (hasKey) {
        yaml = serializeYamlHeaders({ Authorization: `Bearer ${conn.apiKey}` });
    }
    if (conn.includeHeaders?.trim()) {
        const extra = parseYamlObject(conn.includeHeaders, { coerce: false });
        yaml = mergeYamlHeaders(yaml, extra, {
            protectedKeys: hasKey ? ['authorization'] : [],
        });
    }
    return yaml;
}

/**
 * Create a scoped rewrite router managing armed rewrite windows, suspension
 * during concurrent quiet requests, and safe restoration of `oai_settings`.
 */
export function createRewriteRouter({ oaiSettings, sources }) {
    const routes = new Map();
    const handles = new Map();
    let armedId = null;

    function begin(route) {
        // Release any lingering armed route first so `previous` always captures the
        // true underlying user oai_settings rather than another borrowed route.
        if (armedId && handles.has(armedId)) {
            handles.get(armedId).release();
        }

        const id = route.id || globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;
        const entry = { ...route, id };
        routes.set(id, entry);
        armedId = id;

        const targetSource = entry.conn.format === 'claude' ? sources.CLAUDE : sources.CUSTOM;
        const modelKey = `${targetSource}_model`;
        const previous = {
            source: oaiSettings.chat_completion_source,
            model: oaiSettings[modelKey],
        };
        const changed = previous.source !== targetSource || (Boolean(entry.model) && previous.model !== entry.model);

        function applySettings() {
            oaiSettings.chat_completion_source = targetSource;
            if (entry.model) oaiSettings[modelKey] = entry.model;
        }
        function restoreSettings() {
            if (!changed) return;
            if (oaiSettings.chat_completion_source === targetSource) {
                oaiSettings.chat_completion_source = previous.source;
            }
            if (entry.model && oaiSettings[modelKey] === entry.model) {
                oaiSettings[modelKey] = previous.model;
            }
        }

        applySettings();

        let released = false;
        let suspended = false;
        const handle = {
            id,
            label: `${entry.conn.name || '(未命名)'} / ${entry.model}`,
            conn: entry.conn,
            model: entry.model,
            get automatic() { return entry.automatic; },
            set automatic(val) { entry.automatic = val; },
            get released() { return released; },
            get suspended() { return suspended; },
            suspend() {
                if (released || suspended) return;
                suspended = true;
                if (armedId === id) armedId = null;
                restoreSettings();
            },
            resume() {
                if (released || !suspended) return;
                suspended = false;
                armedId = id;
                applySettings();
            },
            release() {
                if (released) return;
                released = true;
                suspended = false;
                routes.delete(id);
                handles.delete(id);
                if (armedId === id) armedId = null;
                restoreSettings();
            },
        };
        handles.set(id, handle);
        return handle;
    }

    function releaseAll() {
        for (const handle of [...handles.values()]) handle.release();
        routes.clear();
        handles.clear();
        armedId = null;
    }

    function getArmedRoute() {
        return armedId ? (routes.get(armedId) || null) : null;
    }

    function getRouteById(id) {
        return id ? (routes.get(id) || null) : null;
    }

    function context() {
        const route = getArmedRoute();
        return route
            ? { rewriteId: route.id, connectionName: route.conn?.name || '(未命名)', automatic: route.automatic }
            : null;
    }

    return {
        begin,
        releaseAll,
        getArmedRoute,
        getRouteById,
        context,
        get armedId() { return armedId; },
    };
}

/**
 * Inject active ConnexHub connection (or armed rewrite route) into `generateData`.
 * Cleans stale native `oai_settings` transport/credential fields for BOTH normal and
 * rewrite requests so native ST credentials/headers never leak across connections.
 */
export function applyActiveConnection(generateData, { store, router, sources }) {
    if (!store || !store.enabled) return false;
    if (store.viewMode !== 'cxh') return false;
    if (!generateData || typeof generateData !== 'object') return false;

    const explicitRewrite = generateData[REWRITE_REQUEST];
    let route = null;
    if (explicitRewrite) {
        route = router?.getRouteById(explicitRewrite.id) || null;
        if (!route) throw new Error('重写请求路由已失效，请重试');
    } else if (!isQuietGenerateData(generateData)) {
        route = router?.getArmedRoute() || null;
    }

    const conn = route?.conn || getSelectedConnection(store);
    if (!conn) return false;
    if (!String(conn.endpoint || '').trim()) return false;

    const expectedSource = conn.format === 'claude' ? sources.CLAUDE : sources.CUSTOM;
    if (!route && generateData.chat_completion_source !== expectedSource) return false;

    const fmt = FORMATS[conn.format];
    if (!fmt) return false;

    const normalized = fmt.normalizeEndpoint(conn.endpoint);
    if (!normalized.url) return false;
    const model = String(route?.model || conn.model || '').trim();

    if (Array.isArray(generateData.messages)) {
        stripAnalysisFromMessages(generateData.messages);
        if (route && store.rewrite?.skipPresetCot !== false) {
            applyRewritePromptOverride(generateData.messages, {
                mvu: Boolean(store.rewrite?.mvu),
                draftText: route.draftText || '',
            });
        }
    }

    // Always wipe stale native oai_settings transport & credential fields on both
    // normal and rewrite requests before applying the active connection's own config.
    if (route) {
        applyRewriteMetadata(generateData, conn, model, sources);
        generateData[REWRITE_REQUEST] = { id: route.id, connectionName: conn.name || '(未命名)' };
    } else {
        clearTransportFields(generateData);
    }

    if (conn.promptPostProcessing) {
        generateData.custom_prompt_post_processing = conn.promptPostProcessing;
    }

    if (conn.format === 'openai') {
        generateData.custom_url = normalized.url;
        if (model) generateData.model = model;

        const headersYaml = buildOpenAiHeaders(conn);
        if (headersYaml) generateData.custom_include_headers = headersYaml;

        if (conn.includeBody?.trim()) {
            generateData.custom_include_body = conn.includeBody;
        }
        const excludes = [...getExcludeKeys(conn)].filter(k => !PROTECTED_KEYS.has(k));
        if (excludes.length) {
            generateData.custom_exclude_body = serializeYamlList(excludes);
        }
        for (const k of excludes) {
            if (k in generateData) delete generateData[k];
        }
    } else {
        generateData.reverse_proxy = normalized.url;
        generateData.proxy_password = conn.apiKey || '';
        if (model) generateData.model = model;
        if (conn.includeBody?.trim()) {
            const obj = parseYamlObject(conn.includeBody, { coerce: true });
            for (const [k, v] of Object.entries(obj)) {
                if (CLAUDE_ALLOWED_EXTRA_BODY.has(k)) generateData[k] = v;
            }
        }
        for (const k of getExcludeKeys(conn)) {
            if (!PROTECTED_KEYS.has(k) && k in generateData) delete generateData[k];
        }
    }
    return true;
}

export function shouldRecordRequest(body, { store, mainApi, router, sources }) {
    if (!store || !store.enabled || store.viewMode !== 'cxh' || mainApi !== 'openai') return false;
    if (!body || typeof body !== 'object') return false;
    const route = isQuietGenerateData(body) ? null : router?.getArmedRoute();
    const conn = route?.conn || getSelectedConnection(store);
    if (!conn || !String(conn.endpoint || '').trim()) return false;
    const format = FORMATS[conn.format];
    if (!format) return false;
    const source = conn.format === 'claude' ? sources.CLAUDE : sources.CUSTOM;
    const endpoint = conn.format === 'claude' ? body.reverse_proxy : body.custom_url;
    return body.chat_completion_source === source && endpoint === format.normalizeEndpoint(conn.endpoint).url;
}

export function buildRequestMetadata(body, { store, router }) {
    const routeCtx = isQuietGenerateData(body) ? null : router?.context();
    if (routeCtx) return rewriteDiagnosticMetadata(routeCtx);
    const conn = getSelectedConnection(store);
    return rewriteDiagnosticMetadata(null, conn?.name || '(未命名)');
}

/**
 * Build backend `/status` payload for model listing using escape-safe YAML headers.
 */
export function buildFetchModelsBackendBody(conn, baseUrl, sources) {
    if (conn.format === 'claude' && !conn.apiKey) throw new Error('请先填写 API Key');
    const authMap = conn.format === 'claude'
        ? {
            'x-api-key': conn.apiKey,
            Authorization: `Bearer ${conn.apiKey}`,
            'anthropic-version': '2023-06-01',
        }
        : (conn.apiKey ? { Authorization: `Bearer ${conn.apiKey}` } : {});
    let headersYaml = serializeYamlHeaders(authMap);
    if (conn.includeHeaders?.trim()) {
        const extra = parseYamlObject(conn.includeHeaders, { coerce: false });
        headersYaml = mergeYamlHeaders(headersYaml, extra, {
            protectedKeys: conn.format === 'claude' ? ['x-api-key', 'authorization'] : ['authorization'],
        });
    }
    return {
        chat_completion_source: sources.CUSTOM,
        custom_url: baseUrl,
        custom_include_headers: headersYaml,
    };
}

export async function fetchModelsViaBackend(conn, baseUrl, { sources, getRequestHeaders, fetchImpl = fetch }) {
    const body = buildFetchModelsBackendBody(conn, baseUrl, sources);
    const resp = await fetchImpl('/api/backends/chat-completions/status', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify(body),
    });
    if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        throw new Error(`HTTP ${resp.status}：${briefError(text)}`);
    }
    const data = await resp.json();
    if (data?.error) throw new Error('后端状态检查失败（上游 /models 返回错误）');
    const models = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
    const list = models.map(m => ({ id: m.id || m.name || m })).filter(m => m.id);
    if (!list.length) throw new Error('后端未返回模型列表');
    return list;
}

export async function fetchModelsDirect(conn, baseUrl, fmt, { fetchImpl = fetch } = {}) {
    if (conn.format === 'claude' && !conn.apiKey) throw new Error('请先填写 API Key');
    const headers = { Accept: 'application/json' };
    if (conn.format === 'claude') {
        headers['x-api-key'] = conn.apiKey;
        headers['anthropic-version'] = '2023-06-01';
        headers['anthropic-dangerous-direct-browser-access'] = 'true';
    } else if (conn.apiKey) {
        headers.Authorization = `Bearer ${conn.apiKey}`;
    }
    const url = baseUrl.replace(/\/+$/, '') + fmt.modelUrlSuffix;
    const resp = await fetchImpl(url, { method: 'GET', headers });
    if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        throw new Error(`HTTP ${resp.status}：${briefError(text)}`);
    }
    const data = await resp.json();
    const models = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
    return models.map(m => ({ id: m.id || m.name || m })).filter(m => m.id);
}

/**
 * Pure model fetcher: never mutates `conn` or writes settings directly.
 */
export async function fetchModels(conn, deps) {
    const fmt = FORMATS[conn?.format];
    if (!fmt) throw new Error('未知格式');
    const norm = fmt.normalizeEndpoint(conn.endpoint);
    if (!norm.url) throw new Error('请先填写端点 URL');

    let backendErr = null;
    try {
        return await fetchModelsViaBackend(conn, norm.url, deps);
    } catch (err) {
        backendErr = err;
        deps.warn?.('[ConnexHub] 后端代理拉取失败，尝试直连', err);
        try {
            return await fetchModelsDirect(conn, norm.url, fmt, deps);
        } catch (directErr) {
            throw new Error(`后端通道：${backendErr.message}｜直连通道：${directErr.message}`);
        }
    }
}

/**
 * Build a chat-completion test payload that honors safe YAML quoting,
 * `includeHeaders`, `includeBody`, `excludeChecks`/`excludeBody`, and `promptPostProcessing`.
 */
export function buildTestMessageBody(conn, sources) {
    const fmt = FORMATS[conn?.format];
    if (!fmt) throw new Error('未知格式');
    const norm = fmt.normalizeEndpoint(conn.endpoint);
    if (!norm.url) throw new Error('请先填写端点 URL');
    const model = String(conn.model || '').trim();
    if (!model) throw new Error('请先选择或填写模型');

    const excludes = [...getExcludeKeys(conn)].filter(k => !PROTECTED_KEYS.has(k));
    const base = {
        model,
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 32,
        stream: false,
    };

    if (conn.promptPostProcessing) {
        base.custom_prompt_post_processing = conn.promptPostProcessing;
    }

    if (conn.format === 'claude') {
        const body = {
            ...base,
            chat_completion_source: sources.CLAUDE,
            reverse_proxy: norm.url,
            proxy_password: conn.apiKey || '',
        };
        if (conn.includeBody?.trim()) {
            const obj = parseYamlObject(conn.includeBody, { coerce: true });
            for (const [k, v] of Object.entries(obj)) {
                if (CLAUDE_ALLOWED_EXTRA_BODY.has(k)) body[k] = v;
            }
        }
        for (const k of excludes) {
            if (k in body) delete body[k];
        }
        return body;
    }

    const body = {
        ...base,
        chat_completion_source: sources.CUSTOM,
        custom_url: norm.url,
    };
    const headersYaml = buildOpenAiHeaders(conn);
    if (headersYaml) body.custom_include_headers = headersYaml;
    if (conn.includeBody?.trim()) body.custom_include_body = conn.includeBody;
    if (excludes.length) body.custom_exclude_body = serializeYamlList(excludes);
    for (const k of excludes) {
        if (k in body) delete body[k];
    }
    return body;
}

export async function sendTestMessage(conn, { sources, getRequestHeaders, fetchImpl = fetch }) {
    const body = buildTestMessageBody(conn, sources);
    const resp = await fetchImpl('/api/backends/chat-completions/generate', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify(body),
    });
    const text = await resp.text().catch(() => '');
    if (!resp.ok) throw new Error(`HTTP ${resp.status}：${briefError(text)}`);
    let reply = '';
    let thinking = '';
    let data = null;
    try {
        data = JSON.parse(text);
    } catch { /* 非 JSON 响应 */ }
    if (data?.error) {
        const msg = typeof data.error === 'string'
            ? data.error
            : (data.error.message || JSON.stringify(data.error));
        throw new Error(briefError(msg) || '上游返回未知错误');
    }
    if (data) {
        reply = data?.choices?.[0]?.message?.content ?? '';
        if (!reply && Array.isArray(data?.content)) {
            reply = data.content.filter(b => b?.type === 'text').map(b => b.text).join('');
            thinking = data.content.filter(b => b?.type === 'thinking').map(b => b.thinking).join('');
        }
        if (!reply && !thinking) {
            thinking = data?.choices?.[0]?.message?.reasoning_content || '';
        }
    }
    if (!reply && thinking) return `[思考] ${thinking.slice(0, 80)}`;
    if (!reply) throw new Error(`响应异常：${briefError(text) || '(空)'}`);
    return reply;
}
