/**
 * ConnexHub — SillyTavern 第三方扩展（纯前端，零 core 侵入）
 *
 * 模块分工：
 *  - utils.js          共享深拷贝、指纹、chatKey、错误清洗
 *  - yaml.js           安全 YAML 标量/对象/列表/请求头解析与转义
 *  - storage.js        extension_settings.connexHub 持久化 schema、迁移与连接操作
 *  - transport.js      请求注入、重写路由窗口、模型拉取与连接测试
 *  - model-dropdown.js 统一模型搜索下拉（主连接 / 重写共用，适配移动端与 Safari）
 *  - diagnostics*.js   可开关的浏览器端诊断与脱敏存储
 *  - rewrite/*         同楼/回退自动重写事务、MVU 兼容与精简控制条
 */

import { extension_settings, renderExtensionTemplateAsync } from '../../../extensions.js';
import { chat_completion_sources, oai_settings } from '../../../openai.js';
import { saveSettingsDebounced, getRequestHeaders, eventSource, event_types, main_api } from '../../../../script.js';
import { SECRET_KEYS, deleteSecret, secret_state } from '../../../secrets.js';
import { clonePlain } from './utils.js';
import {
    LOG,
    NS,
    SECRET_LABEL_TAG,
    FORMATS,
    DEFAULT_CONNECTION,
    EXCLUDE_CHECK_OPTIONS,
    ensureStore,
    getStoreConnections,
    findConnection,
    getSelectedConnection,
    ensureRewriteSettings,
    getRewriteModelCandidates,
    setRewriteModelCandidates,
    removeConnectionById,
} from './storage.js';
import {
    createRewriteRouter,
    applyActiveConnection,
    shouldRecordRequest,
    buildRequestMetadata,
    fetchModels,
    sendTestMessage,
} from './transport.js';
import { createModelDropdown } from './model-dropdown.js';
import { createRewriteController } from './rewrite/controller.js';

let disposed = false;
let diagnosticsPanel = null;
let rewriteController = null;
let mainModelDropdown = null;
let rewriteModelDropdown = null;
let statusResizeObserver = null;
let rewriteModelCacheKey = '';
let draftModels = [];
let mainFetchSeq = 0;
let rewriteFetchSeq = 0;

const rewriteRouter = createRewriteRouter({
    oaiSettings: oai_settings,
    sources: chat_completion_sources,
});

function getStore() { return ensureStore(extension_settings); }
function getConnections() { return getStoreConnections(getStore()); }
function getConn(id) { return findConnection(getStore(), id); }
function getSelectedConn() { return getSelectedConnection(getStore()); }
function getRewriteSettings() { return ensureRewriteSettings(getStore()); }

function beginRewriteRoute(route) {
    return rewriteRouter.begin(route);
}

function onSettingsReady(generateData) {
    // 卸载未刷新页面期间严禁重新创建 extension_settings.connexHub。
    if (disposed || !extension_settings[NS]) return;
    try {
        applyActiveConnection(generateData, {
            store: getStore(),
            router: rewriteRouter,
            sources: chat_completion_sources,
        });
    } catch (err) {
        console.error(`${LOG} inject failed`, err);
        throw err;
    }
}

// ── 选中连接 → 同步酒馆原生 source（选中即生效，无需激活按钮） ─

async function syncSourceForConn(id) {
    const conn = getConn(id);
    if (!conn) return;
    const fmt = FORMATS[conn.format];
    if (!fmt) return;
    const normalized = fmt.normalizeEndpoint(conn.endpoint);
    if (!normalized.url) return;

    const targetSource = conn.format === 'claude'
        ? chat_completion_sources.CLAUDE
        : chat_completion_sources.CUSTOM;

    if (main_api === 'openai') {
        oai_settings.chat_completion_source = targetSource;
        $('#chat_completion_source').val(targetSource).trigger('change');
    } else {
        try {
            const SlashCommandParser = (await import('../../../slash-commands/SlashCommandParser.js')).SlashCommandParser;
            await SlashCommandParser.commands['api'].callback({
                _scope: new (await import('../../../slash-commands/SlashCommandScope.js')).SlashCommandScope(),
                _abortController: new (await import('../../../slash-commands/SlashCommandAbortController.js')).SlashCommandAbortController(),
                _debugController: new (await import('../../../slash-commands/SlashCommandDebugController.js')).SlashCommandDebugController(),
                _parserFlags: {},
                _hasUnnamedArgument: false,
                quiet: 'true',
            }, 'openai');
        } catch (err) {
            console.error(`${LOG} 切换到 openai 失败`, err);
            return;
        }
        oai_settings.chat_completion_source = targetSource;
        $('#chat_completion_source').val(targetSource).trigger('change');
    }
}

