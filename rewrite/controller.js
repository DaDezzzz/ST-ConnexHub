import * as core from '../../../../../script.js';
import { getContext } from '../../../../extensions.js';
import { SWIPE_STATE } from '../../../../constants.js';
import { hasPendingFileAttachment } from '../../../../chats.js';
import { getRegexedString, regex_placement } from '../../../regex/engine.js';
import { clonePlain, chatKey } from '../utils.js';
import { createRewriteUI } from './ui.js';
import { resolveManualRewriteConnection } from './routing.js';
import { backgroundDelay, createBackgroundScheduler, disposeBackgroundDelays } from './background-scheduler.js';
import { mvuBusy, mvuFeedback, prepareMvu, resetMvuFeedback, finishMvu, syncMvuChat, waitMvuWindow } from './mvu-compat.js';
import { canRewriteInplace, prepareInplace, generateInplace, commitInplace, restoreInplace,
    recoverInplace, ownsInplace, updateInplacePrompts, clearInplacePrompts, getInplaceReply, rememberStoppedInplace } from './inplace-rewrite.js';
import { REVISION, TEMP, remember, collapse, restore, recover, markStaging, liveReply, showStaging, versionLink, jumpVersion, ownsTail, feedbackIndexOf, rememberStoppedFallback } from './revisions.js';
import { hasUsableProse, createPreRegexShield } from './analysis.js';
import { createStaleStreamGuard } from './stream-guard.js';

// Unified "self-critique in <pre>, then rewrite from scratch" prompt (second-person default).
// Giving the model an explicit analysis block before writing breaks anchoring on the
// original draft's phrasing while keeping full SillyTavern context in a single request.
export const DEFAULT_FEEDBACK = `上一轮正文我不太满意，请重新认真写一遍。
我不是让你在原稿的架子上润色或替换措辞，而是希望你真正跳出来审视上一稿：

特别是剧情，根据目前的人设、实力差距和现场处境，是不是换另一个走向、或者换一种展开方式会更合适？
场上的角色真的会像上一稿那样排着队轮流开口、说那些不痛不痒的套话吗？
回到第二人称现场，“你”真的能看见、听见或提前猜出那些事吗？场上的物品与武器去向、动作和距离经得起推敲吗？

先在 <pre>...</pre> 标签内彻底剖析你的想法（1000～1500字；剖析内提及状态栏、变量或正文区块时请用中文名称，勿写尖括号标签名），然后忘掉旧稿的段落顺序和句式，直接输出完整的新正文。`;

const REWRITE_STYLE_VERSION = '20261216';
const REWRITE_STYLE_HREF = new URL(`./ui.css?v=${REWRITE_STYLE_VERSION}`, import.meta.url).href;

let installed = false;
let ui;
let cycle;
let pending;
let running;
let arming = false;
let armingCancelled = false;
let scheduler;
let sequence = 0;
const staleStreamGuard = typeof createStaleStreamGuard === 'function' ? createStaleStreamGuard() : null;
const preRegexShield = typeof createPreRegexShield === 'function' ? createPreRegexShield() : null;
let formatterHooksRegistered = false;
// Set in capture phase when the stop came from the person (stop button, Esc)
// rather than from another extension calling stopGeneration() mid-stream.
let userStopRequested = false;
let userStopRequestedAt = 0;
const USER_STOP_TTL_MS = 500;
let mvuReadyAt = 0;
// Cards that truncate their own stream (regex cutoff, context guards, auto
// continue) rewrite the message a few hundred ms after the stream ends. Anything
// that reads the turn - queueing the rewrite or committing its result - has to
// wait for that edit, otherwise it works on the pre-truncation snapshot.
let textSettledAt = 0;
// How long a card's own post-processing may still change the reply text after
// the stream ended. Long enough for a deferred finaliser (st-regex-cutoff waits
// before appending its closing tags), short enough not to delay a plain reply.
const TEXT_SETTLE_MS = 800;
// Deliberate pause before an automatic rewrite starts. A card that aborts its own
// stream (regex cutoff calling stopGeneration) is still saving and patching the
// message when core reports the end of generation; firing the second request
// immediately made the rewrite run against a half-committed turn. Manual rewrites
// are untouched: the person clicking the pen wants the request now.
const AUTO_REWRITE_DELAY_MS = 2000;
let status = '等待下一次生成';
let deps;
const subscriptions = [];
const settings = () => deps.getSettings();
const isViewActive = () => (typeof deps?.isViewActive === 'function' ? Boolean(deps.isViewActive()) : true);
const feedbackText = () => [settings().baseFeedback || DEFAULT_FEEDBACK, settings().feedback]
    .filter(text => text && text.trim()).join('\n\n');

function notify(level, message) {
    globalThis.toastr?.[level]?.(String(message ?? ''), '', { escapeHtml: true });
}

function currentChatKey(ctx = getContext()) {
    return chatKey(ctx);
}

function isSingleChat(ctx) {
    return !ctx.groupId && ctx.characterId != null;
}

function composerBusy() {
    return Boolean(document.getElementById('send_textarea')?.value.trim()) || hasPendingFileAttachment();
}

function isElementVisible(el) {
    if (!el) return false;
    if (typeof globalThis.getComputedStyle === 'function') {
        const style = globalThis.getComputedStyle(el);
        if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) {
            return false;
        }
    } else if (el.style?.display === 'none' || el.style?.visibility === 'hidden') {
        return false;
    }
    if (typeof el.getBoundingClientRect === 'function') {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
    }
    return Boolean(el.offsetParent);
}

function markUserStopRequested() {
    userStopRequested = true;
    userStopRequestedAt = Date.now();
}

