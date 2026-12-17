import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { clonePlain, fingerprint, keyOf, messageInfo } from '../utils.js';

const inplaceSource = readFileSync(new URL('../rewrite/inplace-rewrite.js', import.meta.url), 'utf8');
const revisionsSource = readFileSync(new URL('../rewrite/revisions.js', import.meta.url), 'utf8');
const uiSource = readFileSync(new URL('../rewrite/ui.js', import.meta.url), 'utf8');
const controllerSource = readFileSync(new URL('../rewrite/controller.js', import.meta.url), 'utf8');

function load(source, context) {
    const executable = source
        .replace(/^import\s+[\s\S]*?;\r?\n/gm, '')
        .replace(/^export\s+\{[^}]*\};\r?\n/gm, '')
        .replace(/^export\s+/gm, '');
    vm.createContext(context);
    vm.runInContext(executable, context);
    return context;
}

function message(text = 'original') {
    return {
        name: 'Alice',
        mes: text,
        is_user: false,
        is_system: false,
        swipe_id: 0,
        swipes: [text],
        swipe_info: [{}],
        extra: {},
    };
}

function setupInplace() {
    const source = message();
    const events = [];
    const rendered = [];
    const ctx = {
        chat: [source],
        characterId: '0',
        groupId: null,
        getCurrentChatId: () => 'chat',
        extensionPrompts: {},
        mainApi: 'openai',
        setExtensionPrompt() {},
        substituteParams: text => text,
        saveChat: async () => {},
        addOneMessage: (mes, options) => {
            assert.equal(mes, ctx.chat[options.forceId]);
            assert.equal(typeof mes.name, 'string');
            rendered.push({ mes: structuredClone(mes), options });
        },
        eventSource: { emit: async (type, id) => events.push({ type, id }) },
        eventTypes: { MESSAGE_UPDATED: 'updated', MESSAGE_SWIPED: 'swiped' },
    };
    const context = load(inplaceSource, {
        core: { extension_prompt_types: { IN_CHAT: 1 }, extension_prompt_roles: { ASSISTANT: 'assistant', USER: 'user' } },
        getContext: () => ctx,
        SWIPE_DIRECTION: { RIGHT: 1 },
        SWIPE_SOURCE: { SWIPE_PICKER: 'picker' },
        getRegexedString: text => text,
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
    });
    return { context, ctx, source, events, rendered };
}

function jobFor(f) {
    return {
        id: 'job',
        key: '|0|chat',
        index: 0,
        source: f.source,
        original: structuredClone(f.source),
        prefix: [],
        automatic: false,
        attempt: { swipeId: 0, text: 'original' },
        timing: {},
        injectionKeys: [],
    };
}

test('in-place commit preserves the original message identity and emits one final swipe', async () => {
    const f = setupInplace();
    const job = jobFor(f);
    f.source.extra.auto_rewrite_inplace = { id: job.id };
    const result = { ...message('rewritten'), swipe_id: 1, swipes: ['original', 'rewritten'] };
    await f.context.commitInplace(job, result);
    assert.equal(f.ctx.chat.length, 1);
    assert.equal(f.ctx.chat[0], f.source);
    assert.equal(f.source.mes, 'rewritten');
    assert.equal(f.source.name, 'Alice');
    assert.equal(f.source.extra.auto_rewrite_inplace, undefined);
    assert.deepEqual(f.events.map(e => e.type), ['updated', 'swiped']);
    assert.ok(f.events.every(e => e.id === 0));
    assert.equal(f.rendered.length, 1);
    assert.equal(f.rendered[0].options.type, 'swipe');
});

