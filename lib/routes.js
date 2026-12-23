/**
 * download-router — 路径表 / 目标分类 / 镜像映射
 *
 * 一条「路径」= 传输栈 + 是否走代理。tier 只是默认优先级，
 * 真正可用性由 detect 的 tools 决定（某台机器没有 aria2c 就不会出现 aria2 路径）。
 */
import { IS_WIN } from './config.js';

/* ───────────────────────── 目标分类 ───────────────────────── */

const DOMESTIC = [
    'aliyun.com', 'aliyuncs.com', 'tsinghua.edu.cn', 'ustc.edu.cn',
    '163.com', '126.net', 'npmmirror.com', 'taobao.com', 'tmall.com',
    'modelscope.cn', 'bilibili.com', 'bilivideo.com', 'hdslb.com', 'b23.tv',
    'gitee.com', 'qq.com', 'weixin.qq.com', 'gtimg.com',
    'baidu.com', 'bdstatic.com', 'huaweicloud.com', 'myhuaweicloud.com',
    'volcengine.com', 'byteimg.com', 'douyin.com', 'jd.com', '360.cn',
    'xiaomi.com', 'mi.com', 'zhihu.com', 'csdn.net',
];

const OVERSEAS = [
    'github.com', 'githubusercontent.com', 'githubassets.com', 'github.io',
    'pypi.org', 'pythonhosted.org', 'files.pythonhosted.org',
    'huggingface.co', 'hf.co', 'cdn-lfs.huggingface.co',
    'npmjs.org', 'npmjs.com', 'yarnpkg.com', 'nodejs.org', 'deno.land',
    'google.com', 'googleapis.com', 'gstatic.com', 'googlesource.com',
    'microsoft.com', 'windows.net', 'azureedge.net',
    'docker.com', 'docker.io', 'ghcr.io', 'quay.io',
    'cloudflare.com', 'jsdelivr.net', 'unpkg.com',
    'sourceforge.net', 'gitlab.com', 'bitbucket.org',
    'rust-lang.org', 'crates.io', 'golang.org', 'go.dev',
    'jetbrains.com', 'adoptium.net', 'oracle.com',
    'wikipedia.org', 'wikimedia.org', 'telegram.org', 'discord.com',
    'openai.com', 'anthropic.com', 'deepseek.com',
];

const VIDEO = ['bilibili.com', 'b23.tv', 'youtube.com', 'youtu.be', 'vimeo.com', 'douyin.com', 'ixigua.com'];

function hit(host, list) {
    const h = host.toLowerCase();
    return list.some((s) => h === s || h.endsWith('.' + s) || h.endsWith(s));
}

export function classify(url) {
    let host = '';
    try { host = new URL(url).hostname; } catch { /* 不是 URL */ }
    if (!host) return { kind: 'unknown', host: '' };
    if (hit(host, VIDEO)) return { kind: 'video', host };
    if (hit(host, DOMESTIC)) return { kind: 'domestic', host };
    if (hit(host, OVERSEAS)) return { kind: 'overseas', host };
    return { kind: 'overseas', host }; // 未知默认按境外（保守）
}

/* ───────────────────────── 路径表 ───────────────────────── */

export const ROUTES = [
    { id: 'node-direct', stack: 'node', proxy: false, tier: 1, label: 'node 直连' },
    { id: 'node-proxy', stack: 'node', proxy: true, tier: 1, label: 'node 代理' },
    { id: 'python-direct', stack: 'python', proxy: false, tier: 2, label: 'python 直连' },
    { id: 'python-proxy', stack: 'python', proxy: true, tier: 2, label: 'python 代理' },
    { id: 'curl-direct', stack: 'curl', proxy: false, tier: 3, label: 'curl 直连' },
    { id: 'curl-proxy', stack: 'curl', proxy: true, tier: 3, label: 'curl 代理' },
    { id: 'wget-direct', stack: 'wget', proxy: false, tier: 3, label: 'wget 直连' },
    { id: 'wget-proxy', stack: 'wget', proxy: true, tier: 3, label: 'wget 代理' },
    { id: 'aria2-direct', stack: 'aria2', proxy: false, tier: 3, label: 'aria2c 直连' },
    { id: 'aria2-proxy', stack: 'aria2', proxy: true, tier: 3, label: 'aria2c 代理' },
    { id: 'iwr-direct', stack: 'iwr', proxy: false, tier: 3, label: 'PowerShell 直连' },
    { id: 'iwr-proxy', stack: 'iwr', proxy: true, tier: 3, label: 'PowerShell 代理' },
    { id: 'bits', stack: 'bits', proxy: true, tier: 4, label: 'BITS' },
];

