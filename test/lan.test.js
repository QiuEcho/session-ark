'use strict';
// 局域网同步的测试：在本机回环地址上开两个实例（「笔记本」和「mini」），模拟两台电脑。
// 只监听 127.0.0.1 能连到的随机端口，测完立即关掉。运行：npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const { Lan, normCode, safeRel } = require('../src/lan');

const DISC = 47000 + Math.floor(Math.random() * 900);

function make(name, extra = {}) {
  const peers = {};
  const events = [];
  const l = new Lan({
    id: crypto.randomBytes(16).toString('hex'), name, discPort: DISC, extraTargets: ['127.0.0.1'],
    peers: () => peers,
    savePeer: (id, info) => { peers[id] = { ...(peers[id] || {}), ...info }; },
    prepare: async () => ({ files: { codex: [['a.txt', 5, 1]] } }),
    fileOf: () => null,
    finish: async () => {},
    onEvent: ev => events.push(ev),
    ...extra,
  });
  return { l, peers, events };
}

test('配对码：4 位数字；全角数字、空格、横杠都行', () => {
  const { newCode } = require('../src/lan');
  const seen = new Set();
  for (let i = 0; i < 300; i++) { const c = newCode(); assert.match(c, /^\d{4}$/); seen.add(c); }
  assert.ok(seen.size > 250, '是随机的');
  assert.equal(normCode(' １２-3４ '), '1234');
  assert.equal(normCode('ab12'), '12');
  assert.ok(safeRel('codex/sessions/2026/a.jsonl'));
  for (const bad of ['', '../x', 'a/../../x', '/etc/passwd', 'a\\b', 'a//b', './a']) assert.ok(!safeRel(bad), bad);
});

test('「这台电脑」的地址里不列代理软件的虚拟网卡和自分配地址', () => {
  const { skipAddr } = require('../src/lan')._test;
  for (const ip of ['198.18.0.1', '198.19.255.2', '169.254.10.3']) assert.ok(skipAddr(ip), ip);
  for (const ip of ['192.168.1.5', '10.0.0.8', '172.16.3.4', '100.101.102.103', '198.180.0.1', '198.20.0.1']) assert.ok(!skipAddr(ip), ip);
});

