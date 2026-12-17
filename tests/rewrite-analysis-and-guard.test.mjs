import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import {
    stripPreAnalysis,
    hasUsableProse,
    stripAnalysisFromMessages,
    applyRewritePromptOverride,
    collapsePreAnalysisInDom,
    restoreCollapsedPreAnalysis,
    createPreRegexShield,
} from '../rewrite/analysis.js';
import { createStaleStreamGuard } from '../rewrite/stream-guard.js';
import { createRewriteRouter, applyActiveConnection } from '../transport.js';
import { ensureRewriteSettings, DEFAULT_SETTINGS } from '../storage.js';
import { clonePlain, fingerprint, keyOf, messageInfo } from '../utils.js';

const SOURCES = { CUSTOM: 'custom', CLAUDE: 'claude' };

function makeStore(rewriteOverrides = {}) {
    return {
        enabled: true,
        viewMode: 'cxh',
        selectedConnectionId: 'main',
        connections: [
            {
                id: 'main',
                name: '主连接',
                format: 'openai',
                endpoint: 'https://main.invalid/v1',
                apiKey: 'sk-main',
                model: 'main-model',
                includeBody: '',
                excludeBody: '',
                includeHeaders: '',
                excludeChecks: [],
                promptPostProcessing: '',
            },
            {
                id: 'rewriter',
                name: '重写 Claude',
                format: 'claude',
                endpoint: 'https://claude.invalid',
                apiKey: 'sk-claude',
                model: 'claude-rewrite',
                includeBody: '',
                excludeBody: '',
                includeHeaders: '',
                excludeChecks: [],
                promptPostProcessing: '',
            },
        ],
        rewrite: {
            ...DEFAULT_SETTINGS.rewrite,
            ...rewriteOverrides,
        },
    };
}

test('DEFAULT_FEEDBACK uses unified second-person <pre> self-critique rewrite prompt', () => {
    const controllerSource = readFileSync(new URL('../rewrite/controller.js', import.meta.url), 'utf8');
    const match = controllerSource.match(/export const DEFAULT_FEEDBACK = `([\s\S]*?)`;/);
    assert.ok(match, 'DEFAULT_FEEDBACK template literal must exist');
    const prompt = match[1];
    assert.match(prompt, /第二人称/);
    assert.match(prompt, /<pre>\.\.\.<\/pre>/);
    assert.match(prompt, /忘掉旧稿的段落顺序和句式/);
});

test('ensureRewriteSettings defaults skipPresetCot to true while preserving explicit false', () => {
    const legacyStore = { rewrite: { auto: true } };
    const normalized = ensureRewriteSettings(legacyStore);
    assert.equal(normalized.skipPresetCot, true);

    const optOut = ensureRewriteSettings({ rewrite: { skipPresetCot: false } });
    assert.equal(optOut.skipPresetCot, false);
});

test('stripPreAnalysis and hasUsableProse strip <pre> critique while protecting code blocks', () => {
    const normal = '<pre>这里分析上一稿的问题：节奏拖沓、台词僵硬。</pre>\n\n你推开门，雨声瞬间涌了进来。';
    const res = stripPreAnalysis(normal);
    assert.equal(res.hadAnalysis, true);
    assert.equal(res.prose, '你推开门，雨声瞬间涌了进来。');
    assert.equal(hasUsableProse(normal), true);

    // Only <pre>, no story prose -> rejected so original draft is never overwritten with blank prose.
    const onlyPre = '<pre>只有剖析没有正文</pre>\n   ';
    assert.equal(hasUsableProse(onlyPre), false);

    // Malformed double-open <pre>...<pre> fallback.
    const doubleOpen = '<pre>忘记写斜杠的分析<pre>\n\n你低头看向掌心的钥匙。';
    assert.equal(stripPreAnalysis(doubleOpen).prose, '你低头看向掌心的钥匙。');
    assert.equal(hasUsableProse(doubleOpen), true);

    // Fenced Markdown code blocks and <pre><code> blocks MUST be preserved untouched.
    const withCode = '你看向屏幕：\n```html\n<pre>not analysis</pre>\n```\n<pre><code>const x = 1;</code></pre>';
    const codeRes = stripPreAnalysis(withCode);
    assert.equal(codeRes.hadAnalysis, false);
    assert.equal(codeRes.prose, withCode);
});

