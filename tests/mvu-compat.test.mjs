import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { clonePlain, fingerprint, keyOf, messageInfo } from '../utils.js';

const mvuSource = readFileSync(new URL('../rewrite/mvu-compat.js', import.meta.url), 'utf8');
const inplaceSource = readFileSync(new URL('../rewrite/inplace-rewrite.js', import.meta.url), 'utf8');

function stripModule(source) {
    return source
        .replace(/^import\s+[\s\S]*?;\r?\n/gm, '')
        .replace(/^export\s+\{[^}]*\};\r?\n/gm, '')
        .replace(/^export\s+/gm, '');
}

function setupMvuAndInplace({ chat, mvuGlobal = {}, chatMetadata = {} } = {}) {
    const ctx = {
        chat,
        chatMetadata,
        characterId: '0',
        groupId: null,
        getCurrentChatId: () => 'chat',
        extensionPrompts: {},
        mainApi: 'openai',
        setExtensionPrompt() {},
        substituteParams: text => text,
        saveChat: async () => {},
        addOneMessage() {},
        eventSource: { emit: async () => {} },
        eventTypes: { MESSAGE_UPDATED: 'updated', MESSAGE_SWIPED: 'swiped' },
    };

    const mvuContext = {
        getContext: () => ctx,
        clonePlain,
        backgroundDelay: async () => {},
        Mvu: mvuGlobal,
        console,
        structuredClone,
    };
    mvuContext.globalThis = mvuContext;
    vm.createContext(mvuContext);
    vm.runInContext(stripModule(mvuSource), mvuContext);

    const inplaceContext = {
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
        restoreMvu: mvuContext.restoreMvu,
        commitMvu: mvuContext.commitMvu,
        mergeSwipeVariables: mvuContext.mergeSwipeVariables,
        finishMvu: mvuContext.finishMvu,
        mvuTransaction: mvuContext.mvuTransaction,
        applyMvuBaseline: mvuContext.applyMvuBaseline,
        structuredClone,
        console,
    };
    inplaceContext.globalThis = inplaceContext;
    vm.createContext(inplaceContext);
    vm.runInContext(stripModule(inplaceSource), inplaceContext);

    return { ctx, mvu: mvuContext, inplace: inplaceContext };
}

test('P1-6: isMvuData accepts legacy MVU snapshots with only stat_data (no schema)', () => {
    const { mvu } = setupMvuAndInplace({ chat: [] });
    assert.equal(mvu.isMvuData({ stat_data: { hp: 100 } }), true);
    assert.equal(mvu.isMvuData({ stat_data: { hp: 100 }, schema: { type: 'object' } }), true);
    assert.equal(mvu.isMvuData({}), false);
    assert.equal(mvu.isMvuData(null), false);
});

test('P1-6: prepareInplace keeps MVU baseline from prepareMvu instead of overwriting with dirty original variables', async () => {
    const prev = {
        name: 'Alice', mes: 'prev turn', is_user: false, is_system: false,
        swipe_id: 0, swipes: ['prev turn'], variables: [{ stat_data: { hp: 100 } }], extra: {},
    };
    const source = {
        name: 'Alice', mes: 'draft turn', is_user: false, is_system: false,
        swipe_id: 0, swipes: ['draft turn'], swipe_info: [{}],
        variables: [{ stat_data: { hp: 50 } }], extra: {},
    };
    const { mvu, inplace } = setupMvuAndInplace({
        chat: [prev, source],
        chatMetadata: { variables: { stat_data: { hp: 50 } } },
    });

    const job = {
        id: 'mvu-job',
        key: '|0|chat',
        index: 1,
        source,
        original: clonePlain(source),
        prefix: [prev],
        attempt: { swipeId: 0, text: 'draft turn' },
        timing: {},
        injectionKeys: [],
    };

    mvu.prepareMvu(job);
    assert.deepEqual(source.variables[0].stat_data, { hp: 100 }, 'prepareMvu restores baseline');

    await inplace.prepareInplace(job, 'rewrite it');
    // Must STILL hold pre-turn baseline (hp: 100), NOT dirty draft (hp: 50)!
    assert.deepEqual(source.variables[0].stat_data, { hp: 100 });
    // And job.original still retains dirty draft (hp: 50) for swipe history on commit/restore.
    assert.deepEqual(job.original.variables[0].stat_data, { hp: 50 });
});