function consumeUserStopRequested() {
    const active = userStopRequested && (Date.now() - userStopRequestedAt) <= USER_STOP_TTL_MS;
    userStopRequested = false;
    userStopRequestedAt = 0;
    return active;
}

function onStopClickCapture(event) {
    if (event.target?.closest?.('#mes_stop')) markUserStopRequested();
}

function onStopKeydownCapture(event) {
    if (event.key !== 'Escape') return;
    if (isElementVisible(document.getElementById('mes_stop'))) markUserStopRequested();
}

/**
 * A swipe is only really in progress while the native UI shows it. `body[data-swiping]`
 * is set and cleared next to `swipeState`, so it can leak for the same reason; the
 * send button is the independent signal, because generation re-enables it on finish.
 */
function swipeLooksActive() {
    const sendButton = document.getElementById('send_but');
    if (sendButton && (sendButton.disabled || sendButton.classList?.contains('disabled'))) return true;
    const swipeArrows = document.querySelectorAll('#chat .mes:last-child .swipe_right, #chat .mes:last-child .swipe_left');
    return [...swipeArrows].some(element => element.classList?.contains('disabled'));
}

function rewriteBlocker(ctx = getContext()) {
    if (core.isChatSaving) return '正在保存聊天';
    const stream = ctx.streamingProcessor;
    const swiping = core.swipeState === SWIPE_STATE.SWIPING && swipeLooksActive();
    if (typeof staleStreamGuard !== 'undefined' && staleStreamGuard) {
        const streamBlocker = staleStreamGuard.classify(stream, {
            isSendPress: Boolean(core.is_send_press),
            isChatSaving: Boolean(core.isChatSaving),
            isSwiping: swiping,
        });
        if (streamBlocker) return streamBlocker;
    } else {
        // Extensions that stop a reply mid-stream (stream truncation, auto-continue,
        // context guards) call stopGeneration(), which leaves isStopped/isFinished set
        // on the processor until core drops it. Treating those flags as "still busy"
        // kept the queue retrying until the cycle was discarded, so cards whose output
        // trips such a stopper never got an automatic rewrite.
        if (stream?.isFinalizing) return '正在完成回复收尾';
        if (core.is_send_press || (stream && !stream.isStopped && !stream.isFinished)) return '正在生成回复';
    }
    // Native swipeGenerate() sets swipeState = SWIPING and then bails out with a
    // bare `return` when the target message DOM is not valid, never resetting the
    // state. Trusting that enum alone left the chat permanently "swiping": the
    // rewrite button stayed disabled and the automatic queue retried forever.
    // Only block when a swipe is actually observable in the UI.
    if (swiping) return '正在切换回复版本';
    // Native messageEdit() hides the normal buttons and shows the edit controls,
    // and this ST version does assign SWIPE_STATE.EDITING. Keep both checks: the
    // enum catches programmatic edits, the DOM check catches the editor itself.
    if (core.swipeState === SWIPE_STATE.EDITING
        || [...document.querySelectorAll('#chat .mes_edit_buttons')].some(element => {
            // The default state comes from the stylesheet (`display: none`), so the
            // inline style is an empty string on every message. Treating that as
            // "visible" marked the whole chat as being edited, which disabled the
            // rewrite button and stalled the automatic queue forever.
            const display = String(element.style?.display ?? '').trim().toLowerCase();
            return display !== '' && display !== 'none';
        })
        || document.querySelector('#chat :is(.edit_textarea, .reasoning_edit_textarea, .mes_edit_textarea)')) return '正在编辑消息';
    if (settings().mvu && mvuBusy()) return '正在解析 MVU 变量';
    return '';
}

function isIdle(ctx = getContext()) {
    return !rewriteBlocker(ctx);
}

function setStatus(text) {
    status = text;
    ui?.refresh();
}

function clearPending() {
    scheduler?.cancel();
    cycle?.notice?.finish(false);
    if (cycle) cycle.notice = null;
    pending = null;
}

const beginNotice = () => globalThis[Symbol.for('st.generation-notifications.sequence.v1')]?.begin?.() ?? null;

function matches(attempt, ctx = getContext(), checkText = true) {
    // Compare the turn by position and swipe rather than by object identity:
    // sanitiser extensions rebuild the message object (MESSAGE_UPDATED) while the
    // rewrite is queued, which used to invalidate an otherwise valid attempt.
    const message = ctx.chat[attempt.index];
    if (!message || currentChatKey(ctx) !== attempt.key || !isSingleChat(ctx)) return false;
    if (message.is_user || message.is_system) return false;
    if ((message.swipe_id ?? 0) !== attempt.swipeId) return false;
    if (checkText && message.mes !== attempt.text) return false;
    const latest = replyCandidate(ctx, attempt.key);
    return !latest || latest.index === attempt.index;
}

function latestReply(ctx = getContext()) {
    // Manual rewrite must target the same turn the automatic queue would pick,
    // otherwise cards that append system entries after a reply show a button that
    // does nothing (its reply no longer matches the newest entry).
    return replyCandidate(ctx);
}

/**
 * Entries that are not a reply we may rewrite: inserted system notices and our
 * own temporary feedback records. A real user turn is deliberately not skipped,
 * so a reply is never rewritten across the person's newest message.
 */
const isInjected = message => Boolean(message)
    && (message.is_system || message.extra?.auto_rewrite_temporary != null);

/**
 * Entries after the reply that belong to the card and must survive a rewrite:
 * rendered panels, tool results, inserted notices. A user turn is the boundary
 * and is never carried over.
 */
const isTailEntry = message => Boolean(message) && !message.is_user
    && message.extra?.auto_rewrite_temporary == null;

/**
 * The reply waiting for an automatic rewrite. It is the newest assistant turn,
 * not necessarily the newest chat entry: cards that render their own UI push
 * system entries right after the reply (rendered panels, tool results, inserted
 * notices), and a strict "last entry" rule then silently skipped the rewrite.
 * A user message still ends the search: the person has already moved on.
 */
