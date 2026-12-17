import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { clonePlain, chatKey } from '../utils.js';
import { createRewriteRouter } from '../transport.js';
import { hasUsableProse, createPreRegexShield } from '../rewrite/analysis.js';
import { createStaleStreamGuard } from '../rewrite/stream-guard.js';

const controllerUrl = new URL('../rewrite/controller.js', import.meta.url).href;
const controllerSource = readFileSync(new URL('../rewrite/controller.js', import.meta.url), 'utf8');

function stripModuleSyntax(source) {
    const lines = source.split(/\r?\n/);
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
    return out.join('\n').replace(/\bimport\.meta\.url\b/g, JSON.stringify(controllerUrl));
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

const EVENT_TYPES = {
    APP_READY: 'app_ready',
    SETTINGS_LOADED: 'settings_loaded',
    CONNECTION_PROFILE_CREATED: 'connection_profile_created',
    CONNECTION_PROFILE_UPDATED: 'connection_profile_updated',
    CONNECTION_PROFILE_DELETED: 'connection_profile_deleted',
    CONNECTION_PROFILE_LOADED: 'connection_profile_loaded',
    CHATCOMPLETION_MODEL_CHANGED: 'chatcompletion_model_changed',
    SETTINGS_UPDATED: 'settings_updated',
    OAI_PRESET_CHANGED_AFTER: 'oai_preset_changed_after',
    OAI_PRESET_CHANGED_BEFORE: 'oai_preset_changed_before',
    PRESET_CHANGED: 'preset_changed',
    CHARACTER_DELETED: 'character_deleted',
    GENERATION_STARTED: 'generation_started',
    MESSAGE_RECEIVED: 'message_received',
    GENERATION_ENDED: 'generation_ended',
    MESSAGE_EDITED: 'message_edited',
    MESSAGE_UPDATED: 'message_updated',
    MESSAGE_SWIPED: 'message_swiped',
    MESSAGE_DELETED: 'message_deleted',
    CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
    MORE_MESSAGES_LOADED: 'more_messages_loaded',
    GENERATION_STOPPED: 'generation_stopped',
    MESSAGE_SENT: 'message_sent',
    USER_MESSAGE_RENDERED: 'user_message_rendered',
    CHAT_CHANGED: 'chat_changed',
    CHAT_LOADED: 'chat_loaded',
    MAIN_API_CHANGED: 'main_api_changed',
};

function createHarness({
    route,
    failWith,
    generateImpl,
    inplace = false,
    prepareInplaceImpl,
    generateInplaceImpl,
    commitInplaceImpl,
    backgroundDelayImpl,
    finishMvuImpl,
} = {}) {
    const source = message();
    const records = [];
    const handlers = new Map();
    const captureListeners = { click: [], keydown: [] };
    const toastrCalls = [];
    const headAppends = [];
    let clearPromptsCount = 0;
    let beginRouteCalls = 0;
    let releaseCalls = 0;
    let suspendCalls = 0;
    let resumeCalls = 0;
    let disposeDelaysCalls = 0;
    let chatId = 'chat';

    const makeDefaultRoute = () => ({
        id: 'r1',
        label: 'Main / m',
        release() { releaseCalls++; },
        suspend() { suspendCalls++; },
        resume() { resumeCalls++; },
    });

    const formatterHooks = { beforeRegex: [], afterRegex: [] };
    const messageFormatter = {
        stage: { BEFORE_REGEX: 'beforeRegex', AFTER_REGEX: 'afterRegex', AFTER_MARKDOWN: 'afterMarkdown' },
        order: { EARLIEST: 0, EARLY: 10, NORMAL: 50, LATE: 90, LATEST: 100 },
        addHook(fn, { stage = 'afterMarkdown', order = 50 } = {}) {
            if (!formatterHooks[stage]) formatterHooks[stage] = [];
            formatterHooks[stage].push({ fn, order });
        },
        runStage(stage, text, base = {}) {
            let cur = text;
            for (const { fn } of [...(formatterHooks[stage] || [])].sort((a, b) => a.order - b.order)) {
                cur = fn(cur, { ...base, stage });
            }
            return cur;
        },
    };

    const ctx = {
        chat: [source],
        characterId: '0',
        groupId: null,
        getCurrentChatId: () => chatId,
        extensionPrompts: {},
        chatMetadata: {},
        name1: 'User',
        mainApi: 'openai',
        powerUserSettings: {},
        messageFormatter,
        substituteParams: text => text,
        saveChat: async () => {},
        getThumbnailUrl: () => 'thumb',
        addOneMessage() {},
        stopGeneration() {},
        eventTypes: EVENT_TYPES,
        eventSource: {
            on: (type, handler) => {
                if (!handlers.has(type)) handlers.set(type, []);
                handlers.get(type).push(handler);
            },
            removeListener: (type, handler) => {
                const list = handlers.get(type);
                if (!list) return;
                const idx = list.indexOf(handler);
                if (idx >= 0) list.splice(idx, 1);
            },
            emit: async () => {},
        },
        generate: generateImpl || (async () => { throw failWith; }),
    };

    const emitEvent = async (type, ...args) => {
        for (const fn of [...(handlers.get(type) || [])]) {
            await fn(...args);
        }
    };

    const settings = { auto: false, connectionId: '', model: '', mvu: false, baseFeedback: '', feedback: '' };
    const deps = {
        getSettings: () => settings,
        getConnections: () => [{ id: 'main', name: '主连接', endpoint: 'http://x', model: 'm', format: 'openai' }],
        getMainConnectionId: () => 'main',
        getActiveConnection: () => ({ id: 'main', name: '主连接', endpoint: 'http://x', model: 'm', format: 'openai' }),
        beginRoute: input => {
            beginRouteCalls++;
            if (typeof route === 'function') return route(input);
            if (route) {
                const origRelease = route.release;
                return {
                    ...route,
                    release() { releaseCalls++; origRelease?.(); },
                    suspend() { suspendCalls++; route.suspend?.(); },
                    resume() { resumeCalls++; route.resume?.(); },
                };
            }
            return makeDefaultRoute();
        },
        recordDiagnostic: record => records.push(record),
        save() {},
    };

    const stopBtn = {
        id: 'mes_stop',
        offsetParent: null, // simulates position: fixed
        style: { display: 'flex' },
        getBoundingClientRect: () => ({ width: 32, height: 32, top: 10, left: 10, bottom: 42, right: 42 }),
        closest: sel => (sel === '#mes_stop' ? stopBtn : null),
    };

    const context = {
        URL,
        core: { isChatSaving: false, is_send_press: false, swipeState: 'idle', user_avatar: null },
        getContext: () => ctx,
        SWIPE_STATE: { SWIPING: 'swiping', EDITING: 'editing' },
        hasPendingFileAttachment: () => false,
        getRegexedString: text => text,
        regex_placement: { USER_INPUT: 1, AI_OUTPUT: 2 },
        clonePlain,
        chatKey,
        createRewriteUI: () => ({ install() {}, sync() {}, refresh() {}, dispose() {} }),
        resolveManualRewriteConnection: (connections, mainId, value) => {
            const id = value?.connectionId || mainId;
            const conn = connections.find(item => item.id === id);
            return { conn, model: String(value?.model || '').trim() || String(conn?.model || '').trim() };
        },
        backgroundDelay: backgroundDelayImpl || (async () => {}),
        createBackgroundScheduler: () => ({ request() {}, cancel() {}, retry() {}, dispose() {} }),
        disposeBackgroundDelays: () => { disposeDelaysCalls++; },
        mvuBusy: () => false,
        mvuFeedback: '',
        prepareMvu() {},
        resetMvuFeedback() {},
        finishMvu: finishMvuImpl || (async () => {}),
        syncMvuChat: () => {},
        waitMvuWindow: async () => {},
        canRewriteInplace: () => inplace,
        prepareInplace: prepareInplaceImpl || (async job => {
            job.inplace = true;
            job.injectionKeys = ['k_draft', 'k_fb'];
            ctx.extensionPrompts.k_draft = 'draft';
            ctx.extensionPrompts.k_fb = 'fb';
        }),
        generateInplace: generateInplaceImpl || (async () => { throw failWith; }),
        commitInplace: commitInplaceImpl || (async () => {}),
        restoreInplace: async () => true,
        recoverInplace: async () => {},
        ownsInplace: () => true,
        updateInplacePrompts() {},
        clearInplacePrompts: job => {
            clearPromptsCount++;
            for (const key of job?.injectionKeys ?? []) delete ctx.extensionPrompts[key];
        },
        getInplaceReply: () => null,
        rememberStoppedInplace() {},
        REVISION: 'auto_rewrite_revision',
        TEMP: 'auto_rewrite_temporary',
        remember() {},
        collapse: async () => {},
        restore: async () => true,
        recover: async () => {},
        markStaging() {},
        liveReply: () => null,
        showStaging() {},
        versionLink: () => null,
        jumpVersion: async () => {},
        ownsTail: () => true,
        feedbackIndexOf: (job, c = ctx) => c.chat.indexOf(job.feedback, job.index + 1),
        rememberStoppedFallback() {},
        hasUsableProse,
        createPreRegexShield,
        createStaleStreamGuard,
        structuredClone,
        console,
        getComputedStyle: el => ({ display: el?.style?.display || 'block', visibility: 'visible', opacity: '1' }),
        toastr: {
            warning: (...args) => toastrCalls.push(['warning', ...args]),
            info: (...args) => toastrCalls.push(['info', ...args]),
        },
        $: () => ({ on() {}, off() {} }),
        window: { addEventListener() {}, removeEventListener() {} },
        document: {
            querySelector: () => null,
            querySelectorAll: () => [],
            getElementById: id => (id === 'mes_stop' ? stopBtn : null),
            createElement: () => ({ dataset: {}, style: {}, append() {}, addEventListener() {}, remove() {} }),
            head: { append(el) { headAppends.push(el); } },
            addEventListener(type, fn, capture) {
                if (capture && captureListeners[type]) captureListeners[type].push(fn);
            },
            removeEventListener(type, fn, capture) {
                if (capture && captureListeners[type]) {
                    const idx = captureListeners[type].indexOf(fn);
                    if (idx >= 0) captureListeners[type].splice(idx, 1);
                }
            },
        },
    };
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(stripModuleSyntax(controllerSource), context);
    const controller = context.createRewriteController(deps);
    controller.enable();
    return {
        controller,
        context,
        ctx,
        source,
        records,
        settings,
        handlers,
        emitEvent,
        captureListeners,
        stopBtn,
        toastrCalls,
        headAppends,
        setChatId(id) { chatId = id; },
        get clearPromptsCount() { return clearPromptsCount; },
        formatterHooks,
        messageFormatter,
        get beginRouteCalls() { return beginRouteCalls; },
        get releaseCalls() { return releaseCalls; },
        get suspendCalls() { return suspendCalls; },
        get resumeCalls() { return resumeCalls; },
        get disposeDelaysCalls() { return disposeDelaysCalls; },
    };
}

function attemptFor(source) {
    return { key: '|0|chat', index: 0, message: source, text: source.mes, swipeId: 0 };
}

test('missing conn on the route object must not abort the rewrite before the request', async () => {
    const sentinel = new Error('SENTINEL_REQUEST_REACHED');
    const f = createHarness({ failWith: sentinel });

    await f.context.rewrite(attemptFor(f.source), false);

    const pending = f.records.find(record => record.outcome === 'pending');
    assert.ok(pending, 'the pending diagnostic must be recorded before the request');
    assert.equal(pending.connectionName, '(未命名)');
    assert.equal(pending.rewriteId, 'r1');

    const failed = f.records.at(-1);
    assert.equal(failed.outcome, 'failed');
    assert.match(failed.error.message, /SENTINEL_REQUEST_REACHED/);
    assert.doesNotMatch(failed.error.message, /Cannot read properties of undefined/);
    assert.equal(failed.automatic, false);
    // Toastr must always receive { escapeHtml: true }.
    assert.ok(f.toastrCalls.length >= 1);
    assert.equal(f.toastrCalls[0][3]?.escapeHtml, true);
});

test('a route that exposes conn/model records the real connection name', async () => {
    const sentinel = new Error('SENTINEL_REQUEST_REACHED');
    const f = createHarness({
        route: { id: 'r2', label: '第二连接 / m2', conn: { name: '第二连接' }, model: 'm2', release() {} },
        failWith: sentinel,
    });

    await f.context.rewrite(attemptFor(f.source), false);

    const pending = f.records.find(record => record.outcome === 'pending');
    assert.equal(pending.connectionName, '第二连接');
    assert.equal(pending.model, 'm2');
});

test('real createRewriteRouter exposes conn, model, release, suspend and resume', () => {
    const oaiSettings = { chat_completion_source: 'custom' };
    const router = createRewriteRouter({ oaiSettings, sources: { CUSTOM: 'custom', CLAUDE: 'claude' } });
    const conn = { id: 'c2', name: '第二连接', format: 'claude' };
    const handle = router.begin({ conn, model: 'claude-3-7', automatic: true });
    assert.equal(handle.conn, conn);
    assert.equal(handle.model, 'claude-3-7');
    assert.equal(typeof handle.release, 'function');
    assert.equal(typeof handle.suspend, 'function');
    assert.equal(typeof handle.resume, 'function');
    handle.release();
});

test('stylesheet href resolves relative to controller module via import.meta.url with cache-busting query', () => {
    const f = createHarness({ failWith: new Error('unused') });
    assert.equal(f.headAppends.length, 1);
    const actual = new URL(f.headAppends[0].href);
    const expected = new URL('../rewrite/ui.css', import.meta.url);
    assert.equal(actual.pathname, expected.pathname);
    assert.ok(actual.searchParams.get('v'), 'ui.css link must include a cache-busting ?v= query');
    assert.equal(f.headAppends[0].href.startsWith('/scripts/extensions/third-party/ST-ConnexHub/'), false);
});

test('P0-1: early exit during readyAt wait never calls beginRoute and arming lock blocks concurrent re-entry', async () => {
    let releaseDelay;
    const f = createHarness({
        failWith: new Error('SHOULD_NOT_RUN'),
        backgroundDelayImpl: () => new Promise(resolve => { releaseDelay = resolve; }),
    });
    // Force a settle wait via MESSAGE_UPDATED.
    await f.emitEvent(EVENT_TYPES.MESSAGE_UPDATED);

    const first = f.context.rewrite(attemptFor(f.source), false);
    // Re-entrant call while first is waiting in readyAt() must be blocked by arming lock.
    const second = f.context.rewrite(attemptFor(f.source), false);
    await second;
    assert.equal(f.beginRouteCalls, 0);

    // Mutate chat while waiting so readyAt() early-exits.
    f.ctx.chat.length = 0;
    releaseDelay();
    await first;

    assert.equal(f.beginRouteCalls, 0, 'beginRoute must not be called before readyAt() completes');
    assert.equal(f.records.length, 0);
});

test('P0-1/P0-2: route is armed only during generation and released before commit/finishMvu', async () => {
    const timeline = [];
    const f = createHarness({
        inplace: true,
        prepareInplaceImpl: async job => {
            timeline.push('prepare');
            assert.equal(f.beginRouteCalls, 0, 'route must not be armed during prepare');
            job.inplace = true;
            job.injectionKeys = ['draft', 'fb'];
        },
        generateInplaceImpl: async () => {
            timeline.push('generate');
            assert.equal(f.beginRouteCalls, 1, 'route must be armed during generate');
            assert.equal(f.releaseCalls, 0, 'route must remain armed while generating');
            return message('rewritten');
        },
        finishMvuImpl: async () => {
            timeline.push('finishMvu');
            assert.ok(f.releaseCalls >= 1, 'route must already be released before finishMvu/commit');
        },
        commitInplaceImpl: async () => {
            timeline.push('commit');
            assert.ok(f.releaseCalls >= 1, 'route must already be released before commit');
        },
    });

    await f.context.rewrite(attemptFor(f.source), false);
    assert.deepEqual(timeline, ['prepare', 'generate', 'finishMvu', 'commit']);
    assert.equal(f.records.at(-1).outcome, 'completed');
});

test('P0-2: CHAT_CHANGED immediately clears inplace prompts and releases active route', async () => {
    let finishGen;
    const f = createHarness({
        inplace: true,
        generateInplaceImpl: () => new Promise(resolve => { finishGen = resolve; }),
    });

    const runningPromise = f.context.rewrite(attemptFor(f.source), false);
    await new Promise(r => setTimeout(r, 0));
    assert.equal(f.ctx.extensionPrompts.k_draft, 'draft');
    assert.equal(f.beginRouteCalls, 1);
    assert.equal(f.releaseCalls, 0);

    // Switch to Chat B while rewrite is still in flight.
    f.setChatId('chat-B');
    await f.emitEvent(EVENT_TYPES.CHAT_CHANGED);

    // Prompts and route MUST be cleared synchronously upon CHAT_CHANGED, before generation resolves!
    assert.equal(f.ctx.extensionPrompts.k_draft, undefined);
    assert.equal(f.ctx.extensionPrompts.k_fb, undefined);
    assert.ok(f.releaseCalls >= 1, 'route must be released immediately on CHAT_CHANGED');

    finishGen(message('late reply'));
    await runningPromise;
});

test('P0-2: concurrent quiet generation suspends active rewrite route and resumes afterwards', async () => {
    let finishGen;
    const f = createHarness({
        inplace: true,
        generateInplaceImpl: () => new Promise(resolve => { finishGen = resolve; }),
    });

    const runningPromise = f.context.rewrite(attemptFor(f.source), false);
    await new Promise(r => setTimeout(r, 0));
    assert.equal(f.suspendCalls, 0);

    await f.emitEvent(EVENT_TYPES.GENERATION_STARTED, 'quiet', {}, false);
    assert.equal(f.suspendCalls, 1);
    assert.equal(f.ctx.extensionPrompts.k_draft, undefined);

    await f.emitEvent(EVENT_TYPES.GENERATION_ENDED);
    assert.equal(f.resumeCalls, 1);

    finishGen(message('rewritten'));
    await runningPromise;
});

test('P0-3: capture-phase #mes_stop click and fixed-position Esc arm userStopRequested and reset immediately after GENERATION_STOPPED', async () => {
    const f = createHarness({ failWith: new Error('unused') });
    f.settings.auto = true;

    // Start a real user turn cycle.
    await f.emitEvent(EVENT_TYPES.GENERATION_STARTED, 'normal', {}, false);
    assert.equal(f.captureListeners.click.length, 1);
    assert.equal(f.captureListeners.keydown.length, 1);

    const getPending = () => vm.runInContext('pending', f.context);

    // 1. Click #mes_stop in capture phase BEFORE ST emits GENERATION_STOPPED.
    f.captureListeners.click[0]({ target: f.stopBtn });
    await f.emitEvent(EVENT_TYPES.GENERATION_STOPPED);
    // Cycle must be dropped on genuine user stop.
    await f.emitEvent(EVENT_TYPES.MESSAGE_RECEIVED, 0, 'normal');
    assert.equal(getPending(), null);

    // 2. Next turn: an extension calls stopGeneration() WITHOUT user clicking #mes_stop.
    // Because userStopRequested was reset immediately after #1, this cycle MUST survive!
    await f.emitEvent(EVENT_TYPES.GENERATION_STARTED, 'normal', {}, false);
    await f.emitEvent(EVENT_TYPES.GENERATION_STOPPED);
    await f.emitEvent(EVENT_TYPES.MESSAGE_RECEIVED, 0, 'normal');
    assert.ok(getPending(), 'extension-driven stop must not be poisoned by an earlier user stop');

    // 3. Pressing Esc when #mes_stop has position:fixed (offsetParent === null) still triggers userStopRequested.
    f.captureListeners.keydown[0]({ key: 'Escape' });
    await f.emitEvent(EVENT_TYPES.GENERATION_STOPPED);
    assert.equal(getPending(), null);

    // Disabling controller removes capture listeners cleanly.
    f.controller.disable();
    assert.equal(f.captureListeners.click.length, 0);
    assert.equal(f.captureListeners.keydown.length, 0);
});

test('P1-5: rewrite refreshes attempt.message from ctx.chat after Sanitiser replaces the message object', async () => {
    let seenSource = null;
    const f = createHarness({
        inplace: true,
        prepareInplaceImpl: async job => {
            seenSource = job.source;
            job.inplace = true;
            job.injectionKeys = [];
        },
        generateInplaceImpl: async () => message('rewritten'),
    });
    const staleAttempt = attemptFor(f.source);
    // Simulate a Sanitiser extension replacing ctx.chat[0] with a brand-new object.
    const rebuilt = message('original');
    rebuilt.sanitised = true;
    f.ctx.chat[0] = rebuilt;

    await f.context.rewrite(staleAttempt, false);
    assert.equal(seenSource, rebuilt, 'job.source must reference the refreshed ctx.chat[index] object');
});

test('a leaked swipeState does not block rewriting when no swipe is visible', async () => {
    const sentinel = new Error('SENTINEL_REQUEST_REACHED');
    const f = createHarness({ failWith: sentinel });
    f.context.core.swipeState = 'swiping';

    await f.context.rewrite(attemptFor(f.source), false);

    const failed = f.records.at(-1);
    assert.equal(failed.outcome, 'failed');
    assert.match(failed.error.message, /SENTINEL_REQUEST_REACHED/);
});

test('manual rewrite results never enter the automatic rewrite queue', async () => {
    const f = createHarness({ failWith: new Error('SENTINEL_REQUEST_REACHED') });
    f.settings.auto = true;
    let scheduled = 0;
    f.context.createBackgroundScheduler = () => ({ request() { scheduled++; }, cancel() {}, retry() {}, dispose() {} });
    await f.context.rewrite(attemptFor(f.source), false);
    await f.emitEvent(EVENT_TYPES.MESSAGE_RECEIVED, 0, 'normal');
    assert.equal(scheduled, 0);
    assert.equal(vm.runInContext('pending', f.context), undefined);
});

test('an observable swipe still blocks rewriting', async () => {
    const f = createHarness({ failWith: new Error('SHOULD_NOT_RUN') });
    f.context.core.swipeState = 'swiping';
    f.context.document.getElementById = id => (id === 'send_but' ? { disabled: true, classList: { contains: () => false } } : null);

    await f.context.rewrite(attemptFor(f.source), false);

    assert.equal(f.records.length, 0);
});

test('rewrite reply containing only <pre> analysis without story prose rolls back instead of overwriting draft', async () => {
    let committed = 0;
    const f = createHarness({
        inplace: true,
        generateInplaceImpl: async () => message('<pre>仅输出剖析，忘记写正文</pre>'),
        commitInplaceImpl: async () => { committed++; },
    });

    await f.context.rewrite(attemptFor(f.source), false);

    assert.equal(committed, 0, 'must never commit a reply with no prose beyond <pre>');
    const failed = f.records.at(-1);
    assert.equal(failed.outcome, 'failed');
    assert.match(failed.error.message, /缺少正文/);
});

test('controller registers MessageFormatter pre-regex shield once and turns into no-op when disabled', () => {
    const f = createHarness({ failWith: new Error('unused') });
    assert.equal(f.formatterHooks.beforeRegex.length, 1);
    assert.equal(f.formatterHooks.afterRegex.length, 1);

    const sample = '<pre>剖析里提到了 <UpdateVariable></pre>\n\n正文保留。\n<UpdateVariable>删除我</UpdateVariable>';
    let cur = f.messageFormatter.runStage('beforeRegex', sample, { isUser: false, isSystem: false, isReasoning: false });
    cur = cur.replace(/<UpdateVariable>[\s\S]*?<\/UpdateVariable>/g, '');
    cur = f.messageFormatter.runStage('afterRegex', cur, { isUser: false, isSystem: false, isReasoning: false });
    assert.match(cur, /<pre>剖析里提到了 &lt;UpdateVariable&gt;<\/pre>/);
    assert.match(cur, /正文保留。/);
    assert.doesNotMatch(cur, /删除我/);

    // Disable -> hook becomes no-op; re-enable -> does NOT duplicate hooks.
    f.controller.disable();
    assert.equal(f.messageFormatter.runStage('beforeRegex', sample, { isUser: false }), sample);
    f.controller.enable();
    assert.equal(f.formatterHooks.beforeRegex.length, 1);
    assert.equal(f.formatterHooks.afterRegex.length, 1);
});