// ── 卸载清理（hook clean / delete） ─────────────────────────────

export async function cleanupPluginData() {
    disposed = true;
    try {
        // 1. 解绑聊天请求注入钩子并释放任何活跃重写路由，杜绝卸载后死灰复燃
        try {
            eventSource.removeListener?.(event_types.CHAT_COMPLETION_SETTINGS_READY, onSettingsReady);
            eventSource.off?.(event_types.CHAT_COMPLETION_SETTINGS_READY, onSettingsReady);
        } catch (err) {
            console.warn(`${LOG} eventSource cleanup warn`, err);
        }
        rewriteRouter.releaseAll();

        // 2. 停用重写控制器与诊断面板
        try { rewriteController?.disable(); }
        catch (err) { console.warn(`${LOG} rewrite cleanup warn`, err); }
        rewriteController = null;

        try { diagnosticsPanel?.dispose(); }
        catch { console.warn(`${LOG} diagnostics cleanup failed; continuing settings cleanup`); }
        diagnosticsPanel = null;

        // 3. 清理全部 UI 事件委托、下拉 DOM、ResizeObserver、样式与原生面板隐藏类
        try {
            $(document).off?.('.cxh .cxh-dd .cxh-view');
            $(window).off?.('.cxh-dd');
        } catch (err) {
            console.warn(`${LOG} jquery cleanup warn`, err);
        }
        try {
            mainModelDropdown?.dispose();
            rewriteModelDropdown?.dispose();
        } catch (err) {
            console.warn(`${LOG} dropdown cleanup warn`, err);
        }
        mainModelDropdown = null;
        rewriteModelDropdown = null;

        try { statusResizeObserver?.disconnect(); }
        catch { /* ignore */ }
        statusResizeObserver = null;

        try {
            $('#rm_api_block').children?.().removeClass?.('cxh-native-hidden');
            $('#cxh_api_panel').remove?.();
            document.querySelectorAll?.('link[data-cxh-rewrite-style]').forEach(el => el.remove());
            document.getElementById('cxh_model_dropdown')?.remove?.();
            document.getElementById('cxh_rewrite_model_dropdown')?.remove?.();
        } catch (err) {
            console.warn(`${LOG} dom cleanup warn`, err);
        }

        // 4. 清除本机独立诊断存储及残留临时会话锚点（不触碰原生设置）
        try {
            localStorage.removeItem('connexHub.rewrite.diagnostics.v1');
            localStorage.removeItem('connexHub.diagnostics.logs.v1');
            localStorage.removeItem('connexHub.diagnostics.enabled.v1');
        } catch { /* 浏览器禁用存储时无需阻塞其余清理。 */ }
        try {
            for (const key of Object.keys(sessionStorage)) {
                if (key.startsWith('st.auto-rewrite.pending:')) sessionStorage.removeItem(key);
            }
        } catch { /* ignore */ }

        // 5. 防御性清理历史版本可能在酒馆密钥库残留的 ConnexHub 标记条目
        try {
            const list = Array.isArray(secret_state[SECRET_KEYS.CLAUDE]) ? secret_state[SECRET_KEYS.CLAUDE] : [];
            for (const s of list.filter(x => x.label?.startsWith(`${SECRET_LABEL_TAG}/`))) {
                await deleteSecret(SECRET_KEYS.CLAUDE, s.id);
            }
        } catch (err) {
            console.warn(`${LOG} secret cleanup warn`, err);
        }

        // 6. 删自有命名空间
        if (extension_settings[NS]) delete extension_settings[NS];
        saveSettingsDebounced();
        console.log(`${LOG} cleaned`);
    } catch (err) {
        console.error(`${LOG} cleanup failed`, err);
    }
}