export const SPECIAL_ROUTES = [
    { id: 'ytdlp', stack: 'ytdlp', proxy: true, tier: 4, label: 'yt-dlp' },
    { id: 'git', stack: 'git', proxy: true, tier: 4, label: 'git' },
];

export function routeById(id) {
    return [...ROUTES, ...SPECIAL_ROUTES].find((r) => r.id === id) ?? null;
}

/**
 * 某条路径在当前环境里能不能用。
 * env 来自 detectAll：{ mode, proxy:{alive}, tools:{curl,python,...} }。
 */
export function routeUsable(route, env) {
    if (route.proxy && !env.proxy?.alive) return false;
    const t = env.tools ?? {};
    switch (route.stack) {
        case 'node': return true;
        case 'python': return Boolean(t.python);
        case 'curl': return Boolean(t.curl) && env.mode === 'full';
        case 'wget': return Boolean(t.wget);
        case 'aria2': return Boolean(t.aria2c);
        // PowerShell 栈走系统 TLS：沙箱降权下拿不到凭证，只在正常权限下可用。
        case 'iwr': return Boolean(t.pwsh || t.powershell) && env.mode === 'full';
        case 'bits': return IS_WIN && env.mode === 'full';
        case 'ytdlp': return Boolean(t.ytdlp);
        case 'git': return Boolean(t.git);
        default: return false;
    }
}

/**
 * 候选路径：按 tier 分组，组内按分类偏好（境外代理优先 / 境内直连优先）。
 */
export function planRoutes(url, env) {
    const cls = classify(url);
    const preferProxy = cls.kind !== 'domestic';
    const list = ROUTES.slice();
    // yt-dlp / git 不自动进候选：它们改变「下载」的含义（目录、合并分段），只由 --special 显式触发。

    const byTier = new Map();
    for (const r of list) {
        if (!routeUsable(r, env)) continue;
        const arr = byTier.get(r.tier) ?? [];
        arr.push(r);
        byTier.set(r.tier, arr);
    }
    for (const arr of byTier.values()) {
        arr.sort((a, b) => {
            const pa = a.proxy === preferProxy ? 0 : 1;
            const pb = b.proxy === preferProxy ? 0 : 1;
            return pa - pb;
        });
    }
    return {
        cls,
        tiers: [...byTier.entries()].sort((a, b) => a[0] - b[0]).map(([tier, routes]) => ({ tier, routes })),
    };
}

/* ───────────────────────── 镜像映射 ───────────────────────── */

/** GitHub 加速前缀（按顺序尝试）。 */
const GH_MIRRORS = ['https://ghfast.top/', 'https://gh-proxy.com/', 'https://ghproxy.net/'];

/**
 * 给一个 URL 生成镜像候选（不含原 URL）。
 * 只做确定安全的改写，映射不确定的不碰。
 */
export function mirrorCandidates(url) {
    const out = [];
    try {
        const u = new URL(url);
        const host = u.hostname;
        const full = u.toString();

        if (host === 'github.com' && /\/releases\/download\//.test(u.pathname)) {
            for (const m of GH_MIRRORS) out.push({ url: m + full, mirror: new URL(m).hostname });
        } else if (host === 'raw.githubusercontent.com') {
            for (const m of GH_MIRRORS) out.push({ url: m + full, mirror: new URL(m).hostname });
            out.push({ url: `https://raw.gitmirror.com${u.pathname}${u.search}`, mirror: 'gitmirror.com' });
        } else if (host === 'huggingface.co') {
            out.push({ url: `https://hf-mirror.com${u.pathname}${u.search}`, mirror: 'hf-mirror.com' });
        } else if (host === 'registry.npmjs.org') {
            out.push({ url: `https://registry.npmmirror.com${u.pathname}${u.search}`, mirror: 'npmmirror.com' });
        } else if (host === 'pypi.org' || host === 'files.pythonhosted.org') {
            // PyPI 的 wheel 路径镜像不一定一致，不自动改写；下 PyPI 包建议直接用镜像索引。
        }
    } catch { /* 非 URL */ }
    return out;
}

/** 基准测量用的固定靶（取 1 MB 即可，不依赖某台机器或某个版本号）。 */
export const BENCH_TARGETS = {
    overseas: 'https://speed.cloudflare.com/__down?bytes=1048576',
    domestic: 'https://registry.npmmirror.com/typescript/-/typescript-5.9.2.tgz',
};
