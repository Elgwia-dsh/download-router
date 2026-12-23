/**
 * 凭据脱敏（显示/历史/日志/面板/工具结果）。不用于解密或改写内部任务状态。
 * - URL：移除 userinfo 凭据；敏感查询键的值替换为 ***；普通 URL 原样返回（不改变路径/查询顺序）。
 * - 文本：替换其中的 http(s)/socks URL 与 Bearer/Basic 凭据片段。
 * - 对象：深度拷贝并脱敏敏感字段与 URL 字符串。
 */
export const REDACTED = '***';
const SENSITIVE_QUERY = /(token|secret|passw|passphrase|pwd|cookie|authorization|auth|signature|credential|session|key|(^|[_-])sig([_-]|$))/i;
const SENSITIVE_FIELD = /(password|passwd|passphrase|secret|token|authorization|cookie|credential|api[-_]?key|private[-_]?key|access[-_]?key|signature|session[-_]?id)/i;
const URL_IN_TEXT = /\b(?:https?|socks5h?|socks4):\/\/[^\s\"'`<>]+/gi;

export function redactUrl(raw) {
    if (typeof raw !== 'string' || raw === '') return raw;
    let u;
    try { u = new URL(raw); }
    catch {
        let s = raw.replace(/\/\/[^/@\s]+@/, '//***@');
        s = s.replace(/([?&][^=&#\s]*(?:token|secret|passw|pwd|cookie|auth|signature|credential|session|key|sig)[^=&#\s]*=)([^&#\s]*)/gi, '$1***');
        return s;
    }
    let changed = false;
    if (u.username !== '' || u.password !== '') { u.username = REDACTED; u.password = ''; changed = true; }
    const keys = [];
    for (const k of u.searchParams.keys()) if (SENSITIVE_QUERY.test(k)) keys.push(k);
    for (const k of new Set(keys)) { u.searchParams.set(k, REDACTED); changed = true; }
    if (u.hash && /(token|secret|key|sig|auth|password)=/i.test(u.hash)) { u.hash = '#***'; changed = true; }
    if (!changed) return raw;
    return u.toString();
}
export function redactText(text) {
    if (typeof text !== 'string' || text === '') return text;
    return text
        .replace(URL_IN_TEXT, (m) => redactUrl(m))
        .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]+/gi, '$1 ***');
}
export function redactDeep(value, seen = new WeakMap()) {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return /\b(?:https?|socks5h?|socks4):\/\//i.test(value) ? redactText(value) : value;
    if (typeof value !== 'object') return value;
    if (seen.has(value)) return '[circular]';
    seen.set(value, true);
    if (Array.isArray(value)) return value.map((v) => redactDeep(v, seen));
    const out = {};
    for (const [k, v] of Object.entries(value)) {
        if (SENSITIVE_FIELD.test(k) && (typeof v === 'string' || typeof v === 'number')) out[k] = REDACTED;
        else if (k === 'url' && typeof v === 'string') out[k] = redactUrl(v);
        else out[k] = redactDeep(v, seen);
    }
    return out;
}
