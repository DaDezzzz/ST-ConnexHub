/**
 * ConnexHub persistent store schema, defaults, and connection helpers.
 * Preserves 100% backward compatibility with `extension_settings.connexHub`.
 */

import { clonePlain } from './utils.js';
import { parseYamlList } from './yaml.js';

export const LOG = '[ConnexHub]';
export const NS = 'connexHub';
export const SECRET_LABEL_TAG = 'ConnexHub';

export const FORMATS = {
    openai: {
        label: 'OpenAI 兼容',
        modelUrlSuffix: '/models',
        generateUrlSuffix: '/chat/completions',
        /** 端点归一化：若未以 /v数字 结尾则补 /v1（用户可写 # 后缀关闭补全） */
        normalizeEndpoint(ep) {
            let raw = String(ep || '').trim().replace(/\/+$/, '');
            if (raw.endsWith('#')) return { url: raw.slice(0, -1).replace(/\/+$/, ''), raw: true };
            if (raw && !/\/v\d+$/.test(raw)) raw = raw + '/v1';
            return { url: raw, raw: false };
        },
    },
    claude: {
        label: 'Claude (Anthropic)',
        modelUrlSuffix: '/models',
        generateUrlSuffix: '/messages',
        normalizeEndpoint(ep) {
            const raw = String(ep || '').trim().replace(/\/+$/, '');
            return { url: raw, raw: false };
        },
    },
};

export const DEFAULT_SETTINGS = {
    enabled: true,
    /** 顶部插头面板视图：'cxh'（默认，ConnexHub 接管） | 'native'（原版连接） */
    viewMode: 'cxh',
    /** 当前选中连接 ID（选中即生效，无需激活） */
    selectedConnectionId: null,
    /** 连接数组 */
    connections: [],
    /** 首次安装已初始化标志 */
    initialized: false,
    rewrite: {
        auto: false,
        connectionId: '',
        model: '',
        availableModels: [],
        modelCache: {},
        mvu: false,
        skipPresetCot: true,
        baseFeedback: '',
        feedback: '',
    },
};

