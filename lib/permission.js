/**
 * download-router — 权限天花板
 *
 * 下载与测速能写到哪里，以「宿主权限」为上限，而不是以谁的参数为上限：
 *
 *   1. 宿主解析出的策略（DSH 适配层从宿主的 sandboxPolicy 服务取，进程内取值，
 *      模型改不到它）—— config.permission；
 *   2. 独立 CLI 场景退回环境变量 DSH_PERMISSION_MODE / DSH_WORKSPACE_ROOT（还有
 *      DL_HOST_MODE / DL_HOST_ROOTS，供宿主在子进程里显式注入）。
 *
 * 三条铁律：
 *   · 只收不放 —— 配置文件、命令行参数、工具参数只能在宿主范围内收窄；
 *   · 落盘前必须有一份可用的天花板，给不出来就按 read-only 处理（fail closed）；
 *   · 测速（写基准）与下载（写文件）走同一套判定，不允许一条能写一条不能。
 *
 * 模式取值与 DSH 一致：read-only / workspace-write / danger-full-access。
 */
import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import { dedupeRoots, isUnder } from './paths.js';

const WIN = platform() === 'win32';

export const MODES = Object.freeze(['read-only', 'workspace-write', 'danger-full-access']);

const RANK = new Map([
    ['read-only', 0],
    ['workspace-write', 1],
    ['danger-full-access', 2],
]);

export const MODE_LABEL = Object.freeze({
    'read-only': '只读',
    'workspace-write': '只写工作区',
    'danger-full-access': '完整权限',
});

export function isMode(v) {
    return typeof v === 'string' && RANK.has(v);
}

/** 越宽松越大；未知按 -1，比只读还严。 */
export function rankOf(v) {
    return RANK.has(v) ? RANK.get(v) : -1;
}

/** 一条「按只读处理」的天花板，reason 里说明为什么。 */
export function blockedPermission(reason, source = 'unknown') {
    return { mode: 'read-only', writableRoots: [], unknown: true, reason, source };
}

/**
 * 把宿主给的策略（或配置里的 permission）规范成内部形状。
 * 接受 { mode, workspaceRoot, additionalWritableRoots | writableRoots, sessionId }。
 * 什么都不像就返回 null。
 */
export function normalizePermission(raw, source = 'host') {
    if (!raw || typeof raw !== 'object') return null;
    const mode = isMode(raw.mode) ? raw.mode : null;
    const roots = dedupeRoots([
        ...(Array.isArray(raw.writableRoots) ? raw.writableRoots : []),
        ...(Array.isArray(raw.additionalWritableRoots) ? raw.additionalWritableRoots : []),
        ...(typeof raw.workspaceRoot === 'string' ? [raw.workspaceRoot] : []),
    ]);
    if (!mode && roots.length === 0) return null;
    return {
        mode: mode ?? 'read-only',
        // 只读就是哪儿都不许写，根目录留着会骗人。
        writableRoots: (mode ?? 'read-only') === 'read-only' ? [] : roots,
        source: raw.source || source,
        ...(raw.sessionId ? { sessionId: String(raw.sessionId) } : {}),
        ...(raw.unknown ? { unknown: true, reason: raw.reason } : {}),
    };
}