function replyCandidate(ctx = getContext(), key = currentChatKey(ctx)) {
    if (!isSingleChat(ctx)) return null;
    for (let index = ctx.chat.length - 1; index >= 0; index--) {
        const message = ctx.chat[index];
        if (isInjected(message)) continue;
        if (message.is_user || !message.mes?.trim() || message.mes.trim() === '...') return null;
        return { key, index, message, text: message.mes, swipeId: message.swipe_id ?? 0 };
    }
    return null;
}

function view() {
    const ctx = getContext();
    const active = isViewActive();
    const reply = !active
        ? null
        : (running && currentChatKey(ctx) === running.key && ctx.chat[running.index] === running.source
            ? liveReply(running) ?? { ...running.attempt, message: running.source, preview: !running.cancelled }
            : latestReply(ctx));
    const saved = reply?.message.extra?.[REVISION];
    const blocker = rewriteBlocker(ctx);
    const stream = ctx.streamingProcessor;
    const streamingActive = Boolean(core.is_send_press || (stream && !stream.isStopped && !stream.isFinished));
    const streamingMesId = running?.generating && !running.generationFinished
        ? (liveReply(running)?.index ?? running.index)
        : (streamingActive && ctx.chat.length ? ctx.chat.length - 1 : null);
    return {
        reply, link: running ? null : versionLink(reply), status, busy: Boolean(running || arming),
        cancelled: Boolean(running?.cancelled), stopping: Boolean(running?.stopRequested),
        stopped: Boolean(saved?.stopped), networkLabelAtStart: running?.networkLabelAtStart,
        receiving: Boolean(running?.generating && !running.generationFinished && !running.replyReceived
            && !running.stopRequested && !running.cancelled),
        streamingMesId,
        canBrowse: Boolean(running && !running.cancelled && currentChatKey(ctx) === running.key
            && ctx.chat[running.index] === running.source),
        idle: !blocker, blocker, composerBusy: composerBusy(), timing: running?.timing ?? saved?.timing,
    };
}

async function openVersions() {
    const job = running;
    if (!job || !sameJob(job) || getContext().chat[job.index] !== job.source) return;
    try {
        const { openReadOnlySwipePicker } = await import('../../../../swipe-picker.js');
        if (typeof openReadOnlySwipePicker !== 'function') {
            notify('info', '当前酒馆版本未提供生成期间的原生版本记录。');
            return;
        }
        if (!sameJob(job) || getContext().chat[job.index] !== job.source) return;
        const swipes = job.original.swipes?.length ? [...job.original.swipes] : [job.original.mes];
        swipes[job.attempt.swipeId] = job.attempt.text;
        await openReadOnlySwipePicker(job.index, { ...job.original, swipes, swipe_id: job.attempt.swipeId }, { depth: 0 });
    } catch (error) {
        console.warn('[ConnexHub rewrite] Opening version history', error);
        notify('warning', '未能打开原生版本记录。');
    }
}

function manualRewrite(attempt) {
    if (!isViewActive() || !attempt || running || arming) return;
    const ctx = getContext();
    const reply = latestReply(ctx);
    if (!reply || !matches(attempt, ctx, false) || !isIdle(ctx) || composerBusy()) {
        ui?.refresh();
        return;
    }
    clearPending();
    if (cycle) cycle.attempted = true;
    void rewrite(reply, false);
}

async function jump(attempt, target) {
    if (!attempt || running || arming || !isIdle() || !matches(attempt)) return;
    clearPending();
    try { await jumpVersion(attempt, target); }
    catch (error) {
        console.error('[ConnexHub rewrite] Version switch', error);
        notify('warning', '版本切换未完成，请等保存结束后重试。');
    } finally { ui?.refresh(); }
}

function subscribe(type, handler) {
    if (!type) return;
    getContext().eventSource.on(type, handler);
    subscriptions.push([type, handler]);
}

function queue() {
    if (!installed || !isViewActive() || !settings().auto || !pending || running || arming) return;
    scheduler?.request();
}

/**
 * Hold an automatic rewrite until the turn is really finished: the card's own
 * truncation finaliser runs a few hundred ms after the stream, and the message
 * may be re-saved once more. Both the fixed delay and the settle window are
 * treated as "not yet", so a card that keeps editing the reply only postpones
 * the rewrite instead of being rewritten mid-edit.
 */
function autoRewriteNotBefore(attempt) {
    const settled = attempt?.queuedAt ? attempt.queuedAt + AUTO_REWRITE_DELAY_MS : 0;
    return Math.max(settled, textSettledAt);
}

/**
 * Decide whether the newest assistant turn should be rewritten automatically.
 * MESSAGE_RECEIVED and GENERATION_ENDED both call this; the attempt is replaced
 * only when the candidate really changed, so double arming is harmless.
 */
function armReply(type) {
    if (!isViewActive() || running || arming || !settings().auto || !cycle?.eligible || cycle.attempted) return;
    // Quiet/impersonate generations never produce a chat reply of their own.
    if (type === 'first_message' || type === 'quiet' || type === 'impersonate') return;
    const ctx = getContext();
    const reply = replyCandidate(ctx, cycle.key);
    if (!reply) return;
    if (pending && pending.key === reply.key && pending.index === reply.index
        && pending.swipeId === reply.swipeId && pending.text === reply.text) return;
    pending = {
        cycleId: cycle.id,
        key: reply.key,
        index: reply.index,
        message: reply.message,
        text: reply.text,
        swipeId: reply.swipeId,
        queuedAt: Date.now(),
    };
    cycle.notice ??= beginNotice();
    if (Date.now() < autoRewriteNotBefore(pending)) { scheduler?.retry(TEXT_SETTLE_MS); return; }
    queue();
}

