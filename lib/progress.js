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
 * @param {string} file 进度文件路径；空值返回空操作
 * @param {object} [initial] 初始字段
 * @returns {(patch?: object) => object}
 */
export function createProgressReporter(file, initial = {}) {
    if (!file) return () => ({ ...initial });
    let state = { ...initial, startedAt: initial.startedAt ?? Date.now(), updatedAt: Date.now() };
    let seq = 0;

    const write = (payload) => {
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

    return (patch = {}) => {
        state = { ...state, ...patch, updatedAt: Date.now() };
        write(state);
        return state;
    };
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