test('in-place failure restores the original object and removes transaction state', async () => {
    const f = setupInplace();
    const job = jobFor(f);
    f.source.extra.auto_rewrite_inplace = { id: job.id };
    f.source.mes = 'temporary';
    f.source.swipes.push('temporary');
    f.source.swipe_id = 1;
    assert.equal(await f.context.restoreInplace(job), true);
    assert.equal(f.ctx.chat.length, 1);
    assert.equal(f.ctx.chat[0], f.source);
    assert.equal(f.source.mes, 'original');
    assert.equal(f.source.swipe_id, 0);
    assert.equal(f.source.extra.auto_rewrite_inplace, undefined);
    assert.equal(f.rendered.length, 1);
    assert.deepEqual(f.events, [{ type: 'updated', id: 0 }]);
});

test('in-place preparation leaves native swipe creation to the native generator', async () => {
    const f = setupInplace();
    const job = jobFor(f);
    await f.context.prepareInplace(job, 'rewrite it');
    assert.equal(job.targetSwipe, 1);
    assert.equal(f.source.swipes.length, 1);
    assert.equal(f.source.swipe_id, 0);
    assert.equal(f.source.extra.auto_rewrite_inplace.id, job.id);

    let swipeOptions;
    f.ctx.swipe = {
        to: async (_event, _direction, options) => {
            swipeOptions = options;
            f.source.swipe_id++;
            f.source.swipes.length++;
            f.source.mes = 'rewritten';
            f.source.swipes[f.source.swipe_id] = f.source.mes;
            job.nativeStarted = true;
        },
    };
    await f.context.generateInplace(job);
    assert.equal(swipeOptions.forceSwipeId, undefined);
    assert.equal(swipeOptions.forceMesId, 0);
    assert.equal(f.source.swipe_id, 1);
    assert.equal(f.source.mes, 'rewritten');
    assert.equal(f.source.swipes.length, 2);

    f.source.swipes.length++;
    assert.equal(f.source.swipe_id, f.source.swipes.length - 2);
});

test('in-place no-op swipe restores the original DOM after native editing closes', async () => {
    const f = setupInplace();
    const job = jobFor(f);
    await f.context.prepareInplace(job, 'rewrite it');
    f.ctx.swipe = {
        to: async () => {
            delete f.source.extra.auto_rewrite_inplace;
        },
    };
    await assert.rejects(f.context.generateInplace(job), /原楼重写未开始/);
    assert.equal(await f.context.restoreInplace(job), true);
    assert.equal(f.source.mes, 'original');
    assert.equal(f.rendered.length, 1);
    assert.deepEqual(f.events, [{ type: 'updated', id: 0 }]);
});

test('in-place preserves the stringified native error swallowed by the actual core warning', async () => {
    const f = setupInplace();
    const job = jobFor(f);
    await f.context.prepareInplace(job, 'rewrite it');
    f.ctx.swipe = {
        to: async () => {
            job.nativeStarted = true;
            console.warn("Swipe failed, Swiping back. TypeError: Cannot read properties of undefined (reading 'name')");
        },
    };
    await assert.rejects(f.context.generateInplace(job),
        /TypeError: Cannot read properties of undefined \(reading 'name'\)/);
});

test('in-place missing transaction after generation does not overwrite newer edits', async () => {
    const f = setupInplace();
    const job = jobFor(f);
    job.nativeStarted = true;
    f.source.mes = 'edited by another listener';
    assert.equal(await f.context.restoreInplace(job), false);
    assert.equal(f.source.mes, 'edited by another listener');
    assert.equal(f.rendered.length, 1);
    assert.deepEqual(f.events, [{ type: 'updated', id: 0 }]);
});

test('an aborted swipe that already delivered text is kept instead of failing', async () => {
    const f = setupInplace();
    const job = jobFor(f);
    await f.context.prepareInplace(job, 'rewrite it');
    f.ctx.swipe = {
        to: async () => {
            f.source.swipe_id++;
            f.source.swipes.push('rewritten, cut');
            f.source.mes = 'rewritten, cut';
            job.nativeStarted = true;
            job.stopRequested = true;
            job.stoppedDraft = structuredClone(f.source);
            console.warn('Swipe failed, Swiping back. Error: aborted');
        },
    };
    const result = await f.context.generateInplace(job);
    assert.equal(result.mes, 'rewritten, cut');
    await f.context.commitInplace(job, result);
    assert.equal(f.source.mes, 'rewritten, cut');
    assert.equal(f.source.swipes.length, 2);
});

