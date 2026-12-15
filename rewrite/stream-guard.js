/**
 * Guards against SillyTavern core's leaked `streamingProcessor` edge cases:
 * When a stream disconnects or aborts abnormally, core may unlock `is_send_press`
 * while leaving a stale `streamingProcessor` behind (e.g. stuck `isFinalizing`,
 * aborted signal, or unflagged dead object).
 *
 * Preserves ConnexHub's existing immediate pass-through for `isStopped` / `isFinished`
 * (when not finalizing and not actively sending) so stream-truncation extensions
 * like regex cutoff still trigger automatic rewrites without delay.
 */
export function createStaleStreamGuard({
    finalizingGraceMs = 3000,
    abortedGraceMs = 600,
    unflaggedGraceMs = 10000,
} = {}) {
    let trackedStream = null;
    let idleSince = 0;
    let unflaggedIdleSince = 0;

    function reset() {
        trackedStream = null;
        idleSince = 0;
        unflaggedIdleSince = 0;
    }

    function isStale(stream, {
        isSendPress = false,
        isChatSaving = false,
        isSwiping = false,
        now = Date.now(),
    } = {}) {
        if (!stream || typeof stream !== 'object') {
            reset();
            return false;
        }
        if (stream !== trackedStream) {
            trackedStream = stream;
            idleSince = 0;
            unflaggedIdleSince = 0;
        }
        if (isSendPress || isChatSaving || isSwiping) {
            idleSince = 0;
            unflaggedIdleSince = 0;
            return false;
        }

        const isFinalizing = Boolean(stream.isFinalizing);
        const isAborted = Boolean(stream.abortController?.signal?.aborted);
        const isStoppedOrFinished = Boolean(stream.isStopped || stream.isFinished);

        if (isFinalizing) {
            unflaggedIdleSince = 0;
            if (!idleSince) {
                idleSince = now;
                return false;
            }
            return (now - idleSince) >= finalizingGraceMs;
        }

        if (isStoppedOrFinished) {
            // Normal end or stream-truncation stop: never considered actively generating.
            idleSince = 0;
            unflaggedIdleSince = 0;
            return true;
        }

        if (isAborted) {
            unflaggedIdleSince = 0;
            if (!idleSince) {
                idleSince = now;
                return false;
            }
            return (now - idleSince) >= abortedGraceMs;
        }

        // Unflagged stream object lingering after is_send_press unlocked.
        idleSince = 0;
        if (!unflaggedIdleSince) {
            unflaggedIdleSince = now;
            return false;
        }
        return (now - unflaggedIdleSince) >= unflaggedGraceMs;
    }

    function classify(stream, state = {}) {
        if (!stream) {
            reset();
            return state.isSendPress ? '正在生成回复' : '';
        }
        if (isStale(stream, state)) {
            return '';
        }
        if (stream.isFinalizing) {
            return '正在完成回复收尾';
        }
        if (state.isSendPress || (!stream.isStopped && !stream.isFinished)) {
            return '正在生成回复';
        }
        return '';
    }

    return { isStale, classify, reset };
}
