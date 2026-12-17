import { collapsePreAnalysisInDom, restoreCollapsedPreAnalysis } from './analysis.js';

export function createRewriteUI({ getSettings, getView, getConnections, getActiveConnection,
    defaultFeedback, onSettings, onAuto, onConnectionChange, onRewrite, onJump, onVersions, onMutation }) {
    let bar;
    let observer;
    let frame;
    let shown;
    let disposed = false;
    let lastOptionSignature = null;
    const cleanups = [];

    const bindControl = (id, eventType, handler) => {
        const el = document.getElementById(id);
        if (!el) return;
        const boundKey = `cxhBound_${eventType}`;
        el.dataset ??= {};
        if (el.dataset[boundKey]) return;
        el.dataset[boundKey] = '1';
        el.addEventListener(eventType, handler);
        cleanups.push(() => {
            el.removeEventListener?.(eventType, handler);
            if (el.dataset) delete el.dataset[boundKey];
        });
    };

    const refresh = () => {
        if (disposed || frame || document.hidden) return;
        frame = requestAnimationFrame(() => { frame = null; render(); });
    };

    const sync = () => {
        const settings = getSettings();
        const conns = getConnections();
        const select = document.getElementById('cxh_rewrite_connection');
        if (select) {
            const optionSignature = conns.map(conn => `${conn.id}\0${conn.name || '(未命名)'}`).join('\n');
            const optionCount = select.options?.length ?? 0;
            // Rebuild <option> nodes ONLY when the connection list actually changes so
            // periodic refreshes or chat mutations never dismiss an open native dropdown.
            if (optionSignature !== lastOptionSignature || optionCount === 0) {
                select.replaceChildren(
                    new Option('与首轮相同', ''),
                    ...conns.map(conn => new Option(conn.name || '(未命名)', conn.id)),
                );
                lastOptionSignature = optionSignature;
            }
            const hasSaved = Boolean(settings.connectionId) && conns.some(conn => conn.id === settings.connectionId);
            const desired = hasSaved ? settings.connectionId : '';
            if (document.activeElement !== select || !hasSaved) {
                if (select.value !== desired) select.value = desired;
            }
        }
        const model = document.getElementById('cxh_rewrite_model');
        if (model && document.activeElement !== model) model.value = settings.model;
        for (const [id, value] of [
            ['cxh_rewrite_auto', settings.auto],
            ['cxh_rewrite_mvu', settings.mvu],
            ['cxh_rewrite_skip_cot', settings.skipPresetCot !== false],
        ]) {
            const input = document.getElementById(id);
            if (input) input.checked = Boolean(value);
        }
        for (const [id, value, fallback] of [
            ['cxh_rewrite_base', settings.baseFeedback, defaultFeedback],
            ['cxh_rewrite_feedback', settings.feedback, ''],
        ]) {
            const input = document.getElementById(id);
            if (input && document.activeElement !== input) input.value = value || fallback;
        }
        const status = document.getElementById('cxh_rewrite_status');
        if (status) status.textContent = getView().status;
        const hint = document.getElementById('cxh_rewrite_route_hint');
        if (hint) {
            const mainConn = getActiveConnection();
            if (!mainConn) {
                hint.textContent = '首轮尚未选择连接，请先在上方选择并保存';
            } else if (settings.connectionId) {
                const rewriteConn = conns.find(conn => conn.id === settings.connectionId);
                hint.textContent = rewriteConn
                    ? `首轮当前连接：${mainConn.name || '(未命名)'} · 重写使用独立连接（${rewriteConn.name || '(未命名)'}）`
                    : `首轮当前连接：${mainConn.name || '(未命名)'} · 重写连接已失效，请重新选择`;
            } else {
                hint.textContent = `首轮当前连接：${mainConn.name || '(未命名)'} · 重写沿用首轮`;
            }
        }
    };

    function makeBar() {
        const root = document.createElement('div');
        root.className = 'cxh-rewrite-bar';
        root.innerHTML = `<button type="button" class="menu_button menu_button_icon" data-rewrite aria-label="重写正文"><i class="fa-solid fa-pen-nib"></i></button>
            <button type="button" class="menu_button menu_button_icon" data-jump aria-label="查看原稿"><i class="fa-solid fa-clock-rotate-left"></i></button>
            <span data-caption class="cxh-rewrite-sr-only" role="status"></span>`;
        root.querySelector('[data-rewrite]').addEventListener('click', () => onRewrite(shown?.reply));
        root.querySelector('[data-jump]').addEventListener('click', () => shown?.busy
            ? void onVersions() : onJump(shown?.reply, shown?.link?.target));
        return root;
    }

    function render() {
        if (disposed) return;
        const view = shown = getView();
        sync();
        if (typeof collapsePreAnalysisInDom === 'function') {
            collapsePreAnalysisInDom(document.getElementById('chat'), {
                skipMesId: view.streamingMesId ?? null,
            });
        }
        const host = view.reply && document.querySelector(`#chat > .mes[mesid="${view.reply.index}"]`);
        const block = host?.querySelector(':scope > .mes_block');
        if (bar?.parentElement && bar.parentElement !== block) bar.remove();
        if (!host || !block) return;
        if (!bar) bar = makeBar();
        if (bar.parentElement !== block) block.append(bar);
        const rewrite = bar.querySelector('[data-rewrite]');
        rewrite.hidden = view.busy;
        rewrite.disabled = !view.idle || view.composerBusy;
        rewrite.title = view.blocker
            || (view.composerBusy ? '请先发送或清空输入框草稿与附件' : '使用重写连接生成新版本；未配置重写连接时使用当前连接');
        rewrite.setAttribute('aria-label', rewrite.title);
        const jump = bar.querySelector('[data-jump]');
        jump.hidden = view.busy ? !view.canBrowse : !view.link;
        jump.disabled = !view.busy && !view.idle;
        jump.title = view.busy ? '查看重写版本' : view.link?.label || '查看原稿';
        jump.setAttribute('aria-label', jump.title);
        const caption = view.busy ? view.status
            : view.blocker || (view.link?.original ? '原稿' : view.link ? '重写稿' : '');
        bar.querySelector('[data-caption]').textContent = caption;
    }

    function nodeHasUnwrappedPre(node) {
        if (!node || typeof node !== 'object') return false;
        if (node.dataset?.cxhRewriteAnalysis === '1' || node.classList?.contains?.('cxh-rewrite-bar')) return false;
        if (String(node.tagName || '').toUpperCase() === 'PRE') {
            return node.dataset?.cxhAnalysisWrapped !== '1';
        }
        if (typeof node.querySelector === 'function') {
            return Boolean(node.querySelector('pre:not([data-cxh-analysis-wrapped="1"])'));
        }
        return false;
    }

    function install() {
        // Unified binding of all #cxh_rewrite_* settings controls (single source of truth).
        bindControl('cxh_rewrite_auto', 'change', event => {
            const checked = Boolean(event?.target?.checked ?? document.getElementById('cxh_rewrite_auto')?.checked);
            if (typeof onAuto === 'function') onAuto(checked);
            else onSettings?.({ auto: checked });
            refresh();
        });
        bindControl('cxh_rewrite_mvu', 'change', event => {
            const checked = Boolean(event?.target?.checked ?? document.getElementById('cxh_rewrite_mvu')?.checked);
            onSettings?.({ mvu: checked });
        });
        bindControl('cxh_rewrite_skip_cot', 'change', event => {
            const checked = Boolean(event?.target?.checked ?? document.getElementById('cxh_rewrite_skip_cot')?.checked);
            onSettings?.({ skipPresetCot: checked });
        });
        bindControl('cxh_rewrite_connection', 'change', event => {
            const value = String(event?.target?.value ?? document.getElementById('cxh_rewrite_connection')?.value ?? '');
            onSettings?.({ connectionId: value });
            onConnectionChange?.(value);
        });
        const saveModelValue = event => {
            const value = String(event?.target?.value ?? document.getElementById('cxh_rewrite_model')?.value ?? '').trim();
            onSettings?.({ model: value });
        };
        bindControl('cxh_rewrite_model', 'change', saveModelValue);
        bindControl('cxh_rewrite_model', 'focusout', saveModelValue);
        bindControl('cxh_rewrite_base', 'change', event => {
            const value = String(event?.target?.value ?? document.getElementById('cxh_rewrite_base')?.value ?? '');
            onSettings?.({ baseFeedback: value });
        });
        bindControl('cxh_rewrite_feedback', 'change', event => {
            const value = String(event?.target?.value ?? document.getElementById('cxh_rewrite_feedback')?.value ?? '');
            onSettings?.({ feedback: value });
        });

        const chat = document.getElementById('chat');
        if (!observer && chat) {
            observer = new MutationObserver(records => {
                let directChatMutation = false;
                let needsPreRefresh = false;
                if (!Array.isArray(records) || records.length === 0) {
                    directChatMutation = true;
                } else {
                    for (const record of records) {
                        if (record.target === chat) {
                            directChatMutation = true;
                            break;
                        }
                        if (record.type === 'childList' && record.addedNodes?.length) {
                            const inMesText = typeof record.target?.closest === 'function'
                                && Boolean(record.target.closest('.mes_text'));
                            if (inMesText) {
                                for (const added of record.addedNodes) {
                                    if (nodeHasUnwrappedPre(added)) {
                                        needsPreRefresh = true;
                                        break;
                                    }
                                }
                            }
                        }
                        if (needsPreRefresh) break;
                    }
                }
                if (directChatMutation) {
                    onMutation();
                    refresh();
                } else if (needsPreRefresh) {
                    refresh();
                }
            });
            observer.observe(chat, { childList: true, subtree: true });
        }
        sync();
        refresh();
    }

    return {
        install,
        refresh,
        sync,
        dispose() {
            disposed = true;
            for (const fn of cleanups.splice(0)) fn();
            observer?.disconnect();
            observer = null;
            if (frame) { cancelAnimationFrame(frame); frame = null; }
            if (typeof restoreCollapsedPreAnalysis === 'function') {
                restoreCollapsedPreAnalysis(document.getElementById('chat'));
            }
            bar?.remove();
            bar = null;
            lastOptionSignature = null;
        },
    };
}