function drainQueue() {
    if (!installed || !isViewActive() || !settings().auto || !pending || running || arming) return;
    const attempt = pending;
    const ctx = getContext();
    if (!cycle || cycle.id !== attempt.cycleId || cycle.attempted || !matches(attempt, ctx, false)) {
        clearPending();
        setStatus('聊天或回复已变化，已取消本次自动重写');
        return;
    }
    const blocker = rewriteBlocker(ctx);
    if (blocker) { setStatus(blocker); scheduler?.retry(); return; }
    if (composerBusy()) { setStatus('输入框有草稿或附件，暂缓自动重写'); scheduler?.retry(); return; }
    // The reply may still be post-processed (truncation appended by the card).
    // Queue once more instead of freezing the old text into the rewrite job.
    const notBefore = autoRewriteNotBefore(attempt);
    if (Date.now() < notBefore) {
        setStatus('等待截断收尾');
        scheduler?.retry(Math.max(200, Math.min(TEXT_SETTLE_MS, notBefore - Date.now())));
        return;
    }
    // Refresh message reference in case a Sanitiser extension rebuilt ctx.chat[index].
    attempt.message = ctx.chat[attempt.index];
    attempt.text = attempt.message?.mes;
    if (!attempt.text?.trim() || attempt.text.trim() === '...') { clearPending(); return; }
    cycle.attempted = true;
    const notice = cycle.notice;
    cycle.notice = null;
    clearPending();
    void rewrite(attempt, true, notice);
}

function sameJob(job) {
    return installed && running === job && !job.cancelled && currentChatKey() === job.key;
}

function stoppedReply(job) {
    if (job.inplace) return getInplaceReply(job);
    if (!ownsTail(job)) return null;
    const ctx = getContext();
    const fbIndex = feedbackIndexOf(job, ctx);
    for (let index = ctx.chat.length - 1; index > fbIndex; index--) {
        const message = ctx.chat[index];
        if (!message.is_user && !message.is_system && message.mes?.trim() && message.mes.trim() !== '...') return message;
    }
    return null;
}

function appendFeedback(ctx, text, job) {
    const message = {
        name: ctx.name1,
        is_user: true,
        is_system: false,
        send_date: new Date().toISOString(),
        mes: ctx.substituteParams(getRegexedString(text, regex_placement.USER_INPUT)),
        extra: { [TEMP]: { id: job.id, sourceIndex: job.index } },
    };
    if (!message.mes.trim()) throw new Error('修改意见被用户输入正则清空');
    remember(job);
    const avatar = core.user_avatar;
    if (avatar && Object.hasOwn(ctx.powerUserSettings?.personas ?? {}, avatar)) {
        message.force_avatar = ctx.getThumbnailUrl('persona', avatar);
    }
    const index = ctx.chat.length;
    ctx.chat.push(message);
    if (ctx.chatMetadata) ctx.chatMetadata.tainted = true;
    ctx.addOneMessage(message, { scroll: false });
    return { message, index };
}