function setupRevisions() {
    const source = message();
    const feedback = {
        name: 'User',
        mes: 'rewrite it',
        is_user: true,
        is_system: false,
        extra: { auto_rewrite_temporary: { id: 'job' } },
    };
    const ctx = { chat: [source, feedback], characterId: '0', groupId: null, getCurrentChatId: () => 'chat' };
    const nodes = new Map();
    for (const [index, className] of [[0, 'mes'], [1, 'mes auto-rewrite-staging']]) {
        const classes = new Set(className.split(' '));
        nodes.set(index, {
            getAttribute: name => name === 'mesid' ? String(index) : null,
            classList: {
                contains: name => classes.has(name),
                toggle(name, on) { on ? classes.add(name) : classes.delete(name); },
                add(name) { classes.add(name); },
                remove(name) { classes.delete(name); },
            },
        });
    }
    const context = load(revisionsSource, {
        core: { redisplayChat: async () => {} },
        getContext: () => ctx,
        SWIPE_DIRECTION: {},
        SWIPE_SOURCE: {},
        clonePlain,
        fingerprint,
        keyOf,
        messageInfo,
        restoreMvu() {},
        commitMvu() {},
        mergeSwipeVariables() {},
        syncMvuChat() {},
        mvuTransaction() {},
        finishMvu: async () => {},
        structuredClone,
        console,
        document: {
            querySelector: () => null,
            querySelectorAll: selector => selector === '#chat > .mes'
                ? [...nodes.values()]
                : [...nodes.values()].filter(node => node.classList.contains(selector.slice(1))),
        },
        sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    });
    return { context, ctx, source, feedback, nodes };
}

test('fallback staging hides the temporary feedback and never copies it into the source text', () => {
    const f = setupRevisions();
    const job = {
        id: 'job',
        key: '|0|chat',
        index: 0,
        source: f.source,
        feedback: f.feedback,
        original: structuredClone(f.source),
        prefix: [],
        attempt: { swipeId: 0, text: 'original' },
    };
    assert.equal(f.context.ownsTail(job), true);
    f.context.markStaging(job);
    assert.equal(f.nodes.get(1).classList.contains('auto-rewrite-staging'), true);
    assert.equal(f.source.mes, 'original');
    assert.equal(f.source.extra.auto_rewrite_temporary, undefined);
    f.context.showStaging();
    assert.equal(f.nodes.get(1).classList.contains('auto-rewrite-staging'), false);
});

test('rewrite controls mount at the bottom of the message block, never in message text or native buttons', () => {
    let appendedTo = null;
    const block = { append: node => { appendedTo = node; node.parentElement = block; } };
    const host = { querySelector: selector => selector === ':scope > .mes_block' ? block : null };
    const control = () => ({ addEventListener() {}, setAttribute() {}, querySelector: () => ({}) });
    const bar = { parentElement: null, querySelector: () => control() };
    const context = load(uiSource, {
        document: {
            getElementById: () => null,
            querySelector: selector => selector === '#chat > .mes[mesid="0"]' ? host : null,
            createElement: () => bar,
        },
        MutationObserver: class { observe() {} disconnect() {} },
        requestAnimationFrame: callback => callback(),
        setInterval,
        clearInterval,
    });
    const ui = context.createRewriteUI({
        getSettings: () => ({ connectionId: '', model: '', auto: false }),
        getView: () => ({ reply: { index: 0 }, idle: true, busy: false, composerBusy: false }),
        getConnections: () => [],
        getActiveConnection: () => null,
        defaultFeedback: '',
        onSettings() {},
        onRewrite() {},
        onJump() {},
        onVersions() {},
        onMutation() {},
    });
    ui.refresh();
    assert.equal(appendedTo, bar);
    assert.equal(bar.parentElement, block);
});