// ── UI 渲染 ──────────────────────────────────────────────────

function renderConnSelect() {
    const $sel = $('#cxh_conn_select');
    if (!$sel.length) return;
    const conns = getConnections();
    const frag = document.createDocumentFragment();
    const none = document.createElement('option');
    none.value = '';
    none.textContent = '— 选择连接 —';
    frag.appendChild(none);
    for (const c of conns) {
        const opt = document.createElement('option');
        opt.value = c.id;
        opt.textContent = c.name || '(未命名)';
        frag.appendChild(opt);
    }
    $sel.empty().append(frag);
    $sel.val(getStore().selectedConnectionId || '');
    rewriteController?.refresh();
}

function updateFormatHints(format) {
    const isClaude = format === 'claude';
    $('#cxh_endpoint_hint').text('');
    const $hint = $('#cxh_claude_params_hint');
    if ($hint.length) {
        $hint.text(isClaude
            ? 'Claude 格式说明：附加请求体仅支持白名单字段（temperature、top_p、top_k、max_tokens、stop）；附加请求头在 Claude 聊天路径下不生效（由酒馆原生后端组装）。'
            : '');
    }
    const $headersGroup = $('#cxh_include_headers_group');
    if ($headersGroup.length) {
        $headersGroup.toggleClass('cxh-field-unsupported', isClaude);
    }
}

function fillEditor(conn) {
    if (!conn) {
        $('#cxh_editor input, #cxh_editor textarea').val('');
        $('#cxh_format').val('openai');
        $('#cxh_prompt_pp').val('');
        renderModelSelect(null);
        renderExcludeChecks(null);
        updateFormatHints('openai');
        return;
    }
    $('#cxh_name').val(conn.name);
    $('#cxh_format').val(conn.format);
    $('#cxh_prompt_pp').val(conn.promptPostProcessing || '');
    $('#cxh_endpoint').val(conn.endpoint);
    $('#cxh_apikey').val(conn.apiKey);
    $('#cxh_model_input').val(conn.model);
    $('#cxh_include_body').val(conn.includeBody);
    $('#cxh_exclude_body').val(conn.excludeBody);
    $('#cxh_include_headers').val(conn.includeHeaders);
    renderModelSelect(conn);
    renderExcludeChecks(conn);
    updateFormatHints(conn.format);
}

function renderExcludeChecks(conn) {
    const $box = $('#cxh_exclude_checks');
    if (!$box.length) return;
    const format = conn?.format === 'claude' ? 'claude' : 'openai';
    const options = EXCLUDE_CHECK_OPTIONS[format];
    const checked = new Set(Array.isArray(conn?.excludeChecks) ? conn.excludeChecks : []);
    const frag = document.createDocumentFragment();
    for (const { key, label } of options) {
        const lab = document.createElement('label');
        lab.className = 'cxh-check-item';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.value = key;
        input.checked = checked.has(key);
        input.dataset.cxhExclude = '1';
        const span = document.createElement('span');
        span.textContent = label;
        lab.appendChild(input);
        lab.appendChild(span);
        frag.appendChild(lab);
    }
    $box.empty().append(frag);
}

function collectExcludeChecks() {
    const keys = [];
    $('#cxh_exclude_checks input[data-cxh-exclude]:checked').each(function () {
        keys.push(String($(this).val()));
    });
    return keys;
}

function renderModelSelect(conn) {
    const models = Array.isArray(conn?.availableModels) ? conn.availableModels : [];
    mainModelDropdown?.setModels(models);
}

function rewriteModelConnection() {
    const settings = getRewriteSettings();
    return getConn(settings.connectionId || getStore().selectedConnectionId);
}

function syncRewriteModelCache(force = false) {
    const key = rewriteModelConnection()?.id || '';
    if (!force && key === rewriteModelCacheKey) return;
    rewriteModelCacheKey = key;
    rewriteModelDropdown?.hide();
    rewriteModelDropdown?.setModels(getRewriteModelCandidates(getStore(), key));
}

