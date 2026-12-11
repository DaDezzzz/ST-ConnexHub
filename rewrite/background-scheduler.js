// Queue lifecycle work as a task, not a paint callback. A worker-backed retry
// avoids relying exclusively on aggressively throttled window timers while the
// page is hidden. A frozen/discarded browser page can still suspend everything.
let delayWorker = null;
let delayWorkerUrl = null;
let delayUnsupported = false;
let nextDelay = 0;
const delays = new Map();

function cleanupDelayWorker() {
    delayWorker?.terminate?.();
    delayWorker = null;
    if (delayWorkerUrl) {
        URL.revokeObjectURL(delayWorkerUrl);
        delayWorkerUrl = null;
    }
}

function fallbackPendingDelaysToTimers() {
    const now = Date.now();
    for (const [id, pending] of delays.entries()) {
        if (pending.timer != null) continue;
        const remaining = Math.max(0, pending.deadline - now);
        pending.timer = setTimeout(() => {
            const current = delays.get(id);
            if (!current) return;
            delays.delete(id);
            current.resolve();
        }, remaining);
    }
}

export function backgroundDelay(milliseconds) {
    const duration = Math.max(0, Number(milliseconds) || 0);
    return new Promise(resolve => {
        const id = ++nextDelay;
        const entry = { resolve, deadline: Date.now() + duration, timer: null };
        delays.set(id, entry);
        const complete = () => {
            const pending = delays.get(id);
            if (!pending) return;
            delays.delete(id);
            pending.resolve();
        };
        if (globalThis.document?.hidden && !delayUnsupported && typeof Worker === 'function') {
            try {
                if (!delayWorker) {
                    delayWorkerUrl = URL.createObjectURL(new Blob([
                        'onmessage = ({data}) => setTimeout(() => postMessage(data.id), data.delay);',
                    ], { type: 'application/javascript' }));
                    delayWorker = new Worker(delayWorkerUrl);
                    delayWorker.onmessage = ({ data }) => {
                        const pending = delays.get(data);
                        if (pending) {
                            clearTimeout(pending.timer);
                            delays.delete(data);
                            pending.resolve();
                        }
                    };
                    delayWorker.onerror = () => {
                        delayUnsupported = true;
                        cleanupDelayWorker();
                        // Fall back to setTimeout for remaining delay instead of collapsing waits to 0ms.
                        fallbackPendingDelaysToTimers();
                    };
                }
                delayWorker.postMessage({ id, delay: Math.max(1000, duration) });
                return;
            } catch {
                delayUnsupported = true;
                cleanupDelayWorker();
                fallbackPendingDelaysToTimers();
                return;
            }
        }
        entry.timer = setTimeout(complete, duration);
    });
}

export function disposeBackgroundDelays() {
    cleanupDelayWorker();
    for (const pending of delays.values()) {
        if (pending.timer != null) clearTimeout(pending.timer);
        pending.resolve();
    }
    delays.clear();
}

export function _resetBackgroundDelaySupportForTest() {
    disposeBackgroundDelays();
    delayUnsupported = false;
}

export function createBackgroundScheduler(action) {
    let disposed = false;
    let ticket = 0;
    let queued = false;
    let timer;
    let worker = null;
    let workerUrl = null;
    let workerUnavailable = false;
    let retryDeadline = 0;
    const channel = typeof MessageChannel === 'function' ? new MessageChannel() : null;

    const cleanupWorker = () => {
        worker?.terminate?.();
        worker = null;
        if (workerUrl) {
            URL.revokeObjectURL(workerUrl);
            workerUrl = null;
        }
    };

    const run = generation => {
        if (disposed || generation !== ticket) return;
        queued = false;
        retryDeadline = 0;
        action();
    };
    if (channel) channel.port1.onmessage = event => run(event.data);

    const request = () => {
        if (disposed || queued) return;
        queued = true;
        const generation = ticket;
        if (channel) channel.port2.postMessage(generation);
        else queueMicrotask(() => run(generation));
    };

    const ensureWorker = () => {
        if (worker || workerUnavailable || typeof Worker !== 'function') return worker;
        try {
            workerUrl = URL.createObjectURL(new Blob([`let timer;
                onmessage = ({data}) => {
                    clearTimeout(timer);
                    if (data.delay != null) timer = setTimeout(() => postMessage(data.ticket), data.delay);
                };`], { type: 'application/javascript' }));
            worker = new Worker(workerUrl);
            worker.onmessage = event => { if (event.data === ticket) request(); };
            worker.onerror = () => {
                workerUnavailable = true;
                cleanupWorker();
                if (!disposed && retryDeadline > 0) {
                    const remaining = Math.max(0, retryDeadline - Date.now());
                    timer = setTimeout(request, remaining);
                }
            };
        } catch {
            workerUnavailable = true;
            cleanupWorker();
        }
        return worker;
    };

    const cancel = () => {
        ticket++;
        queued = false;
        retryDeadline = 0;
        clearTimeout(timer);
        timer = undefined;
        worker?.postMessage?.({ ticket });
    };

    return {
        request,
        cancel,
        retry(delay = 200) {
            if (disposed) return;
            const duration = Math.max(0, Number(delay) || 0);
            clearTimeout(timer);
            retryDeadline = Date.now() + duration;
            if (globalThis.document?.hidden && ensureWorker()) {
                worker.postMessage({ ticket, delay: Math.max(1000, duration) });
            } else {
                timer = setTimeout(request, duration);
            }
        },
        dispose() {
            cancel();
            disposed = true;
            cleanupWorker();
            channel?.port1.close();
            channel?.port2.close();
        },
    };
}
