/**
 * download-router — 安全校验
 *
 * 两道闸，任何下载入口（CLI / 插件）都必须先过：
 *
 *   1. validateTarget —— 下载地址只允许 http/https，默认拒绝环回、私网、
 *      链路本地与 CGNAT 地址，避免被当成打内网的跳板（SSRF）。
 *   2. validateDest   —— 落盘路径规范化、解析符号链接后，必须落在允许的
 *      根目录内；`../` 穿越、盘符跳转一律拒绝。
 *
 * 允许的根目录由 permission.js 定：宿主权限是上限，配置只能收窄。
 * 显式传 [] 表示「一个根都不许写」，不会退化成默认值。
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isIP } from 'node:net';
import { isUnder, realResolve } from './paths.js';
import { writability } from './permission.js';

/** 默认允许写入的根目录：只给不走宿主权限的库调用兜底。 */
export function defaultRoots() {
    const roots = [process.cwd(), join(homedir(), 'Downloads')];
    const extra = process.env.DL_ALLOWED_DEST_ROOTS;
    if (extra) {
        for (const part of extra.split(/[;\n]/)) {
            const p = part.trim();
            if (p) roots.push(p);
        }
    }
    return roots;
}

/**
 * 校验下载目标。
 * @returns {{ok:true, url:string, host:string} | {ok:false, reason:string}}
 */
export function validateTarget(rawUrl, { allowPrivateHosts = false } = {}) {
    if (!rawUrl) return { ok: false, reason: '缺少 URL' };
    let u;
    try { u = new URL(String(rawUrl)); } catch { return { ok: false, reason: '不是合法的 URL' }; }

    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        return { ok: false, reason: `只允许 http/https，收到 ${u.protocol}` };
    }

    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return { ok: false, reason: '缺少主机名' };

    if (host === 'localhost' || host.endsWith('.localhost')) {
        return { ok: false, reason: '拒绝 localhost' };
    }

    const family = isIP(host);
    if (family === 4) {
        if (!allowPrivateHosts) {
            const bad =
                /^127\./.test(host) ? '环回地址' :
                /^0\./.test(host) ? '0.0.0.0/8' :
                /^10\./.test(host) ? '内网 10/8' :
                /^169\.254\./.test(host) ? '链路本地 169.254/16' :
                /^172\.(1[6-9]|2\d|3[01])\./.test(host) ? '内网 172.16/12' :
                /^192\.168\./.test(host) ? '内网 192.168/16' :
                /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ? 'CGNAT 100.64/10' :
                null;
            if (bad) return { ok: false, reason: `拒绝私网/保留地址（${bad}），需要时把 security.allowPrivateHosts 设为 true` };
        }
    } else if (family === 6) {
        if (!allowPrivateHosts) {
            const v6 = host;
            const bad = v6 === '::1' ? '环回 ::1'
                : /^fe80:/.test(v6) ? '链路本地 fe80::/10'
                : /^f[cd]/.test(v6) ? '唯一本地 fc00::/7'
                : v6 === '::' ? '未指定地址 ::'
                : null;
            if (bad) return { ok: false, reason: `拒绝私网/保留地址（${bad}），需要时把 security.allowPrivateHosts 设为 true` };
        }
    }

    return { ok: true, url: u.toString(), host };
}

/**
 * 校验落盘路径。
 * roots 省略（undefined/null）时退回 defaultRoots；传 [] 则一律拒绝。
 * @returns {{ok:true, path:string, root:string} | {ok:false, reason:string}}
 */
export function validateDest(dest, roots) {
    if (!dest) return { ok: false, reason: '缺少落盘路径' };
    const abs = realResolve(dest);
    const source = Array.isArray(roots) ? roots : defaultRoots();
    const allow = source.map(realResolve);
    if (allow.length === 0) {
        return { ok: false, reason: '没有任何允许写入的根目录（宿主权限内没有可写位置）' };
    }
    const hit = allow.find((r) => isUnder(abs, r));
    if (!hit) {
        return {
            ok: false,
            reason: `落盘路径不在允许范围内：${abs}\n可用根目录：${allow.join('；')}\n（宿主权限是上限；需要收窄请配 security.allowedDestRoots）`,
        };
    }
    return { ok: true, path: abs, root: hit };
}

/**
 * 一次校验，返回 {ok, ...}；不通过时带 reason。
 * permission 是 resolvePermission(cfg) 解出的天花板；缺省即按只读处理（fail closed）。
 */
export function checkDownload({ url, dest, security, permission }) {
    const sec = security ?? {};
    const t = validateTarget(url, { allowPrivateHosts: Boolean(sec.allowPrivateHosts) });
    if (!t.ok) return t;

    const w = writability(permission, sec);
    if (!w.ok) return { ok: false, blocked: true, code: 'permission', reason: w.reason };

    const d = validateDest(dest, w.roots);
    if (!d.ok) return { ok: false, blocked: true, code: 'dest', ...d };
    return { ok: true, url: t.url, path: d.path, root: d.root };
}

export { isUnder, realResolve };