test('搜索、配对、加密传文件；没配对或输错配对码都不行', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-lan-'));
  const file = path.join(dir, '数据.bin');
  const content = crypto.randomBytes(3 * 1024 * 1024 + 123); // 跨好几个加密块
  fs.writeFileSync(file, content);
  let finished = 0;
  const A = make('笔记本', {
    prepare: async () => ({ files: { codex: [['codex/数据.bin', content.length, 1]] } }),
    fileOf: (part, rel) => (part === 'codex' && rel === 'codex/数据.bin' ? file : null),
    finish: async (who, ok) => { finished++; lastOk = ok; },
  });
  let lastOk = null;
  const B = make('mini');
  try {
    await A.l.start();
    // 搜索
    const found = await B.l.discover(600);
    const a = found.find(f => f.id === A.l.o.id);
    assert.ok(a, '应该能找到笔记本');
    assert.equal(a.name, '笔记本');
    assert.equal(a.port, A.l.port);
    const host = '127.0.0.1', port = A.l.port;
    // 没在配对时不能配；不是 4 位数字的直接不行
    await assert.rejects(() => B.l.pair(host, port, '1234'), e => e.code === 'NO_PAIRING');
    await assert.rejects(() => B.l.pair(host, port, '12a'), e => e.code === 'BAD_CODE');
    // 配对码输错
    const { code } = A.l.beginPairing();
    assert.match(code, /^\d{4}$/);
    const wrong = String((Number(code) + 1) % 10000).padStart(4, '0');
    await assert.rejects(() => B.l.pair(host, port, wrong), e => e.code === 'BAD_CODE');
    assert.equal(Object.keys(A.peers).length, 0);
    assert.equal(Object.keys(B.peers).length, 0);
    // 输对（全角数字也行）
    const r = await B.l.pair(host, port, code.replace(/\d/g, d => String.fromCharCode(d.charCodeAt(0) + 0xFEE0)));
    assert.equal(r.name, '笔记本');
    assert.equal(A.peers[B.l.o.id].key, B.peers[A.l.o.id].key, '两边拿到同一把钥匙');
    assert.ok(A.events.some(e => e.type === 'paired'));
    // 配对码只能用一次
    await assert.rejects(() => B.l.pair(host, port, code), e => e.code === 'NO_PAIRING');
    const peer = { ...B.peers[A.l.o.id], host, port };
    // 打招呼、拿清单、下载
    const hello = await B.l.call(peer, 'hello');
    assert.equal(hello.name, '笔记本');
    await assert.rejects(() => B.l.download(peer, 'codex', 'codex/数据.bin', path.join(dir, 'x'), content.length), /请先开始同步/);
    const list = await B.l.call(peer, 'prepare');
    assert.deepEqual(list.files.codex[0][0], 'codex/数据.bin');
    const dst = path.join(dir, '收到', '数据.bin');
    const n = await B.l.download(peer, 'codex', 'codex/数据.bin', dst, content.length);
    assert.equal(n, content.length);
    assert.ok(fs.readFileSync(dst).equals(content));
    // 清单以外的文件、跳出去的路径：不给
    await assert.rejects(() => B.l.download(peer, 'codex', 'codex/别的.bin', path.join(dir, 'y'), 1), /没有这个文件/);
    await assert.rejects(() => B.l.download(peer, 'codex', '../数据.bin', path.join(dir, 'y'), 1), /路径不对/);
    await B.l.call(peer, 'finish', { ok: true });
    assert.equal(finished, 1);
    assert.equal(lastOk, true, '告诉这台对方拿完了');
    // 钥匙不对（冒充）：拒绝
    await assert.rejects(() => B.l.call({ ...peer, key: crypto.randomBytes(32).toString('base64') }, 'hello'), e => e.code === 'AUTH');
    // 没配对的电脑：拒绝
    const C = make('陌生电脑');
    await assert.rejects(() => C.l.call({ host, port, key: peer.key }, 'hello'), e => e.code === 'AUTH');
    // 重放：同一个请求原样再发一次，拒绝
    const { headers, payload } = B.l.signed(peer, '/api', { op: 'hello' });
    const send = () => new Promise((res, rej) => {
      const req = http.request({ host, port, path: '/api', method: 'POST', headers: { ...headers, 'content-length': payload.length } }, r2 => { r2.resume(); r2.on('end', () => res(r2.statusCode)); });
      req.on('error', rej); req.end(payload);
    });
    assert.equal(await send(), 200);
    assert.equal(await send(), 403);
  } finally {
    await A.l.stop(); await B.l.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('配对码输错 5 次就作废', async () => {
  const A = make('笔记本'), B = make('mini');
  try {
    await A.l.start();
    const { code } = A.l.beginPairing();
    const wrong = i => String((Number(code) + 1 + i) % 10000).padStart(4, '0');
    for (let i = 0; i < 5; i++) await assert.rejects(() => B.l.pair('127.0.0.1', A.l.port, wrong(i)), e => e.code === 'BAD_CODE');
    await assert.rejects(() => B.l.pair('127.0.0.1', A.l.port, code), e => e.code === 'NO_PAIRING', '作废以后输对也不行');
    assert.equal(Object.keys(A.peers).length, 0);
  } finally { await A.l.stop(); }
});

test('关掉以后就连不上了', async () => {
  const A = make('笔记本'), B = make('mini');
  await A.l.start();
  const port = A.l.port;
  await A.l.stop();
  await assert.rejects(() => B.l.ping('127.0.0.1', port), e => e.code === 'CONNECT');
  const found = await B.l.discover(400);
  assert.ok(!found.some(f => f.id === A.l.o.id));
});

/** 两台配好对，返回 B 用来找 A 的 peer。 */
async function paired(A, B) {
  await A.l.start();
  const { code } = A.l.beginPairing();
  await B.l.pair('127.0.0.1', A.l.port, code);
  return { ...B.peers[A.l.o.id], host: '127.0.0.1', port: A.l.port };
}

test('清单超过 1MB 也能拿到（分成好几块发）；挑选、「还在挑」、结束', async () => {
  const big = { files: { claude: Array.from({ length: 30000 }, (_, i) => [`projects/示例/${String(i).padStart(6, '0')}-会话.jsonl`, i, 1700000000000 + i]) }, catalog: { v: 1 } };
  assert.ok(Buffer.byteLength(JSON.stringify(big)) > 1.5 * 1024 * 1024, "清单比一块（1MB）大");
  let selArg = null, finishedOk = null;
  const A = make('笔记本', {
    prepare: async () => big,
    select: async (who, sel) => { selArg = sel; return { files: { codex: [], claude: [['a', 1, 1]] }, keep: null, full: false }; },
    finish: async (who, ok) => { finishedOk = ok; },
  });
  const B = make('mini');
  try {
    const peer = await paired(A, B);
    await assert.rejects(() => B.l.call(peer, 'select', { sel: {} }), /请先开始同步/);
    assert.deepEqual(await B.l.call(peer, 'keep'), { ok: false });
    const list = await B.l.call(peer, 'prepare');
    assert.equal(list.files.claude.length, 30000);
    assert.deepEqual(list.files.claude[29999], big.files.claude[29999]);
    assert.deepEqual(await B.l.call(peer, 'keep'), { ok: true }, '还在挑：告诉对方别结束');
    const r = await B.l.call(peer, 'select', { sel: { codex: { projects: ['p:x'] } } });
    assert.deepEqual(selArg, { codex: { projects: ['p:x'] } });
    assert.deepEqual(r.files.claude, [['a', 1, 1]]);
    await B.l.call(peer, 'finish', { ok: false });
    assert.equal(finishedOk, false, '对方取消了');
    assert.deepEqual(await B.l.call(peer, 'keep'), { ok: false });
  } finally { await A.l.stop(); await B.l.stop(); }
});

test('旧版本（8 位配对码）的电脑来配对：明确告诉它两边都要更新', async () => {
  const A = make('笔记本');
  try {
    await A.l.start();
    A.l.beginPairing();
    const res = await new Promise((resolve, reject) => {
      const payload = JSON.stringify({ id: crypto.randomBytes(16).toString('hex'), name: '旧电脑', nonce: crypto.randomBytes(16).toString('hex'), proof: 'ab' });
      const req = http.request({ host: '127.0.0.1', port: A.l.port, path: '/pair', method: 'POST', headers: { 'content-length': Buffer.byteLength(payload) } }, r => {
        let t = ''; r.on('data', c => { t += c; }); r.on('end', () => resolve({ status: r.statusCode, body: JSON.parse(t) }));
      });
      req.on('error', reject); req.end(payload);
    });
    assert.notEqual(res.status, 200);
    assert.equal(res.body.error.code, 'OLD_VERSION');
    assert.match(res.body.error.message, /更新/);
    assert.equal(Object.keys(A.peers).length, 0);
  } finally { await A.l.stop(); }
});

test('配对用的 SPAKE2：同一个配对码两边算出同一把钥匙；配对码不同就不同；不合法的数拒绝', () => {
  const pake = require('../src/pake');
  const salt = crypto.randomBytes(16).toString('hex');
  const a = pake.start('A', '0427', salt), b = pake.start('B', '0427', salt);
  assert.equal(pake.finish(a, b.hex), pake.finish(b, a.hex));
  const c = pake.start('B', '0428', salt);
  assert.notEqual(pake.finish(a, c.hex), pake.finish(c, a.hex));
  const { P } = pake._test;
  // 0、1、p-1、p 本身、p-2（不在那个子群里）、格式不对：都拒绝
  const hex = x => x.toString(16).padStart(512, '0');
  for (const bad of [hex(0n), hex(1n), hex(P - 1n), hex(P), hex(P - 2n), 'zz', '']) assert.throws(() => pake.finish(a, bad), /bad/);
  const ka = pake.keys({ idA: 'a', idB: 'b', salt, nonce: 'n', msgA: a.hex, msgB: b.hex, K: pake.finish(a, b.hex), w: a.w });
  const kb = pake.keys({ idA: 'a', idB: 'b', salt, nonce: 'n', msgA: a.hex, msgB: b.hex, K: pake.finish(b, a.hex), w: b.w });
  assert.ok(ka.Ke.equals(kb.Ke));
  assert.equal(ka.cA, kb.cA);
  assert.equal(ka.cB, kb.cB);
  assert.notEqual(ka.cA, ka.cB);
});
