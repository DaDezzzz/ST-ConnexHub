/**
 * Helpers for unified self-critique `<pre>...</pre>` rewrite blocks:
 * 1. Strip `<pre>` analysis blocks from outgoing prompt history (without touching saved chat text)
 * 2. Validate that a rewrite reply contains actual story prose beyond `<pre>`
 * 3. Strip trailing preset assistant prefill and append a lightweight rewrite-phase override
 * 4. Collapse `<pre>` analysis blocks in message DOM into native `<details>` (default closed)
 *
 * Zero SillyTavern core imports — pure logic + optional DOM helpers.
 */

const FENCE_RE = /```[\s\S]*?```/g;
const CLOSED_PRE_RE = /<(prex?)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi;
const MALFORMED_DOUBLE_OPEN_PRE_RE = /<pre(?:\s[^>]*)?>([\s\S]*?)<pre(?:\s[^>]*)?>/i;
const CODE_TAG_RE = /<\/?code\b/i;
const PURE_CODE_BLOCK_INNER_RE = /^\s*<code\b[^>]*>[\s\S]*<\/code>\s*$/i;
const PRE_SHIELD_TOKEN_RE = /\uE000CXHPRE_(\d+)_(\d+)\uE001/g;

export const REWRITE_SKIP_COT_INSTRUCTION = `[重写阶段覆盖指令]
当前为「正文重写」任务，而非首轮起稿。请忽略原预设中要求输出的思维链、草稿本、剧情规划或自检模板，严格按照前文的修改意见执行（如修改意见要求先在 <pre>...</pre> 中剖析，则仅输出该 <pre> 剖析块与完整新正文，不要叠套原预设的思考标签或额外说明；剖析内提及状态栏、变量等区块时请用中文名，勿直接写尖括号标签名）。`;

export const REWRITE_SKIP_COT_MVU_SUFFIX = '如角色卡要求在正文末尾附带 MVU / 状态变量更新块，请照常保留并完整输出，不可遗漏。';

function protectFences(text) {
    const fences = [];
    const masked = text.replace(FENCE_RE, match => {
        const token = `\u0000CXH_FENCE_${fences.length}\u0000`;
        fences.push(match);
        return token;
    });
    return {
        masked,
        restore(value) {
            return value.replace(/\u0000CXH_FENCE_(\d+)\u0000/g, (_, idx) => fences[Number(idx)] ?? '');
        },
    };
}

/**
 * Strip `<pre>...</pre>` rewrite analysis blocks while preserving Markdown fenced code
 * blocks and `<pre><code>...</code></pre>` code blocks.
 */
