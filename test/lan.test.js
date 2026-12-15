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
const { Lan, normCode, safeRel, planJobs, stageJobs } = require('../src/lan');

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

test('已配对电脑的备注：只留看得见的字、最多 24 个字；对方来拿备份时，这边显示备注', async () => {
  const { peerNote } = require('../src/lan');
  assert.equal(peerNote(null), '');
  assert.equal(peerNote('  书房的\n Mac\t mini \u202e '), '书房的 Mac mini');
  assert.equal(peerNote('\u0000\u200b\ufeff'), '');
  assert.equal(peerNote('一二三四五六七八九十'.repeat(3)), '一二三四五六七八九十'.repeat(2) + '一二三四');
  assert.equal(peerNote('😀'.repeat(30)), '😀'.repeat(24), '表情不会被切成半个');
  let who = null;
  const A = make('笔记本', { prepare: async w => { who = w; return { files: { codex: [] } }; } });
  const B = make('mini');
  try {
    const peer = await paired(A, B);
    await B.l.call(peer, 'prepare');
    assert.equal(who.name, 'mini', '没起备注：用它自己的名字');
    A.peers[B.l.o.id].note = '书房的 mini';
    await B.l.call(peer, 'prepare');
    assert.equal(who.name, '书房的 mini');
    assert.ok(A.events.some(e => e.type === 'serving' && e.peer.name === '书房的 mini'), '界面收到的事件里也是备注');
    assert.equal(A.peers[B.l.o.id].name, 'mini', '它自己的名字还留着');
  } finally { await A.l.stop(); await B.l.stop(); }
});

