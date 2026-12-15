import * as core from '../../../../../script.js';
import { getContext } from '../../../../extensions.js';
import { SWIPE_DIRECTION, SWIPE_SOURCE } from '../../../../constants.js';
import { getRegexedString, regex_placement } from '../../../regex/engine.js';
import { clonePlain, fingerprint, messageInfo } from '../utils.js';
import { REVISION, TEMP, keyOf } from './revisions.js';
import { restoreMvu, commitMvu, mergeSwipeVariables, finishMvu, mvuTransaction, applyMvuBaseline } from './mvu-compat.js';

const TRANSACTION = 'auto_rewrite_inplace';
const clone = clonePlain;
const info = messageInfo;
const usable = message => message && !message.is_user && !message.is_system
    && Boolean(message.mes?.trim()) && message.mes.trim() !== '...';
const isTailEntry = message => Boolean(message) && !message.is_user && message.extra?.[TEMP] == null;

function stripTransaction(message) {
    if (!message || typeof message !== 'object') return message;
    delete message.extra?.[TRANSACTION];
    delete message.extra?.auto_rewrite_mvu;
    if (Array.isArray(message.swipe_info)) {
        for (const entry of message.swipe_info) {
            delete entry?.extra?.[TRANSACTION];
            delete entry?.extra?.auto_rewrite_mvu;
        }
    }
    return message;
}

function rebuildOriginal(source, record) {
    if (record.original) return stripTransaction(clone(record.original));
    const original = stripTransaction(clone(source));
    const swipeId = Number.isInteger(record.swipeId) ? record.swipeId : 0;
    const count = Math.max(record.swipeCount || 0, swipeId + 1);
    if (record.hadSwipes === false) {
        delete original.swipes;
        delete original.swipe_info;
    } else {
        original.swipes = Array.isArray(original.swipes) ? original.swipes.slice(0, count) : [];
        original.swipes[swipeId] = record.draft.mes;
        original.swipe_info = Array.isArray(original.swipe_info) ? original.swipe_info.slice(0, count) : [];
        original.swipe_info[swipeId] = info(record.draft);
    }
    if (record.hadSwipeId === false) delete original.swipe_id;
    else original.swipe_id = swipeId;
    original.mes = record.draft.mes;
    original.send_date = record.draft.send_date;
    original.gen_started = record.draft.gen_started;
    original.gen_finished = record.draft.gen_finished;
    if (record.draft.title === undefined) delete original.title;
    else original.title = record.draft.title;
    original.extra = clone(record.draft.extra ?? {});
    if (Array.isArray(original.variables)) original.variables = original.variables.slice(0, count);
    return original;
}

export const canRewriteInplace = () => getContext().mainApi === 'openai'
    && typeof getContext().setExtensionPrompt === 'function' && typeof getContext().swipe?.to === 'function';

export function ownsInplace(job) {
    const ctx = getContext();
    return keyOf(ctx) === job.key && ctx.chat[job.index] === job.source
        && job.source.extra?.[TRANSACTION]?.id === job.id
        && job.prefix.every((message, i) => ctx.chat[i] === message)
        && !ctx.chat.slice(job.index + 1).some(message => message.is_user);
}

export function clearInplacePrompts(job) {
    for (const key of job?.injectionKeys ?? []) delete getContext().extensionPrompts[key];
}

export function updateInplacePrompts(job, type = 'swipe', { precomputedFeedback } = {}) {
    if (!job?.inplace || !ownsInplace(job)) return '';
    // In a tool continuation the original draft and feedback must precede the
    // tool exchange, rather than being repeated after its results.
    const tail = getContext().chat.slice(job.index);
    const depth = type === 'swipe' ? 0 : tail.filter(m => !m.is_system || Array.isArray(m.extra?.tool_invocations)).length;
    const draft = getRegexedString(job.original.mes, regex_placement.AI_OUTPUT, { isPrompt: true, depth: depth + 1 });
    // Apply USER_INPUT regex exactly once against raw substituted feedback (never double-apply).
    const feedback = precomputedFeedback !== undefined
        ? precomputedFeedback
        : getRegexedString(job.inplaceFeedback, regex_placement.USER_INPUT, { isPrompt: true, depth });
    // Native CC in-chat injection visits newest first (user, assistant), then
    // inserts at the start of chatHistory: assistant draft -> user feedback.
    getContext().setExtensionPrompt(job.injectionKeys[0], draft, core.extension_prompt_types.IN_CHAT,
        depth, true, core.extension_prompt_roles.ASSISTANT);
    getContext().setExtensionPrompt(job.injectionKeys[1], feedback, core.extension_prompt_types.IN_CHAT,
        depth, true, core.extension_prompt_roles.USER);
    return feedback;
}

