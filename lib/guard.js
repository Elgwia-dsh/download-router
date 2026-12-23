/**
 * download-router — 安全校验
 *
 * 两道闸，任何下载入口（CLI / 插件）都必须先过：
 *
 *   1. validateTarget / resolveTarget —— 下载地址只允许 http/https，拒绝环回、私网、
 *      链路本地与保留地址；resolveTarget 在真实运行路径解析全部 A/AAAA 并校验每个地址。
 *   2. validateDest —— 落盘路径规范化、解析符号链接后，必须落在允许的根目录内。
 *
 * validateTarget 保持同步（语法 + 字面量 IP 分类）以兼容库调用与既有测试；
 * 生产下载/探测使用 resolveTarget（可注入 lookup 供确定性测试，生产默认 DNS）。
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isIP, BlockList } from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';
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

/* ───────────────────────── CIDR / IP 分类 ───────────────────────── */

const BLOCKED_V4 = [
    ['0.0.0.0', 8, '0.0.0.0/8'],
    ['10.0.0.0', 8, '内网 10/8'],
    ['100.64.0.0', 10, 'CGNAT 100.64/10'],
    ['127.0.0.0', 8, '环回 127/8'],
    ['169.254.0.0', 16, '链路本地 169.254/16'],
    ['172.16.0.0', 12, '内网 172.16/12'],
    ['192.0.0.0', 24, '保留 192.0.0.0/24'],
    ['192.0.2.0', 24, '文档 192.0.2.0/24'],
    ['192.88.99.0', 24, '6to4 中继 192.88.99.0/24'],
    ['192.168.0.0', 16, '内网 192.168/16'],
    ['198.18.0.0', 15, '基准测试 198.18.0.0/15'],
    ['198.51.100.0', 24, '文档 198.51.100.0/24'],
    ['203.0.113.0', 24, '文档 203.0.113.0/24'],
    ['224.0.0.0', 4, '组播 224.0.0.0/4'],
    ['240.0.0.0', 4, '保留 240.0.0.0/4'],
    ['255.255.255.255', 32, '广播 255.255.255.255/32'],
];

function ipv4ToInt(s) {
    if (typeof s !== 'string') return null;
    const parts = s.split('.');
    if (parts.length !== 4) return null;
    let n = 0;
    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part)) return null;
        const v = Number(part);
        if (v > 255) return null;
        n = n * 256 + v;
    }
    return n >>> 0;
}

const BLOCKED_V4_NUM = BLOCKED_V4.map(([base, bits, label]) => {
    const mask = bits === 0 ? 0 : ((0xffffffff << (32 - bits)) >>> 0);
    return { base: (ipv4ToInt(base) & mask) >>> 0, mask, label };
});

function blockedIPv4Reason(addr) {
    const n = ipv4ToInt(addr);
    if (n === null) return null;
    for (const r of BLOCKED_V4_NUM) {
        if (((n & r.mask) >>> 0) === r.base) return r.label;
    }
    return null;
}

const BLOCKED_V6 = [
    ['::', 96, 'IPv4 兼容/未指定 ::/96'],
    ['64:ff9b::', 96, 'NAT64 64:ff9b::/96'],
    ['64:ff9b:1::', 48, '本地 NAT64 64:ff9b:1::/48'],
    ['100::', 64, '丢弃前缀 100::/64'],
    ['2001::', 32, 'Teredo 2001::/32'],
    ['2001:2::', 48, '基准测试 2001:2::/48'],
    ['2001:10::', 28, 'ORCHID 2001:10::/28'],
    ['2001:db8::', 32, '文档 2001:db8::/32'],
    ['2002::', 16, '6to4 2002::/16'],
    ['fc00::', 7, '唯一本地 fc00::/7'],
    ['fe80::', 10, '链路本地 fe80::/10'],
    ['fec0::', 10, '旧站点本地 fec0::/10'],
    ['ff00::', 8, '组播 ff00::/8'],
];

