/**
 * download-router — Phase 1 保守预测器（纯函数，不读文件/网络/时钟）。
 * 接口与 PREDICTION-ENGINE §7 一致；EWMA/路由统计/熔断/动态换线留到 Phase 2。
 * 当前只使用调用方传入的 totalBytes/probe/history；没有足够输入时返回低置信度/不可估计。
 */
function num(v) { return typeof v === 'number' && Number.isFinite(v) ? v : null; }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

export function estimate(input = {}) {
    const { totalBytes, downloadedBytes = 0, probe, history = {}, retryStats = {}, config = {} } = input;
    const pred = (config && config.prediction) || {};
    const inputsUsed = [];
    const total = num(totalBytes);
    const downloaded = Math.max(0, num(downloadedBytes) || 0);
    const histSpeed = num(history?.ewmaBytesPerSec);
    const probeKbps = num(probe?.kbps);
    const fallbackKbps = num(history?.baselineKbps);
    let speed = null;
    let confidence = 0.15;
    if (histSpeed !== null && histSpeed > 0) {
        speed = histSpeed;
        const samples = Math.max(0, Number(history?.samples) || 0);
        confidence = samples >= 10 ? 0.78 : (samples >= 3 ? 0.55 : 0.3);
        if (num(history?.cv) !== null && history.cv > 0.8) confidence *= 0.6;
        inputsUsed.push('history.ewmaBytesPerSec');
    } else if (probeKbps !== null && probeKbps > 0) {
        speed = probeKbps * 1024;
        confidence = 0.38;
        inputsUsed.push('probe.kbps');
    } else if (fallbackKbps !== null && fallbackKbps > 0) {
        speed = fallbackKbps * 1024;
        confidence = 0.12;
        inputsUsed.push('history.baselineKbps');
    }
    if (!(total !== null && total > 0) || !(speed !== null && speed > 0)) {
        return { totalSeconds: null, remainingSeconds: null, confidence: 0, inputsUsed, model: 'ewma-v1' };
    }
    const remainingBytes = Math.max(0, total - downloaded);
    const avgInitMs = num(history?.avgInitMs);
    const initSeconds = avgInitMs !== null && avgInitMs >= 0 ? avgInitMs / 1000 : 0;
    if (initSeconds > 0) inputsUsed.push('history.avgInitMs');
    const retryFactor = Math.max(1, 1 + (num(retryStats?.expectedRetries) || 0) * 0.25);
    if (retryFactor > 1) inputsUsed.push('retryStats.expectedRetries');
    // Conservative speed: uncertain sources get slower effective speed, never faster.
    const effective = Math.max(1024, speed * (confidence < 0.5 ? 0.7 : 0.85));
    let totalSeconds = initSeconds + (total / effective) * retryFactor;
    const verifyRate = num(history?.verifyBytesPerSec);
    if (verifyRate !== null && verifyRate > 0) {
        totalSeconds += total / verifyRate;
        inputsUsed.push('history.verifyBytesPerSec');
    }
    const remainingSeconds = initSeconds + (remainingBytes / effective) * retryFactor;
    return {
        totalSeconds: Math.round(totalSeconds * 1000) / 1000,
        remainingSeconds: Math.round(Math.max(0, remainingSeconds) * 1000) / 1000,
        confidence: clamp(Math.round(confidence * 1000) / 1000, 0, 1),
        inputsUsed,
        model: 'ewma-v1',
    };
}