test('stripAnalysisFromMessages cleans assistant history without mutating user/system or creating empty turns', () => {
    const messages = [
        { role: 'system', content: '系统提示提到 <pre>标签示例</pre>' },
        { role: 'user', content: '我贴了一段 <pre>用户原文</pre>' },
        { role: 'assistant', content: '<pre>1500字剖析</pre>\n\n真正的第一轮正文。' },
        { role: 'assistant', content: '<pre>极端情况：整条只有剖析</pre>' },
        {
            role: 'assistant',
            content: [
                { type: 'text', text: '<pre>多模态剖析</pre>\n\n多模态正文。' },
                { type: 'image_url', image_url: { url: 'https://example.invalid/a.png' } },
            ],
        },
    ];

    const count = stripAnalysisFromMessages(messages);
    assert.equal(count, 2);
    assert.match(messages[0].content, /<pre>标签示例<\/pre>/);
    assert.match(messages[1].content, /<pre>用户原文<\/pre>/);
    assert.equal(messages[2].content, '真正的第一轮正文。');
    assert.equal(messages[3].content, '<pre>极端情况：整条只有剖析</pre>', 'must not blank out an assistant turn');
    assert.equal(messages[4].content[0].text, '多模态正文。');
});

test('applyActiveConnection strips history <pre> on all requests and applies CoT/prefill override ONLY on rewrite requests', () => {
    const store = makeStore({ skipPresetCot: true, mvu: false });
    const oaiSettings = { chat_completion_source: 'custom', custom_model: 'main-model' };
    const router = createRewriteRouter({ oaiSettings, sources: SOURCES });

    // 1. Ordinary initial request: strips historical <pre>, keeps preset prefill, adds NO rewrite override.
    const normalBody = {
        chat_completion_source: 'custom',
        model: 'main-model',
        messages: [
            { role: 'assistant', content: '<pre>旧轮剖析</pre>\n\n上一轮正文。' },
            { role: 'user', content: '你继续往前走。' },
            { role: 'assistant', content: '<thinking>\n' },
        ],
    };
    assert.equal(applyActiveConnection(normalBody, { store, router, sources: SOURCES }), true);
    assert.equal(normalBody.messages[0].content, '上一轮正文。');
    assert.equal(normalBody.messages.length, 3, 'ordinary request must keep trailing prefill untouched');
    assert.equal(normalBody.messages[2].content, '<thinking>\n');

    // 2. Active rewrite request with trailing prefill after user feedback:
    // strips prefill, protects draft, appends override into trailing user message (strict alternation safe).
    const route = router.begin({
        conn: store.connections[1],
        model: 'claude-rewrite',
        automatic: true,
        draftText: '上一轮待重写初稿。',
    });
    const rewriteBody = {
        chat_completion_source: 'claude',
        model: 'claude-rewrite',
        messages: [
            { role: 'assistant', content: '<pre>更早的剖析</pre>\n\n前情提要。' },
            { role: 'user', content: '你抬起手。' },
            { role: 'assistant', content: '上一轮待重写初稿。' },
            { role: 'user', content: '请重写上一轮正文。' },
            { role: 'assistant', content: '<thinking>\n原预设预填' },
        ],
    };
    assert.equal(applyActiveConnection(rewriteBody, { store, router, sources: SOURCES }), true);
    assert.equal(rewriteBody.messages[0].content, '前情提要。');
    assert.equal(rewriteBody.messages.length, 4, 'trailing preset assistant prefill must be stripped');
    assert.equal(rewriteBody.messages[2].content, '上一轮待重写初稿。', 'original draft must never be stripped');
    assert.equal(rewriteBody.messages[3].role, 'user');
    assert.match(rewriteBody.messages[3].content, /请重写上一轮正文。/);
    assert.match(rewriteBody.messages[3].content, /\[重写阶段覆盖指令\]/);
    assert.doesNotMatch(rewriteBody.messages[3].content, /MVU/);

    // 3. Rewrite request when Post-History system sits at tail & MVU is enabled:
    store.rewrite.mvu = true;
    const postHistoryBody = {
        chat_completion_source: 'claude',
        model: 'claude-rewrite',
        messages: [
            { role: 'assistant', content: '上一轮待重写初稿。' },
            { role: 'user', content: '请重写。' },
            { role: 'system', content: '原预设 Post-History 要求输出草稿本' },
            { role: 'assistant', content: '<draft>' },
        ],
    };
    applyActiveConnection(postHistoryBody, { store, router, sources: SOURCES });
    assert.equal(postHistoryBody.messages.length, 4);
    assert.equal(postHistoryBody.messages[3].role, 'user');
    assert.match(postHistoryBody.messages[3].content, /\[重写阶段覆盖指令\]/);
    assert.match(postHistoryBody.messages[3].content, /MVU/);

    // 4. When skipPresetCot is disabled, rewrite leaves prefill intact and adds no override.
    store.rewrite.skipPresetCot = false;
    const optOutBody = {
        chat_completion_source: 'claude',
        model: 'claude-rewrite',
        messages: [
            { role: 'user', content: '请重写。' },
            { role: 'assistant', content: '<thinking>' },
        ],
    };
    applyActiveConnection(optOutBody, { store, router, sources: SOURCES });
    assert.equal(optOutBody.messages.length, 2);
    assert.equal(optOutBody.messages[1].content, '<thinking>');

    route.release();
});

