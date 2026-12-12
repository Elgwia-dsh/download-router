/**
 * download-router — 路径工具
 *
 * 单独成文件，是为了让 guard 与 permission 都能用，而不互相 import 成环。
 *
 *   realResolve —— 逐级向上找存在的祖先做 realpath，再拼回剩余部分；识破符号链接逃逸。
 *   isUnder     —— 判断 child 是否落在 root 内（Windows 不区分大小写）。
 */
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { platform } from 'node:os';

export const WIN = platform() === 'win32';

/** 逐级向上找存在的祖先做 realpath，再拼回剩余部分；用于识破符号链接逃逸。 */
export function realResolve(p) {
    let cur = resolve(p);
    const tail = [];
    for (let i = 0; i < 64; i++) {
        if (existsSync(cur)) {
            let real;
            try { real = realpathSync(cur); } catch { real = cur; }
            return tail.length ? join(real, ...tail.reverse()) : real;
        }
        const parent = dirname(cur);
        if (parent === cur) break;
        tail.push(basename(cur));
        cur = parent;
    }
    return resolve(p);
}

export function samePath(a, b) {
    return WIN ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function isUnder(child, root) {
    if (samePath(child, root)) return true;
    const prefix = root.endsWith(sep) ? root : root + sep;
    return WIN
        ? child.toLowerCase().startsWith(prefix.toLowerCase())
        : child.startsWith(prefix);
}

/** 去重并规范化一组根目录（保持输入顺序）。 */
export function dedupeRoots(list) {
    const out = [];
    const seen = new Set();
    for (const item of list ?? []) {
        if (typeof item !== 'string' || !item.trim()) continue;
        const abs = realResolve(item.trim());
        const key = WIN ? abs.toLowerCase() : abs;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(abs);
    }
    return out;
}