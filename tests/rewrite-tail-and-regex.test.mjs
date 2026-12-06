import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { clonePlain, fingerprint, keyOf, messageInfo } from '../utils.js';

const inplaceSource = readFileSync(new URL('../rewrite/inplace-rewrite.js', import.meta.url), 'utf8');
const revisionsSource = readFileSync(new URL('../rewrite/revisions.js', import.meta.url), 'utf8');

function stripModule(source) {
    return source
        .replace(/^import\s+[\s\S]*?;\r?\n/gm, '')
        .replace(/^export\s+\{[^}]*\};\r?\n/gm, '')
        .replace(/^export\s+/gm, '');
}

function assistantMsg(text = 'original') {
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

function cardPanelMsg(label = 'STATUS_PANEL') {
    return {
        name: 'SystemPanel',
        mes: `[panel:${label}]`,
        is_user: false,
        is_system: true,
        extra: { card_panel: true },
    };
}

function setupInplaceEnv({ chat, onEmit, regexTransform } = {}) {
    let chatId = 'chat-A';
    let saveCalls = 0;
    const regexCalls = [];
    const promptInjections = {};
    const ctx = {
        chat,
        characterId: '0',
        groupId: null,
        getCurrentChatId: () => chatId,
        extensionPrompts: promptInjections,
        mainApi: 'openai',
        setExtensionPrompt(key, value) { promptInjections[key] = value; },
        substituteParams: text => text,
        saveChat: async () => { saveCalls++; },
        addOneMessage() {},
        eventSource: {
            emit: async (type, id) => {
                if (onEmit) await onEmit(type, id);
            },
        },
        eventTypes: { MESSAGE_UPDATED: 'updated', MESSAGE_SWIPED: 'swiped' },
    };
    const context = {
        core: { extension_prompt_types: { IN_CHAT: 1 }, extension_prompt_roles: { ASSISTANT: 'assistant', USER: 'user' } },
        getContext: () => ctx,
        SWIPE_DIRECTION: { RIGHT: 1 },
        SWIPE_SOURCE: { SWIPE_PICKER: 'picker' },
        getRegexedString: (text, placement, opts) => {
            regexCalls.push({ text, placement, opts });
            return regexTransform ? regexTransform(text, placement, opts) : text;
        },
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
    vm.createContext(context);
    vm.runInContext(stripModule(inplaceSource), context);
    return {
        context,
        ctx,
        regexCalls,
        promptInjections,
        setChatId(id) { chatId = id; },
        get saveCalls() { return saveCalls; },
    };
}

function setupRevisionsEnv({ chat, sessionData = {} } = {}) {
    const store = new Map(Object.entries(sessionData));
    let saveCalls = 0;
    const ctx = {
        chat,
        characterId: '0',
        groupId: null,
        getCurrentChatId: () => 'chat-A',
        saveChat: async () => { saveCalls++; },
        addOneMessage() {},
        eventSource: { emit: async () => {} },
        eventTypes: {
            MESSAGE_DELETED: 'deleted',
            MESSAGE_UPDATED: 'updated',
            CHARACTER_MESSAGE_RENDERED: 'rendered',
            MORE_MESSAGES_LOADED: 'more',
        },
    };
    const context = {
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
            getElementById: () => null,
            querySelector: selector => (/mesid="(\d+)"/.test(selector) ? {} : null),
            querySelectorAll: () => [],
        },
        sessionStorage: {
            getItem: k => store.get(k) ?? null,
            setItem: (k, v) => store.set(k, v),
            removeItem: k => store.delete(k),
        },
    };
    vm.createContext(context);
    vm.runInContext(stripModule(revisionsSource), context);
    return { context, ctx, get saveCalls() { return saveCalls; } };
}

test('P1-5: restoreInplace preserves character card tail and guards saveChat with keyOf after emit', async () => {
    const source = assistantMsg('original');
    const panel = cardPanelMsg('HP_BAR');
    const toolTemp = { name: 'Tool', mes: 'temp tool', is_user: false, is_system: false, extra: { tool_invocations: [{}] } };
    const env = setupInplaceEnv({ chat: [source, panel, toolTemp] });

    const job = {
        id: 'j1',
        key: '|0|chat-A',
        index: 0,
        source,
        original: clonePlain(source),
        prefix: [],
        tail: [panel],
        attempt: { swipeId: 0, text: 'original' },
        timing: {},
        injectionKeys: [],
    };
    source.extra.auto_rewrite_inplace = { id: 'j1' };

    assert.equal(await env.context.restoreInplace(job), true);
    assert.deepEqual(env.ctx.chat, [source, panel], 'tail panel must survive rollback while temp tool msg is removed');
    assert.equal(env.saveCalls, 1);

    // If chat switches during MESSAGE_UPDATED emit, saveChat MUST NOT be called on the new chat!
    const source2 = assistantMsg('original2');
    const panel2 = cardPanelMsg('PANEL2');
    const env2 = setupInplaceEnv({
        chat: [source2, panel2],
        onEmit: async type => {
            if (type === 'updated') env2.setChatId('chat-B');
        },
    });
    const job2 = {
        id: 'j2',
        key: '|0|chat-A',
        index: 0,
        source: source2,
        original: clonePlain(source2),
        prefix: [],
        tail: [panel2],
        attempt: { swipeId: 0, text: 'original2' },
        timing: {},
        injectionKeys: [],
    };
    source2.extra.auto_rewrite_inplace = { id: 'j2' };
    assert.equal(await env2.context.restoreInplace(job2), true);
    assert.equal(env2.saveCalls, 0, 'saveChat must be skipped if chat switched during emit(MESSAGE_UPDATED)');
});

test('P1-5: commitInplace excludes original job.tail from intermediates to prevent snowball bloat', async () => {
    const source = assistantMsg('v1');
    const panel = cardPanelMsg('HUGE_PANEL');
    const toolMsg = { name: 'Tool', mes: 'tool result', is_user: false, is_system: true, extra: { tool_invocations: [{ id: 1 }] } };
    const env = setupInplaceEnv({ chat: [source, panel, toolMsg] });
    const job = {
        id: 'j-commit',
        key: '|0|chat-A',
        index: 0,
        source,
        original: clonePlain(source),
        prefix: [],
        tail: [panel],
        automatic: false,
        attempt: { swipeId: 0, text: 'v1' },
        timing: {},
        injectionKeys: [],
    };
    source.extra.auto_rewrite_inplace = { id: 'j-commit' };

    await env.context.commitInplace(job, assistantMsg('v2'));
    assert.deepEqual(env.ctx.chat, [source, panel]);
    // Only the genuine tool intermediate is archived, NOT `panel` from job.tail!
    assert.equal(source.extra.auto_rewrite_revision.intermediates.length, 1);
    assert.equal(source.extra.auto_rewrite_revision.intermediates[0].mes, 'tool result');
});

test('P1-5: recoverInplace collects and preserves tail on stopped draft commit', async () => {
    const source = assistantMsg('v1');
    const panel = cardPanelMsg('RECOVER_PANEL');
    source.extra.auto_rewrite_inplace = {
        id: 'j-rec',
        index: 0,
        original: clonePlain(source),
        tailCount: 1,
        stopped: {
            draft: assistantMsg('v2-stopped'),
            targetSwipe: 1,
            resultIndex: -1,
            timing: {},
            automatic: false,
            userStopRequested: true,
        },
    };
    const env = setupInplaceEnv({ chat: [source, panel] });
    assert.equal(await env.context.recoverInplace(), 'stopped');
    assert.deepEqual(env.ctx.chat, [source, panel]);
    assert.equal(source.mes, 'v2-stopped');
    assert.equal(source.extra.auto_rewrite_revision.intermediates, undefined);
});

test('P1-5: fallback ownsTail, liveReply, restore, and recover support card tail sitting between source and feedback', async () => {
    const source = assistantMsg('original');
    const panel = cardPanelMsg('MID_PANEL');
    const feedback = { name: 'User', mes: 'rewrite', is_user: true, is_system: false, extra: { auto_rewrite_temporary: { id: 'fb1' } } };
    const preview = assistantMsg('streaming rewrite');
    const env = setupRevisionsEnv({ chat: [source, panel, feedback, preview] });

    const job = {
        id: 'fb1',
        key: '|0|chat-A',
        index: 0,
        source,
        feedback,
        original: clonePlain(source),
        prefix: [],
        tail: [panel],
        attempt: { swipeId: 0, text: 'original' },
        timing: {},
    };

    assert.equal(env.context.feedbackIndexOf(job), 2);
    assert.equal(env.context.ownsTail(job), true);
    const live = env.context.liveReply(job);
    assert.equal(live.index, 3);
    assert.equal(live.message, preview);

    // Rollback via restore() removes feedback + preview but preserves card `panel`!
    assert.equal(await env.context.restore(job), true);
    assert.deepEqual(env.ctx.chat, [source, panel]);

    // Recovery after page reload when `panel` sits between `source` and `feedback`:
    const source2 = assistantMsg('original-rec');
    const panel2 = cardPanelMsg('REC_MID_PANEL');
    const fb2 = { name: 'User', mes: 'rewrite', is_user: true, is_system: false, extra: { auto_rewrite_temporary: { id: 'fb2' } } };
    const receiptKey = 'st.auto-rewrite.pending:|0|chat-A';
    const env2 = setupRevisionsEnv({
        chat: [source2, panel2, fb2],
        sessionData: {
            [receiptKey]: JSON.stringify({
                id: 'fb2',
                index: 0,
                sourceSwipe: 0,
                sourceHash: fingerprint('original-rec'),
            }),
        },
    });
    assert.equal(await env2.context.recover(), true);
    assert.deepEqual(env2.ctx.chat, [source2, panel2]);
});

test('P1-9: prepareInplace + updateInplacePrompts applies USER_INPUT regex strictly once (never double-wrapped)', async () => {
    const source = assistantMsg('original');
    const env = setupInplaceEnv({
        chat: [source],
        regexTransform: (text, placement) => (placement === 2 ? `[RX:${text}]` : text),
    });
    const job = {
        id: 'j-rx',
        key: '|0|chat-A',
        index: 0,
        source,
        original: clonePlain(source),
        prefix: [],
        tail: [],
        attempt: { swipeId: 0, text: 'original' },
        timing: {},
        injectionKeys: [],
    };

    await env.context.prepareInplace(job, 'fix prose');
    const fbKey = job.injectionKeys[1];
    assert.equal(env.promptInjections[fbKey], '[RX:fix prose]', 'must NOT be double-wrapped like [RX:[RX:fix prose]]');
    const userInputCallsDuringPrepare = env.regexCalls.filter(c => c.placement === 2);
    assert.equal(userInputCallsDuringPrepare.length, 1);

    // Calling updateInplacePrompts again during GENERATION_STARTED re-runs against raw substituted feedback, still single-wrapped!
    env.context.updateInplacePrompts(job, 'swipe');
    assert.equal(env.promptInjections[fbKey], '[RX:fix prose]');
});