test('applyRewritePromptOverride never removes draft even if it is the trailing assistant message', () => {
    const messages = [
        { role: 'user', content: '前文' },
        { role: 'assistant', content: '这是原稿正文' },
    ];
    const result = applyRewritePromptOverride(messages, { draftText: '这是原稿正文' });
    assert.equal(result.strippedPrefills, 0);
    assert.equal(messages[1].content, '这是原稿正文');
    assert.equal(messages[2].role, 'user');
});

test('collapsePreAnalysisInDom wraps assistant <pre> closed by default, skips code/user/streaming, and restores cleanly', () => {
    function makeNode(tag, { attrs = {}, textContent = '', className = '' } = {}) {
        const node = {
            tagName: tag.toUpperCase(),
            attrs: { ...attrs },
            dataset: {},
            className,
            children: [],
            parentNode: null,
            textContent,
            classList: {
                add(c) { node.className = `${node.className} ${c}`.trim(); },
                remove(c) { node.className = node.className.split(/\s+/).filter(x => x && x !== c).join(' '); },
            },
            getAttribute(name) { return Object.hasOwn(node.attrs, name) ? node.attrs[name] : null; },
            append(...items) {
                for (const item of items) {
                    if (item.parentNode) {
                        const oldIdx = item.parentNode.children.indexOf(item);
                        if (oldIdx >= 0) item.parentNode.children.splice(oldIdx, 1);
                    }
                    item.parentNode = node;
                    node.children.push(item);
                }
            },
            insertBefore(newChild, refChild) {
                if (newChild.parentNode) {
                    const oldIdx = newChild.parentNode.children.indexOf(newChild);
                    if (oldIdx >= 0) newChild.parentNode.children.splice(oldIdx, 1);
                }
                const idx = node.children.indexOf(refChild);
                newChild.parentNode = node;
                if (idx >= 0) node.children.splice(idx, 0, newChild);
                else node.children.push(newChild);
            },
            remove() {
                if (!node.parentNode) return;
                const idx = node.parentNode.children.indexOf(node);
                if (idx >= 0) node.parentNode.children.splice(idx, 1);
                node.parentNode = null;
            },
            matchesSelector(sel) {
                if (sel === '.mes') return node.className.split(/\s+/).includes('mes');
                if (sel === 'code') return node.tagName === 'CODE';
                if (sel === 'pre') return node.tagName === 'PRE';
                if (sel === 'details') return node.tagName === 'DETAILS';
                if (sel === '.cxh-rewrite-analysis') return node.className.split(/\s+/).includes('cxh-rewrite-analysis');
                if (sel === '[data-arw-plan]') return node.attrs['data-arw-plan'] != null;
                if (sel === 'details.cxh-rewrite-analysis[data-cxh-rewrite-analysis="1"]') {
                    return node.tagName === 'DETAILS'
                        && node.className.split(/\s+/).includes('cxh-rewrite-analysis')
                        && node.dataset.cxhRewriteAnalysis === '1';
                }
                if (sel === 'pre[data-cxh-analysis-wrapped="1"]') {
                    return node.tagName === 'PRE' && node.dataset.cxhAnalysisWrapped === '1';
                }
                return false;
            },
            closest(selectorList) {
                const selectors = selectorList.split(',').map(s => s.trim());
                let cur = node;
                while (cur) {
                    if (selectors.some(s => cur.matchesSelector(s))) return cur;
                    cur = cur.parentNode;
                }
                return null;
            },
            querySelector(sel) {
                for (const child of node.children) {
                    if (child.matchesSelector(sel)) return child;
                    const found = child.querySelector(sel);
                    if (found) return found;
                }
                return null;
            },
            querySelectorAll(sel) {
                const out = [];
                const walk = current => {
                    for (const child of current.children) {
                        if (sel === '.mes .mes_text pre') {
                            if (child.tagName === 'PRE' && child.closest('.mes')) out.push(child);
                        } else if (child.matchesSelector(sel)) {
                            out.push(child);
                        }
                        walk(child);
                    }
                };
                walk(node);
                return out;
            },
        };
        return node;
    }

    const doc = { createElement: tag => makeNode(tag) };
    const chat = makeNode('div');

    // Mes 0: assistant with analysis <pre> + fenced code <pre><code>
    const mes0 = makeNode('div', { className: 'mes', attrs: { mesid: '0', is_user: 'false' } });
    const text0 = makeNode('div', { className: 'mes_text' });
    const analysisPre = makeNode('pre', { textContent: '这是第一段剖析，指出动作逻辑和视角问题。' });
    const codePre = makeNode('pre');
    codePre.append(makeNode('code', { textContent: 'console.log(1);' }));
    text0.append(analysisPre, codePre);
    mes0.append(text0);

    // Mes 1: user message with <pre> (must NEVER collapse)
    const mes1 = makeNode('div', { className: 'mes', attrs: { mesid: '1', is_user: 'true' } });
    const text1 = makeNode('div', { className: 'mes_text' });
    const userPre = makeNode('pre', { textContent: '用户自己发的代码块' });
    text1.append(userPre);
    mes1.append(text1);

    // Mes 2: currently streaming assistant message (skipped while streaming)
    const mes2 = makeNode('div', { className: 'mes', attrs: { mesid: '2', is_user: 'false' } });
    const text2 = makeNode('div', { className: 'mes_text' });
    const streamingPre = makeNode('pre', { textContent: '流式输出中的剖析...' });
    text2.append(streamingPre);
    mes2.append(text2);

    chat.append(mes0, mes1, mes2);

    // Pass 1: mes 2 is streaming -> only mes 0's analysisPre wraps.
    assert.equal(collapsePreAnalysisInDom(chat, { skipMesId: 2, doc }), 1);
    const details = text0.children[0];
    assert.equal(details.tagName, 'DETAILS');
    assert.equal(details.open, undefined, 'must default to closed');
    assert.equal(codePre.parentNode, text0, '<pre><code> must not be wrapped');
    assert.equal(userPre.parentNode, text1, 'user <pre> must not be wrapped');
    assert.equal(streamingPre.parentNode, text2, 'streaming message <pre> must wait until finish');

    // Pass 2: user opens details, and mes 2 finishes streaming -> mes 0 stays open, mes 2 wraps.
    details.open = true;
    assert.equal(collapsePreAnalysisInDom(chat, { skipMesId: null, doc }), 1);
    assert.equal(details.open, true, 'user-opened <details> must remain open across refreshes');
    assert.equal(text2.children[0].tagName, 'DETAILS');

    // Dispose restores both original <pre> elements cleanly.
    assert.equal(restoreCollapsedPreAnalysis(chat), 2);
    assert.equal(text0.children[0], analysisPre);
    assert.equal(text2.children[0], streamingPre);
    assert.equal(analysisPre.dataset.cxhAnalysisWrapped, undefined);

    // Analysis <pre> containing inline <code> alongside prose text must still collapse,
    // while fenced <pre><code>...</code></pre> stays untouched.
    const mixedPre = makeNode('pre', { textContent: '旧稿里 <content> 标签写法太生硬。' });
    const inlineCode = makeNode('code', { textContent: '<content>' });
    mixedPre.append(inlineCode);
    mixedPre.childNodes = [
        { nodeType: 3, textContent: '旧稿里 ' },
        inlineCode,
        { nodeType: 3, textContent: ' 标签写法太生硬。' },
    ];
    codePre.childNodes = [codePre.children[0]];
    const mes3 = makeNode('div', { className: 'mes', attrs: { mesid: '3', is_user: 'false' } });
    const text3 = makeNode('div', { className: 'mes_text' });
    text3.append(mixedPre);
    mes3.append(text3);
    chat.append(mes3);
    assert.equal(collapsePreAnalysisInDom(chat, { skipMesId: null, doc }), 3);
    assert.equal(text3.children[0].tagName, 'DETAILS');
    assert.equal(codePre.parentNode, text0);
});

