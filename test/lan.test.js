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

test('配对码：只用好认的字符；大小写、横杠无所谓', () => {
  const { newCode } = require('../src/lan');
  for (let i = 0; i < 50; i++) assert.match(newCode(), /^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
  assert.equal(normCode(' ab3d-ef4h '), 'AB3DEF4H');
  assert.ok(safeRel('codex/sessions/2026/a.jsonl'));
  for (const bad of ['', '../x', 'a/../../x', '/etc/passwd', 'a\\b', 'a//b', './a']) assert.ok(!safeRel(bad), bad);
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
    finish: async () => { finished++; },
  });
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
    // 没在配对时不能配
    await assert.rejects(() => B.l.pair(host, port, 'AAAA-BBBB'), e => e.code === 'NO_PAIRING');
    // 配对码输错
    const { code } = A.l.beginPairing();
    await assert.rejects(() => B.l.pair(host, port, 'ZZZZ-ZZZZ'), e => e.code === 'BAD_CODE');
    assert.equal(Object.keys(A.peers).length, 0);
    // 输对（小写、不带横杠也行）
    const r = await B.l.pair(host, port, code.replace('-', '').toLowerCase());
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
    for (let i = 0; i < 5; i++) await assert.rejects(() => B.l.pair('127.0.0.1', A.l.port, 'ZZZZ-ZZZ' + i), e => e.code === 'BAD_CODE');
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