function collectFromEditor() {
    return {
        name: String($('#cxh_name').val() || '').trim(),
        format: $('#cxh_format').val(),
        promptPostProcessing: String($('#cxh_prompt_pp').val() || ''),
        endpoint: String($('#cxh_endpoint').val() || '').trim(),
        apiKey: String($('#cxh_apikey').val() || '').trim(),
        model: String($('#cxh_model_input').val() || '').trim(),
        includeBody: String($('#cxh_include_body').val() || ''),
        excludeBody: String($('#cxh_exclude_body').val() || ''),
        includeHeaders: String($('#cxh_include_headers').val() || ''),
        excludeChecks: collectExcludeChecks(),
    };
}

function setStatus(text, kind = 'info') {
    const $s = $('#cxh_status');
    if (!$s.length) return;
    const el = $s[0];
    const fullText = String(text ?? '');
    el.setAttribute('data-kind', kind);
    el.classList.remove('cxh-status-expanded', 'cxh-status-overflow');
    el.textContent = '';
    if (!fullText) {
        el.setAttribute('data-empty', '1');
        el.removeAttribute('title');
        return;
    }
    el.removeAttribute('data-empty');
    const textEl = document.createElement('div');
    textEl.className = 'cxh-status-text';
    const toggle = document.createElement('div');
    toggle.className = 'cxh-status-toggle';
    toggle.setAttribute('role', 'button');
    toggle.setAttribute('tabindex', '0');
    toggle.title = '展开/收起完整信息';
    const icon = document.createElement('i');
    icon.className = 'fa-solid fa-chevron-down';
    toggle.appendChild(icon);
    textEl.appendChild(toggle);
    textEl.appendChild(document.createTextNode(fullText));
    el.appendChild(textEl);
    el.dataset.cxhFull = fullText;
    el.title = fullText;
    requestAnimationFrame(() => updateStatusOverflow(el));
}

function updateStatusOverflow(el) {
    const node = el || document.getElementById('cxh_status');
    if (!node) return;
    const textEl = node.querySelector('.cxh-status-text');
    if (!textEl) return;
    if (node.classList.contains('cxh-status-expanded')) return;
    node.classList.remove('cxh-status-overflow');
    if (textEl.scrollHeight - textEl.clientHeight <= 1) return;
    node.classList.add('cxh-status-overflow');
}

function draftConn() {
    const id = $('#cxh_conn_select').val();
    const base = getConn(id) || DEFAULT_CONNECTION();
    return { ...base, ...collectFromEditor() };
}

function saveFromEditor() {
    const data = collectFromEditor();
    if (!data.name) {
        setStatus('请填写连接名称后再保存', 'err');
        $('#cxh_name').trigger('focus');
        return null;
    }
    const id = $('#cxh_conn_select').val();
    let conn = getConn(id);
    const isNew = !conn;
    if (!conn) {
        conn = DEFAULT_CONNECTION();
        getConnections().push(conn);
    }
    Object.assign(conn, data);
    if (isNew && draftModels.length) {
        conn.availableModels = draftModels.slice();
        conn.lastFetched = Date.now();
    }
    draftModels = [];
    getStore().selectedConnectionId = conn.id;
    saveSettingsDebounced();
    renderConnSelect();
    $('#cxh_conn_select').val(conn.id);
    updateFormatHints(conn.format);
    syncSourceForConn(conn.id);
    syncRewriteModelCache();
    rewriteController?.refresh();
    return conn;
}