test('createPreRegexShield isolates <pre> analysis from cross-boundary hide regexes and escapes inner tags safely', () => {
    const shield = createPreRegexShield();
    const raw = [
        '<pre>',
        '重写需要保留规范（`<status_bar>`、`<content>`、`<meow_FM>`、`<UpdateVariable>`），不可遗漏。',
        '</pre>',
        '',
        '<status_bar>[Info|正常状态栏]</status_bar>',
        '<content>这是完整的两千字新正文，绝不能被跨界正则误删。</content>',
        '<UpdateVariable><Analysis>内部变量</Analysis></UpdateVariable>',
        '<StatusPlaceHolderImpl/>',
    ].join('\n');

    // 1. BEFORE_REGEX shields <pre>, leaving real tags outside intact.
    const shielded = shield.shieldBeforeRegex(raw, { isUser: false, isSystem: false, isReasoning: false });
    assert.doesNotMatch(shielded, /<\/pre>/);
    assert.equal(shield.size(), 1);

    // 2. Simulate global/card regexes running on the shielded message.
    let afterRegex = shielded.replace(/<UpdateVariable>[\s\S]*?<\/UpdateVariable>/g, '');
    afterRegex = afterRegex.replace(/<StatusPlaceHolderImpl\/>/g, '<div class="status-card">147KB_STATUS_HTML</div>');

    // 3. AFTER_REGEX restores <pre> with inner `<...>` escaped, while prose + status bar survive intact!
    const restored = shield.restoreAfterRegex(afterRegex);
    assert.equal(shield.size(), 0, 'stash must be cleaned up immediately after restore');
    assert.match(restored, /^<pre>[\s\S]*?&lt;UpdateVariable&gt;[\s\S]*?<\/pre>/);
    assert.match(restored, /<content>这是完整的两千字新正文，绝不能被跨界正则误删。<\/content>/);
    assert.match(restored, /<div class="status-card">147KB_STATUS_HTML<\/div>/);
    assert.doesNotMatch(restored, /<Analysis>内部变量<\/Analysis>/);

    // 4. User messages, pure <pre><code> blocks, and Markdown fenced code blocks must NOT be touched.
    const userMsg = '<pre>用户发的 <UpdateVariable></pre>';
    assert.equal(shield.shieldBeforeRegex(userMsg, { isUser: true }), userMsg);
    const codeBlock = '<pre><code class="lang-html">&lt;div&gt;code&lt;/div&gt;</code></pre>';
    assert.equal(shield.shieldBeforeRegex(codeBlock, { isUser: false }), codeBlock);
    const fenced = '```html\n<pre>示例</pre>\n```';
    assert.equal(shield.shieldBeforeRegex(fenced, { isUser: false }), fenced);

    // 5. Malformed double-open `<pre>...<pre>` is also normalized to `<pre>...</pre>`.
    const malformed = '<pre>忘记斜杠提到 <UpdateVariable><pre>\n\n正文仍在。<UpdateVariable>x</UpdateVariable>';
    const mShield = shield.shieldBeforeRegex(malformed, { isUser: false });
    const mAfter = mShield.replace(/<UpdateVariable>[\s\S]*?<\/UpdateVariable>/g, '');
    const mRestored = shield.restoreAfterRegex(mAfter);
    assert.match(mRestored, /<pre>忘记斜杠提到 &lt;UpdateVariable&gt;<\/pre>/);
    assert.match(mRestored, /正文仍在。/);
});

