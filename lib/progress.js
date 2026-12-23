/**
 * download-router — 下载进度上报（可选）
 *
 * 只有在设置环境变量 `DL_PROGRESS_FILE` 时才写文件；没设置时所有函数都是空操作，
 * 不改变原有下载行为。进度文件是 JSON 快照，采用「临时文件 + 重命名」写入，
 * 读取方不会读到半截内容。
 *
 * 字段：
 *   phase  准备/探测/测速基准/下载/完成/失败
 *   url, dest, route, via, bytes, total, kbps, ok, error, updatedAt
 */
import { renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';

/**
 * 创建一个进度写函数。每次调用把 patch 合并到当前状态后落盘。
 *
 * 高频的字节/速度更新做节流（默认最多每 200ms 写一次盘），阶段、路线、
 * 成功/失败等关键变化立即落盘；flush() 强制写出最新状态，stop() 停掉待写定时器。
 * 这样 node 栈每个 data chunk 都回调进度时，不会变成每块一次同步写文件 + 重命名。
 *
 * @param {string} file 进度文件路径；空值返回空操作
 * @param {object} [initial] 初始字段
 * @param {{intervalMs?:number, now?:()=>number, setTimeoutImpl?:Function, clearTimeoutImpl?:Function}} [options]
 * @returns {(patch?: object) => object}
 */
export function createProgressReporter(file, initial = {}, options = {}) {
    const intervalMs = Number.isFinite(Number(options.intervalMs)) && Number(options.intervalMs) >= 0
        ? Number(options.intervalMs)
        : 200;
    const now = typeof options.now === 'function' ? options.now : () => Date.now();
    const setTimeoutImpl = typeof options.setTimeoutImpl === 'function' ? options.setTimeoutImpl : setTimeout;
    const clearTimeoutImpl = typeof options.clearTimeoutImpl === 'function' ? options.clearTimeoutImpl : clearTimeout;

    if (!file) {
        const noop = () => ({ ...initial });
        noop.flush = () => ({ ...initial });
        noop.stop = () => {};
        noop.getState = () => ({ ...initial });
        return noop;
    }

    let state = { ...initial, startedAt: initial.startedAt ?? now(), updatedAt: now() };
    let seq = 0;
    let timer = null;
    let lastWriteAt = 0;

    const write = (payload) => {
        lastWriteAt = now();
        const text = JSON.stringify(payload);
        try {
            const tmp = `${file}.${process.pid}.${seq++}.tmp`;
            writeFileSync(tmp, text, 'utf8');
            try {
                renameSync(tmp, file);
            } catch {
                // 某些文件系统不允许覆盖式重命名：退回直接写。
                try { unlinkSync(tmp); } catch { /* noop */ }
                writeFileSync(file, text, 'utf8');
            }
        } catch {
            try { writeFileSync(file, text, 'utf8'); } catch { /* 进度失败不影响下载 */ }
        }
    };

    const flush = () => {
        if (timer) {
            try { clearTimeoutImpl(timer); } catch { /* noop */ }
            timer = null;
        }
        write(state);
        return state;
    };

    const stop = () => {
        if (timer) {
            try { clearTimeoutImpl(timer); } catch { /* noop */ }
            timer = null;
        }
    };

    // 这些字段一变就立即落盘：插件面板靠它们切换阶段/路线/结果。
    const IMMEDIATE_KEYS = ['phase', 'ok', 'error', 'route', 'via', 'degraded', 'path', 'dest'];

    const reporter = (patch = {}) => {
        const prev = state;
        const next = { ...prev, ...patch };
        const at = now();
        next.updatedAt = at;
        state = next;

        const immediate = IMMEDIATE_KEYS.some(
            (key) => Object.prototype.hasOwnProperty.call(patch, key) && prev[key] !== next[key],
        );
        const elapsed = at - lastWriteAt;
        if (immediate || elapsed >= intervalMs) {
            flush();
            return state;
        }
        if (!timer) {
            const wait = Math.max(1, intervalMs - elapsed);
            timer = setTimeoutImpl(() => {
                timer = null;
                write(state);
            }, wait);
            if (timer && typeof timer.unref === 'function') timer.unref();
        }
        return state;
    };
    reporter.flush = flush;
    reporter.stop = stop;
    reporter.getState = () => ({ ...state });
    return reporter;
}

function fileSize(path) {
    try { return statSync(path).size; } catch { return 0; }
}

/**
 * 轮询输出文件 / .part 文件大小，计算瞬时速度并通过 report 上报。
 * 用于那些不会主动回调进度的传输栈（python / curl / wget / aria2 / iwr / bits）。
 * 返回 { stop() }；stop 时会做最后一次采样。
 */
export function startProgressWatcher({ dest, report, intervalMs = 200, filePath = dest } = {}) {
    if (!dest || typeof report !== 'function') return { stop() {} };
    const startedAt = Date.now();
    let lastBytes = 0;
    let lastAt = startedAt;
    let kbps = 0;
    let timer = null;

    const tick = () => {
        const bytes = Math.max(fileSize(filePath), fileSize(`${filePath}.part`));
        const now = Date.now();
        const dt = now - lastAt;
        if (dt >= 100) {
            const delta = bytes - lastBytes;
            if (delta >= 0) {
                const instant = delta / 1024 / (dt / 1000);
                kbps = kbps <= 0 ? instant : kbps * 0.6 + instant * 0.4;
                report({ bytes, kbps: Math.round(kbps * 10) / 10 });
            } else {
                // 文件被截断/重新开始（换路径重试）：重置速度估计，不报负数。
                kbps = 0;
                report({ bytes, kbps: 0 });
            }
            lastBytes = bytes;
            lastAt = now;
        }
        return bytes;
    };

    timer = setInterval(tick, Math.max(50, intervalMs));
    if (typeof timer.unref === 'function') timer.unref();

    return {
        stop() {
            if (timer) {
                clearInterval(timer);
                timer = null;
                tick();
            }
        },
    };
}