function bindEvents() {
    // 统一挂载两个模型自绘下拉（主连接 / 重写）
    mainModelDropdown = createModelDropdown({
        inputEl: document.getElementById('cxh_model_input'),
        dropdownEl: document.getElementById('cxh_model_dropdown'),
        arrowEl: document.getElementById('cxh_model_arrow'),
        wrapEl: document.querySelector('#cxh_editor .cxh-model-wrap'),
    });
    rewriteModelDropdown = createModelDropdown({
        inputEl: document.getElementById('cxh_rewrite_model'),
        dropdownEl: document.getElementById('cxh_rewrite_model_dropdown'),
        arrowEl: document.getElementById('cxh_rewrite_model_arrow'),
        wrapEl: document.getElementById('cxh_rewrite_model_wrap'),
        onOpen: () => syncRewriteModelCache(),
        onSelect: id => {
            getRewriteSettings().model = id;
            saveSettingsDebounced();
        },
    });

    // 重写模型拉取（仅写入 rewrite.modelCache[conn.id]，不污染主连接 availableModels）
    $(document).on('keydown.cxh', '#cxh_rewrite_fetch_models', function (event) {
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            $(this).trigger('click');
        }
    });
    $(document).on('click.cxh', '#cxh_rewrite_fetch_models', async function () {
        const conn = rewriteModelConnection();
        if (!conn) { $('#cxh_rewrite_model_status').text('请先选择并保存一个连接'); return; }
        const targetId = conn.id;
        const seq = ++rewriteFetchSeq;
        const icon = $(this).find('i');
        icon.addClass('fa-spin');
        $('#cxh_rewrite_model_status').text(`正在从 ${conn.name || '(未命名)'} 获取模型…`);
        try {
            const models = await fetchModels(conn, {
                sources: chat_completion_sources,
                getRequestHeaders,
                warn: console.warn.bind(console),
            });
            if (disposed || !extension_settings[NS]) return;
            setRewriteModelCandidates(getStore(), targetId, models);
            saveSettingsDebounced();
            if (seq === rewriteFetchSeq && rewriteModelConnection()?.id === targetId) {
                rewriteModelCacheKey = targetId;
                rewriteModelDropdown?.setModels(models);
                $('#cxh_rewrite_model_status').text(`已获取 ${models.length} 个模型`);
                rewriteModelDropdown?.open({ keyword: '' });
            }
        } catch (error) {
            if (!disposed && seq === rewriteFetchSeq) {
                $('#cxh_rewrite_model_status').text(`获取失败：${error.message || error}`);
            }
        } finally { icon.removeClass('fa-spin'); }
    });

    // 状态条展开/收起
    $(document).on('click.cxh', '#cxh_status .cxh-status-toggle', function (e) {
        e.stopPropagation();
        const el = document.getElementById('cxh_status');
        if (!el) return;
        el.classList.toggle('cxh-status-expanded');
        if (el.classList.contains('cxh-status-expanded')) {
            el.removeAttribute('title');
        } else {
            el.title = el.dataset.cxhFull || '';
            updateStatusOverflow(el);
        }
    });
    $(document).on('keydown.cxh', '#cxh_status .cxh-status-toggle', function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            $(this).trigger('click');
        }
    });
    const statusEl = document.getElementById('cxh_status');
    if (statusEl && !statusResizeObserver && typeof ResizeObserver !== 'undefined') {
        statusResizeObserver = new ResizeObserver(() => updateStatusOverflow(statusEl));
        statusResizeObserver.observe(statusEl);
    }

    // 选中即生效：切换下拉 = 切换当前连接
    $(document).on('change.cxh', '#cxh_conn_select', function () {
        draftModels = [];
        const id = String($(this).val() || '');
        getStore().selectedConnectionId = id || null;
        saveSettingsDebounced();
        fillEditor(getConn(id));
        if (id && getStore().viewMode === 'cxh') syncSourceForConn(id);
        syncRewriteModelCache();
        rewriteController?.refresh();
    });
    $(document).on('click.cxh', '#cxh_btn_new', function () {
        draftModels = [];
        $('#cxh_conn_select').val('');
        fillEditor(null);
        setStatus('新建连接：填写后点保存', 'info');
        $('#cxh_name').trigger('focus');
    });
    $(document).on('click.cxh', '#cxh_params_toggle', function () {
        const $drawer = $('#cxh_params_drawer');
        $drawer.toggleClass('cxh-open');
        $drawer.children('.cxh-collapse-body').slideToggle(180);
    });
    $(document).on('click.cxh', '#cxh_adv_toggle', function (e) {
        e.stopPropagation();
        const $drawer = $('#cxh_adv_drawer');
        $drawer.toggleClass('cxh-open');
        $drawer.children('.cxh-collapse-body').slideToggle(180);
    });
    $(document).on('click.cxh', '#cxh_btn_dup', function () {
        const id = $('#cxh_conn_select').val();
        const src = getConn(id);
        if (!src) { setStatus('请先选择要复制的连接', 'err'); return; }
        const dup = { ...clonePlain(src), id: DEFAULT_CONNECTION().id, name: `${src.name || '(未命名)'} 副本`, lastFetched: 0 };
        getConnections().push(dup);
        saveSettingsDebounced();
        renderConnSelect();
        $('#cxh_conn_select').val(dup.id).trigger('change');
        rewriteController?.refresh();
    });
    $(document).on('click.cxh', '#cxh_btn_del', function () {
        const id = $('#cxh_conn_select').val();
        if (!id) { setStatus('请先选择要删除的连接', 'err'); return; }
        if (!removeConnectionById(getStore(), id)) return;
        saveSettingsDebounced();
        renderConnSelect();
        fillEditor(null);
        syncRewriteModelCache(true);
        rewriteController?.refresh();
        setStatus('已删除', 'ok');
    });
    $(document).on('change.cxh', '#cxh_format', function () {
        const format = String($(this).val() || 'openai');
        const conn = getConn($('#cxh_conn_select').val());
        renderExcludeChecks({ ...(conn || {}), format });
        updateFormatHints(format);
    });
    $(document).on('click.cxh', '#cxh_btn_eye', function () {
        const $i = $('#cxh_apikey');
        $i.attr('type', $i.attr('type') === 'password' ? 'text' : 'password');
    });
    $(document).on('click.cxh', '#cxh_btn_save', function () {
        const conn = saveFromEditor();
        if (conn) setStatus(`已保存：${conn.name}`, 'ok');
    });
    $(document).on('click.cxh', '#cxh_btn_fetch_models', async function () {
        const $icon = $(this).find('i');
        const targetId = String($('#cxh_conn_select').val() || '');
        const seq = ++mainFetchSeq;
        const conn = draftConn();
        if (!String(conn.endpoint || '').trim()) { setStatus('请先填写端点 URL', 'err'); return; }
        setStatus('获取模型中…');
        $icon.addClass('fa-spin');
        try {
            const list = await fetchModels(conn, {
                sources: chat_completion_sources,
                getRequestHeaders,
                warn: console.warn.bind(console),
            });
            if (disposed || !extension_settings[NS]) return;
            const saved = targetId ? getConn(targetId) : null;
            if (saved) {
                saved.availableModels = list;
                saved.lastFetched = Date.now();
                saveSettingsDebounced();
            } else if (String($('#cxh_conn_select').val() || '') === '') {
                draftModels = list.slice();
            }
            if (seq === mainFetchSeq && String($('#cxh_conn_select').val() || '') === targetId) {
                renderModelSelect({ ...conn, availableModels: list });
                setStatus(`已获取 ${list.length} 个模型`, 'ok');
            }
        } catch (err) {
            if (!disposed && seq === mainFetchSeq) {
                setStatus(`获取失败：${err.message}`, 'err');
            }
        } finally {
            $icon.removeClass('fa-spin');
        }
    });
    $(document).on('click.cxh', '#cxh_btn_test', async function () {
        const conn = draftConn();
        if (!String(conn.endpoint || '').trim()) { setStatus('请先填写端点 URL', 'err'); return; }
        setStatus('发送 "hi" 测试中…');
        try {
            const reply = await sendTestMessage(conn, {
                sources: chat_completion_sources,
                getRequestHeaders,
            });
            setStatus(`✓ 连接成功，回复：${reply}`, 'ok');
        } catch (err) {
            setStatus(`✗ ${err.message}`, 'err');
        }
    });
}