async function rewrite(attempt, automatic = true, notice = null) {
    if (!isViewActive() || running || arming) { notice?.finish(false); return; }
    const initialCtx = getContext();
    const feedback = feedbackText();
    if (!feedback) { notice?.finish(false); setStatus('当前没有可用的修改意见'); return; }
    if (!matches(attempt, initialCtx) || !isIdle(initialCtx) || composerBusy()) { notice?.finish(false); return; }

    let resolved;
    try {
        resolved = resolveManualRewriteConnection(deps.getConnections(), deps.getMainConnectionId(), settings());
    } catch (error) {
        notice?.finish(false);
        setStatus(error.message);
        notify('warning', error.message);
        ui?.refresh();
        return;
    }

    // Hold a lightweight re-entrancy lock across the async settle wait before arming
    // any route or mutating oai_settings, so early exits can never leak armedRewriteId.
    arming = true;
    armingCancelled = false;
    let job = null;
    try {
        const readyAt = () => (automatic ? autoRewriteNotBefore(attempt) : textSettledAt);
        if (Date.now() < readyAt()) setStatus('等待截断收尾');
        for (let guard = 0; Date.now() < readyAt() && guard < 20; guard++) {
            await backgroundDelay(Math.max(50, readyAt() - Date.now()));
            if (!installed || !isViewActive() || armingCancelled || !matches(attempt, getContext(), false)) {
                notice?.finish(false);
                setStatus('等待期间回复已变化');
                return;
            }
        }
        const ctx = getContext();
        if (!installed || !isViewActive() || armingCancelled || !matches(attempt, ctx, false) || !isIdle(ctx) || composerBusy()) {
            notice?.finish(false);
            return;
        }
        // Refresh attempt.message from ctx.chat so Sanitiser-rebuilt message objects are used.
        attempt.message = ctx.chat[attempt.index];
        attempt.text = attempt.message?.mes;
        if (!attempt.text?.trim() || attempt.text.trim() === '...') { notice?.finish(false); return; }

        const now = Date.now();
        const firstStarted = Date.parse(attempt.message.gen_started);
        const jobId = globalThis.crypto?.randomUUID?.() || `${now}-${Math.random().toString(36).slice(2)}`;
        job = {
            id: jobId,
            key: attempt.key,
            index: attempt.index,
            attempt,
            source: attempt.message,
            original: clonePlain(attempt.message),
            prefix: ctx.chat.slice(0, attempt.index),
            // Tail entries that belong to the card rather than to the reply (rendered
            // panels, tool results, inserted notices) are set aside while the rewrite
            // runs and put back unchanged after commit or rollback.
            tail: ctx.chat.slice(attempt.index + 1).filter(isTailEntry),
            cancelled: false,
            generating: false,
            automatic,
            notice: notice ?? beginNotice(),
            route: null,
            resolved,
            timing: { startedAt: automatic && Number.isFinite(firstStarted) ? Math.min(firstStarted, now) : now, rewriteStartedAt: now },
        };
        running = job;
    } finally {
        arming = false;
    }

    // The rewrite request itself is a generation; any earlier stop marker no longer
    // belongs to the turn under evaluation.
    userStopRequested = false;
    job.phase = 'prepare';
    setStatus('正在准备重写');
    try {
        const ctx = getContext();
        if (settings().mvu) prepareMvu(job);
        const instruction = feedback + (job.mvu ? mvuFeedback : '');
        if (canRewriteInplace()) {
            await prepareInplace(job, instruction);
        } else {
            const { message, index } = appendFeedback(ctx, instruction, job);
            job.feedback = message;
            if (settings().mvu) resetMvuFeedback(job);
            markStaging(job);
            await ctx.saveChat();
            if (!sameJob(job) || getContext().chat.at(-1) !== message) throw new Error('重写已取消或聊天已变化');
            await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_SENT, index);
            if (!sameJob(job) || getContext().chat.at(-1) !== message) throw new Error('重写已取消或聊天已变化');
            await ctx.eventSource.emit(ctx.eventTypes.USER_MESSAGE_RENDERED, index);
            if (!sameJob(job) || getContext().chat.at(-1) !== message) throw new Error('重写已取消或聊天已变化');
            if (settings().mvu) resetMvuFeedback(job);
        }
        if (!sameJob(job)) throw new Error('重写已取消或聊天已变化');
        if (composerBusy()) throw new Error('输入框中出现了新草稿或附件，本次重写已停止');
        if (job.mvu) {
            setStatus('等待 MVU 解析窗口');
            await waitMvuWindow(mvuReadyAt, () => sameJob(job)
                && (job.inplace ? ownsInplace(job) : getContext().chat.at(-1) === job.feedback));
            if (composerBusy()) throw new Error('输入框中出现了新草稿或附件，本次重写已停止');
        }
        if (!sameJob(job)) throw new Error('重写已取消或聊天已变化');

        // Arm the rewrite route ONLY after prepare & waitMvuWindow complete, right
        // before triggering the actual generation call, and release immediately when
        // generation returns so commit/MVU/event broadcasts cannot hijack other requests.
        const route = deps.beginRoute({ ...resolved, automatic, draftText: job.original.mes });
        route.automatic = automatic;
        job.route = route;
        const diagnosticId = route.id || job.id;
        const routeConnName = route.conn?.name || '(未命名)';
        const routeModel = route.model ?? resolved.model;

        job.networkLabelAtStart = document.querySelector('#generation_network_status > [role="status"]');
        job.phase = 'request';
        job.generating = true;
        setStatus(`${automatic ? '正在自动重写' : '正在重写'} · ${route.label}`);
        // Diagnostics must never abort a rewrite: beginRoute() only guarantees { id, label, release }.
        deps.recordDiagnostic({
            rewriteId: diagnosticId,
            outcome: 'pending',
            automatic,
            connectionName: routeConnName,
            model: routeModel,
        });
        let last;
        try {
            if (job.inplace) last = await generateInplace(job);
            else { await getContext().generate('normal', { automatic_trigger: true }); last = getContext().chat.at(-1); }
        } catch (error) {
            if (!job.stopRequested || !job.stoppedDraft || !sameJob(job)) throw error;
        } finally {
            job.generationFinished = true;
            // Release route window immediately after generation completes so commit-phase
            // MVU analysis or event listeners can never be hijacked by armedRewriteId.
            job.route?.release();
        }
        if (job.stopRequested && job.stoppedDraft) last = job.stoppedDraft;
        if (!sameJob(job)) throw new Error('重写已取消或聊天已变化');
        if (!last || (!job.inplace && last === job.source) || last.is_user || last.is_system
            || !last.mes?.trim() || last.mes.trim() === '...') throw new Error('未收到可用的重写正文');
        if (typeof hasUsableProse === 'function' && !hasUsableProse(last.mes)) {
            throw new Error('重写结果仅包含剖析标签，缺少正文');
        }
        job.phase = 'commit';
        if (!job.userStopRequested) setStatus(job.mvu ? '正在整理重写稿的 MVU 变量' : '正在保存重写稿');
        // The rewrite reply is truncated by the same card rule, so its closing
        // tags are appended after the stream ends. Wait for that edit before the
        // text is copied into the swipe, or the committed version keeps a cut tail.
        if (Date.now() < textSettledAt) setStatus('等待截断收尾');
        for (let guard = 0; Date.now() < textSettledAt && guard < 20; guard++) {
            await backgroundDelay(Math.max(50, textSettledAt - Date.now()));
            if (!sameJob(job)) throw new Error('重写已取消或聊天已变化');
        }
        {
            const settled = job.inplace ? getInplaceReply(job) : getContext().chat.at(-1);
            if (settled && !settled.is_user && !settled.is_system && settled.mes?.trim()
                && settled.mes.trim() !== '...') last = settled;
        }
        await finishMvu(job, last, () => sameJob(job) && (job.inplace ? ownsInplace(job)
            : job.stopRequested ? ownsTail(job) : getContext().chat.at(-1) === last));
        job.timing.finishedAt ??= Date.now();
        if (job.inplace) await commitInplace(job, last);
        else await collapse(job, last);
        job.completed = true;
        const userStopped = Boolean(job.userStopRequested);
        deps.recordDiagnostic({
            rewriteId: diagnosticId,
            outcome: userStopped ? 'stopped' : 'completed',
            automatic,
            connectionName: routeConnName,
            model: routeModel,
        });
        setStatus(userStopped ? '已停止，当前重写稿已保留，原稿仍在上一版' : '重写已完成，原稿已保存为上一版');
        if (job.mvuPending) notify('info', '重写稿已保留；变量尚未解析完成，暂沿用本轮初始状态，请在正文完整后重新解析变量。');
    } catch (error) {
        console.error(`[ConnexHub rewrite] ${job.phase || 'unknown'} failed`, error);
        job.timing.finishedAt ??= Date.now();
        if (!job.settled && job.stopRequested && job.stoppedDraft && sameJob(job)) {
            setStatus('已停止，重写稿已保留，收尾未完成；请保留正文并刷新恢复');
            notify('warning', status);
        } else if (!job.settled) {
            const restored = await (job.inplace ? restoreInplace(job) : restore(job))
                .catch(cleanupError => { console.error('[ConnexHub rewrite] Cleanup', cleanupError); return false; });
            if (installed && currentChatKey() === job.key) {
                setStatus(restored ? job.cancelled ? '重写已取消，原稿已恢复' : '重写未完成，原稿已保留'
                    : '聊天已变化，保留记录供检查，未覆盖新内容');
                if (!job.cancelled) notify('warning', `${status}：${error.message}`);
            }
        } else if (installed && currentChatKey() === job.key) {
            setStatus('回复版本已保留，保存或界面更新未完成');
            notify('warning', status);
        }
        deps.recordDiagnostic({
            rewriteId: job.route?.id || job.id,
            outcome: job.cancelled ? 'cancelled' : 'failed',
            automatic,
            error,
            connectionName: job.route?.conn?.name || resolved?.conn?.name || '(未命名)',
            model: job.route?.model ?? resolved?.model,
        });
    } finally {
        clearInplacePrompts(job);
        job.route?.release();
        job.notice?.finish(Boolean(job.completed && !job.cancelled && !job.userStopRequested));
        showStaging();
        if (running === job) running = null;
        ui?.sync();
        ui?.refresh();
        if (installed && job.cancelled) void recoverInterrupted();
    }
}

