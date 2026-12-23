/**
 * download-router — 环境探测
 *
 * 目标：同一个包换台机器也能跑。所有可执行文件都「先配置、再 PATH、最后放弃」，
 * 不写死任何盘符或用户名目录。
 *
 * 探测本身不依赖管道：沙箱里 node 的 spawn(stdio:'pipe') 会 EPERM，
 * 所以统一用「输出重定向到临时文件」再读。
 */
import { spawn } from 'node:child_process';
import { existsSync, openSync, closeSync, readFileSync, unlinkSync, mkdirSync, statSync, readdirSync } from 'node:fs';
import { join, delimiter, isAbsolute } from 'node:path';
import { platform, homedir } from 'node:os';
import { IS_WIN, tempDir } from './config.js';
import { killProcessTree } from './proc.js';

/* ───────────────────────── 基础工具 ───────────────────────── */

/** 在 PATH 里找可执行文件（跨平台，不执行）。 */
export function whichSync(cmd) {
    if (!cmd) return null;
    if (isAbsolute(cmd) || cmd.includes('/') || cmd.includes('\\')) {
        return existsSync(cmd) ? cmd : null;
    }
    const exts = IS_WIN ? ['', '.exe', '.cmd', '.bat'] : [''];
    for (const dir of String(process.env.PATH || '').split(delimiter)) {
        if (!dir) continue;
        for (const ext of exts) {
            const p = join(dir, cmd + ext);
            try {
                if (statSync(p).isFile()) return p;
            } catch { /* 没权限或不存在 */ }
        }
    }
    return null;
}

/** 跑一个命令，stdout/stderr 重定向到文件（沙箱兼容），返回 {code,out,err}。 */
export function runToFiles(cmd, args, timeoutMs = 15000, cwd, env) {
    const dir = join(tempDir(), 'run');
    mkdirSync(dir, { recursive: true });
    const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const outFile = join(dir, `${stamp}.out`);
    const errFile = join(dir, `${stamp}.err`);
    return new Promise((resolve) => {
        let fo;
        let fe;
        try {
            fo = openSync(outFile, 'w');
            fe = openSync(errFile, 'w');
        } catch (e) {
            return resolve({ code: -1, out: '', err: String(e.message || e) });
        }
        let child;
        let settled = false;
        let timedOut = false;
        let hardTimer = null;
        const finish = (code, timeoutFlag) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            clearTimeout(hardTimer);
            try { closeSync(fo); } catch { /* noop */ }
            try { closeSync(fe); } catch { /* noop */ }
            let out = '';
            let err = '';
            try { out = readFileSync(outFile, 'utf8'); } catch { /* noop */ }
            try { err = readFileSync(errFile, 'utf8'); } catch { /* noop */ }
            try { unlinkSync(outFile); } catch { /* noop */ }
            try { unlinkSync(errFile); } catch { /* noop */ }
            resolve({ code, out, err: timeoutFlag ? `${err} (timeout)` : err });
        };
        // 到点先礼后兵：终止整棵进程树，最多再等 1.5 秒后交付超时结果。
        const timer = setTimeout(() => {
            timedOut = true;
            killProcessTree(child);
            hardTimer = setTimeout(() => finish(-1, true), 1500);
        }, timeoutMs);
        try {
            child = spawn(cmd, args, {
                stdio: ['ignore', fo, fe],
                windowsHide: true,
                cwd,
                ...(env && typeof env === 'object' ? { env: { ...process.env, ...env } } : {}),
                // POSIX 独立进程组，超时可 kill(-pid) 终结整棵树；Windows 用 taskkill /T。
                detached: !IS_WIN,
            });
        } catch (e) {
            settled = true;
            clearTimeout(timer);
            try { closeSync(fo); } catch { /* noop */ }
            try { closeSync(fe); } catch { /* noop */ }
            return resolve({ code: -1, out: '', err: String(e.message || e) });
        }
        child.on('exit', (code) => finish(timedOut ? -1 : code, timedOut));
        child.on('error', (e) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            clearTimeout(hardTimer);
            try { closeSync(fo); } catch { /* noop */ }
            try { closeSync(fe); } catch { /* noop */ }
            resolve({ code: -1, out: '', err: String(e.message || e) });
        });
    });
}

/* ───────────────────────── 单项探测 ───────────────────────── */

async function probeVersion(cmd, args) {
    if (!cmd) return { ok: false, cmd: null, version: '' };
    const r = await runToFiles(cmd, args, 8000);
    const text = `${r.out}\n${r.err}`.trim();
    return { ok: r.code === 0, cmd, version: text.split('\n')[0].slice(0, 80) };
}

/**
 * 找 Python 解释器。顺序：配置 → 常见命令名 → py 启动器。
 * 只认能 `-c "print(1)"` 的。
 */
export async function findPython(cfg) {
    if (cfg.python) {
        const v = await probeVersion(cfg.python, ['-c', 'import sys;print(sys.version.split()[0])']);
        if (v.ok) return { path: cfg.python, version: v.version };
    }
    const candidates = IS_WIN
        ? ['python', 'python3', 'py']
        : ['python3', 'python'];
    for (const name of candidates) {
        const p = whichSync(name);
        if (!p) continue;
        const args = name === 'py' ? ['-3', '-c', 'import sys;print(sys.version.split()[0])'] : ['-c', 'import sys;print(sys.version.split()[0])'];
        const v = await probeVersion(p, args);
        if (v.ok) return { path: p, version: v.version, launcherArgs: name === 'py' ? ['-3'] : [] };
    }
    return null;
}

/**
 * 找代理内核（mihomo / clash / sing-box）。只查配置与 PATH，不猜盘符。
 */