const v6Block = new BlockList();
for (const [addr, bits] of BLOCKED_V6) {
    try { v6Block.addSubnet(addr, bits, 'ipv6'); } catch { /* 节点版本差异时保持后续显式规则 */ }
}

function ipv6Bytes(addr) {
    let s = String(addr).toLowerCase();
    if (!s.includes(':') || s.includes('%')) return null;
    let tail = null;
    const lastColon = s.lastIndexOf(':');
    const tailStr = s.slice(lastColon + 1);
    if (tailStr.includes('.')) {
        const v4 = ipv4ToInt(tailStr);
        if (v4 === null) return null;
        tail = [(v4 >>> 24) & 255, (v4 >>> 16) & 255, (v4 >>> 8) & 255, v4 & 255];
        s = s.slice(0, lastColon + 1) + '0:0';
    }
    const parts = s.split('::');
    if (parts.length > 2) return null;
    const head = parts[0] ? parts[0].split(':') : [];
    const rest = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
    const explicit = [...head, ...rest];
    if (explicit.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
    if (parts.length === 1 && explicit.length !== 8) return null;
    if (explicit.length > 8) return null;
    const missing = 8 - explicit.length;
    const full = parts.length === 2
        ? [...head, ...Array(missing).fill('0'), ...rest]
        : explicit;
    if (full.length !== 8) return null;
    const bytes = [];
    for (const g of full) {
        const v = parseInt(g, 16);
        bytes.push((v >> 8) & 255, v & 255);
    }
    if (tail) {
        bytes[12] = tail[0]; bytes[13] = tail[1]; bytes[14] = tail[2]; bytes[15] = tail[3];
    }
    return bytes;
}

function mappedIPv4FromBytes(bytes) {
    if (!bytes) return null;
    for (let i = 0; i < 10; i++) if (bytes[i] !== 0) return null;
    if (bytes[10] !== 0xff || bytes[11] !== 0xff) return null;
    return `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`;
}

function blockedIPv6Reason(addr) {
    const bytes = ipv6Bytes(addr);
    if (!bytes) return null;
    const mapped = mappedIPv4FromBytes(bytes);
    if (mapped) {
        const bad4 = blockedIPv4Reason(mapped);
        return bad4 ? `IPv4 映射 ${mapped}：${bad4}` : null;
    }
    if (v6Block.check(addr.toLowerCase(), 'ipv6')) {
        for (const [base, bits, label] of BLOCKED_V6) {
            const one = new BlockList();
            try { one.addSubnet(base, bits, 'ipv6'); } catch { continue; }
            if (one.check(addr.toLowerCase(), 'ipv6')) return label;
        }
        return 'IPv6 特殊用途/私网段';
    }
    return null;
}

/** 判断一个 IP 字面量是否属于禁止连接的特殊用途段；返回原因或 null。 */
export function blockedIPReason(address) {
    const family = isIP(String(address));
    if (family === 4) return blockedIPv4Reason(address);
    if (family === 6) return blockedIPv6Reason(address);
    return null;
}

/* ───────────────────────── URL 校验 ───────────────────────── */

/**
 * 同步目标校验：语法 + 协议 + 字面量 IP 分类（兼容既有库调用/单测）。
 * 真实下载路径还必须经过 resolveTarget：解析 A/AAAA 并校验每个地址。
 */
export function validateTarget(rawUrl, { allowPrivateHosts = false } = {}) {
    if (!rawUrl) return { ok: false, reason: '缺少 URL' };
    let u;
    try { u = new URL(String(rawUrl)); } catch { return { ok: false, reason: '不是合法的 URL' }; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        return { ok: false, reason: `只允许 http/https，收到 ${u.protocol}` };
    }
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (!host) return { ok: false, reason: '缺少主机名' };
    if (!allowPrivateHosts && (host === 'localhost' || host.endsWith('.localhost'))) {
        return { ok: false, reason: '拒绝 localhost' };
    }
    const family = isIP(host);
    if (family && !allowPrivateHosts) {
        const bad = blockedIPReason(host);
        if (bad) return { ok: false, reason: `拒绝私网/保留地址（${bad}），需要时把 security.allowPrivateHosts 设为 true` };
    }
    return { ok: true, url: u.toString(), host };
}

function normalizeResolvedAddresses(raw) {
    const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    const out = [];
    const seen = new Set();
    for (const item of list) {
        const address = typeof item === 'string' ? item : item?.address;
        if (typeof address !== 'string' || !address) continue;
        const family = isIP(address);
        if (!family) continue;
        const key = family + ':' + address;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ address, family });
    }
    return out;
}