/** 从环境变量读宿主权限（独立 CLI 的退化路径）。 */
export function fromEnv(env = process.env) {
    const mode = String(env.DL_HOST_MODE || env.DSH_PERMISSION_MODE || '').trim().toLowerCase();
    const roots = String(env.DL_HOST_ROOTS || env.DSH_WORKSPACE_ROOT || '')
        .split(/[;\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
    if (!isMode(mode) && roots.length === 0) return null;
    return normalizePermission({
        mode: isMode(mode) ? mode : 'read-only',
        writableRoots: roots,
        source: 'env',
    });
}

/**
 * 定出这次调用的天花板。
 *
 * @returns {{permission:object, canWrite:boolean, reason:string}}
 */
export function resolvePermission(cfg = {}, env = process.env) {
    const declared = normalizePermission(cfg?.permission, 'host');
    const envPermission = fromEnv(env);

    let permission;
    if (declared) permission = declared;
    else if (envPermission) permission = envPermission;
    else {
        const reason = '宿主没给权限策略（适配层未传 permission，环境里也没有 DSH_PERMISSION_MODE），按只读处理';
        return { permission: blockedPermission(reason), canWrite: false, reason };
    }

    // 环境里的启动默认更严时按更严的算：天花板只收不放。
    if (declared && envPermission && rankOf(envPermission.mode) < rankOf(permission.mode)) {
        permission = { ...permission, mode: envPermission.mode, source: `${permission.source}+env` };
    }

    if (permission.unknown) {
        return { permission, canWrite: false, reason: permission.reason || '宿主权限未知，按只读处理' };
    }
    if (permission.mode === 'read-only') {
        return { permission, canWrite: false, reason: '宿主权限是只读（read-only）：下载与测速都不落盘' };
    }
    if (permission.mode === 'workspace-write' && permission.writableRoots.length === 0) {
        return { permission, canWrite: false, reason: '宿主权限是只写工作区，但没给出可写根目录，按只读处理' };
    }
    return { permission, canWrite: true, reason: '' };
}

/**
 * 这次调用实际允许写入的根目录。
 *
 * danger-full-access：白名单（配置）+ 宿主可写根；没配白名单时才退到工作区 + 下载目录。
 * workspace-write  ：宿主可写根；配置里给了白名单就只取交集（配置只能收窄）。
 */
export function writeRoots(permission, security = {}) {
    if (!permission || permission.mode === 'read-only' || permission.unknown) return [];
    const base = dedupeRoots(permission.writableRoots ?? []);
    const declared = dedupeRoots(security?.allowedDestRoots ?? []);

    if (permission.mode === 'danger-full-access') {
        // 完整权限下白名单照样生效（宿主允许 ≠ 插件乱写）。
        if (declared.length) return declared;
        return dedupeRoots([...base, join(homedir(), 'Downloads')]);
    }
    // workspace-write：配置的根落在天花板外就丢掉；全丢光等于「什么都不许写」。
    if (declared.length === 0) return base;
    return declared.filter((r) => base.some((b) => isUnder(r, b)));
}

/** 能不能写、写到哪；checkDownload 与基准落盘都用它。 */
export function writability(permission, security) {
    if (!permission) return { ok: false, reason: '没有宿主权限信息，按只读处理' };
    if (permission.unknown) return { ok: false, reason: permission.reason || '宿主权限未知，按只读处理' };
    if (permission.mode === 'read-only') return { ok: false, reason: permission.reason || '宿主权限是只读：不落盘' };
    const roots = writeRoots(permission, security);
    if (roots.length === 0) {
        return { ok: false, reason: '宿主权限内没有可写根目录（security.allowedDestRoots 全在天花板之外）' };
    }
    return { ok: true, roots };
}

/**
 * 传输模式（env.mode = sandbox | full）也要跟着天花板走：
 * 只有宿主本来就是完整权限，才允许请求 full。
 */
export function clampTransportMode(requested, permission) {
    const want = requested === 'full' || requested === 'sandbox' ? requested : undefined;
    if (want === 'full' && permission?.mode !== 'danger-full-access') return 'sandbox';
    return want;
}

/** 给状态输出用的一句话描述。 */
export function describePermission(permission) {
    if (!permission) return '未知（按只读处理）';
    const label = MODE_LABEL[permission.mode] ?? permission.mode;
    const roots = permission.writableRoots?.length ? permission.writableRoots.join('；') : '无';
    const unknown = permission.unknown ? '（未知）' : '';
    return `${permission.mode}${unknown}（${label}，来源 ${permission.source}）｜可写根：${roots}`;
}

export { WIN };