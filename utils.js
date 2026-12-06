/**
 * Shared pure utilities with zero SillyTavern core dependencies.
 */

export function clonePlain(value) {
    if (value === undefined) return undefined;
    return typeof globalThis.structuredClone === 'function'
        ? globalThis.structuredClone(value)
        : JSON.parse(JSON.stringify(value));
}

export function fingerprint(text) {
    if (typeof text !== 'string') return null;
    let value = 2166136261;
    for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 16777619);
    return `${text.length}:${value >>> 0}`;
}

export function chatKey(ctx) {
    return `${ctx?.groupId ?? ''}|${ctx?.characterId ?? ''}|${ctx?.getCurrentChatId?.() ?? ''}`;
}

export const keyOf = chatKey;

export function messageInfo(message) {
    return {
        send_date: message.send_date,
        gen_started: message.gen_started,
        gen_finished: message.gen_finished,
        extra: clonePlain(message.extra ?? {}),
    };
}

/**
 * Clean upstream error payloads: strip full HTML error pages, normalize whitespace,
 * and preserve up to `limit` characters for expandable status display.
 */
export function briefError(text, limit = 4000) {
    let s = String(text ?? '').trim();
    if (!s) return '';
    if (/^\s*<(!doctype|html)/i.test(s)) {
        s = s.replace(/<script[\s\S]*?<\/script>/gi, '')
            .replace(/<style[\s\S]*?<\/style>/gi, '')
            .replace(/<[^>]+>/g, ' ');
    }
    s = s.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    return s.length > limit ? `${s.slice(0, limit)}…（已截断，共 ${s.length} 字符）` : s;
}