/**
 * 异步安全解析：解析全部 A/AAAA，逐个校验 CIDR，返回可绑定到连接的地址列表。
 * lookup 仅供测试注入；生产路径默认使用 Node DNS。解析失败/空结果一律拒绝（fail closed）。
 */
export async function resolveTarget(rawUrl, { allowPrivateHosts = false, lookup } = {}) {
    const base = validateTarget(rawUrl, { allowPrivateHosts });
    if (!base.ok) return base;
    const host = base.host;
    const family = isIP(host);
    let raw;
    if (family) {
        raw = [{ address: host, family }];
    } else {
        try {
            raw = typeof lookup === 'function'
                ? await lookup(host)
                : await dnsLookup(host, { all: true, verbatim: true });
        } catch (e) {
            return { ok: false, reason: `DNS 解析失败（${host}）：${String(e.message || e).slice(0, 120)}` };
        }
    }
    const addresses = normalizeResolvedAddresses(raw);
    if (!addresses.length) return { ok: false, reason: `DNS 解析无有效地址（${host}）` };
    if (!allowPrivateHosts) {
        for (const a of addresses) {
            const bad = blockedIPReason(a.address);
            if (bad) {
                return { ok: false, reason: `拒绝私网/保留地址（${host} → ${a.address}：${bad}），需要时把 security.allowPrivateHosts 设为 true` };
            }
        }
    }
    return { ok: true, url: base.url, host, addresses };
}

/**
 * 校验一次重定向目标（同步语法/字面量检查；兼容旧调用）。
 * 实际传输在每一跳调用 resolveTarget 做 DNS/CIDR 校验并用其地址绑定连接。
 */
export function validateRedirect(currentUrl, location, { allowPrivateHosts = false } = {}) {
    let next;
    try { next = new URL(String(location), String(currentUrl)).toString(); } catch {
        return { ok: false, reason: '不是合法的重定向地址' };
    }
    return validateTarget(next, { allowPrivateHosts });
}

/** 异步重定向校验：解析后的下一跳完整通过 DNS/CIDR 校验。 */
export async function resolveRedirect(currentUrl, location, opts = {}) {
    let next;
    try { next = new URL(String(location), String(currentUrl)).toString(); } catch {
        return { ok: false, reason: '不是合法的重定向地址' };
    }
    return resolveTarget(next, opts);
}

/**
 * 校验落盘路径。roots 省略（undefined/null）时退回 defaultRoots；传 [] 一律拒绝。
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

/** 同步组合校验（语法级；兼容旧库调用/单测；真实下载使用 checkDownloadResolved）。 */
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

/** 真实下载入口组合校验：DNS 解析 + 全地址 CIDR + 权限/落盘校验。 */
export async function checkDownloadResolved({ url, dest, security, permission, lookup } = {}) {
    const sec = security ?? {};
    const effectiveLookup = typeof lookup === 'function' ? lookup : (typeof sec.lookup === 'function' ? sec.lookup : undefined);
    const t = await resolveTarget(url, { allowPrivateHosts: Boolean(sec.allowPrivateHosts), lookup: effectiveLookup });
    if (!t.ok) return t;
    const w = writability(permission, sec);
    if (!w.ok) return { ok: false, blocked: true, code: 'permission', reason: w.reason };
    const d = validateDest(dest, w.roots);
    if (!d.ok) return { ok: false, blocked: true, code: 'dest', ...d };
    return { ok: true, url: t.url, host: t.host, addresses: t.addresses, path: d.path, root: d.root };
}

export { isUnder, realResolve };