test('rewrite UI consolidates bindings, avoids rebuilding unchanged options, preserves empty selection, shows true main connection, and disposes cleanly', () => {
    let enabled = false;
    let replaceCount = 0;
    const removedEvents = [];
    const settings = { connectionId: 'c2', model: '', auto: false, mvu: false, baseFeedback: '', feedback: '' };
    const conns = [{ id: 'c1', name: '主力 OpenAI' }, { id: 'c2', name: '重写 Claude' }];

    const makeEl = extra => {
        const listeners = new Map();
        return {
            dataset: {},
            value: '',
            checked: false,
            textContent: '',
            addEventListener(type, fn) { listeners.set(type, fn); },
            removeEventListener(type, fn) { removedEvents.push([type, fn]); listeners.delete(type); },
            trigger(type, targetOverride) { listeners.get(type)?.({ target: targetOverride || this }); },
            ...extra,
        };
    };

    const auto = makeEl({ checked: false });
    const select = makeEl({
        options: [],
        replaceChildren(...opts) { replaceCount++; this.options = opts; },
    });
    const hint = makeEl({});
    const elements = {
        cxh_rewrite_auto: auto,
        cxh_rewrite_connection: select,
        cxh_rewrite_route_hint: hint,
    };

    const context = load(uiSource, {
        Option: class { constructor(text, value) { this.text = text; this.value = value; } },
        document: {
            activeElement: null,
            getElementById: id => elements[id] || null,
            querySelector: () => null,
            createElement: () => ({}),
        },
        MutationObserver: class { observe() {} disconnect() {} },
        requestAnimationFrame: callback => callback(),
        setInterval,
        clearInterval,
    });

    const ui = context.createRewriteUI({
        getSettings: () => settings,
        getView: () => ({ reply: null, idle: true, busy: false, composerBusy: false, status: '就绪' }),
        getConnections: () => conns,
        getActiveConnection: () => conns[0],
        defaultFeedback: '',
        onAuto: value => { enabled = value; settings.auto = value; },
        onSettings: patch => Object.assign(settings, patch),
        onRewrite() {},
        onJump() {},
        onVersions() {},
        onMutation() {},
    });

    ui.install();
    assert.equal(replaceCount, 1);
    assert.equal(select.value, 'c2');
    // Hint shows true main connection ("主力 OpenAI") AND rewrite connection ("重写 Claude").
    assert.match(hint.textContent, /首轮当前连接：主力 OpenAI/);
    assert.match(hint.textContent, /重写 Claude/);

    // Repeated sync with unchanged connections must NOT rebuild <option> elements.
    ui.sync();
    ui.sync();
    assert.equal(replaceCount, 1);

    // Switching back to "与首轮相同" ('') must NOT be reverted to 'c2'.
    select.value = '';
    select.trigger('change');
    assert.equal(settings.connectionId, '');
    ui.sync();
    assert.equal(select.value, '');
    assert.match(hint.textContent, /重写沿用首轮/);

    // Auto checkbox persists through onAuto.
    auto.checked = true;
    auto.trigger('change');
    assert.equal(enabled, true);

    // dispose() removes all listeners and clears dataset.cxhBound flags.
    ui.dispose();
    assert.ok(removedEvents.length >= 2);
    assert.equal(auto.dataset.cxhBound_change, undefined);
});