async function recoverInterrupted() {
    if (!installed || running || arming || !isIdle()) return;
    try {
        const inplace = await recoverInplace();
        const recovered = inplace || await recover();
        if (recovered === 'stopped') setStatus('已恢复停止时保留的重写稿，原稿仍在上一版');
        else if (recovered) setStatus('已清理中断的重写，原稿已恢复');
    } catch (error) { console.error('[ConnexHub rewrite] Recovery', error); }
    ui?.refresh();
}

function onViewModeChanged() {
    if (!installed) return;
    if (!isViewActive()) {
        clearPending();
        cycle = null;
        if (arming) {
            armingCancelled = true;
            disposeBackgroundDelays();
        }
        if (running) {
            running.cancelled = true;
            running.timing.finishedAt ??= Date.now();
            clearInplacePrompts(running);
            running.route?.release();
            disposeBackgroundDelays();
        }
    }
    ui?.sync();
    ui?.refresh();
}

export function createRewriteController(dependencies) {
    deps = dependencies;
    return { enable, disable, onViewModeChanged, refresh: () => { ui?.sync(); ui?.refresh(); } };
}

function enable() {
    if (installed) return;
    const existingStyle = document.querySelector('link[data-cxh-rewrite-style]');
    if (!existingStyle) {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.dataset.cxhRewriteStyle = '1';
        link.href = REWRITE_STYLE_HREF;
        document.head.append(link);
    } else if (existingStyle.href !== REWRITE_STYLE_HREF) {
        existingStyle.href = REWRITE_STYLE_HREF;
    }
    installed = true;
    const messageFormatter = getContext()?.messageFormatter;
    if (!formatterHooksRegistered && preRegexShield && typeof messageFormatter?.addHook === 'function') {
        const beforeStage = messageFormatter.stage?.BEFORE_REGEX ?? 'beforeRegex';
        const afterStage = messageFormatter.stage?.AFTER_REGEX ?? 'afterRegex';
        const earliest = messageFormatter.order?.EARLIEST ?? 0;
        const latest = messageFormatter.order?.LATEST ?? 100;
        messageFormatter.addHook((mes, ctx) => (installed ? preRegexShield.shieldBeforeRegex(mes, ctx) : mes), {
            stage: beforeStage,
            order: earliest,
        });
        messageFormatter.addHook(mes => (installed ? preRegexShield.restoreAfterRegex(mes) : mes), {
            stage: afterStage,
            order: latest,
        });
        formatterHooksRegistered = true;
    }
    scheduler = createBackgroundScheduler(drainQueue);
    const { eventTypes: events } = getContext();
    ui = createRewriteUI({
        getSettings: settings,
        getView: view,
        onVersions: openVersions,
        onRewrite: manualRewrite,
        onJump: jump,
        getConnections: deps.getConnections,
        getActiveConnection: deps.getActiveConnection,
        onConnectionChange: deps.onConnectionChange,
        defaultFeedback: DEFAULT_FEEDBACK,
        onMutation: () => markStaging(running),
        onSettings: value => { Object.assign(settings(), value); deps.save(); ui?.sync(); ui?.refresh(); },
        onAuto: value => {
            settings().auto = value;
            deps.save();
            if (!value) clearPending();
            if (!running) setStatus(value ? '等待下一次生成' : '自动重写已关闭');
        },
    });
    ui.install();
    subscribe(events.APP_READY, () => { ui?.install(); void recoverInterrupted(); });
    subscribe(events.SETTINGS_LOADED, () => { ui?.sync(); ui?.refresh(); });
    for (const type of [events.CONNECTION_PROFILE_CREATED, events.CONNECTION_PROFILE_UPDATED,
        events.CONNECTION_PROFILE_DELETED, events.CONNECTION_PROFILE_LOADED,
        events.CHATCOMPLETION_MODEL_CHANGED, events.SETTINGS_UPDATED,
        events.OAI_PRESET_CHANGED_AFTER, events.PRESET_CHANGED, events.CHARACTER_DELETED]) {
        if (type) subscribe(type, () => { ui?.sync(); ui?.refresh(); });
    }
    subscribe(events.GENERATION_STARTED, (type, options, dryRun) => {
        if (dryRun) return;
        if (settings().mvu && mvuBusy()) {
            if (running?.inplace) clearInplacePrompts(running);
            if (running) {
                running.quietDepth = (running.quietDepth || 0) + 1;
                running.route?.suspend?.();
            }
            return;
        }
        if (running) {
            if (type === 'quiet') {
                if (running.inplace) clearInplacePrompts(running);
                running.quietDepth = (running.quietDepth || 0) + 1;
                running.route?.suspend?.();
                return;
            }
            if (running.inplace) {
                const rootSwipe = running.awaitingNativeSwipe && !running.nativeStarted && type === 'swipe';
                const toolContinuation = running.nativeStarted && type === 'normal' && ownsInplace(running)
                    && getContext().chat.slice(running.index + 1).some(m => Array.isArray(m.extra?.tool_invocations));
                if (rootSwipe || toolContinuation) {
                    running.quietDepth = 0;
                    running.route?.resume?.();
                    running.replyReceived = false;
                    running.nativeStarted = true;
                    updateInplacePrompts(running, type);
                    return;
                }
            }
            if (running.inplace || !running.generating || !options?.automatic_trigger) {
                running.cancelled = true;
                running.timing.finishedAt ??= Date.now();
                clearInplacePrompts(running);
                running.route?.release();
                setStatus('已由其他生成流程接管');
            }
            return;
        }
        if (!isViewActive()) {
            clearPending();
            cycle = null;
            return;
        }
        // Quiet/impersonate generations come from other extensions (MVU variable
        // parsing, summary, memory). They never produce a rewriteable reply, so
        // they must not replace the cycle of the real turn awaiting a rewrite.
        if (type === 'quiet' || type === 'impersonate') {
            if (type === 'quiet') mvuReadyAt = Date.now();
            return;
        }
        if (pending) clearPending();
        cycle = {
            id: ++sequence,
            key: currentChatKey(),
            attempted: false,
            eligible: [undefined, 'normal', 'regenerate', 'swipe'].includes(type) && isSingleChat(getContext()),
        };
        userStopRequested = false;
        userStopRequestedAt = 0;
        ui?.refresh();
    });
    subscribe(events.MESSAGE_RECEIVED, (id, type) => {
        // A truncation finaliser edits the reply after the stream ended; start the
        // settle window from that edit instead of from the raw stream end.
        if (type !== 'quiet' && type !== 'impersonate') textSettledAt = Date.now() + TEXT_SETTLE_MS;
        if (running?.generating && !running.generationFinished && !running.stopRequested
            && type !== 'quiet' && sameJob(running) && Number(id) === getContext().chat.length - 1
            && (running.inplace ? ownsInplace(running) : ownsTail(running))) {
            running.replyReceived = true;
            setStatus(settings().mvu && mvuBusy() ? '正文已收到，正在解析 MVU 变量' : '正文已收到，正在完成酒馆收尾');
        }
        markStaging(running);
        ui?.refresh();
        armReply(type);
    });
    subscribe(events.GENERATION_ENDED, () => {
        if (running?.quietDepth > 0) {
            running.quietDepth -= 1;
            if (running.quietDepth === 0 && !running.cancelled && running.generating && !running.generationFinished) {
                running.route?.resume?.();
            }
            return;
        }
        if (!running) mvuReadyAt = Date.now() + 3100;
        textSettledAt = Math.max(textSettledAt, Date.now() + TEXT_SETTLE_MS);
        ui?.refresh();
        schedulePostRenderCollapse();
        // Cards that render extra entries after the reply, or stop it from another
        // extension, do not deliver a usable MESSAGE_RECEIVED for our turn. The end
        // of generation is the last chance to queue the rewrite.
        armReply();
        queue();
    });
    subscribe('generation-notifications:finished', queue);
    // Deferred finalisers (e.g. a regex cutoff appending closing tags) change the
    // text through this event. Rewriting or committing before it lands would
    // freeze a half-truncated reply, so refresh the settle window on every edit.
    subscribe(events.MESSAGE_UPDATED, () => { textSettledAt = Date.now() + TEXT_SETTLE_MS; });
    subscribe(events.MESSAGE_EDITED, id => {
        if (pending && Number(id) === pending.index) {
            clearPending();
            setStatus('回复已编辑，已取消本次自动重写');
        }
    });
    subscribe(events.MESSAGE_SWIPED, async id => {
        const ctx = getContext();
        if (running || Number(id) !== ctx.chat.length - 1) return;
        if (settings().mvu && syncMvuChat(ctx.chat[Number(id)])) await ctx.saveChat();
    });
    subscribe(events.GENERATION_STOPPED, generationId => {
        if (typeof generationId === 'string' && generationId) return;
        const isUserStop = consumeUserStopRequested();
        if (running?.quietDepth > 0 && !isUserStop) {
            running.quietDepth -= 1;
            if (running.quietDepth === 0 && !running.cancelled && running.generating && !running.generationFinished) {
                running.route?.resume?.();
            }
            return;
        }
        // A stop button/Esc stop is the person's decision: drop the queue. Stops
        // raised by other extensions (stream truncation, auto-continue, context
        // guards) call stopGeneration() directly, and discarding the cycle there
        // made every later MESSAGE_RECEIVED bail out, so such cards never queued
        // an automatic rewrite. Keep the cycle armed and let the queue decide.
        if (isUserStop) {
            clearPending();
            cycle = null;
        }
        const job = running;
        if (job && !job.cancelled) {
            const draft = stoppedReply(job);
            job.timing.finishedAt ??= Date.now();
            job.userStopRequested = isUserStop;
            if (draft || job.settled) {
                job.stopRequested = true;
                if (draft && !job.settled) {
                    job.stoppedIndex = getContext().chat.indexOf(draft);
                    job.stoppedDraft = clonePlain(draft);
                    if (job.inplace) rememberStoppedInplace(job);
                    else rememberStoppedFallback(job);
                    clearInplacePrompts(job);
                    void getContext().saveChat().catch(error => console.error('[ConnexHub rewrite] Save stopped draft', error));
                }
            } else job.cancelled = true;
        }
        markStaging(running);
        setStatus(job?.stopRequested
            ? (isUserStop ? '已停止接收，正在保存当前重写稿' : '正在保存截断后的重写稿')
            : running ? '未收到重写正文，正在恢复原稿' : '已停止生成');
    });
    for (const type of [events.CHAT_CHANGED, events.MAIN_API_CHANGED, events.OAI_PRESET_CHANGED_BEFORE,
        events.CONNECTION_PROFILE_LOADED]) {
        subscribe(type, () => {
            staleStreamGuard?.reset();
            clearPending();
            cycle = null;
            if (arming) {
                armingCancelled = true;
                disposeBackgroundDelays();
            }
            if (running) {
                running.cancelled = true;
                running.timing.finishedAt ??= Date.now();
                // Immediately clear in-place prompts and release route so Chat A's draft
                // or rewrite route can never leak into Chat B before async cleanup finishes.
                clearInplacePrompts(running);
                running.route?.release();
                disposeBackgroundDelays();
            }
            setStatus('上下文已切换，等待下一次生成');
            ui?.sync();
            void recoverInterrupted();
        });
    }
    subscribe(events.CHAT_LOADED, () => { ui?.install(); void recoverInterrupted(); });
    for (const type of [events.MESSAGE_SWIPED, events.MESSAGE_UPDATED, events.MESSAGE_EDITED, events.MESSAGE_DELETED,
        events.CHARACTER_MESSAGE_RENDERED, events.MORE_MESSAGES_LOADED]) {
        subscribe(type, () => {
            ui?.refresh();
            if (type === events.CHARACTER_MESSAGE_RENDERED || type === events.MESSAGE_UPDATED || type === events.MESSAGE_SWIPED) {
                schedulePostRenderCollapse();
            }
        });
    }
    subscribe(events.MESSAGE_SENT, id => {
        const sent = getContext().chat[Number(id)];
        if (running && sent === running.feedback) return;
        clearPending();
        if (arming) {
            armingCancelled = true;
            disposeBackgroundDelays();
        }
        if (running) {
            running.cancelled = true;
            running.timing.finishedAt ??= Date.now();
            clearInplacePrompts(running);
            running.route?.release();
            showStaging();
        }
    });
    $(document).on('input.cxhRewriteComposer change.cxhRewriteComposer', '#send_textarea, #file_form_input', () => ui?.refresh());
    // Capture phase ensures userStopRequested is armed BEFORE SillyTavern's own
    // #mes_stop / Esc handlers invoke stopGeneration() and emit GENERATION_STOPPED.
    document.addEventListener('click', onStopClickCapture, true);
    document.addEventListener('keydown', onStopKeydownCapture, true);
    document.addEventListener('visibilitychange', resumeBackgroundWork);
    window.addEventListener('pageshow', resumeBackgroundWork);
    void recoverInterrupted();
}