export async function prepareInplace(job, feedback) {
    const ctx = getContext();
    const substituted = ctx.substituteParams(feedback);
    const initialFeedback = getRegexedString(substituted, regex_placement.USER_INPUT, { isPrompt: true, depth: 0 });
    if (!initialFeedback.trim()) throw new Error('修改意见被用户输入正则清空');
    job.inplaceFeedback = substituted;
    job.inplace = true;
    job.injectionKeys = [`auto_rewrite_${job.id}_draft`, `auto_rewrite_${job.id}_feedback`];
    stripTransaction(job.original);
    const source = job.source;
    const hadSwipes = Array.isArray(job.original.swipes) && job.original.swipes.length > 0;
    const hadSwipeId = job.original.swipe_id !== undefined;
    source.swipes ??= [source.mes];
    if (!source.swipes.length) source.swipes.push(source.mes);
    source.swipe_id ??= 0;
    source.swipes[job.attempt.swipeId] = job.attempt.text;
    source.swipe_info ??= [];
    for (const entry of source.swipe_info) {
        delete entry?.extra?.[TRANSACTION];
        delete entry?.extra?.auto_rewrite_mvu;
    }
    const draftInfo = info(job.original);
    source.swipe_info[job.attempt.swipeId] = draftInfo;
    job.targetSwipe = source.swipes.length;
    source.extra ??= {};
    // Persist only the single draft swipe metadata (never a nested copy of all
    // swipes) so repeated rewrites keep saveChat() fast and compact.
    source.extra[TRANSACTION] = {
        id: job.id,
        index: job.index,
        swipeId: job.attempt.swipeId,
        swipeCount: source.swipes.length,
        hadSwipes,
        hadSwipeId,
        tailCount: (job.tail ?? []).length,
        draft: {
            mes: job.attempt.text,
            send_date: draftInfo.send_date,
            gen_started: draftInfo.gen_started,
            gen_finished: draftInfo.gen_finished,
            title: job.original.title,
            extra: clone(draftInfo.extra ?? {}),
        },
    };
    // Native saveReply increments swipes.length for a swipe generation. Do not
    // pre-create an empty slot: it shifts the generated text to the next index
    // and makes the native endSwipe clamp back to the old swipe.
    source.swipe_id = source.swipes.length - 1;
    // Keep the pre-turn MVU baseline prepared by prepareMvu on the active swipe slot
    // instead of clobbering it back with the dirty original draft variables.
    // `job.original` already holds the original swipe snapshot for commit/restore.
    if (job.mvu) {
        applyMvuBaseline(source, job.mvu.baseline, source.swipe_id);
    }
    updateInplacePrompts(job, 'swipe', { precomputedFeedback: initialFeedback });
    await ctx.saveChat();
}

export async function generateInplace(job) {
    job.awaitingNativeSwipe = true;
    // Core swipe stringifies generation errors into a warning and then swallows
    // them. Preserve that message; the original exception and stack are not
    // exposed to extensions, so the stack below only identifies this adapter.
    const warn = console.warn;
    const capture = (...args) => {
        if (typeof args[0] === 'string' && args[0].startsWith('Swipe failed, Swiping back.')) {
            const error = args[1];
            job.nativeError = error instanceof Error ? error : new Error(args[0]
                .replace(/^Swipe failed, Swiping back\.\s*/, '') || '原生重写失败');
        }
        return warn.apply(console, args);
    };
    console.warn = capture;
    try {
        // Use the arrow handler itself: it owns the new slot, busy state, streaming,
        // stop button and ordinary receive/swipe events on the existing message ID.
        await getContext().swipe.to(null, SWIPE_DIRECTION.RIGHT,
            { source: SWIPE_SOURCE.SWIPE_PICKER, forceMesId: job.index,
                forceDuration: 0 });
    } finally {
        if (console.warn === capture) console.warn = warn;
    }
    job.awaitingNativeSwipe = false;
    // An extension that truncates the stream calls stopGeneration(), which aborts
    // the read and surfaces as a swipe failure. That is the card's normal output
    // shape, not a broken rewrite: if usable text arrived, keep it and let the
    // caller commit the truncated version. Only a truly empty result is an error.
    const abortedWithText = job.stopRequested && Boolean(getInplaceReply(job));
    if (job.nativeError && !abortedWithText) throw job.nativeError;
    if (!job.nativeStarted || !ownsInplace(job)) throw new Error('原楼重写未开始或聊天已变化；请确认末页右箭头设为生成新版本');
    const result = getInplaceReply(job);
    if (result) return result;
    throw new Error('未收到可用的同楼重写正文');
}

