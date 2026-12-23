/**
 * 前置安全修复单测：完整 CIDR / IPv4 / IPv6，异步 DNS 解析，重定向目标校验。
 * 完全离线：使用可注入 lookup，不依赖公网 DNS。
 */
import assert from 'node:assert/strict';
import { validateTarget, resolveTarget, resolveRedirect, validateRedirect, blockedIPReason } from '../lib/guard.js';

let pass = 0; let fail = 0;
async function t(name, fn) {
    try { await fn(); pass++; console.log('ok   ' + name); }
    catch (e) { fail++; console.log('FAIL ' + name + '\n     ' + (e?.stack || e)); }
}

await t('S01 CIDR: IPv4 私网/保留/组播/文档/广播全段拒绝', () => {
    const bad = ['0.0.0.0', '0.1.2.3', '10.0.0.1', '100.64.0.1', '100.127.255.254', '127.0.0.1', '169.254.1.1', '172.16.0.1', '172.31.255.255', '192.0.0.8', '192.0.2.1', '192.88.99.1', '192.168.1.1', '198.18.0.1', '198.19.255.255', '198.51.100.7', '203.0.113.9', '224.0.0.1', '239.255.255.255', '240.0.0.1', '255.255.255.255'];
    for (const ip of bad) {
        assert.equal(validateTarget(`http://${ip}/a.bin`).ok, false, ip);
        assert.ok(blockedIPReason(ip), ip);
    }
    for (const ip of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '100.63.255.255', '100.128.0.1', '172.15.255.255', '172.32.0.1']) {
        assert.equal(blockedIPReason(ip), null, ip);
        assert.equal(validateTarget(`http://${ip}/a.bin`).ok, true, ip);
    }
});

await t('S02 CIDR: IPv6 链路本地 fe80::/10 全段、ULA、NAT64、6to4、Teredo、文档、组播拒绝', () => {
    const bad = ['::', '::1', 'fe80::1', 'fe90::1', 'febf::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', '64:ff9b::7f00:1', '64:ff9b:1::1', '2002:7f00:1::1', '2001::1', '2001:db8::1', '100::1', 'fec0::1'];
    for (const ip of bad) {
        const r = validateTarget(`http://[${ip}]/a.bin`);
        assert.equal(r.ok, false, ip);
        assert.ok(blockedIPReason(ip), ip);
    }
    for (const ip of ['2606:4700:4700::1111', '2001:4860:4860::8888']) {
        assert.equal(blockedIPReason(ip), null, ip);
        assert.equal(validateTarget(`http://[${ip}]/a.bin`).ok, true, ip);
    }
});

await t('S03 CIDR: IPv4-mapped IPv6 按内嵌 IPv4 判定，公网映射仍可放行', () => {
    const bad = ['::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:192.168.1.1', '::ffff:169.254.1.1'];
    for (const ip of bad) assert.equal(validateTarget(`http://[${ip}]/a.bin`).ok, false, ip);
    assert.equal(blockedIPReason('::ffff:127.0.0.1').includes('环回'), true);
    assert.equal(blockedIPReason('::ffff:8.8.8.8'), null);
    assert.equal(validateTarget('http://[::ffff:8.8.8.8]/a.bin').ok, true);
    assert.equal(validateTarget('http://[::ffff:127.0.0.1]/a.bin', { allowPrivateHosts: true }).ok, true);
});

await t('S04 resolveTarget: 解析全部 A/AAAA，任一地址落在禁止段即整目标拒绝', async () => {
    const pub = await resolveTarget('https://ok.test/a', { lookup: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ] });
    assert.equal(pub.ok, true);
    assert.equal(pub.addresses.length, 2);
    assert.equal(pub.host, 'ok.test');
    for (const bad of ['127.0.0.1', '10.0.0.1', 'fe90::1', '2002:7f00:1::1', '64:ff9b::7f00:1']) {
        const r = await resolveTarget('https://mix.test/a', { lookup: async () => [
            { address: '93.184.216.34', family: 4 },
            { address: bad, family: bad.includes(':') ? 6 : 4 },
        ] });
        assert.equal(r.ok, false, bad);
        assert.match(r.reason, /拒绝私网|DNS/);
    }
    const allowed = await resolveTarget('https://mix.test/a', {
        allowPrivateHosts: true,
        lookup: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    assert.equal(allowed.ok, true);
    assert.equal(allowed.addresses[0].address, '127.0.0.1');
});

await t('S05 resolveTarget: DNS 空结果/异常/非法地址一律 fail closed', async () => {
    assert.equal((await resolveTarget('https://x.test/a', { lookup: async () => [] })).ok, false);
    assert.equal((await resolveTarget('https://x.test/a', { lookup: async () => [{ address: 'not-an-ip' }] })).ok, false);
    const err = await resolveTarget('https://x.test/a', { lookup: async () => { throw new Error('ENOTFOUND'); } });
    assert.equal(err.ok, false);
    assert.match(err.reason, /DNS 解析失败/);
    assert.equal((await resolveTarget('ftp://x.test/a', { lookup: async () => [{ address: '93.184.216.34', family: 4 }] })).ok, false);
});

await t('S06 resolveRedirect: 公网 → 解析到私网的主机名被拦截，相对跳转正常', async () => {
    const from = 'https://example.com/start';
    const lookup = async (host) => host === 'evil.test'
        ? [{ address: '127.0.0.1', family: 4 }]
        : [{ address: '93.184.216.34', family: 4 }];
    assert.equal((await resolveRedirect(from, '/next', { lookup })).ok, true);
    assert.equal((await resolveRedirect(from, 'https://evil.test/x', { lookup })).ok, false);
    assert.equal((await resolveRedirect(from, 'file:///etc/passwd', { lookup })).ok, false);
    assert.equal(validateRedirect(from, 'http://[::ffff:10.0.0.1]/x', {}).ok, false);
});

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exitCode = fail ? 1 : 0;