let settleCollapseTimer = null;

function schedulePostRenderCollapse() {
    if (typeof globalThis.setTimeout !== 'function') return;
    if (settleCollapseTimer && typeof globalThis.clearTimeout === 'function') {
        globalThis.clearTimeout(settleCollapseTimer);
    }
    settleCollapseTimer = globalThis.setTimeout(() => {
        settleCollapseTimer = null;
        if (installed) ui?.refresh();
    }, 180);
    settleCollapseTimer?.unref?.();
}

function resumeBackgroundWork() {
    if (!installed) return;
    ui?.sync();
    ui?.refresh();
    queue();
    if (!document.hidden) void recoverInterrupted();
}

function disable() {
    installed = false;
    preRegexShield?.clear();
    if (settleCollapseTimer && typeof globalThis.clearTimeout === 'function') {
        globalThis.clearTimeout(settleCollapseTimer);
        settleCollapseTimer = null;
    }
    staleStreamGuard?.reset();
    arming = false;
    armingCancelled = true;
    clearPending();
    cycle = null;
    scheduler?.dispose();
    scheduler = null;
    disposeBackgroundDelays();
    document.removeEventListener('click', onStopClickCapture, true);
    document.removeEventListener('keydown', onStopKeydownCapture, true);
    document.removeEventListener('visibilitychange', resumeBackgroundWork);
    window.removeEventListener('pageshow', resumeBackgroundWork);
    const job = running;
    if (job) {
        job.cancelled = true;
        clearInplacePrompts(job);
        job.route?.release();
        if (job.generating) getContext().stopGeneration();
    }
    userStopRequested = false;
    userStopRequestedAt = 0;
    const ctx = getContext();
    for (const [type, handler] of subscriptions.splice(0)) ctx.eventSource.removeListener(type, handler);
    $(document).off('.cxhRewriteComposer');
    document.querySelectorAll?.('link[data-cxh-rewrite-style]').forEach(el => el.remove());
    ui?.dispose();
    ui = null;
    showStaging();
}