export const DEFAULT_CONNECTION = () => ({
    id: `cxh-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name: '',
    format: 'openai',
    endpoint: '',
    apiKey: '',
    model: '',
    availableModels: [],
    lastFetched: 0,
    includeBody: '',
    excludeBody: '',
    includeHeaders: '',
    /** 勾选式排除的键列表（与 excludeBody YAML 取并集） */
    excludeChecks: [],
    /** 提示词后处理类型（透传 ST 后端原生处理；'' = 未选择） */
    promptPostProcessing: '',
});

export const PROTECTED_KEYS = new Set([
    'chat_completion_source', 'messages', 'model', 'stream', 'json_schema',
    'custom_url', 'reverse_proxy', 'proxy_password', 'secret_id', 'tools', 'tool_choice',
]);

/**
 * Claude 协议允许透传的「白名单」附加 body 字段（与酒馆 sendClaudeRequest 实际取用的字段对齐）
 */
export const CLAUDE_ALLOWED_EXTRA_BODY = new Set([
    'temperature', 'top_p', 'top_k', 'max_tokens', 'stop',
]);

export const TRANSPORT_FIELDS = [
    'custom_url', 'reverse_proxy', 'proxy_password', 'secret_id',
    'custom_include_headers', 'custom_include_body', 'custom_exclude_body',
    'custom_prompt_post_processing',
];

export const EXCLUDE_CHECK_KEYS = [
    { key: 'top_p', label: 'top_p' },
    { key: 'top_k', label: 'top_k' },
    { key: 'temperature', label: 'temperature' },
    { key: 'presence_penalty', label: 'presence_penalty' },
    { key: 'frequency_penalty', label: 'frequency_penalty' },
];

export const EXCLUDE_CHECK_OPTIONS = {
    claude: EXCLUDE_CHECK_KEYS,
    openai: EXCLUDE_CHECK_KEYS,
};

export function ensureStore(extensionSettings) {
    if (!extensionSettings[NS]) extensionSettings[NS] = clonePlain(DEFAULT_SETTINGS);
    const store = extensionSettings[NS];
    if (!Array.isArray(store.connections)) store.connections = [];
    if (typeof store.enabled !== 'boolean') store.enabled = true;
    if (store.viewMode !== 'native' && store.viewMode !== 'cxh') store.viewMode = 'cxh';
    // 旧版本迁移：activeConnectionId → selectedConnectionId
    if (store.selectedConnectionId === undefined) {
        store.selectedConnectionId = store.activeConnectionId || null;
    }
    delete store.activeConnectionId;
    delete store.activeSource;
    return store;
}

export function getStoreConnections(store) {
    return Array.isArray(store?.connections) ? store.connections : [];
}

export function findConnection(store, id) {
    return getStoreConnections(store).find(c => c.id === id) || null;
}

export function getSelectedConnection(store) {
    return findConnection(store, store?.selectedConnectionId);
}

export function ensureRewriteSettings(store) {
    const value = store.rewrite ??= {};
    if (typeof value.auto !== 'boolean') value.auto = false;
    for (const key of ['connectionId', 'model', 'baseFeedback', 'feedback']) {
        if (typeof value[key] !== 'string') value[key] = '';
    }
    if (typeof value.mvu !== 'boolean') value.mvu = false;
    if (typeof value.skipPresetCot !== 'boolean') value.skipPresetCot = true;
    if (!Array.isArray(value.availableModels)) value.availableModels = [];
    if (!value.modelCache || typeof value.modelCache !== 'object' || Array.isArray(value.modelCache)) {
        value.modelCache = {};
    }
    return value;
}

/**
 * Read cached rewrite model candidates for a given connection ID without mutating
 * the main connection's `availableModels` or duplicating data across 3 slots.
 */
export function getRewriteModelCandidates(store, connId) {
    const rewrite = ensureRewriteSettings(store);
    if (connId && Array.isArray(rewrite.modelCache[connId])) {
        return rewrite.modelCache[connId];
    }
    // Backward compatibility: if an older version saved rewrite.availableModels before
    // modelCache existed for the active rewrite connection, still display them.
    if (connId && !Object.hasOwn(rewrite.modelCache, connId) && rewrite.availableModels.length) {
        const targetId = rewrite.connectionId || store.selectedConnectionId;
        if (connId === targetId) return rewrite.availableModels;
    }
    return [];
}

export function setRewriteModelCandidates(store, connId, models) {
    const rewrite = ensureRewriteSettings(store);
    if (!connId) return;
    rewrite.modelCache[connId] = Array.isArray(models) ? models : [];
    // Stop duplicating the list into rewrite.availableModels; keep the key for schema compat.
    rewrite.availableModels = [];
}

export function removeConnectionById(store, id) {
    const conns = getStoreConnections(store);
    const idx = conns.findIndex(c => c.id === id);
    if (idx < 0) return false;
    conns.splice(idx, 1);
    if (store.selectedConnectionId === id) store.selectedConnectionId = null;
    const rewrite = ensureRewriteSettings(store);
    if (Object.hasOwn(rewrite.modelCache, id)) delete rewrite.modelCache[id];
    if (rewrite.connectionId === id) {
        rewrite.connectionId = '';
        rewrite.availableModels = [];
    }
    return true;
}

/** 汇总一个连接的最终排除键列表：勾选项 ∪ YAML 文本列表 */
export function getExcludeKeys(conn) {
    const set = new Set(parseYamlList(conn?.excludeBody));
    if (Array.isArray(conn?.excludeChecks)) {
        for (const k of conn.excludeChecks) {
            if (typeof k === 'string' && k.trim()) set.add(k.trim());
        }
    }
    return set;
}