export function getInplaceReply(job) {
    if (!job.nativeStarted || !ownsInplace(job)) return null;
    const ctx = getContext();
    const tailSet = new Set(job.tail ?? []);
    for (let i = ctx.chat.length - 1; i > job.index; i--) {
        const message = ctx.chat[i];
        if (!tailSet.has(message) && usable(message)) return message;
    }
    // The old message text can remain visible before the new slot receives data.
    // A populated target slot distinguishes a rewrite from the untouched draft.
    if (usable(job.source) && job.source.swipe_id === job.targetSwipe
        && typeof job.source.swipes?.[job.targetSwipe] === 'string'
        && job.source.swipes[job.targetSwipe].trim() && job.source.swipes[job.targetSwipe].trim() !== '...') return job.source;
    return null;
}

export function rememberStoppedInplace(job) {
    if (!ownsInplace(job) || !usable(job.stoppedDraft)) return;
    const draft = clone(job.stoppedDraft);
    delete draft.extra?.[TRANSACTION];
    job.source.extra[TRANSACTION].stopped = {
        draft,
        targetSwipe: job.targetSwipe,
        resultIndex: job.stoppedIndex,
        timing: clone(job.timing),
        automatic: job.automatic,
        userStopRequested: Boolean(job.userStopRequested),
    };
}

function renderMissingTail(ctx, job, tail) {
    for (const message of tail) {
        const index = ctx.chat.indexOf(message);
        if (index > job.index && !globalThis.document?.querySelector?.(`#chat > .mes[mesid="${index}"]`)) {
            ctx.addOneMessage(message, { type: 'swipe', forceId: index, scroll: false });
        }
    }
}

export async function commitInplace(job, result) {
    if (!ownsInplace(job)) throw new Error('聊天已变化，未覆盖新的聊天内容');
    const ctx = getContext();
    const original = stripTransaction(clone(job.original));
    original.swipes ??= [original.mes];
    if (!original.swipes.length) original.swipes.push(original.mes);
    original.swipes[job.attempt.swipeId] = job.attempt.text;
    original.swipe_info = original.swipes.map((_, i) => clone(original.swipe_info?.[i] ?? {}));
    original.swipe_info[job.attempt.swipeId] = info(job.original);
    const final = { ...original, ...clone(result), name: original.name, is_user: false, is_system: false };
    final.extra = clone(result.extra ?? {});
    delete final.extra[TRANSACTION];
    delete final.extra.auto_rewrite_mvu;
    const parent = original.extra?.[REVISION];
    let originalSwipe = parent?.originalHash ? original.swipes.findIndex(text => fingerprint(text) === parent.originalHash)
        : Number.isInteger(parent?.originalSwipe) ? parent.originalSwipe : job.attempt.swipeId;
    if (originalSwipe < 0 || originalSwipe >= original.swipes.length) originalSwipe = job.attempt.swipeId;
    final.extra[REVISION] = {
        id: job.id,
        originalSwipe,
        originalHash: fingerprint(original.swipes[originalSwipe]),
        sourceSwipe: job.attempt.swipeId,
        rewrittenSwipe: original.swipes.length,
        automatic: job.automatic,
        timing: { ...job.timing },
        inplace: true,
        stopped: Boolean(job.userStopRequested ?? job.stopRequested),
        mvuPending: Boolean(job.mvuPending),
    };
    // Preserve any native tool-continuation records as an archive on this swipe,
    // while excluding the card's original `job.tail` to prevent snowball bloat across rewrites.
    const tail = (job.tail ?? []).filter(message => !message.is_user && message.extra?.[TEMP]?.id !== job.id);
    const tailSet = new Set(tail);
    const intermediates = ctx.chat.slice(job.index + 1).filter((m, offset) => m !== result
        && !tailSet.has(m)
        && (!job.stopRequested || job.index + 1 + offset !== job.stoppedIndex));
    if (intermediates.length) final.extra[REVISION].intermediates = clone(intermediates);
    final.swipes = [...original.swipes, final.mes];
    final.swipe_id = original.swipes.length;
    final.swipe_info = [...original.swipe_info, info(final)];
    mergeSwipeVariables(original, result, final);
    commitMvu(job, final);
    // Keep the original message object and ID. Subscribers see an update/swipe,
    // not a newly received ordinary chat turn followed by a deletion.
    for (const key of Object.keys(job.source)) if (!Object.hasOwn(final, key)) delete job.source[key];
    Object.assign(job.source, final);
    // Keep the card's own trailing entries (rendered panels, tool results, notices)
    // that were snapshotted when the job started.
    if (ctx.chat.length > job.index + 1 || tail.length) {
        ctx.chat.splice(job.index + 1, ctx.chat.length - job.index - 1, ...tail);
    }
    job.settled = true;
    clearInplacePrompts(job);
    ctx.addOneMessage(job.source, { type: 'swipe', forceId: job.index, scroll: false });
    renderMissingTail(ctx, job, tail);
    await ctx.saveChat();
    await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_UPDATED, job.index);
    if (keyOf(getContext()) !== job.key || getContext().chat[job.index] !== job.source) return;
    await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_SWIPED, job.index);
    if (keyOf(getContext()) !== job.key || getContext().chat[job.index] !== job.source) return;
    job.source.swipes[job.source.swipe_id] = job.source.mes;
    job.source.swipe_info[job.source.swipe_id] = info(job.source);
    await ctx.saveChat();
}

