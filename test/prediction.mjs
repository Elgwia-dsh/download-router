/**
 * Phase 1 预测器保守实现测试（纯函数，无网络/文件/真实时钟）。
 */
import assert from 'node:assert/strict';
import { estimate } from '../lib/prediction.js';

let pass = 0; let fail = 0;
function t(name, fn) { try { fn(); pass++; console.log('ok   ' + name); } catch (e) { fail++; console.log('FAIL ' + name + '\n     ' + (e?.stack || e)); } }

t('PR01 无 total/速度输入：返回不可估计 + confidence 0，auto 可回退后台', () => {
    const r = estimate({});
    assert.equal(r.totalSeconds, null);
    assert.equal(r.remainingSeconds, null);
    assert.equal(r.confidence, 0);
    assert.equal(r.model, 'ewma-v1');
    assert.deepEqual(r.inputsUsed, []);
    assert.equal(estimate({ totalBytes: 1000, probe: { kbps: 0 } }).totalSeconds, null);
});

t('PR02 仅 probe：使用保守速度换算，输出可解释 inputsUsed', () => {
    const r = estimate({ totalBytes: 1024 * 1024, probe: { kbps: 1024, ms: 1000 } });
    assert.ok(r.totalSeconds > 1.4 && r.totalSeconds < 1.6, String(r.totalSeconds));
    assert.equal(r.confidence, 0.38);
    assert.deepEqual(r.inputsUsed, ['probe.kbps']);
    assert.equal(r.remainingSeconds, r.totalSeconds);
});

t('PR03 history ewma + samples：置信度随样本量提高，下载进度只减 remaining 不减 total', () => {
    const base = estimate({ totalBytes: 10 * 1024 * 1024, history: { ewmaBytesPerSec: 1024 * 1024, samples: 12 } });
    assert.ok(base.confidence >= 0.7);
    assert.ok(base.inputsUsed.includes('history.ewmaBytesPerSec'));
    const half = estimate({ totalBytes: 10 * 1024 * 1024, downloadedBytes: 5 * 1024 * 1024, history: { ewmaBytesPerSec: 1024 * 1024, samples: 12 } });
    assert.equal(half.totalSeconds, base.totalSeconds);
    assert.ok(half.remainingSeconds < base.remainingSeconds);
    assert.ok(half.remainingSeconds > 0);
});

t('PR04 校验耗时/平均启动/重试开销被计入且不伪造加速', () => {
    const plain = estimate({ totalBytes: 8 * 1024 * 1024, probe: { kbps: 1024 } });
    const withVerify = estimate({ totalBytes: 8 * 1024 * 1024, probe: { kbps: 1024 }, history: { verifyBytesPerSec: 4 * 1024 * 1024, avgInitMs: 1000 } });
    assert.ok(withVerify.totalSeconds > plain.totalSeconds);
    assert.ok(withVerify.inputsUsed.includes('history.verifyBytesPerSec'));
    assert.ok(withVerify.inputsUsed.includes('history.avgInitMs'));
    const smallPlain = estimate({ totalBytes: 1024 * 1024, probe: { kbps: 1024 } });
    const withRetry = estimate({ totalBytes: 1024 * 1024, probe: { kbps: 1024 }, retryStats: { expectedRetries: 2 } });
    assert.ok(withRetry.totalSeconds > smallPlain.totalSeconds);
    assert.ok(withRetry.inputsUsed.includes('retryStats.expectedRetries'));
});

t('PR05 输入冻结/不 mutate，结果字段完整', () => {
    const input = Object.freeze({ totalBytes: 2048, probe: Object.freeze({ kbps: 10 }), history: Object.freeze({ samples: 1 }) });
    const r = estimate(input);
    assert.deepEqual(Object.keys(r).sort(), ['confidence', 'inputsUsed', 'model', 'remainingSeconds', 'totalSeconds']);
    assert.ok(r.totalSeconds !== null && r.confidence > 0);
    assert.equal(input.probe.kbps, 10);
});

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exitCode = fail ? 1 : 0;