// ── 首次安装初始化（注入两种格式默认示例） ─────────────────────

function initDefaults() {
    const store = getStore();
    if (store.initialized) return;
    if (store.connections.length === 0) {
        const a = DEFAULT_CONNECTION();
        a.name = 'OpenAI 兼容示例';
        a.format = 'openai';
        a.endpoint = 'https://api.openai.com/v1';
        const b = DEFAULT_CONNECTION();
        b.name = 'Claude 示例';
        b.format = 'claude';
        b.endpoint = 'https://api.anthropic.com/v1';
        store.connections.push(a, b);
    }
    store.initialized = true;
    saveSettingsDebounced();
}

// ── 顶部插头面板视图切换（ConnexHub ⇄ 原版，数据隔离） ─────────

function applyViewMode() {
    const mode = getStore().viewMode;
    const $panel = $('#cxh_api_panel');
    const $nativeChildren = $('#rm_api_block').children().not('#cxh_api_panel');
    if (mode === 'cxh') {
        $nativeChildren.addClass('cxh-native-hidden');
        $('#cxh_main').show();
        $('#cxh_tab_cxh').addClass('cxh-tab-active');
        $('#cxh_tab_native').removeClass('cxh-tab-active');
    } else {
        $nativeChildren.removeClass('cxh-native-hidden');
        $('#cxh_main').hide();
        $('#cxh_tab_native').addClass('cxh-tab-active');
        $('#cxh_tab_cxh').removeClass('cxh-tab-active');
    }
    $panel.attr('data-view', mode);
}