test('createStaleStreamGuard preserves immediate cutoff pass-through and releases leaked finalizing/aborted streams', () => {
    const guard = createStaleStreamGuard({ finalizingGraceMs: 3000, abortedGraceMs: 600, unflaggedGraceMs: 10000 });

    // 1. Regex-cutoff stopped stream passes immediately so auto-rewrite is never delayed.
    const cutoffStream = { isStopped: true, isFinished: false, isFinalizing: false };
    assert.equal(guard.classify(cutoffStream, { isSendPress: false, now: 1000 }), '');

    // 2. Active isSendPress always blocks.
    assert.equal(guard.classify(cutoffStream, { isSendPress: true, now: 1000 }), '正在生成回复');

    // 3. Leaked isFinalizing blocks within grace window, then unblocks after 3000ms.
    const stuckFinalizing = { isFinalizing: true, isStopped: false, isFinished: false };
    assert.equal(guard.classify(stuckFinalizing, { isSendPress: false, now: 1000 }), '正在完成回复收尾');
    assert.equal(guard.classify(stuckFinalizing, { isSendPress: false, now: 3500 }), '正在完成回复收尾');
    assert.equal(guard.classify(stuckFinalizing, { isSendPress: false, now: 4000 }), '');

    // 4. Aborted leaked stream unblocks after abortedGraceMs.
    const stuckAborted = { isFinalizing: false, isStopped: false, isFinished: false, abortController: { signal: { aborted: true } } };
    assert.equal(guard.classify(stuckAborted, { isSendPress: false, now: 1000 }), '正在生成回复');
    assert.equal(guard.classify(stuckAborted, { isSendPress: false, now: 1600 }), '');
});