export function stripPreAnalysis(rawText) {
    const raw = String(rawText ?? '');
    if (!/<prex?(?:\s|>)/i.test(raw)) {
        return { prose: raw.trim(), hadAnalysis: false };
    }

    const { masked, restore } = protectFences(raw);
    let hadAnalysis = false;

    let working = masked.replace(CLOSED_PRE_RE, (match, _tag, inner) => {
        if (CODE_TAG_RE.test(inner)) return match;
        hadAnalysis = true;
        return '';
    });

    // Fallback for malformed double-opening `<pre>...<pre>` emitted when a model forgets `/`.
    const malformed = working.match(MALFORMED_DOUBLE_OPEN_PRE_RE);
    if (malformed && !/<\/pre>/i.test(malformed[0]) && !CODE_TAG_RE.test(malformed[1])) {
        hadAnalysis = true;
        working = working.replace(malformed[0], '');
    }

    const restored = restore(working)
        .replace(/\r\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

    return { prose: restored, hadAnalysis };
}

/**
 * Returns true if `rawText` contains usable story prose beyond any `<pre>` analysis block.
 */
export function hasUsableProse(rawText) {
    const raw = String(rawText ?? '').trim();
    if (!raw || raw === '...') return false;
    const { prose, hadAnalysis } = stripPreAnalysis(raw);
    if (!hadAnalysis) return true;
    return Boolean(prose && prose !== '...');
}

/**
 * Strip `<pre>` analysis blocks from historical assistant messages in an outgoing
 * request payload (`generateData.messages`). Never mutates saved chat messages.
 * Preserves the original text if stripping would leave a message completely empty.
 */
export function stripAnalysisFromMessages(messages) {
    if (!Array.isArray(messages)) return 0;
    let strippedCount = 0;

    for (const msg of messages) {
        if (!msg || msg.role !== 'assistant') continue;
        if (typeof msg.content === 'string') {
            if (!/<prex?(?:\s|>)/i.test(msg.content)) continue;
            const { prose, hadAnalysis } = stripPreAnalysis(msg.content);
            if (hadAnalysis && prose) {
                msg.content = prose;
                strippedCount++;
            }
            continue;
        }
        if (Array.isArray(msg.content)) {
            let anyChanged = false;
            let hasRemainingContent = false;
            const nextParts = msg.content.map(part => {
                if (part && part.type === 'text' && typeof part.text === 'string' && /<prex?(?:\s|>)/i.test(part.text)) {
                    const { prose, hadAnalysis } = stripPreAnalysis(part.text);
                    if (hadAnalysis) {
                        anyChanged = true;
                        if (prose) hasRemainingContent = true;
                        return { ...part, text: prose };
                    }
                }
                if (part && (part.type !== 'text' || String(part.text ?? '').trim())) {
                    hasRemainingContent = true;
                }
                return part;
            });
            if (anyChanged && hasRemainingContent) {
                msg.content = nextParts.filter(part => !(part && part.type === 'text' && !String(part.text ?? '').trim()));
                strippedCount++;
            }
        }
    }

    return strippedCount;
}

/**
 * Rewrite-phase-only prompt hygiene:
 * 1. Remove trailing preset `assistant` prefill (without touching the draft being rewritten).
 * 2. Append a concise override telling the model to skip the preset's initial CoT template.
 *    Appends into the trailing `user` message if the tail is already `user` to stay compatible
 *    with strict alternating-role endpoints (e.g. Claude).
 */
export function applyRewritePromptOverride(messages, { mvu = false, draftText = '' } = {}) {
    if (!Array.isArray(messages) || messages.length === 0) {
        return { strippedPrefills: 0, appended: false };
    }

    const rawDraft = String(draftText ?? '').trim();
    const cleanDraft = rawDraft ? stripPreAnalysis(rawDraft).prose : '';
    const isDraftMessage = content => {
        if (typeof content !== 'string') return false;
        const trimmed = content.trim();
        if (!trimmed) return false;
        return (rawDraft && trimmed === rawDraft) || (cleanDraft && trimmed === cleanDraft);
    };

    let strippedPrefills = 0;
    while (messages.length > 1) {
        const last = messages[messages.length - 1];
        if (!last || last.role !== 'assistant' || Array.isArray(last.tool_calls)) break;
        if (isDraftMessage(last.content)) break;
        messages.pop();
        strippedPrefills++;
    }

    const instruction = mvu
        ? `${REWRITE_SKIP_COT_INSTRUCTION}\n${REWRITE_SKIP_COT_MVU_SUFFIX}`
        : REWRITE_SKIP_COT_INSTRUCTION;

    const tail = messages[messages.length - 1];
    if (tail && tail.role === 'user' && typeof tail.content === 'string') {
        tail.content = tail.content.trim()
            ? `${tail.content}\n\n${instruction}`
            : instruction;
    } else if (tail && tail.role === 'user' && Array.isArray(tail.content)) {
        tail.content.push({ type: 'text', text: `\n\n${instruction}` });
    } else {
        messages.push({ role: 'user', content: instruction });
    }

    return { strippedPrefills, appended: true };
}

function escapePreInnerHtml(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function isPureCodePreInner(inner) {
    return PURE_CODE_BLOCK_INNER_RE.test(String(inner ?? ''));
}

/**
 * Protects assistant `<pre>...</pre>` rewrite analysis blocks across SillyTavern's
 * display regex stage (`BEFORE_REGEX` -> custom regexes -> `AFTER_REGEX`).
 *
 * Without this shield, mentioning a tag name like `<UpdateVariable>` or `<status_bar>`
 * inside `<pre>` causes global/card hide regexes (`<UpdateVariable>[\s\S]*?</UpdateVariable>`)
 * to match across `</pre>` into the real block at the end of the reply — deleting `</pre>`
 * and the entire story prose in between, leaving an unclosed `<pre>` that swallows trailing
 * HTML status bars into a giant collapsed block.
 */
export function createPreRegexShield({ maxPending = 32 } = {}) {
    const stash = new Map();
    let seq = 0;

    function pruneIfNeeded() {
        while (stash.size > maxPending) {
            const oldestKey = stash.keys().next().value;
            if (oldestKey === undefined) break;
            stash.delete(oldestKey);
        }
    }

    function shieldBeforeRegex(mes, ctx = {}) {
        if (typeof mes !== 'string' || !mes) return mes;
        if (ctx?.isUser || ctx?.isSystem || ctx?.isReasoning) return mes;
        if (!/<prex?(?:\s|>)/i.test(mes)) return mes;

        const { masked, restore } = protectFences(mes);
        const blocks = [];
        const id = String(++seq);

        let working = masked.replace(CLOSED_PRE_RE, (match, _tag, inner) => {
            if (isPureCodePreInner(inner)) return match;
            const index = blocks.length;
            blocks.push(inner);
            return `\uE000CXHPRE_${id}_${index}\uE001`;
        });

        // Also normalize malformed double-open `<pre>...<pre>` when `</pre>` is absent.
        const malformed = working.match(MALFORMED_DOUBLE_OPEN_PRE_RE);
        if (malformed && !/<\/pre>/i.test(malformed[0]) && !isPureCodePreInner(malformed[1])) {
            const index = blocks.length;
            blocks.push(malformed[1]);
            working = working.replace(malformed[0], `\uE000CXHPRE_${id}_${index}\uE001`);
        }

        if (!blocks.length) return mes;
        stash.set(id, blocks);
        pruneIfNeeded();
        return restore(working);
    }

    function restoreAfterRegex(mes) {
        if (typeof mes !== 'string' || !mes.includes('\uE000CXHPRE_')) return mes;
        const touchedIds = new Set();
        const restored = mes.replace(PRE_SHIELD_TOKEN_RE, (match, id, idxStr) => {
            const blocks = stash.get(id);
            if (!blocks) return match;
            touchedIds.add(id);
            const inner = blocks[Number(idxStr)];
            if (inner === undefined) return match;
            return `<pre>${escapePreInnerHtml(inner)}</pre>`;
        });
        for (const id of touchedIds) stash.delete(id);
        return restored;
    }

    return {
        shieldBeforeRegex,
        restoreAfterRegex,
        clear() { stash.clear(); },
        size() { return stash.size; },
    };
}

function isCodePreElement(pre) {
    if (!pre) return true;
    const cls = String(pre.className || '');
    if (/\b(?:hljs|language-[\w-]+|code-block)\b/i.test(cls)) return true;
    const hasDirectProseOutsideCode = () => {
        if (!pre.childNodes || !pre.childNodes.length) return false;
        return Array.from(pre.childNodes).some(
            node => node?.nodeType === 3 && String(node.textContent || '').trim().length > 0,
        );
    };
    const children = Array.isArray(pre.children) ? pre.children : Array.from(pre.children || []);
    const directCode = children.find(child => String(child?.tagName || '').toUpperCase() === 'CODE');
    if (directCode) {
        if (pre.childNodes && pre.childNodes.length) {
            return !hasDirectProseOutsideCode();
        }
        return !String(pre.textContent || '').trim();
    }
    if (typeof pre.querySelector === 'function' && pre.querySelector('code')) {
        if (pre.childNodes && pre.childNodes.length) {
            return !hasDirectProseOutsideCode();
        }
        return true;
    }
    return false;
}

function isAlreadyWrapped(pre) {
    if (!pre) return true;
    if (pre.dataset?.cxhAnalysisWrapped === '1') return true;
    if (typeof pre.closest === 'function' && pre.closest('details, [data-arw-plan], .cxh-rewrite-analysis')) {
        return true;
    }
    return false;
}

/**
 * Wrap bare `<pre>` rewrite analysis blocks inside assistant `.mes_text` elements
 * into native closed `<details class="cxh-rewrite-analysis">` elements so users can
 * expand them on click without needing external SillyTavern regex scripts.
 *
 * Preserves user-opened `<details>` on subsequent refreshes, skips fenced code blocks
 * (`<pre><code>`), and skips `skipMesId` (e.g. a message currently streaming).
 */
export function collapsePreAnalysisInDom(container, { skipMesId = null, doc = globalThis.document } = {}) {
    if (!container || typeof container.querySelectorAll !== 'function' || !doc?.createElement) {
        return 0;
    }

    let wrapped = 0;
    const preNodes = [...container.querySelectorAll('.mes .mes_text pre')];
    for (const pre of preNodes) {
        if (isCodePreElement(pre) || isAlreadyWrapped(pre)) continue;
        const mes = typeof pre.closest === 'function' ? pre.closest('.mes') : null;
        if (mes?.getAttribute?.('is_user') === 'true') continue;
        if (skipMesId != null && mes?.getAttribute?.('mesid') === String(skipMesId)) continue;

        const text = String(pre.textContent || '');
        const charCount = text.replace(/\s+/g, '').length;
        if (!charCount) continue;

        const parent = pre.parentNode;
        if (!parent || typeof parent.insertBefore !== 'function') continue;

        const details = doc.createElement('details');
        details.className = 'cxh-rewrite-analysis';
        details.dataset.cxhRewriteAnalysis = '1';

        const summary = doc.createElement('summary');
        summary.className = 'cxh-rewrite-analysis-summary';

        const badge = doc.createElement('span');
        badge.className = 'cxh-rewrite-analysis-badge';
        badge.textContent = '重写剖析';

        const meta = doc.createElement('span');
        meta.className = 'cxh-rewrite-analysis-meta';
        meta.textContent = `约 ${charCount} 字`;

        const toggle = doc.createElement('span');
        toggle.className = 'cxh-rewrite-analysis-toggle';
        const openLabel = doc.createElement('span');
        openLabel.className = 'cxh-rewrite-analysis-open-label';
        openLabel.textContent = '展开 ▾';
        const closeLabel = doc.createElement('span');
        closeLabel.className = 'cxh-rewrite-analysis-close-label';
        closeLabel.textContent = '收起 ▴';
        toggle.append(openLabel, closeLabel);

        summary.append(badge, meta, toggle);

        const body = doc.createElement('div');
        body.className = 'cxh-rewrite-analysis-body';

        pre.dataset ??= {};
        pre.dataset.cxhAnalysisWrapped = '1';
        pre.classList?.add?.('cxh-rewrite-analysis-pre');

        parent.insertBefore(details, pre);
        body.append(pre);
        details.append(summary, body);
        wrapped++;
    }

    return wrapped;
}

/**
 * Unwrap any `<details class="cxh-rewrite-analysis">` created by this extension,
 * restoring the original `<pre>` nodes cleanly on disable / uninstall.
 */
export function restoreCollapsedPreAnalysis(container) {
    if (!container || typeof container.querySelectorAll !== 'function') return 0;
    let restored = 0;
    const wrappers = [...container.querySelectorAll('details.cxh-rewrite-analysis[data-cxh-rewrite-analysis="1"]')];
    for (const details of wrappers) {
        const pre = details.querySelector?.('pre[data-cxh-analysis-wrapped="1"]');
        const parent = details.parentNode;
        if (pre && parent && typeof parent.insertBefore === 'function') {
            if (pre.dataset) delete pre.dataset.cxhAnalysisWrapped;
            pre.classList?.remove?.('cxh-rewrite-analysis-pre');
            parent.insertBefore(pre, details);
            details.remove?.();
            restored++;
        } else {
            details.remove?.();
        }
    }
    return restored;
}
