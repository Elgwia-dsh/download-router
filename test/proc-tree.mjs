/**
 * 前置安全修复回归：内层命令超时终止整棵进程树（父进程 + 孙进程），
 * 防止超时后仍由孙进程占用文件/网络或继续写盘。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runToFiles } from '../lib/detect.js';
import { killProcessTree } from '../lib/proc.js';

const root = mkdtempSync(join(tmpdir(), 'dr-proc-tree-'));
const script = join(root, 'parent.cjs');
const pidFile = join(root, 'grandchild.pid');
const hbFile = join(root, 'heartbeat.txt');
writeFileSync(script, [
    "const { spawn } = require('node:child_process');",
    "const { writeFileSync } = require('node:fs');",
    "const pidFile = process.argv[2]; const hb = process.argv[3];",
    "const code = 'const fs=require(\"node:fs\"); const f=process.argv[1]; fs.appendFileSync(f,\"x\"); setInterval(()=>fs.appendFileSync(f,\"x\"),30);';",
    "const child = spawn(process.execPath, ['-e', code, hb], { stdio: 'ignore', windowsHide: true });",
    "writeFileSync(pidFile, String(child.pid));",
    "setInterval(() => {}, 1000);",
].join('\n'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function alive(pid) {
    try { process.kill(pid, 0); return true; }
    catch (e) { return e?.code === 'EPERM'; }
}

let pass = 0; let fail = 0;
const name = 'S22 runToFiles 超时终止整棵进程树：父与孙进程均停止写入';
try {
    const t0 = Date.now();
    const r = await runToFiles(process.execPath, [script, pidFile, hbFile], 1200);
    const elapsed = Date.now() - t0;
    assert.equal(r.code, -1, 'timeout should resolve with code -1');
    assert.match(r.err, /timeout/);
    assert.ok(elapsed < 6000, `timeout handling took ${elapsed}ms`);
    assert.equal(existsSync(pidFile), true, 'grandchild pid file should exist');
    const grandchildPid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
    await sleep(350);
    const size1 = existsSync(hbFile) ? readFileSync(hbFile).length : 0;
    assert.ok(size1 > 0, 'grandchild should have started writing before timeout');
    await sleep(500);
    const size2 = existsSync(hbFile) ? readFileSync(hbFile).length : 0;
    assert.equal(size2, size1, 'grandchild must stop writing after tree kill');
    assert.equal(alive(grandchildPid), false, `grandchild pid ${grandchildPid} should be dead`);
    pass++; console.log('ok   ' + name);
} catch (e) {
    fail++; console.log('FAIL ' + name + '\n     ' + (e?.stack || e));
} finally {
    if (existsSync(pidFile)) {
        try { const pid = Number(readFileSync(pidFile, 'utf8').trim()); if (pid > 0) killProcessTree(pid); } catch { /* noop */ }
    }
    rmSync(root, { recursive: true, force: true });
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exitCode = fail ? 1 : 0;
