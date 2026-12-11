/**
 * Pure YAML scalar, list, object, and HTTP header utilities.
 * Keeps quoted strings typed as strings and escapes control/YAML characters safely.
 */

function unescapeDoubleQuoted(raw) {
    let out = '';
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (ch === '\\' && i + 1 < raw.length) {
            const next = raw[++i];
            if (next === 'n') out += '\n';
            else if (next === 'r') out += '\r';
            else if (next === 't') out += '\t';
            else if (next === '"') out += '"';
            else if (next === '\\') out += '\\';
            else out += next;
        } else {
            out += ch;
        }
    }
    return out;
}

function unquoteScalar(raw) {
    const trimmed = String(raw ?? '').trim();
    if (trimmed.startsWith('"')) {
        let escaped = false;
        for (let i = 1; i < trimmed.length; i++) {
            const ch = trimmed[i];
            if (escaped) { escaped = false; continue; }
            if (ch === '\\') { escaped = true; continue; }
            if (ch === '"') {
                const rest = trimmed.slice(i + 1);
                if (!rest || /^\s+#.*$/.test(rest)) {
                    return { value: unescapeDoubleQuoted(trimmed.slice(1, i)), quoted: true };
                }
                break;
            }
        }
    }
    if (trimmed.startsWith("'")) {
        for (let i = 1; i < trimmed.length; i++) {
            if (trimmed[i] === "'") {
                if (trimmed[i + 1] === "'") { i++; continue; }
                const rest = trimmed.slice(i + 1);
                if (!rest || /^\s+#.*$/.test(rest)) {
                    return { value: trimmed.slice(1, i).replace(/''/g, "'"), quoted: true };
                }
                break;
            }
        }
    }
    // Strip inline YAML comments on unquoted scalars only when preceded by whitespace.
    const unquoted = trimmed.replace(/\s+#.*$/, '').trim();
    return { value: unquoted, quoted: false };
}

export function coerceScalar(v) {
    if (v === 'true') return true;
    if (v === 'false') return false;
    if (v === 'null' || v === '~' || v === '') return null;
    if (/^-?\d+$/.test(v)) return parseInt(v, 10);
    if (/^-?\d+\.\d+$/.test(v)) return parseFloat(v);
    return v;
}

/**
 * Parse a flat YAML list (`- item`) compatible with SillyTavern's `custom_exclude_body`.
 */
export function parseYamlList(text) {
    if (!text || typeof text !== 'string') return [];
    const out = [];
    for (const rawLine of text.replace(/\r\n?/g, '\n').split('\n')) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#') || !line.startsWith('-')) continue;
        const afterDash = line.slice(1).trim();
        if (!afterDash) continue;
        const { value } = unquoteScalar(afterDash);
        if (value) out.push(value);
    }
    return out;
}

/**
 * Parse flat `key: value` YAML lines.
 * Quoted strings stay strings (never coerced to numbers/booleans/null) and have
 * escape sequences decoded. Pass `{ coerce: false }` for HTTP headers.
 */
export function parseYamlObject(text, { coerce = true } = {}) {
    const out = {};
    if (!text || typeof text !== 'string') return out;
    for (const rawLine of text.replace(/\r\n?/g, '\n').split('\n')) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#') || !line.includes(':')) continue;
        const idx = line.indexOf(':');
        const rawKey = line.slice(0, idx).trim();
        const { value: key } = unquoteScalar(rawKey);
        if (!key) continue;
        const { value, quoted } = unquoteScalar(line.slice(idx + 1));
        out[key] = !quoted && coerce ? coerceScalar(value) : value;
    }
    return out;
}

function escapeDoubleQuoted(str) {
    return String(str)
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n')
        .replace(/\t/g, '\\t');
}

/**
 * Always emit a double-quoted, escape-safe YAML string (recommended for API keys/headers).
 */
export function formatYamlString(v) {
    return `"${escapeDoubleQuoted(v ?? '')}"`;
}

const AMBIGUOUS_SCALAR_RE = /^(?:true|false|null|~|-?\d+(?:\.\d+)?)$/i;
const SPECIAL_YAML_CHAR_RE = /[\s:#'"\\{}\[\],&*!|>%@`?\r\n\t]|^[-?]/;

/**
 * Format a scalar value safely for flat YAML output.
 * Backslashes, quotes, CR/LF/tabs, leading/trailing spaces, YAML indicators, and
 * ambiguous string literals are always escaped inside double quotes.
 */
export function formatScalar(v) {
    if (v === null || v === undefined) return 'null';
    if (typeof v === 'boolean' || typeof v === 'number') return String(v);
    const str = String(v);
    if (str === '' || str.trim() !== str || SPECIAL_YAML_CHAR_RE.test(str) || AMBIGUOUS_SCALAR_RE.test(str)) {
        return formatYamlString(str);
    }
    return str;
}

function sanitizeHeaderKey(key) {
    return String(key ?? '').replace(/[\r\n:]/g, '').trim();
}

/**
 * Merge an existing YAML header block with an extra header map using case-insensitive
 * deduplication. Keys listed in `protectedKeys` will NOT be overwritten or duplicated
 * when they already exist in `existingYaml`.
 */
export function mergeYamlHeaders(existingYaml, extra = {}, { protectedKeys = [] } = {}) {
    const protectedSet = new Set(protectedKeys.map(k => String(k).toLowerCase()));
    const entries = new Map(); // lowerKey -> { key, value }

    const parsed = parseYamlObject(existingYaml, { coerce: false });
    for (const [rawKey, rawVal] of Object.entries(parsed)) {
        const key = sanitizeHeaderKey(rawKey);
        if (!key) continue;
        const lower = key.toLowerCase();
        entries.set(lower, { key, value: String(rawVal ?? '') });
    }

    for (const [rawKey, rawVal] of Object.entries(extra || {})) {
        const key = sanitizeHeaderKey(rawKey);
        if (!key) continue;
        const lower = key.toLowerCase();
        if (protectedSet.has(lower) && entries.has(lower)) continue;
        const canonicalKey = entries.get(lower)?.key || key;
        entries.set(lower, { key: canonicalKey, value: String(rawVal ?? '') });
    }

    return [...entries.values()]
        .map(({ key, value }) => `${key}: ${formatScalar(value)}`)
        .join('\n');
}

/**
 * Serialize a plain header object into YAML using always-quoted string scalars.
 */
export function serializeYamlHeaders(headers = {}) {
    const entries = new Map();
    for (const [rawKey, rawVal] of Object.entries(headers || {})) {
        const key = sanitizeHeaderKey(rawKey);
        if (!key) continue;
        entries.set(key.toLowerCase(), { key, value: String(rawVal ?? '') });
    }
    return [...entries.values()]
        .map(({ key, value }) => `${key}: ${formatYamlString(value)}`)
        .join('\n');
}

export function serializeYamlList(items = []) {
    return [...items]
        .filter(item => typeof item === 'string' && item.trim())
        .map(item => `- ${formatScalar(item.trim())}`)
        .join('\n');
}