test('inplace-rewrite persists compact draft metadata instead of nesting full swipes[] and recovers cleanly', async () => {
    const inplaceSource = readFileSync(new URL('../rewrite/inplace-rewrite.js', import.meta.url), 'utf8');
    const stripModule = src => src
        .replace(/^import\s+[\s\S]*?;\r?\n/gm, '')
        .replace(/^export\s+\{[^}]*\};\r?\n/gm, '')
        .replace(/^export\s+/gm, '');

    const source = {
        name: 'Alice',
        mes: 'draft-v2',
        is_user: false,
        is_system: false,
        swipe_id: 1,
        swipes: ['huge-v1', 'draft-v2'],
        swipe_info: [{ send_date: 't1', extra: {} }, { send_date: 't2', extra: {} }],
        send_date: 't2',
        extra: {},
    };
    const ctx = {
        chat: [source],
        characterId: '0',
        groupId: null,
        getCurrentChatId: () => 'chat-1',
        extensionPrompts: {},
        mainApi: 'openai',
        setExtensionPrompt(k, v) { this.extensionPrompts[k] = v; },
        substituteParams: t => t,
        saveChat: async () => {},
        addOneMessage() {},
        eventSource: { emit: async () => {} },
        eventTypes: { MESSAGE_UPDATED: 'updated', MESSAGE_SWIPED: 'swiped' },
    };
    const env = {
        core: { extension_prompt_types: { IN_CHAT: 1 }, extension_prompt_roles: { ASSISTANT: 'assistant', USER: 'user' } },
        getContext: () => ctx,
        SWIPE_DIRECTION: { RIGHT: 1 },
        SWIPE_SOURCE: { SWIPE_PICKER: 'picker' },
        getRegexedString: t => t,
        regex_placement: { AI_OUTPUT: 1, USER_INPUT: 2 },
        clonePlain,
        fingerprint,
        messageInfo,
        REVISION: 'auto_rewrite_revision',
        TEMP: 'auto_rewrite_temporary',
        keyOf,
        restoreMvu() {},
        commitMvu() {},
        mergeSwipeVariables() {},
        finishMvu: async () => {},
        mvuTransaction() {},
        applyMvuBaseline() {},
        structuredClone,
        console,
    };
    vm.createContext(env);
    vm.runInContext(stripModule(inplaceSource), env);

    const job = {
        id: 'compact-job',
        key: '|0|chat-1',
        index: 0,
        source,
        original: clonePlain(source),
        prefix: [],
        tail: [],
        attempt: { swipeId: 1, text: 'draft-v2' },
        timing: {},
        injectionKeys: [],
    };
    await env.prepareInplace(job, 'rewrite prompt');

    const tx = source.extra.auto_rewrite_inplace;
    assert.equal(tx.original, undefined, 'transaction must NOT nest a full clone of original swipes[]');
    assert.equal(tx.draft.mes, 'draft-v2');
    assert.equal(tx.swipeId, 1);
    assert.equal(tx.swipeCount, 2);

    // Simulate interrupted mid-generation swipe corruption, then recover via compact draft record.
    source.mes = 'corrupted-partial';
    source.swipes.push('corrupted-partial');
    source.swipe_id = 2;
    assert.equal(await env.recoverInplace(), true);
    assert.equal(source.mes, 'draft-v2');
    assert.equal(source.swipe_id, 1);
    assert.deepEqual(source.swipes, ['huge-v1', 'draft-v2']);
    assert.equal(source.extra.auto_rewrite_inplace, undefined);
});