test('P1-6: waitMvuWindow and finishMvu enforce hard timeout instead of infinite deadlock', async () => {
    let fakeTime = 1000;
    const { mvu } = setupMvuAndInplace({
        chat: [],
        mvuGlobal: { isDuringExtraAnalysis: () => true },
    });
    mvu.backgroundDelay = async () => { fakeTime += 100; };

    await assert.rejects(
        mvu.waitMvuWindow(0, () => true, { timeoutMs: 300, now: () => fakeTime }),
        /等待 MVU 变量解析超时/,
    );

    const result = { mes: 'rewritten', swipe_id: 0, variables: [{}] };
    const job = { mvu: { baseline: { stat_data: { hp: 100 } } } };
    fakeTime = 5000;
    await mvu.finishMvu(job, result, () => true, { timeoutMs: 300, now: () => fakeTime });
    assert.equal(job.mvuPending, true);
    assert.deepEqual(result.variables[0].stat_data, { hp: 100 });
});

test('P1-6: finishMvu inherits baseline instead of rolling back when MVU throttled and prose has no variable update tags', async () => {
    const { mvu } = setupMvuAndInplace({
        chat: [],
        mvuGlobal: { isDuringExtraAnalysis: () => false },
    });
    const result = { mes: '一段没有任何变量更新标签的合法重写正文。', swipe_id: 0, variables: [{}] };
    const job = { mvu: { baseline: { stat_data: { hp: 100, mood: 'calm' } } } };

    await mvu.finishMvu(job, result, () => true);
    assert.deepEqual(result.variables[0].stat_data, { hp: 100, mood: 'calm' });
    assert.equal(job.mvuPending, undefined);
});

test('P1-6: finishMvu distinguishes extension truncation abort from genuine user stop', async () => {
    let parseCalled = 0;
    const { mvu } = setupMvuAndInplace({
        chat: [],
        mvuGlobal: {
            isDuringExtraAnalysis: () => false,
            parseMessage: async () => {
                parseCalled++;
                return { stat_data: { hp: 80 } };
            },
        },
    });

    // 1. Extension-driven truncation abort (stopRequested: true, userStopRequested: false):
    // MUST still invoke MVU parseMessage for <UpdateVariable> tags.
    const extJob = {
        stopRequested: true,
        userStopRequested: false,
        mvu: { baseline: { stat_data: { hp: 100 } } },
    };
    const extResult = { mes: '正文<UpdateVariable>_.set("hp", 80)</UpdateVariable>', swipe_id: 0, variables: [{}] };
    await mvu.finishMvu(extJob, extResult, () => true);
    assert.equal(parseCalled, 1);
    assert.deepEqual(extResult.variables[0].stat_data, { hp: 80 });
    assert.equal(extJob.mvuPending, undefined);

    // 2. Genuine user manual stop (stopRequested: true, userStopRequested: true):
    // MUST NOT launch extra parsing; preserves baseline and flags mvuPending.
    const userJob = {
        stopRequested: true,
        userStopRequested: true,
        mvu: { baseline: { stat_data: { hp: 100 } } },
    };
    const userResult = { mes: '被手动中断的正文<UpdateVariable>_.set("hp", 80)</UpdateVariable>', swipe_id: 0, variables: [{}] };
    await mvu.finishMvu(userJob, userResult, () => true);
    assert.equal(parseCalled, 1, 'manual user stop must not call parseMessage');
    assert.equal(userJob.mvuPending, true);
    assert.deepEqual(userResult.variables[0].stat_data, { hp: 100 });
});