function setViewMode(mode) {
    const next = mode === 'native' ? 'native' : 'cxh';
    getStore().viewMode = next;
    saveSettingsDebounced();
    applyViewMode();
    if (next === 'cxh') {
        const id = getStore().selectedConnectionId;
        if (id) syncSourceForConn(id);
    }
    rewriteController?.onViewModeChanged?.();
}

// ── 入口 ────────────────────────────────────────────────────

jQuery(async () => {
    disposed = false;
    getStore();
    initDefaults();

    try {
        const html = await renderExtensionTemplateAsync('third-party/ST-ConnexHub', 'settings');
        const $target = $('#rm_api_block');
        if ($target.length) {
            $target.prepend(html);
        } else {
            $('#extensions_settings').append(html);
            console.warn(`${LOG} #rm_api_block 未找到，退回扩展设置区`);
        }
    } catch (err) {
        console.error(`${LOG} render template failed`, err);
        return;
    }

    renderConnSelect();
    const initial = getSelectedConn() || getConn($('#cxh_conn_select').val());
    bindEvents();
    fillEditor(initial);
    syncRewriteModelCache(true);
    if (getStore().viewMode === 'cxh' && initial) syncSourceForConn(initial.id);

    $(document).on('click.cxh-view', '#cxh_tab_cxh', () => setViewMode('cxh'));
    $(document).on('click.cxh-view', '#cxh_tab_native', () => setViewMode('native'));
    applyViewMode();

    eventSource.on(event_types.CHAT_COMPLETION_SETTINGS_READY, onSettingsReady);
    eventSource.makeLast(event_types.CHAT_COMPLETION_SETTINGS_READY, onSettingsReady);

    // 诊断模块加载失败不能阻止原来的聊天注入钩子生效。
    try {
        const { mountDiagnosticsPanel } = await import('./diagnostics-panel.js');
        diagnosticsPanel = mountDiagnosticsPanel(document.getElementById('cxh_diagnostics'), {
            shouldRecord: body => {
                if (disposed || !extension_settings[NS]) return false;
                return shouldRecordRequest(body, {
                    store: getStore(),
                    mainApi: main_api,
                    router: rewriteRouter,
                    sources: chat_completion_sources,
                });
            },
            getSecrets: () => {
                if (disposed || !extension_settings[NS]) return [];
                return [draftConn().apiKey, ...getConnections().map(conn => conn.apiKey)];
            },
            getRequestMetadata: body => {
                if (disposed || !extension_settings[NS]) return { phase: 'initial' };
                return buildRequestMetadata(body, {
                    store: getStore(),
                    router: rewriteRouter,
                });
            },
        });
    } catch {
        $('#cxh_diagnostics_status').text('诊断模块加载失败，聊天功能不受影响。请完整更新扩展后刷新。');
        $('#cxh_diagnostics_enabled').prop('disabled', true);
    }

    rewriteController = createRewriteController({
        getSettings: getRewriteSettings,
        getConnections,
        getMainConnectionId: () => getStore().selectedConnectionId,
        isViewActive: () => !disposed && Boolean(extension_settings[NS]?.enabled) && extension_settings[NS]?.viewMode === 'cxh',
        beginRoute: beginRewriteRoute,
        getActiveConnection: getSelectedConn,
        onConnectionChange: () => syncRewriteModelCache(true),
        recordDiagnostic: (...args) => diagnosticsPanel?.recordRewrite?.(...args),
        save: saveSettingsDebounced,
    });
    rewriteController.enable();

    console.log(`${LOG} loaded · ${getConnections().length} connections · view=${getStore().viewMode}`);
});
