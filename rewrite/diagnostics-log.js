// Display-only, bounded diagnostics. No storage, timers or request interception.
const LIMIT = 10;
const MIN_SECRET_LENGTH = 4;

export function safeRewriteError(value, secrets = []) {
    let text = String(value || '未知错误');
    const masks = [...new Set(
        (Array.isArray(secrets) ? secrets : [])
            .filter(item => typeof item === 'string' && item.trim().length >= MIN_SECRET_LENGTH)
            .map(item => item.trim()),
    )].sort((a, b) => b.length - a.length);
    for (const mask of masks) {
        text = text.split(mask).join('[redacted]');
    }
    text = text
        .replace(/((?:^|[\r\n])\s*(?:set-cookie|cookie)\s*:\s*)[^\r\n]+/gi, '$1[redacted]')
        .replace(
            /((?:x-api-key|api[_-]?key|authorization|proxy[_-]?password|password|passwd|token|secret|set-cookie|cookie)["']?\s*[=:]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}]+)/gi,
            '$1[redacted]',
        )
        .replace(/\bBearer\s+[^\s,;"']+/gi, 'Bearer [redacted]')
        .replace(/\b(?:sk-[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, '[redacted]')
        .replace(/https?:\/\/[^\s<>"']+/gi, url => {
            try { const parsed = new URL(url); return parsed.origin + parsed.pathname; }
            catch { return '[url]'; }
        });
    return text.slice(0, 4000);
}

function compactError(error, secrets) {
    if (!error) return { message: '', stack: '' };
    const message = safeRewriteError(error.message || error, secrets).slice(0, 500);
    const stack = error.stack ? safeRewriteError(error.stack, secrets).slice(0, 3000) : '';
    return { message, stack: (stack.startsWith(message) ? stack : `${message}\n${stack}`.trim()).slice(0, 3000) };
}

export function createRewriteDiagnostics({ getSecrets = () => [] } = {}) {
    const records = [];
    const byId = new Map();
    function readSecrets() {
        try { return getSecrets() || []; }
        catch { return []; }
    }
    function trim() {
        while (records.length > LIMIT) {
            const removed = records.shift();
            if (byId.get(removed.rewriteId) === removed) byId.delete(removed.rewriteId);
        }
    }
    return {
        record(event) {
            if (!event || typeof event.rewriteId !== 'string') return;
            const id = event.rewriteId.slice(0, 100);
            const previous = byId.get(id);
            const error = compactError(event.error, readSecrets());
            const record = {
                rewriteId: id,
                outcome: ['pending', 'completed', 'stopped', 'cancelled', 'failed'].includes(event.outcome)
                    ? event.outcome : previous?.outcome || 'unknown',
                connectionName: String(event.connectionName || previous?.connectionName || '').slice(0, 160),
                model: String(event.model || previous?.model || '').slice(0, 180),
                updatedAt: new Date().toISOString(),
                automatic: typeof event.automatic === 'boolean' ? event.automatic : previous?.automatic,
                status: event.status ?? previous?.status ?? null,
                error: error.message || previous?.error || '',
                stack: error.stack || previous?.stack || '',
            };
            if (previous) {
                const index = records.indexOf(previous);
                if (index >= 0) records[index] = record;
                else records.push(record);
            } else records.push(record);
            byId.set(id, record);
            trim();
        },
        latest: () => records.at(-1) ?? null,
        getRecords: () => records.map(record => ({ ...record })),
        clear() { records.length = 0; byId.clear(); },
    };
}