test('发到对方（3 版）：请对方来拿；对方知道是谁、挑了什么、从哪个地址来；对方出错原样告诉这边；旧版本明确拒绝', async () => {
  let got = null;
  const B = make('mini', { invite: async (who, req) => { got = { who, req }; return { ok: true, downloaded: 3 }; } });
  const A = make('笔记本');
  const C = make('旧电脑'); // 没有 invite：像 1.4 版
  try {
    await paired(A, B); // B 输入 A 的配对码：A 这边记下了 B，但不知道 B 的地址
    await B.l.start();
    const toB = { ...A.peers[B.l.o.id], host: '127.0.0.1', port: B.l.port };
    const hello = await A.l.call(toB, 'hello');
    assert.ok(hello.v >= 3, '对方能收「发到这台」');
    const sel = { claude: 'all', codex: { projects: ['p:x'], threads: ['t1'], global: false } };
    const r = await A.l.call(toB, 'invite', { sel, port: A.l.port });
    assert.deepEqual(r, { ok: true, downloaded: 3 }, '对方拿完才回话');
    assert.equal(got.who.id, A.l.o.id);
    assert.equal(got.who.name, '笔记本');
    assert.deepEqual(got.req.sel, sel);
    assert.equal(got.req.host, '127.0.0.1', '对方回过头来拿时用的地址：就是这边连过去的地址');
    assert.equal(got.req.port, A.l.port);
    await A.l.call(toB, 'invite', { sel: 'all', port: 'x' });
    assert.deepEqual(got.req.sel, {}, '挑选不是对象：当作空的');
    assert.equal(got.req.port, 0, '端口不对：当作没有');
    B.l.o.invite = async () => { const e = new Error('「mini」正在做别的任务，请等它做完再发。'); e.code = 'BUSY'; throw e; };
    await assert.rejects(() => A.l.call(toB, 'invite', { sel, port: A.l.port }), /正在做别的任务/);
    const toC = await paired(C, A);
    await assert.rejects(() => A.l.call(toC, 'invite', { sel, port: A.l.port }), /不支持/);
  } finally { await A.l.stop(); await B.l.stop(); await C.l.stop(); }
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

test('收文件：对方清单里的链接、重复的、不对的路径，都写不到临时文件夹外面', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-lan-jobs-'));
  try {
    const outside = path.join(root, '别处'); fs.mkdirSync(outside);
    const data = path.join(root, '备份库'); fs.mkdirSync(data);
    const staging = path.join(data, '.局域网接收-1.codexbak-part');
    const t = Date.now();
    const files = {
      claude: [
        ['projects/x', 0, t, outside], // 链接：Claude 部分不要
        ['projects/x/偷写.txt', 5, t], // 放在那个「链接」下面的文件：只会写进临时文件夹
        ['projects/p/a.jsonl', 5, t],
        ['projects/p/a.jsonl', 9, t], // 重复的：只要第一个
      ],
      codex: [
        ['codex/skills/a', 0, t, outside], // 下面还有文件的链接：不要
        ['codex/skills/a/偷写.md', 5, t],
        ['codex/sqlite', 0, t, outside], // 不在 Codex 的那几个文件夹里：不要
        ['codex/skills', 0, t, outside], // Codex 的文件夹本身：不要
        ['codex/skills/linked', 0, t, '/Users/nobody/某个项目/skill'], // 正常的链接：最后才建
        ['codex/skills/bad', 0, t, 123], // 链接写得不对：不要
        ['manifest.json', 5, t],
      ],
    };
    const jobs = planJobs(files, { staging, dataDir: data, codexDirs: ['sessions', 'skills'] });
    assert.deepEqual(jobs.map(j => `${j.part}:${j.rel}${j.link ? ' →' : ''}`),
      ['claude:projects/x/偷写.txt', 'claude:projects/p/a.jsonl', 'codex:codex/skills/a/偷写.md', 'codex:manifest.json', 'codex:codex/skills/linked →']);
    assert.equal(jobs.find(j => j.rel === 'projects/p/a.jsonl').size, 5, '重复的只要第一个');
    await stageJobs(jobs, staging, async j => fs.writeFileSync(j.stage, 'hello'));
    assert.deepEqual(fs.readdirSync(outside), [], '临时文件夹外面一个字都没写');
    assert.equal(fs.readFileSync(path.join(staging, 'projects', 'x', '偷写.txt'), 'utf8'), 'hello');
    assert.ok(fs.lstatSync(path.join(staging, 'projects', 'x')).isDirectory());
    assert.ok(fs.lstatSync(path.join(staging, 'Codex', 'codex', 'skills', 'linked')).isSymbolicLink());
    for (const bad of ['../x', '/etc/passwd', 'a/../../x', 'a\\b', '', 'a//b']) {
      assert.throws(() => planJobs({ claude: [[bad, 1, t]] }, { staging, dataDir: data }), e => e.code === 'BAD_REPLY', `不对的路径整个不收：${bad}`);
    }
    // 大小写不同的同一个文件夹（Mac 默认不分大小写）：先建了链接 B，再往 b 下面放东西 → 不会写到外面去
    const st2 = path.join(data, '.局域网接收-2.codexbak-part');
    const j2 = planJobs({ codex: [['codex/skills/B', 0, t, outside], ['codex/skills/b/c', 0, t, '/x']] }, { staging: st2, dataDir: data, codexDirs: ['skills'] });
    await stageJobs(j2, st2, async () => {}).catch(e => assert.equal(e.code, 'BAD_REPLY'));
    assert.deepEqual(fs.readdirSync(outside), [], '临时文件夹外面还是什么都没有');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('监听：端口被占了打不开，之后还能再开；两处同时打开只开一个', async () => {
  const blocker = http.createServer(() => {});
  await new Promise(r => blocker.listen(0, '127.0.0.1', r));
  const A = make('笔记本', { bindHost: '127.0.0.1' });
  try {
    await assert.rejects(() => A.l.start(blocker.address().port));
    assert.equal(A.l.running, false, '没打开就不算开着');
    const [p1, p2] = await Promise.all([A.l.start(), A.l.start()]);
    assert.ok(A.l.running && p1 > 0 && p1 === p2, '同时打开两次：同一个');
  } finally { await A.l.stop(); await new Promise(r => blocker.close(r)); }
});

test('对方来拿时说明是不是被请来的（发到对方）；没配对过的、名字是 __proto__ 的都认不出', async () => {
  const seen = [];
  const A = make('笔记本', { prepare: async (who, info) => { seen.push(info); return { files: { codex: [] } }; } });
  const B = make('mini');
  const X = make('坏人', { id: '__proto__' });
  try {
    const toA = await paired(A, B);
    await B.l.call(toA, 'prepare', { pushed: true });
    await B.l.call(toA, 'prepare', {});
    await B.l.call(toA, 'prepare', { pushed: 'yes' });
    assert.deepEqual(seen, [{ pushed: true }, { pushed: false }, { pushed: false }]);
    const fake = { host: '127.0.0.1', port: A.l.port, key: crypto.randomBytes(32).toString('base64') };
    await assert.rejects(() => X.l.call(fake, 'hello'), e => e.code === 'AUTH' && /还没有和你配对/.test(e.message));
  } finally { await A.l.stop(); await B.l.stop(); }
});