export function findProxyExe(cfg) {
    const configured = cfg.proxy?.exe;
    if (configured && existsSync(configured)) return configured;
    for (const name of ['mihomo', 'clash', 'clash-meta', 'sing-box', 'verge-mihomo']) {
        const p = whichSync(name);
        if (p) return p;
    }
    return null;
}

/** 找代理配置目录与订阅文件（配置优先，其次常见位置）。profiles/ 优先于根 config。 */
export function findProxyConfig(cfg) {
    const dirs = [];
    if (cfg.proxy?.configDir) dirs.push(cfg.proxy.configDir);
    dirs.push(join(homedir(), '.config', 'clash'));
    dirs.push(join(homedir(), '.config', 'mihomo'));
    for (const dir of dirs) {
        if (!existsSync(dir)) continue;
        if (cfg.proxy?.profile && existsSync(cfg.proxy.profile)) return { dir, profile: cfg.proxy.profile };
        const pdir = join(dir, 'profiles');
        if (existsSync(pdir)) {
            try {
                const files = readdirSync(pdir).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
                    .map((f) => ({ f, size: statSync(join(pdir, f)).size }))
                    .sort((a, b) => b.size - a.size);
                if (files.length) return { dir, profile: join(pdir, files[0].f) };
            } catch { /* noop */ }
        }
        for (const name of ['config.yml', 'config.yaml']) {
            const f = join(dir, name);
            if (existsSync(f)) return { dir, profile: f };
        }
    }
    return { dir: null, profile: null };
}

/* ───────────────────────── 汇总探测 ───────────────────────── */

let cache = { at: 0, platform: platform(), value: null };

export function clearDetectCache() {
    cache = { at: 0, platform: platform(), value: null };
}

/**
 * 环境快照：
 *   tools   —— 每条传输后端的可执行路径（null=不可用）
 *   python  —— {path, version}
 *   proxy   —— {url, alive, exe, configDir, profile}
 *   tls     —— {ok, status, err}   系统 TLS 栈（curl 能否走 https）
 *   os      —— 平台信息
 */
export async function detectAll(cfg, { force = false } = {}) {
    if (!force && cache.value && Date.now() - cache.at < cfg.detectTtlSeconds * 1000 && cache.platform === platform()) {
        return cache.value;
    }

    const resolveCmd = (configured, names) => {
        if (configured) {
            const p = whichSync(configured);
            if (p) return p;
        }
        for (const n of names) {
            const p = whichSync(n);
            if (p) return p;
        }
        return null;
    };

    const curl = resolveCmd(cfg.curl, IS_WIN ? ['curl', 'curl.exe'] : ['curl']);
    const wget = resolveCmd(cfg.wget, IS_WIN ? ['wget', 'wget.exe'] : ['wget']);
    const aria2c = resolveCmd(cfg.aria2c, IS_WIN ? ['aria2c', 'aria2c.exe'] : ['aria2c']);
    const pwsh = resolveCmd(cfg.pwsh, IS_WIN ? ['pwsh', 'pwsh.exe'] : ['pwsh']);
    const powershell = IS_WIN ? resolveCmd(cfg.powershell, ['powershell', 'powershell.exe']) : null;
    const ytdlp = resolveCmd(cfg.ytdlp, IS_WIN ? ['yt-dlp', 'yt-dlp.exe', 'ytdlp'] : ['yt-dlp', 'ytdlp']);
    const git = resolveCmd(cfg.git, IS_WIN ? ['git', 'git.exe'] : ['git']);
    const python = await findPython(cfg);
    const proxyExe = findProxyExe(cfg);
    const proxyCfg = findProxyConfig(cfg);

    const proxyUrl = cfg.proxy?.url || '';
    const proxyAlive = proxyUrl ? await tcpAlive(proxyUrl, 500) : false;

    const tools = { curl, wget, aria2c, pwsh, powershell, ytdlp, git, python: python?.path ?? null };

    // 系统 TLS 栈：curl 能走 https 就是 full 模式（沙箱降权后 Schannel 不可用）。
    let tls = { ok: false, status: 0, err: '' };
    if (curl) {
        const r = await runToFiles(curl, ['-sS', '-o', IS_WIN ? 'NUL' : '/dev/null', '-w', '%{http_code}', '--max-time', '8', 'https://example.com/'], 12000);
        const code = Number((r.out || '').trim());
        const err = (r.err || '').trim();
        const broken = /SEC_E_NO_CREDENTIALS|SSL connection could not|certificate|schannel:/i.test(err) && code === 0;
        tls = { ok: code >= 200 && code < 400 && !broken, status: code, err: err.slice(0, 200) };
    }

    const value = {
        at: new Date().toISOString(),
        os: { platform: platform(), arch: process.arch, win: IS_WIN },
        mode: tls.ok ? 'full' : 'sandbox',
        tools,
        python,
        proxy: {
            url: proxyUrl,
            alive: proxyAlive,
            exe: proxyExe,
            configDir: proxyCfg.dir,
            profile: proxyCfg.profile,
        },
        tls,
    };
    cache = { at: Date.now(), platform: platform(), value };
    return value;
}

export function tcpAlive(url, timeoutMs = 500) {
    return new Promise((resolve) => {
        let u;
        try { u = new URL(url); } catch { return resolve(false); }
        const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
        const host = u.hostname;
        // 用 node 自己的 net，不依赖外部命令
        import('node:net').then(({ connect }) => {
            const s = connect({ host, port });
            const done = (v) => { try { s.destroy(); } catch { /* noop */ } resolve(v); };
            s.setTimeout(timeoutMs, () => done(false));
            s.once('connect', () => done(true));
            s.once('error', () => done(false));
        }).catch(() => resolve(false));
    });
}