test('rewrite UI MutationObserver watches subtree .mes_text for unwrapped <pre> without looping on own details wrapper', () => {
    let observedTarget = null;
    let observedOpts = null;
    let observerCallback = null;
    let mutationCalls = 0;
    let collapseCalls = 0;

    const chat = { id: 'chat' };
    const mesText = {
        closest(sel) { return sel === '.mes_text' ? mesText : null; },
    };

    const context = load(uiSource, {
        collapsePreAnalysisInDom() { collapseCalls++; return 0; },
        restoreCollapsedPreAnalysis() { return 0; },
        Option: class { constructor(text, value) { this.text = text; this.value = value; } },
        document: {
            activeElement: null,
            hidden: false,
            getElementById: id => (id === 'chat' ? chat : null),
            querySelector: () => null,
            createElement: () => ({}),
        },
        MutationObserver: class {
            constructor(cb) { observerCallback = cb; }
            observe(target, opts) { observedTarget = target; observedOpts = opts; }
            disconnect() {}
        },
        requestAnimationFrame: callback => { callback(); },
        cancelAnimationFrame() {},
    });

    const ui = context.createRewriteUI({
        getSettings: () => ({ auto: false, mvu: false, skipPresetCot: true, connectionId: '', model: '', baseFeedback: '', feedback: '' }),
        getView: () => ({ reply: null, idle: true, busy: false, composerBusy: false, status: '就绪', streamingMesId: null }),
        getConnections: () => [],
        getActiveConnection: () => null,
        defaultFeedback: '',
        onAuto() {},
        onSettings() {},
        onRewrite() {},
        onJump() {},
        onVersions() {},
        onMutation() { mutationCalls++; },
    });

    ui.install();
    assert.equal(observedTarget, chat);
    assert.equal(observedOpts?.childList, true);
    assert.equal(observedOpts?.subtree, true);
    assert.equal(collapseCalls, 1);

    // 1. Our own <details data-cxh-rewrite-analysis="1"> insertion must NOT trigger another refresh loop.
    observerCallback([{
        type: 'childList',
        target: mesText,
        addedNodes: [{ tagName: 'DETAILS', dataset: { cxhRewriteAnalysis: '1' } }],
    }]);
    assert.equal(collapseCalls, 1);
    assert.equal(mutationCalls, 0);

    // 2. Plain text/span update inside .mes_text without <pre> must NOT trigger extra refresh.
    observerCallback([{
        type: 'childList',
        target: mesText,
        addedNodes: [{ tagName: 'P', dataset: {}, querySelector: () => null }],
    }]);
    assert.equal(collapseCalls, 1);

    // 3. Async regex/extension re-render injecting an unwrapped <pre> into .mes_text MUST trigger re-collapse!
    observerCallback([{
        type: 'childList',
        target: mesText,
        addedNodes: [{ tagName: 'PRE', dataset: {} }],
    }]);
    assert.equal(collapseCalls, 2);
    assert.equal(mutationCalls, 0);

    // 4. Direct #chat childList mutation still calls onMutation + refresh.
    observerCallback([{ type: 'childList', target: chat, addedNodes: [{ tagName: 'DIV' }] }]);
    assert.equal(mutationCalls, 1);
    assert.equal(collapseCalls, 3);

    ui.dispose();
});

test('rewrite blocker uses the native edit controls, not an unused swipe enum', () => {
    const start = controllerSource.indexOf('function rewriteBlocker(');
    const end = controllerSource.indexOf('\nfunction isIdle(', start);
    const fragment = start >= 0 && end > start ? controllerSource.slice(start, end) : '';
    const ctx = { streamingProcessor: null };
    let editButtons = [{ style: { display: 'inline-flex' } }];
    let editTextarea = false;
    const context = load(fragment, {
        core: { isChatSaving: false, is_send_press: false, swipeState: 'none' },
        SWIPE_STATE: { SWIPING: 'swiping', EDITING: 'editing' },
        getContext: () => ctx,
        document: {
            querySelector: selector => selector.includes(':is(') && editTextarea ? {} : null,
            querySelectorAll: () => editButtons,
        },
        settings: () => ({ mvu: false }),
        mvuBusy: () => false,
    });
    assert.equal(context.rewriteBlocker(), '正在编辑消息');
    editButtons = [{ style: { display: 'none' } }, { style: {} }];
    assert.equal(context.rewriteBlocker(), '');
    editButtons = [{ style: {} }, { style: { display: '' } }];
    assert.equal(context.rewriteBlocker(), '');
    editButtons = [{ style: { display: 'none' } }];
    editTextarea = true;
    assert.equal(context.rewriteBlocker(), '正在编辑消息');
});