export async function restoreInplace(job) {
    clearInplacePrompts(job);
    const ctx = getContext();
    if (keyOf(ctx) !== job.key || ctx.chat[job.index] !== job.source) return false;
    const transaction = job.source.extra?.[TRANSACTION];
    if (transaction && transaction.id !== job.id) return false;
    // A native no-op swipe can close the editor before GENERATION_STARTED.
    // Once generation began, a missing marker means ownership is uncertain.
    // Redraw the current object rather than overwriting another listener's edit.
    if (!transaction && job.nativeStarted) {
        ctx.addOneMessage(job.source, { type: 'swipe', forceId: job.index, scroll: false });
        await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_UPDATED, job.index);
        return false;
    }
    const owned = ownsInplace(job);
    restoreMvu(job, { restoreChat: owned });
    const original = stripTransaction(clone(job.original));
    for (const key of Object.keys(job.source)) if (!Object.hasOwn(original, key)) delete job.source[key];
    Object.assign(job.source, original);
    const tail = (job.tail ?? []).filter(message => !message.is_user && message.extra?.[TEMP]?.id !== job.id);
    if (owned && !job.recovering) {
        // Restore the card's original trailing entries instead of deleting everything after job.index.
        if (ctx.chat.length > job.index + 1 || tail.length) {
            ctx.chat.splice(job.index + 1, ctx.chat.length - job.index - 1, ...tail);
        }
    }
    job.settled = true;
    ctx.addOneMessage(job.source, { type: 'swipe', forceId: job.index, scroll: false });
    if (owned && !job.recovering) renderMissingTail(ctx, job, tail);
    // Native swipe closes the editor before generating. Notify renderers after
    // restoring the original object so no temporary/edit state remains visible.
    await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_UPDATED, job.index);
    if (keyOf(getContext()) !== job.key || getContext().chat[job.index] !== job.source) return true;
    await ctx.saveChat();
    return true;
}

export async function recoverInplace() {
    const ctx = getContext();
    const index = ctx.chat.findIndex(m => m.extra?.[TRANSACTION]?.original || m.extra?.[TRANSACTION]?.draft);
    if (index < 0) return false;
    const source = ctx.chat[index];
    const record = source.extra[TRANSACTION];
    const original = rebuildOriginal(source, record);
    const stoppedResultIndex = record.stopped?.resultIndex;
    const tail = Number.isInteger(record.tailCount) && record.tailCount >= 0
        ? ctx.chat.slice(index + 1, index + 1 + record.tailCount).filter(isTailEntry)
        : ctx.chat.slice(index + 1).filter((m, offset) => isTailEntry(m)
            && (stoppedResultIndex == null || index + 1 + offset !== stoppedResultIndex)
            && !Array.isArray(m.extra?.tool_invocations));
    if (usable(record.stopped?.draft)) {
        const job = {
            id: record.id,
            index,
            source,
            original,
            key: keyOf(ctx),
            prefix: ctx.chat.slice(0, index),
            tail,
            attempt: { swipeId: original.swipe_id ?? 0, text: original.mes },
            targetSwipe: record.stopped.targetSwipe,
            stoppedIndex: record.stopped.resultIndex,
            timing: record.stopped.timing,
            automatic: record.stopped.automatic,
            stopRequested: true,
            userStopRequested: record.stopped.userStopRequested ?? true,
            mvu: mvuTransaction(source),
        };
        const result = clone(record.stopped.draft);
        await finishMvu(job, result, () => ownsInplace(job));
        await commitInplace(job, result);
        return 'stopped';
    }
    return restoreInplace({
        id: record.id,
        index,
        source,
        original,
        key: keyOf(ctx),
        prefix: ctx.chat.slice(0, index),
        tail,
        recovering: true,
    });
}
