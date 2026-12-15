'use strict';
// Codex 备份内核的测试：在临时沙盒里模拟 Codex 的数据、换电脑、出错，不碰本机真实数据。
// 场景和 Python 版 Codex 备份工具的测试一一对应。运行：npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const C = require('../src/kernel/codex');

const warn = process.emitWarning; process.emitWarning = () => {};
const { DatabaseSync } = require('node:sqlite');
process.emitWarning = warn;

function sandbox() {
  const root = fs.mkdtempSync(path.join(__dirname, '沙盒-codex-'));
  return { root, data: path.join(root, '备份库'), cleanup: () => {
    for (const p of walkAll(root)) { try { if (!fs.lstatSync(p).isSymbolicLink()) fs.chmodSync(p, fs.statSync(p).isDirectory() ? 0o755 : 0o644); } catch { /* */ } }
    fs.rmSync(root, { recursive: true, force: true });
  } };
}
function walkAll(root) {
  const out = [];
  const st = (() => { try { return fs.lstatSync(root); } catch { return null; } })();
  if (!st) return out;
  if (!st.isDirectory()) return [root];
  for (const n of fs.readdirSync(root)) { const p = path.join(root, n); out.push(p); const s = fs.lstatSync(p); if (s.isDirectory()) out.push(...walkAll(p)); }
  return out;
}
/** root 下所有文件/链接的内容指纹。 */
function digest(root, skip = []) {
  const out = {};
  for (const p of walkAll(root)) {
    const rel = path.relative(root, p);
    if (skip.some(s => rel.endsWith(s))) continue;
    const s = fs.lstatSync(p);
    if (s.isSymbolicLink()) out[rel] = 'link:' + fs.readlinkSync(p);
    else if (s.isFile()) out[rel] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  }
  return out;
}
const noShm = d => Object.fromEntries(Object.entries(d).filter(([k]) => !k.endsWith('-shm')));

/** 一台电脑上的 ~/.codex，结构照着真实的 Codex 简化。 */
class FakeCodex {
  constructor(home, { version = 62, state = 'state_5.sqlite' } = {}) {
    this.home = home;
    this.state = path.join(home, state);
    fs.mkdirSync(home, { recursive: true });
    let db = new DatabaseSync(this.state);
    db.exec('pragma journal_mode=wal');
    db.exec('create table _sqlx_migrations(version integer primary key, description text)');
    const ins = db.prepare('insert into _sqlx_migrations values(?, ?)');
    for (let v = 1; v <= version; v++) ins.run(v, 'm');
    db.exec('create table threads(id text primary key, rollout_path text, updated_at integer, updated_at_ms integer, title text, name text, preview text, source text, archived integer)');
    db.close();
    db = new DatabaseSync(path.join(home, 'thread_history_1.sqlite'));
    db.exec('pragma journal_mode=wal');
    db.exec('create table thread_items(thread_id text, n integer, item_json text)');
    db.close();
    db = new DatabaseSync(path.join(home, 'logs_2.sqlite')); db.exec('create table logs(x)'); db.close();
    fs.mkdirSync(path.join(home, 'sqlite'));
    db = new DatabaseSync(path.join(home, 'sqlite', 'codex.db')); db.exec("create table kv(k, v); insert into kv values('a', 'b')"); db.close();
    this.write('.codex-global-state.json', JSON.stringify({ 'project-order': ['p1'] }));
    this.write('config.toml', 'model = "gpt"\n');
    this.write('auth.json', `{"token": "${path.basename(home)}"}`);
    this.write('installation_id', path.basename(home));
    this.write('plugins/cache/big.bin', 'x'.repeat(1000));
    this.write('memories/MEMORY.md', '- 记忆\n');
    this.write('skills/my-skill/SKILL.md', '技能');
    fs.symlinkSync('/Users/nobody/某个项目/skill', path.join(home, 'skills', 'linked'));
    this.write('sessions/2026/04/old.jsonl.zst', 'zst-bytes');
  }
  static at(home, state = 'state_5.sqlite') { const f = Object.create(FakeCodex.prototype); f.home = home; f.state = path.join(home, state); return f; }
  write(rel, text) { const p = path.join(this.home, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; }
  rollout(tid) { return path.join(this.home, 'sessions', '2026', '11', `rollout-${tid}.jsonl`); }
  /** 在会话 tid 里说一句话：追加聊天记录，更新会话表和聊天正文库。 */
  chat(tid, text, title = null, conn = null) {
    const r = this.rollout(tid);
    fs.mkdirSync(path.dirname(r), { recursive: true });
    fs.appendFileSync(r, JSON.stringify({ text }) + '\n');
    // 和真的 Codex 一样用当前时间；同一毫秒里连说几句也保证一句比一句晚（最多只比真实时间超前几毫秒）
    const ms = (FakeCodex.last = Math.max(Date.now(), (FakeCodex.last || 0) + 1));
    const c = conn || new DatabaseSync(this.state);
    const old = c.prepare('select title from threads where id = ?').get(tid);
    if (old) c.prepare('update threads set updated_at_ms = ?, updated_at = ? where id = ?').run(ms, Math.floor(ms / 1000), tid);
    else c.prepare('insert into threads values(?, ?, ?, ?, ?, ?, ?, ?, ?)').run(tid, r, Math.floor(ms / 1000), ms, title || text, null, text, 'vscode', 0);
    if (!conn) c.close();
    const h = new DatabaseSync(path.join(this.home, 'thread_history_1.sqlite'));
    h.prepare('insert into thread_items values(?, ?, ?)').run(tid, 0, text);
    h.close();
  }
  titles() { const c = new DatabaseSync(this.state, { readOnly: true }); try { return c.prepare('select title from threads').all().map(r => r.title).sort(); } finally { c.close(); } }
  items(tid) { const c = new DatabaseSync(path.join(this.home, 'thread_history_1.sqlite'), { readOnly: true }); try { return c.prepare('select item_json from thread_items where thread_id = ?').all(tid).map(r => r.item_json); } finally { c.close(); } }
}

const opts = (s, name, home, extra = {}) => ({ codexHome: home, dataDir: s.data, machine: { id: name, name }, platform: process.platform, ...extra });
const laptop = s => { const a = new FakeCodex(path.join(s.root, '笔记本', '.codex')); a.chat('t1', '项目一 第一句', '项目一'); a.chat('t2', '项目二 第一句', '项目二'); return a; };
const vault = s => path.join(s.data, 'Codex');
async function refused(s, home, fn, code) {
  const before = digest(home), dataBefore = digest(s.data);
  await assert.rejects(fn, e => (code ? e.code === code : true));
  assert.deepEqual(digest(home), before, '拒绝时不能改动 Codex 的数据');
  assert.deepEqual(digest(s.data), dataBefore, '拒绝时不能改动备份');
}

test('1 Codex 开着时备份：只读，拿到 -wal 里已提交的，不拿没提交的', async () => {
  const s = sandbox();
  try {
    const a = laptop(s);
    const w = new DatabaseSync(a.state); // 模拟 Codex 开着：连接不关，数据还在 -wal 里
    w.exec('pragma wal_autocheckpoint=0');
    a.chat('t3', '正在聊的', '项目三', w);
    w.exec('begin immediate');
    w.exec("insert into threads values('t9', '', 0, 0, '没提交的', null, 'x', 'vscode', 0)");
    assert.ok(fs.statSync(a.state + '-wal').size > 0);
    const before = digest(a.home);
    const r = await C.backup(opts(s, '笔记本', a.home));
    const after = digest(a.home);
    assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort(), '备份不能在 ~/.codex 里多出或少了文件');
    assert.deepEqual(noShm(after), noShm(before));
    w.exec('commit'); w.close();
    const saved = path.join(vault(s), 'codex');
    const c = new DatabaseSync(path.join(saved, 'state_5.sqlite'), { readOnly: true });
    assert.deepEqual(c.prepare('select title from threads').all().map(x => x.title).sort(), ['项目一', '项目三', '项目二']);
    assert.equal(c.prepare('pragma journal_mode').get().journal_mode, 'delete');
    c.close();
    for (const rel of ['auth.json', 'installation_id', 'logs_2.sqlite', 'plugins']) assert.ok(!fs.existsSync(path.join(saved, rel)), rel);
    assert.equal(fs.readlinkSync(path.join(saved, 'skills', 'linked')), '/Users/nobody/某个项目/skill');
    assert.ok(fs.existsSync(path.join(saved, 'sqlite', 'codex.db')));
    assert.ok(fs.existsSync(path.join(saved, 'sessions/2026/04/old.jsonl.zst')));
    assert.equal(r.visible, 3);
    assert.match(r.line, /左侧会话 3 条/);
  } finally { s.cleanup(); }
});

test('2 崩溃后留下 -wal、没有 -shm：备份不碰它', async () => {
  const s = sandbox();
  try {
    const a = laptop(s);
    const w = new DatabaseSync(a.state);
    w.exec('pragma wal_autocheckpoint=0');
    a.chat('t3', '崩溃前说的', '项目三', w);
    const crashed = path.join(s.root, '崩溃后', '.codex');
    fs.cpSync(a.home, crashed, { recursive: true, verbatimSymlinks: true, filter: p => !p.endsWith('-shm') });
    w.close();
    const before = digest(crashed);
    await C.backup(opts(s, '笔记本', crashed));
    assert.deepEqual(digest(crashed), before, '不能在 ~/.codex 里多出 -shm 之类的文件');
    const c = new DatabaseSync(path.join(vault(s), 'codex', 'state_5.sqlite'), { readOnly: true });
    assert.equal(c.prepare('select count(*) as n from threads').get().n, 3);
    c.close();
  } finally { s.cleanup(); }
});

test('3 备份从不丢旧内容：本机删掉的会话备份里还在，改过的设置旧的进旧版本', async () => {
  const s = sandbox();
  try {
    const a = laptop(s);
    const before = digest(a.home);
    await C.backup(opts(s, '笔记本', a.home));
    assert.deepEqual(digest(a.home), before, 'Codex 没开时备份，~/.codex 一个字节都不能变');
    const saved = path.join(vault(s), 'codex');
    const c = new DatabaseSync(a.state); c.exec("delete from threads where id = 't2'"); c.close();
    fs.unlinkSync(a.rollout('t2'));
    a.write('config.toml', 'model = "new"\n');
    a.chat('t1', '项目一 第二句');
    await C.backup(opts(s, '笔记本', a.home));
    assert.ok(fs.existsSync(path.join(saved, 'sessions/2026/11/rollout-t2.jsonl')), '本机删掉的会话，备份里照样留着');
    assert.deepEqual(FakeCodex.at(saved).titles(), ['项目一', '项目二']);
    const runs = fs.readdirSync(path.join(vault(s), '旧版本'));
    assert.equal(runs.length, 1);
    const old = path.join(vault(s), '旧版本', runs[0], 'codex');
    assert.equal(fs.readFileSync(path.join(old, 'config.toml'), 'utf8'), 'model = "gpt"\n');
    assert.equal(fs.readFileSync(path.join(saved, 'config.toml'), 'utf8'), 'model = "new"\n');
    assert.ok(!fs.existsSync(path.join(old, 'state_5.sqlite')), '合并结果包含旧库的全部内容：不用留旧库');
    assert.ok(!fs.existsSync(path.join(old, 'sessions/2026/11/rollout-t1.jsonl')), '只往后追加的聊天记录直接更新，不进旧版本');
    assert.match(fs.readFileSync(path.join(saved, 'sessions/2026/11/rollout-t1.jsonl'), 'utf8'), /第二句/);
  } finally { s.cleanup(); }
});

test('4 还原到从没用过 Codex 的电脑', async () => {
  const s = sandbox();
  try {
    const a = laptop(s);
    await C.backup(opts(s, '笔记本', a.home));
    const mini = path.join(s.root, 'mini', '.codex');
    const r = await C.applyRestore(opts(s, 'mini', mini));
    assert.ok(r.placed > 0);
    const b = FakeCodex.at(mini);
    assert.deepEqual(b.titles(), ['项目一', '项目二']);
    assert.deepEqual(b.items('t1'), ['项目一 第一句']);
    assert.ok(!fs.existsSync(path.join(mini, 'auth.json')));
    assert.equal(fs.readlinkSync(path.join(mini, 'skills', 'linked')), '/Users/nobody/某个项目/skill');
    const isDb = k => /\.(sqlite|db)$/.test(k);
    const files = d => Object.fromEntries(Object.entries(d).filter(([k]) => !isDb(k)));
    assert.deepEqual(files(digest(mini)), files(digest(path.join(vault(s), 'codex'))));
    assert.deepEqual(Object.keys(digest(mini)).filter(isDb).sort(), Object.keys(digest(path.join(vault(s), 'codex'))).filter(isDb).sort());
    b.chat('t3', 'mini 上新开的', '项目三');
    assert.deepEqual(b.titles(), ['项目一', '项目三', '项目二']);
  } finally { s.cleanup(); }
});

test('5 同步到已经用过 Codex 的电脑：两边的会话都在；撤销能完全拿回来', async () => {
  const s = sandbox();
  try {
    const a = laptop(s);
    await C.backup(opts(s, '笔记本', a.home));
    const m = new FakeCodex(path.join(s.root, 'mini 准备', '.codex'));
    m.chat('m1', 'mini 自己的会话', 'mini 自己的');
    const w = new DatabaseSync(m.state);
    w.exec('pragma wal_autocheckpoint=0');
    m.chat('m2', 'wal 里的会话', 'wal 里的', w);
    const final = path.join(s.root, 'mini', '.codex');
    fs.cpSync(m.home, final, { recursive: true, verbatimSymlinks: true, filter: p => !p.endsWith('-shm') });
    w.close();
    m.home = final; m.state = path.join(final, 'state_5.sqlite');
    m.write('config.toml', 'model = "mini 的设置"\n');
    assert.ok(fs.existsSync(m.state + '-wal'));
    const original = digest(m.home);
    const plan = await C.planRestore(opts(s, 'mini', m.home));
    assert.equal(plan.toAdd.length, 2);
    assert.equal(plan.mineOnly, 2);
    assert.equal(plan.afterCount, 4);
    assert.deepEqual(digest(m.home), original, '预览不能改动任何文件');
    const r = await C.applyRestore(opts(s, 'mini', m.home));
    assert.equal(r.added, 2);
    assert.deepEqual(m.titles(), ['mini 自己的', 'wal 里的', '项目一', '项目二'], '两边的会话都在');
    assert.deepEqual(m.items('m2'), ['wal 里的会话']);
    assert.deepEqual(m.items('t1'), ['项目一 第一句']);
    assert.ok(fs.existsSync(m.rollout('t1')) && fs.existsSync(m.rollout('m1')));
    assert.equal(fs.readFileSync(path.join(m.home, 'config.toml'), 'utf8'), 'model = "mini 的设置"\n', '本机的设置不动');
    assert.equal(fs.readFileSync(path.join(m.home, 'auth.json'), 'utf8'), '{"token": ".codex"}');
    assert.ok(fs.existsSync(path.join(m.home, 'plugins/cache/big.bin')));
    const kept = digest(r.aside);
    assert.ok('state_5.sqlite' in kept && 'state_5.sqlite-wal' in kept, '本机原来的库整份挪到了一边');
    m.chat('t1', '同步后说的');
    await C.undo(opts(s, 'mini', m.home));
    assert.deepEqual(noShm(digest(m.home)), noShm(original));
    assert.deepEqual(m.titles(), ['mini 自己的', 'wal 里的']);
  } finally { s.cleanup(); }
});

test('6 两台电脑来回同步：A 新建、B 接着聊、再回 A 接着聊', async () => {
  const s = sandbox();
  try {
    const lap = laptop(s);
    await C.backup(opts(s, '笔记本', lap.home));
    const mini = new FakeCodex(path.join(s.root, 'mini', '.codex'));
    mini.chat('b1', 'mini 自己早就有的', 'mini 老会话');
    await C.applyRestore(opts(s, 'mini', mini.home));
    mini.chat('t1', 'mini 上接着聊');
    mini.chat('t3', 'mini 上新开的', '项目三');
    await C.backup(opts(s, 'mini', mini.home));
    lap.chat('t2', '笔记本上聊项目二');
    await C.backup(opts(s, '笔记本', lap.home)); // 不再拦下：合并不会丢东西
    const plan = await C.planRestore(opts(s, '笔记本', lap.home));
    assert.deepEqual(plan.toAdd.map(t => t.title).sort(), ['mini 老会话', '项目三']);
    assert.deepEqual(plan.toUpdate.map(t => t.title), ['项目一']);
    await C.applyRestore(opts(s, '笔记本', lap.home));
    assert.deepEqual(lap.titles(), ['mini 老会话', '项目一', '项目三', '项目二']);
    assert.match(fs.readFileSync(lap.rollout('t1'), 'utf8'), /mini 上接着聊/);
    assert.match(fs.readFileSync(lap.rollout('t2'), 'utf8'), /笔记本上聊项目二/, '笔记本自己较新的那条不被换掉');
    assert.deepEqual(lap.items('t1').sort(), ['mini 上接着聊', '项目一 第一句'].sort());
    assert.deepEqual(lap.items('t3'), ['mini 上新开的']);
    lap.chat('t3', '笔记本上接着聊');
    await C.backup(opts(s, '笔记本', lap.home));
    await C.applyRestore(opts(s, 'mini', mini.home));
    assert.match(fs.readFileSync(mini.rollout('t3'), 'utf8'), /笔记本上接着聊/);
    assert.match(fs.readFileSync(mini.rollout('t2'), 'utf8'), /笔记本上聊项目二/);
    assert.deepEqual(mini.titles(), ['mini 老会话', '项目一', '项目三', '项目二']);
  } finally { s.cleanup(); }
});

test('7 Codex 正占着数据库时不还原', async () => {
  const s = sandbox();
  try {
    const a = laptop(s);
    await C.backup(opts(s, '笔记本', a.home));
    const m = new FakeCodex(path.join(s.root, 'mini', '.codex'));
    const holder = spawn(process.execPath, ['--no-warnings', '-e',
      "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.argv[1]);d.prepare('select 1 from threads').all();console.log('ok');setTimeout(()=>{},60000)", m.state],
    { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await new Promise(res => holder.stdout.once('data', res));
      const plan = await C.planRestore(opts(s, 'mini', m.home));
      assert.ok(plan.running.length > 0);
      await refused(s, m.home, () => C.applyRestore(opts(s, 'mini', m.home)), 'CODEX_RUNNING');
    } finally { holder.kill(); }
  } finally { s.cleanup(); }
});

test('8 版本：这台的 Codex 旧几个小版本也能同步（保持这台的格式）；这台更新（数据库换了编号）可以合', async () => {
  const s = sandbox();
  try {
    const a = new FakeCodex(path.join(s.root, '笔记本', '.codex'), { version: 63 });
    a.chat('t1', '新版本的会话', '新版本的');
    // 新版本多了一列；聊天记录库也有自己的迁移版本（真机上遇到过：这台 8、备份那台 10）
    let db = new DatabaseSync(a.state); db.exec("alter table threads add column client_id text; update threads set client_id = 'c1'"); db.close();
    const hist = (home, n, extra) => { const h = new DatabaseSync(path.join(home, 'thread_history_1.sqlite'));
      h.exec('create table _sqlx_migrations(version integer primary key, description text)');
      for (let v = 1; v <= n; v++) h.prepare('insert into _sqlx_migrations values(?, ?)').run(v, 'm');
      if (extra) h.exec('alter table thread_items add column client_id text');
      h.close(); };
    hist(a.home, 10, true);
    await C.backup(opts(s, '笔记本', a.home));
    const old = new FakeCodex(path.join(s.root, '旧版 mini', '.codex'), { version: 62 });
    old.chat('o1', 'mini 自己的', 'mini 自己的');
    hist(old.home, 8, false);
    const plan = await C.planRestore(opts(s, 'mini', old.home));
    assert.deepEqual(plan.olderLocal.map(x => [x.rel, x.mine, x.theirs]).sort(), [['state_5.sqlite', 62, 63], ['thread_history_1.sqlite', 8, 10]]);
    assert.deepEqual(plan.toAdd.map(t => t.title), ['新版本的']);
    await C.applyRestore(opts(s, 'mini', old.home));
    assert.deepEqual(old.titles(), ['mini 自己的', '新版本的']);
    assert.deepEqual(old.items('t1'), ['新版本的会话']);
    db = new DatabaseSync(old.state, { readOnly: true });
    try {
      assert.equal(db.prepare('select max(version) as v from _sqlx_migrations').get().v, 62, '版本号保持这台原来的');
      assert.ok(!db.prepare('pragma table_info(threads)').all().some(c => c.name === 'client_id'), '新版本才有的列不加');
    } finally { db.close(); }
    db = new DatabaseSync(path.join(old.home, 'thread_history_1.sqlite'), { readOnly: true });
    try { assert.equal(db.prepare('select max(version) as v from _sqlx_migrations').get().v, 8); } finally { db.close(); }
    assert.deepEqual((await C.planRestore(opts(s, 'mini', old.home))).toAdd, [], '合完以后没有要同步的了');
    const renamed = new FakeCodex(path.join(s.root, '新版 mini', '.codex'), { state: 'state_6.sqlite', version: 70 });
    renamed.chat('n1', '新版 mini 的', '新版 mini 的');
    await C.applyRestore(opts(s, 'mini2', renamed.home));
    assert.deepEqual(renamed.titles(), ['新版 mini 的', '新版本的']);
    assert.ok(!fs.existsSync(path.join(renamed.home, 'state_5.sqlite')), '不会多放一份旧编号的库');
  } finally { s.cleanup(); }
});

test('9 备份没做完或坏了就不还原', async () => {
  const s = sandbox();
  try {
    const a = laptop(s);
    await C.backup(opts(s, '笔记本', a.home));
    const m = new FakeCodex(path.join(s.root, 'mini', '.codex'));
    const marker = path.join(vault(s), '.备份中');
    fs.writeFileSync(marker, 'x');
    await refused(s, m.home, () => C.applyRestore(opts(s, 'mini', m.home)), 'INCOMPLETE');
    fs.unlinkSync(marker);
    const db = path.join(vault(s), 'codex', 'thread_history_1.sqlite');
    const raw = fs.readFileSync(db);
    raw.fill(0xff, 100, 4096);
    fs.writeFileSync(db, raw);
    await refused(s, m.home, () => C.applyRestore(opts(s, 'mini', m.home)), 'BAD_DB');
  } finally { s.cleanup(); }
});

test('10 还原到一半出错：全部放回原样', async () => {
  const s = sandbox();
  try {
    const a = laptop(s);
    a.write('generated_images/a.png', 'png');
    await C.backup(opts(s, '笔记本', a.home));
    const m = new FakeCodex(path.join(s.root, 'mini', '.codex'));
    m.chat('m1', 'mini 自己的会话', 'mini 自己的');
    const original = digest(m.home);
    fs.chmodSync(path.join(vault(s), 'codex', 'generated_images', 'a.png'), 0); // 复制到一半读不了
    await assert.rejects(() => C.applyRestore(opts(s, 'mini', m.home)), e => e.code === 'RESTORE_FAILED' && /已恢复成同步前的样子/.test(e.message));
    assert.deepEqual(noShm(digest(m.home)), noShm(original));
  } finally { s.cleanup(); }
});

test('11 预览和查看不写任何文件；没有还原过就没法撤销', async () => {
  const s = sandbox();
  try {
    const a = laptop(s);
    await C.backup(opts(s, '笔记本', a.home));
    const m = new FakeCodex(path.join(s.root, 'mini', '.codex'));
    const before = digest(m.home), dataBefore = digest(s.data);
    await C.planRestore(opts(s, 'mini', m.home));
    const st = await C.status(opts(s, 'mini', m.home));
    assert.equal(st.backup.visible, 2);
    assert.equal(st.threads.length, 2);
    assert.equal(st.live.visible, 0);
    assert.equal(st.history.length, 1);
    assert.deepEqual(digest(m.home), before);
    assert.deepEqual(digest(s.data), dataBefore);
    await refused(s, m.home, () => C.undo(opts(s, 'mini', m.home)), 'NO_RECORD');
  } finally { s.cleanup(); }
});

// 只在明确给出路径时才跑：ARK_TEST_PY_CODEX=<Python 版 Codex 备份工具的备份文件夹> npm test
const PY_CODEX = process.env.ARK_TEST_PY_CODEX;
test('12 能读 Python 版做的真实备份（只读）', { skip: !PY_CODEX && '没有设置 ARK_TEST_PY_CODEX' }, async () => {
  // 只读：status 只读 manifest、备份记录和 state 库（备份里的库是 delete 模式，只读打开不会产生任何文件）
  const data = path.resolve(PY_CODEX);
  const snap = () => [fs.readdirSync(data).sort(), fs.readdirSync(path.join(data, 'codex')).sort(), fs.readdirSync(path.join(data, 'codex', 'sqlite')).sort()];
  const before = snap();
  const st = await C.status({ codexVault: data, dataDir: '/nonexistent', codexHome: path.join(__dirname, '不存在的codex'), machine: { id: 'x', name: 'x' } });
  assert.ok(st.backup && st.backup.visible > 0);
  assert.equal(st.threads.length, st.backup.visible);
  assert.ok(st.history.some(e => e.kind === 'backup'));
  assert.deepEqual(snap(), before);
});

test('13 备份按类别统计：每个文件只算一类，加起来等于总数', async () => {
  const s = sandbox();
  try {
    const a = laptop(s);
    a.write('generated_images/a.png', 'png');
    a.write('AGENTS.md', '规则');
    await C.backup(opts(s, '笔记本', a.home));
    const st = await C.status(opts(s, '笔记本', a.home));
    const cats = Object.fromEntries(st.backup.categories.map(c => [c.key, c]));
    const saved = path.join(vault(s), 'codex');
    assert.equal(st.backup.categories.reduce((n, c) => n + c.files, 0), C.entries(saved).length);
    assert.equal(st.backup.bytes, C.treeSize(saved));
    assert.deepEqual(cats.list.items.map(i => i.name).sort(), ['.codex-global-state.json', 'state_5.sqlite']);
    assert.ok(cats.chat.items.some(i => i.name === 'thread_history_1.sqlite'));
    assert.ok(cats.chat.items.some(i => i.name === 'sessions/2026'));
    assert.deepEqual(cats.memory.items.map(i => i.name), ['memories/MEMORY.md']);
    assert.deepEqual(cats.skills.items.map(i => i.name).sort(), ['AGENTS.md', 'skills/linked', 'skills/my-skill']);
    assert.deepEqual(cats.config.items.map(i => i.name), ['config.toml']);
    assert.deepEqual(cats.media.items.map(i => i.name), ['generated_images/a.png']);
    assert.deepEqual(cats.other.items.map(i => i.name), ['sqlite/codex.db']);
  } finally { s.cleanup(); }
});

// ---------- 数据安全（2026-12-09 构建前检查后加的） ----------

const oldRuns = s => { const d = path.join(vault(s), '旧版本'); return fs.existsSync(d) ? fs.readdirSync(d).sort() : []; };

test('14 删掉的会话：删了以后没人再聊过就不同步（这台、新电脑都不加）；别的电脑上接着聊过就同步过来，是最新的那版', async () => {
  const s = sandbox();
  try {
    const a = laptop(s);
    await C.backup(opts(s, '笔记本', a.home));
    // mini 也同步了一份（两条都有）
    const mini = new FakeCodex(path.join(s.root, 'mini', '.codex'));
    await C.applyRestore(opts(s, 'mini', mini.home));
    // 笔记本上删掉「项目二」，再开一条新的
    const c = new DatabaseSync(a.state); c.exec("delete from threads where id = 't2'"); c.close();
    const h = new DatabaseSync(path.join(a.home, 'thread_history_1.sqlite')); h.exec("delete from thread_items where thread_id = 't2'"); h.close();
    fs.unlinkSync(a.rollout('t2'));
    a.chat('t3', '新开的', '项目三');
    await C.backup(opts(s, '笔记本', a.home));
    assert.deepEqual(FakeCodex.at(path.join(vault(s), 'codex')).titles(), ['项目一', '项目三', '项目二'], '备份里三条都在');
    // 删了以后没人动过：这台不加回来，预览里说明
    let plan = await C.planRestore(opts(s, '笔记本', a.home));
    assert.equal(plan.toAdd.length, 0);
    assert.deepEqual(plan.skippedDeleted.map(t => t.title), ['项目二']);
    let st = await C.status(opts(s, '笔记本', a.home));
    assert.equal(st.sync.toHere, 0, '状态里也不算「要同步过来」');
    await C.applyRestore(opts(s, '笔记本', a.home));
    assert.deepEqual(a.titles(), ['项目一', '项目三'], '删掉的没有回来');
    assert.ok(!fs.existsSync(a.rollout('t2')));
    // 新电脑上也不加
    const pc = path.join(s.root, 'pc', '.codex');
    await C.applyRestore(opts(s, 'pc', pc));
    assert.deepEqual(FakeCodex.at(pc).titles(), ['项目一', '项目三'], '删了以后没人动过的，新电脑上也没有');
    // mini 上一直留着（同步从来不删），在 mini 上接着聊「项目二」
    await C.applyRestore(opts(s, 'mini', mini.home));
    assert.deepEqual(mini.titles(), ['项目一', '项目三', '项目二'], 'mini 上原有的不会被删');
    mini.chat('t2', 'mini 上接着聊');
    await C.backup(opts(s, 'mini', mini.home));
    // 回到笔记本：删了以后有人接着聊过 → 同步过来，是 mini 上最新的那版
    plan = await C.planRestore(opts(s, '笔记本', a.home));
    assert.deepEqual(plan.toAdd.map(t => t.title), ['项目二']);
    assert.equal(plan.skippedDeleted.length, 0);
    st = await C.status(opts(s, '笔记本', a.home));
    assert.equal(st.sync.toHere, 1);
    await C.applyRestore(opts(s, '笔记本', a.home));
    assert.deepEqual(a.titles(), ['项目一', '项目三', '项目二']);
    assert.match(fs.readFileSync(a.rollout('t2'), 'utf8'), /mini 上接着聊/);
    assert.ok(a.items('t2').includes('mini 上接着聊'));
    // 笔记本上再删一次（新的一次删除）：之后没人动过，就又不同步了
    await C.backup(opts(s, '笔记本', a.home));
    const c2 = new DatabaseSync(a.state); c2.exec("delete from threads where id = 't2'"); c2.close();
    fs.unlinkSync(a.rollout('t2'));
    await C.backup(opts(s, '笔记本', a.home));
    plan = await C.planRestore(opts(s, '笔记本', a.home));
    assert.equal(plan.toAdd.length, 0, '再删一次：不再同步回来');
    assert.deepEqual(plan.skippedDeleted.map(t => t.title), ['项目二']);
  } finally { s.cleanup(); }
});

test('15 同一条会话两边都聊过：取较新的，另一边的那份不丢', async () => {
  const s = sandbox();
  try {
    const a = laptop(s);
    await C.backup(opts(s, '笔记本', a.home));
    const mini = new FakeCodex(path.join(s.root, 'mini', '.codex'));
    await C.applyRestore(opts(s, 'mini', mini.home));
    a.chat('t1', '笔记本版本');
    mini.chat('t1', 'mini 版本（更晚）');
    await C.backup(opts(s, 'mini', mini.home));
    await C.backup(opts(s, '笔记本', a.home));
    const saved = FakeCodex.at(path.join(vault(s), 'codex'));
    assert.ok(saved.items('t1').includes('mini 版本（更晚）'), '备份里是较新的 mini 版本');
    const r = await C.applyRestore(opts(s, '笔记本', a.home));
    assert.ok(a.items('t1').includes('mini 版本（更晚）'));
    assert.match(fs.readFileSync(a.rollout('t1'), 'utf8'), /mini 版本/);
    // 笔记本自己那份：整份在「还原前」里
    const aside = FakeCodex.at(r.aside);
    assert.ok(aside.items('t1').includes('笔记本版本'));
    assert.match(fs.readFileSync(path.join(r.aside, 'sessions/2026/11/rollout-t1.jsonl'), 'utf8'), /笔记本版本/);
  } finally { s.cleanup(); }
});

test('16 撤销时还原前的数据不全：什么都不动', async () => {
  const s = sandbox();
  try {
    const a = laptop(s);
    await C.backup(opts(s, '笔记本', a.home));
    const mini = new FakeCodex(path.join(s.root, 'mini', '.codex'));
    mini.chat('m1', 'mini 自己的', 'mini 项目');
    const r = await C.applyRestore(opts(s, 'mini', mini.home));
    fs.renameSync(path.join(r.aside, 'state_5.sqlite'), path.join(s.root, '被挪走的库'));
    await refused(s, mini.home, () => C.undo(opts(s, 'mini', mini.home)), 'ASIDE_MISSING');
    fs.renameSync(path.join(s.root, '被挪走的库'), path.join(r.aside, 'state_5.sqlite'));
    await C.undo(opts(s, 'mini', mini.home));
    assert.deepEqual(mini.titles(), ['mini 项目']);
  } finally { s.cleanup(); }
});

test('17 只能撤销最近一次还原', async () => {
  const s = sandbox();
  try {
    const a = laptop(s);
    await C.backup(opts(s, '笔记本', a.home));
    const mini = path.join(s.root, 'mini', '.codex');
    const r1 = await C.applyRestore(opts(s, 'mini', mini));
    FakeCodex.at(mini).chat('t3', 'mini 上新开的', '项目三');
    a.chat('t2', '笔记本上又聊了');
    await C.backup(opts(s, '笔记本', a.home));
    const r2 = await C.applyRestore(opts(s, 'mini', mini));
    await refused(s, mini, () => C.undo(opts(s, 'mini', mini), r1.run), 'NOT_LATEST');
    await C.undo(opts(s, 'mini', mini), r2.run);
    assert.deepEqual(FakeCodex.at(mini).titles(), ['项目一', '项目三', '项目二'], '撤销第二次：回到第二次还原前');
    await C.undo(opts(s, 'mini', mini), r1.run);
    assert.ok(!fs.existsSync(path.join(mini, 'state_5.sqlite')), '再撤销第一次：回到从没用过 Codex 的样子');
  } finally { s.cleanup(); }
});


test('18 别的电脑的路径换成这台的；左侧栏状态取并集', async () => {
  const s = sandbox();
  try {
    const a = laptop(s);
    a.write('.codex-global-state.json', JSON.stringify({ 'project-order': ['p1', 'pa'], 'thread-titles': { titles: { t1: '项目一' } }, 'electron-main-window-bounds': { w: 1 } }));
    await C.backup(opts(s, '笔记本', a.home));
    const mini = new FakeCodex(path.join(s.root, 'mini 的家', '.codex'));
    mini.write('.codex-global-state.json', JSON.stringify({ 'project-order': ['p1', 'pm'], 'electron-main-window-bounds': { w: 2 } }));
    mini.chat('m1', 'mini 的', 'mini 的');
    await C.applyRestore(opts(s, 'mini', mini.home));
    const c = new DatabaseSync(mini.state, { readOnly: true });
    const paths = c.prepare('select id, rollout_path from threads').all();
    c.close();
    for (const r of paths) assert.ok(r.rollout_path.startsWith(mini.home + path.sep), `${r.id} 的路径要在这台的 .codex 里：${r.rollout_path}`);
    const g = JSON.parse(fs.readFileSync(path.join(mini.home, '.codex-global-state.json'), 'utf8'));
    assert.deepEqual(g['project-order'], ['p1', 'pm', 'pa']);
    assert.deepEqual(g['thread-titles'], { titles: { t1: '项目一' } });
    assert.deepEqual(g['electron-main-window-bounds'], { w: 2 }, '这台自己的窗口位置等不动');
  } finally { s.cleanup(); }
});

test('19 合并数据库：会话整条取较新的，项目取较新的，普通表取并集，没主键的表不重复', () => {
  const s = sandbox();
  try {
    const M = require('../src/kernel/codexmerge');
    const mk = (p, rows) => {
      const d = new DatabaseSync(p);
      d.exec(`create table _sqlx_migrations(version integer primary key);
        create table threads(id text primary key, rollout_path text, updated_at integer, updated_at_ms integer, archived_at integer);
        create table thread_items(thread_id text, turn_id text, item_id text, body text, primary key(thread_id, turn_id, item_id));
        create table projects(id text primary key, name text, updated_at_ms integer);
        create table project_roots(project_id text, position integer, path text, primary key(project_id, position));
        create table thread_sections(id text primary key, name text);
        create table kv(k, v);
        create table local_thread_catalog(host_id text, thread_id text, title text, primary key(host_id, thread_id));
        create table local_thread_catalog_metadata(id integer primary key, catalog_revision integer);
        insert into local_thread_catalog_metadata values(1, 5);`);
      rows(d); d.close();
    };
    const A = path.join(s.root, 'a.sqlite'), B = path.join(s.root, 'b.sqlite');
    fs.mkdirSync(s.root, { recursive: true });
    mk(A, d => d.exec(`insert into threads values('x','/a/.codex/sessions/x.jsonl',0,100,null),('y','/a/.codex/sessions/y.jsonl',0,500,null),('z','',0,100,null);
      insert into thread_items values('x','1','1','A-x1'),('x','2','2','A-x2'),('y','1','1','A-y1'),('z','1','1','A-z');
      insert into projects values('p','A 项目',900); insert into project_roots values('p',0,'/a/p');
      insert into thread_sections values('s1','一'); insert into kv values('k','A');
      insert into local_thread_catalog values('local','x','A-x'),('cloud','c1','云端A');`));
    mk(B, d => d.exec(`insert into threads values('x','/b/.codex/sessions/2026/x.jsonl',0,300,null),('y','/b/.codex/sessions/y.jsonl',0,200,null),('n','/b/.codex/sessions/n.jsonl',0,50,null),('z','',0,50,700);
      insert into thread_items values('x','1','1','B-x1'),('y','1','1','B-y1'),('n','1','1','B-n'),('z','1','1','B-z');
      insert into projects values('p','B 项目',100),('q','B 新项目',1); insert into project_roots values('p',0,'/b/p'),('q',0,'/b/q');
      insert into thread_sections values('s2','二'); insert into kv values('k','A'),('k2','B');
      insert into local_thread_catalog values('local','x','B-x'),('local','n','B-n'),('cloud','c2','云端B');`));
    const st = M.mergeDb(DatabaseSync, A, B, { rewritePath: p => p.replace(/^\/b\/\.codex/, '/a/.codex') });
    assert.equal(st.added, 1); assert.equal(st.updated, 2); assert.equal(st.kept, 1);
    const d = new DatabaseSync(A, { readOnly: true });
    const all = (q) => d.prepare(q).all();
    assert.deepEqual(all("select thread_id, body from thread_items order by 1, 2").map(r => `${r.thread_id}:${r.body}`),
      ['n:B-n', 'x:B-x1', 'y:A-y1', 'z:B-z'], 'x、z 整条换成 B 的（z 是归档更晚），y 留 A 的，n 加进来');
    assert.equal(d.prepare("select rollout_path from threads where id='x'").get().rollout_path, '/a/.codex/sessions/2026/x.jsonl');
    assert.equal(d.prepare("select rollout_path from threads where id='y'").get().rollout_path, '/a/.codex/sessions/y.jsonl');
    assert.deepEqual(all('select id, name from projects order by 1').map(r => r.name), ['A 项目', 'B 新项目']);
    assert.deepEqual(all('select path from project_roots order by 1').map(r => r.path), ['/a/p', '/b/q']);
    assert.deepEqual(all('select id from thread_sections order by 1').map(r => r.id), ['s1', 's2']);
    assert.deepEqual(all('select k, v from kv order by 1').map(r => r.k + r.v), ['kA', 'k2B']);
    assert.deepEqual(all('select host_id, thread_id, title from local_thread_catalog order by 1, 2').map(r => `${r.host_id}/${r.thread_id}/${r.title}`),
      ['cloud/c1/云端A', 'local/n/B-n', 'local/x/B-x'], '云端聊天的缓存不合并');
    assert.equal(d.prepare('select catalog_revision as v from local_thread_catalog_metadata').get().v, 6);
    d.close();
    // 再合一次：什么都不变
    const st2 = M.mergeDb(DatabaseSync, A, B, { rewritePath: p => p.replace(/^\/b\/\.codex/, '/a/.codex') });
    assert.deepEqual(st2.rows, {});
  } finally { s.cleanup(); }
});

test('20 局域网：收到另一台的备份库，合进这台的备份库，再同步进来；两边的会话都在', async () => {
  const s = sandbox();
  try {
    const lap = laptop(s);
    await C.backup(opts(s, '笔记本', lap.home)); // 笔记本自己的备份库：s.data
    const miniData = path.join(s.root, 'mini 的备份库');
    const mini = new FakeCodex(path.join(s.root, 'mini', '.codex'));
    mini.chat('m1', 'mini 自己的', 'mini 自己的');
    const mo = { ...opts(s, 'mini', mini.home), dataDir: miniData };
    await C.backup(mo);
    // 收到的东西放在 mini 备份库里的临时文件夹（名字带 .codexbak-part）
    const staging = path.join(miniData, `.局域网接收-1${C.PART}`, 'Codex');
    fs.cpSync(path.join(s.data, 'Codex'), staging, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    await assert.rejects(async () => C.absorb(mo, path.join(s.data, 'Codex')), e => e.code === 'NOT_TEMP', '不是临时文件夹的不收（收的时候会删掉里面的库）');
    const r = C.absorb(mo, staging, { from: '笔记本' });
    assert.equal(r.added, 2);
    assert.deepEqual(FakeCodex.at(path.join(miniData, 'Codex', 'codex')).titles(), ['mini 自己的', '项目一', '项目二']);
    assert.match(fs.readFileSync(path.join(miniData, 'Codex', '备份记录.txt'), 'utf8'), /收到「笔记本」/);
    const st = await C.status(mo);
    assert.equal(st.sync.toHere, 2);
    assert.deepEqual(st.sync.machines.map(m => m.name).sort(), ['mini', '笔记本']);
    await C.applyRestore(mo);
    assert.deepEqual(mini.titles(), ['mini 自己的', '项目一', '项目二']);
    assert.match(fs.readFileSync(mini.rollout('t1'), 'utf8'), /项目一 第一句/);
    assert.ok(fs.existsSync(path.join(s.data, 'Codex', 'codex', 'state_5.sqlite')), '笔记本那边的备份库不受影响');
  } finally { s.cleanup(); }
});

test('21 笔记本 10 个项目 → mini 只留 2 个、聊一个月 → 同步回笔记本：笔记本另外 8 个一个不少；回 mini 时只有笔记本上接着做过的才过去', async () => {
  const s = sandbox();
  try {
    const ids = Array.from({ length: 10 }, (_, i) => `t${i + 1}`);
    const lap = new FakeCodex(path.join(s.root, '笔记本', '.codex'));
    for (const id of ids) lap.chat(id, `${id} 第一句`, `项目${id}`);
    const all = ids.map(id => `项目${id}`).sort();
    await C.backup(opts(s, '笔记本', lap.home));
    // mini：同步过来 10 个，删掉其中 8 个（会话、聊天正文、聊天原文都删），剩下 2 个接着聊
    const mini = new FakeCodex(path.join(s.root, 'mini', '.codex'));
    await C.applyRestore(opts(s, 'mini', mini.home));
    assert.deepEqual(mini.titles(), all);
    const gone = ids.slice(2);
    const c = new DatabaseSync(mini.state), h = new DatabaseSync(path.join(mini.home, 'thread_history_1.sqlite'));
    for (const id of gone) {
      c.prepare('delete from threads where id = ?').run(id);
      h.prepare('delete from thread_items where thread_id = ?').run(id);
      fs.unlinkSync(mini.rollout(id));
    }
    c.close(); h.close();
    mini.chat('t1', 'mini 上聊了一个月'); mini.chat('t2', 'mini 上也聊了');
    // 一下少了 10 条里的 8 条：先记成等用户确认（1.5.0 起）；用户说是自己删的，照删除算
    const rm = await C.backup(opts(s, 'mini', mini.home));
    assert.equal(rm.vanishedNew, 8);
    assert.equal(C.answerVanished(opts(s, 'mini', mini.home), 'mine').count, 8);
    // 回到笔记本：先备份（笔记本自己没删东西），再同步到这台
    await C.backup(opts(s, '笔记本', lap.home));
    const plan = await C.planRestore(opts(s, '笔记本', lap.home));
    assert.equal(plan.toAdd.length, 0);
    assert.equal(plan.toUpdate.length, 2, '只更新 mini 上聊过的 2 个');
    await C.applyRestore(opts(s, '笔记本', lap.home));
    assert.deepEqual(lap.titles(), all, '笔记本 10 个会话都在');
    for (const id of gone) {
      assert.ok(fs.existsSync(lap.rollout(id)), `${id} 的聊天原文还在`);
      assert.deepEqual(lap.items(id), [`${id} 第一句`], `${id} 的聊天正文还在`);
    }
    assert.ok(lap.items('t1').includes('mini 上聊了一个月'), 't1 是 mini 上的最新版');
    assert.match(fs.readFileSync(lap.rollout('t2'), 'utf8'), /mini 上也聊了/);
    assert.deepEqual(FakeCodex.at(path.join(vault(s), 'codex')).titles(), all, '备份库里 10 个都在');
    // 再同步到 mini：mini 删掉的 8 个，之后没人动过，不加回来；mini 上聊的没被旧的盖掉
    await C.applyRestore(opts(s, 'mini', mini.home));
    assert.deepEqual(mini.titles(), ['项目t1', '项目t2'], 'mini 删掉的、之后没人动过的不加回来');
    assert.ok(mini.items('t1').includes('mini 上聊了一个月'));
    // 笔记本上把其中一个（t5）接着做了：再同步到 mini，t5 过去，是笔记本上最新的那版；其他 7 个还是不过去
    lap.chat('t5', '笔记本上又优化了');
    await C.backup(opts(s, '笔记本', lap.home));
    const plan2 = await C.planRestore(opts(s, 'mini', mini.home));
    assert.deepEqual(plan2.toAdd.map(t => t.title), ['项目t5']);
    assert.equal(plan2.skippedDeleted.length, 7);
    await C.applyRestore(opts(s, 'mini', mini.home));
    assert.deepEqual(mini.titles(), ['项目t1', '项目t2', '项目t5']);
    assert.match(fs.readFileSync(mini.rollout('t5'), 'utf8'), /笔记本上又优化了/);

    // 局域网走法（两台各用各的备份库）：笔记本收到 mini 的备份库，再同步进来，结果一样
    const s2 = sandbox();
    try {
      const lap2 = new FakeCodex(path.join(s2.root, '笔记本', '.codex'));
      for (const id of ids) lap2.chat(id, `${id} 第一句`, `项目${id}`);
      await C.backup(opts(s2, '笔记本', lap2.home));
      const miniData = path.join(s2.root, 'mini 的备份库');
      const mo = { ...opts(s2, 'mini', path.join(s2.root, 'mini', '.codex')), dataDir: miniData };
      const st1 = path.join(miniData, `.局域网接收-1${C.PART}`, 'Codex');
      fs.cpSync(vault(s2), st1, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
      C.absorb(mo, st1, { from: '笔记本' });
      await C.applyRestore(mo);
      const m2 = FakeCodex.at(mo.codexHome);
      const c2 = new DatabaseSync(m2.state);
      for (const id of gone) { c2.prepare('delete from threads where id = ?').run(id); fs.unlinkSync(m2.rollout(id)); }
      c2.close();
      Object.setPrototypeOf(m2, FakeCodex.prototype).chat('t1', 'mini 上聊了一个月');
      await C.backup(mo);
      C.answerVanished(mo, 'mine'); // 一下删了 8 条：用户确认是自己删的
      const st2 = path.join(s2.data, `.局域网接收-2${C.PART}`, 'Codex');
      fs.cpSync(path.join(miniData, 'Codex'), st2, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
      C.absorb(opts(s2, '笔记本', lap2.home), st2, { from: 'mini' });
      await C.applyRestore(opts(s2, '笔记本', lap2.home));
      assert.deepEqual(lap2.titles(), all, '局域网同步回笔记本：10 个都在');
      assert.ok(lap2.items('t1').includes('mini 上聊了一个月'));
      for (const id of gone) assert.ok(fs.existsSync(lap2.rollout(id)));
      // 再从笔记本同步回 mini（局域网）：删除记录跟着过去了，没人动过的不加；笔记本上接着做的 t6 过去
      lap2.chat('t6', '笔记本上接着做');
      await C.backup(opts(s2, '笔记本', lap2.home));
      const st3 = path.join(miniData, `.局域网接收-3${C.PART}`, 'Codex');
      fs.cpSync(vault(s2), st3, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
      C.absorb(mo, st3, { from: '笔记本' });
      await C.applyRestore(mo);
      assert.deepEqual(m2.titles(), ['项目t1', '项目t2', '项目t6'], '局域网：只有接着做过的 t6 回到 mini');
    } finally { s2.cleanup(); }
  } finally { s.cleanup(); }
});

test('22 一下少了很多条（重装系统后先开了 ChatGPT、时间机器恢复旧数据）：不当成删除，先等用户确认；「数据没了」加回来，「是我自己删的」照删除算；不传给别的电脑', async () => {
  const s = sandbox();
  try {
    const home = path.join(s.root, '笔记本', '.codex');
    const o = opts(s, '笔记本', home);
    const manifest = () => JSON.parse(fs.readFileSync(path.join(vault(s), 'manifest.json'), 'utf8'));
    const ids = Array.from({ length: 12 }, (_, i) => `v${i + 1}`);
    let a = new FakeCodex(home);
    for (const id of ids) a.chat(id, `${id} 第一句`, `会话${id}`);
    const all = ids.map(id => `会话${id}`).sort();
    await C.backup(o);

    // 重装系统：~/.codex 整个没了，先开了 ChatGPT（新的空数据），又新聊了一条
    fs.rmSync(home, { recursive: true, force: true });
    a = new FakeCodex(home);
    a.chat('n1', '重装后新聊的', '重装后新聊的');
    const r = await C.backup(o);
    assert.equal(r.vanishedNew, 12, '发现一下少了 12 条');
    assert.deepEqual(r.vanished.map(t => t.title).sort(), all);
    assert.ok(r.vanishedAt);
    assert.equal(Object.keys(manifest().vanished['笔记本']).length, 12, '记成等用户确认');
    assert.equal(Object.keys(manifest().deleted || {}).length, 0, '没有记成删除');
    // 别的电脑不受影响：新电脑照常全部同步过去
    let plan = await C.planRestore(opts(s, 'pc', path.join(s.root, 'pc', '.codex')));
    assert.equal(plan.toAdd.length, 13, '新电脑：12 条加重装后新聊的 1 条');
    assert.equal(plan.vanished.length, 0);
    // 这台：还没回答，先不加回来，单独列出来（不算「你删过的」）
    plan = await C.planRestore(o);
    assert.equal(plan.toAdd.length, 0);
    assert.equal(plan.skippedDeleted.length, 0);
    assert.deepEqual(plan.vanished.map(t => t.title).sort(), all);
    let st = await C.status(o);
    assert.equal(st.sync.vanished, 12);
    assert.equal(st.sync.toHere, 0, '不算「可以同步过来」');
    // 「以后再说」：照常同步，这 12 条不加回来，聊天原文也不放进来
    await C.applyRestore(o);
    assert.deepEqual(a.titles(), ['重装后新聊的']);
    assert.ok(!fs.existsSync(a.rollout('v1')));
    // 再备份：不重复算，也不会变成删除
    const r2 = await C.backup(o);
    assert.equal(r2.vanishedNew, 0);
    assert.equal(r2.vanished.length, 12, '还在等确认');
    assert.equal(Object.keys(manifest().deleted || {}).length, 0);

    // 局域网：另一台收到这台的备份库，不拿「等确认」的记录
    const miniData = path.join(s.root, 'mini 的备份库');
    const mo = { ...opts(s, 'mini', path.join(s.root, 'mini', '.codex')), dataDir: miniData };
    const stg = path.join(miniData, `.局域网接收-1${C.PART}`, 'Codex');
    fs.cpSync(vault(s), stg, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    C.absorb(mo, stg, { from: '笔记本' });
    const mman = JSON.parse(fs.readFileSync(path.join(miniData, 'Codex', 'manifest.json'), 'utf8'));
    assert.ok(!mman.vanished, '不跟着局域网过去');
    assert.equal(Object.keys(mman.deleted || {}).length, 0, '也没有变成删除');
    assert.equal((await C.planRestore(mo)).toAdd.length, 13, 'mini 照常同步');

    // 回答「数据没了」：只改备份库的记录，不碰 ~/.codex；同步时加回来
    assert.throws(() => C.answerVanished(o, 'delete'), e => e.code === 'BAD_ANSWER');
    const before = digest(home);
    assert.equal(C.answerVanished(o, 'lost').count, 12);
    assert.deepEqual(digest(home), before, '回答不碰 ~/.codex');
    assert.ok(!manifest().vanished);
    assert.equal(Object.keys(manifest().deleted || {}).length, 0);
    await C.backup(o); // 回答完、同步前又备份一次：还是不算删除
    plan = await C.planRestore(o);
    assert.equal(plan.toAdd.length, 12);
    assert.equal(plan.vanished.length, 0);
    await C.applyRestore(o);
    assert.deepEqual(a.titles(), [...all, '重装后新聊的'].sort());
    for (const id of ids) {
      assert.deepEqual(a.items(id), [`${id} 第一句`], `${id} 的聊天正文回来了`);
      assert.ok(fs.existsSync(a.rollout(id)), `${id} 的聊天原文回来了`);
    }
    assert.equal(C.answerVanished(o, 'lost').count, 0, '没有等确认的：什么都不做');

    // 时间机器恢复了旧数据（少了之后新聊的 10 条）→ 先等确认；又恢复回新的数据 → 那些回来了，不用再问
    await C.backup(o);
    const snap = path.join(s.root, '时间机器', '.codex');
    fs.cpSync(home, snap, { recursive: true, verbatimSymlinks: true });
    const later = Array.from({ length: 10 }, (_, i) => `w${i + 1}`);
    for (const id of later) a.chat(id, `${id} 后来聊的`, `后来${id}`);
    await C.backup(o);
    const newer = path.join(s.root, '新的', '.codex');
    fs.cpSync(home, newer, { recursive: true, verbatimSymlinks: true });
    fs.rmSync(home, { recursive: true, force: true });
    fs.cpSync(snap, home, { recursive: true, verbatimSymlinks: true });
    const r3 = await C.backup(o);
    assert.equal(r3.vanishedNew, 10);
    assert.equal(Object.keys(manifest().vanished['笔记本']).length, 10);
    fs.rmSync(home, { recursive: true, force: true });
    fs.cpSync(newer, home, { recursive: true, verbatimSymlinks: true });
    const r4 = await C.backup(o);
    assert.equal(r4.vanishedNew, 0);
    assert.equal(r4.vanished.length, 0);
    assert.ok(!manifest().vanished, '又回来了：等确认的记录去掉');
    assert.equal(Object.keys(manifest().deleted || {}).length, 0);

    // 平时删两条：照样直接记成删除，不问
    a = FakeCodex.at(home);
    let c = new DatabaseSync(a.state);
    for (const id of ['w1', 'w2']) { c.prepare('delete from threads where id = ?').run(id); fs.unlinkSync(a.rollout(id)); }
    c.close();
    const r5 = await C.backup(o);
    assert.equal(r5.vanishedNew, 0);
    assert.ok(!manifest().vanished);
    assert.deepEqual(Object.keys(manifest().deleted).sort(), ['w1', 'w2']);

    // 自己一口气删了 10 条：先问；回答「是我自己删的」→ 照删除算，新电脑上也不同步过去
    const bulk = ['v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7', 'v8', 'w3', 'w4'];
    c = new DatabaseSync(a.state);
    for (const id of bulk) { c.prepare('delete from threads where id = ?').run(id); fs.unlinkSync(a.rollout(id)); }
    c.close();
    const r6 = await C.backup(o);
    assert.equal(r6.vanishedNew, 10);
    assert.equal(C.answerVanished(o, 'mine').count, 10);
    assert.ok(!manifest().vanished);
    assert.deepEqual(Object.keys(manifest().deleted).sort(), [...bulk, 'w1', 'w2'].sort());
    plan = await C.planRestore(o);
    assert.equal(plan.toAdd.length, 0);
    assert.equal(plan.skippedDeleted.length, 12, '这次的 10 条加上前面的 2 条');
    const pc2 = path.join(s.root, 'pc2', '.codex');
    plan = await C.planRestore(opts(s, 'pc2', pc2));
    assert.equal(plan.toAdd.length, 23 - 12, '删掉的 12 条新电脑上也不同步');
  } finally { s.cleanup(); }
});

test('23 一下少了的里面有归档的：也算进去，列出来时标「已归档」；子任务不算数但跟着一起回答；回答只管当时看到的那些', async () => {
  const s = sandbox();
  try {
    const home = path.join(s.root, '笔记本', '.codex');
    const o = opts(s, '笔记本', home);
    const manifest = () => JSON.parse(fs.readFileSync(path.join(vault(s), 'manifest.json'), 'utf8'));
    let a = new FakeCodex(home);
    a.chat('v1', 'v1 第一句', '看得见1'); a.chat('v2', 'v2 第一句', '看得见2');
    const arch = Array.from({ length: 20 }, (_, i) => `a${i + 1}`);
    for (const id of arch) a.chat(id, `${id} 第一句`, `归档${id}`);
    const subs = ['s1', 's2', 's3', 's4', 's5'];
    for (const id of subs) a.chat(id, `${id} 子任务`, `子任务${id}`);
    let c = new DatabaseSync(a.state);
    for (const id of arch) c.prepare('update threads set archived = 1 where id = ?').run(id);
    for (const id of subs) c.prepare('update threads set source = ? where id = ?').run('{"subagent":"x"}', id);
    c.close();
    await C.backup(o);

    // 重装系统：只剩重装后新聊的一条。左侧看得见的只少了 2 条，但归档的 20 条也没了
    fs.rmSync(home, { recursive: true, force: true });
    a = new FakeCodex(home);
    a.chat('n1', '重装后新聊的', '重装后新聊的');
    const r = await C.backup(o);
    assert.equal(r.vanishedNew, 22, '看得见的 2 条 + 归档的 20 条（子任务不算）');
    assert.equal(r.vanished.length, 22);
    assert.equal(r.vanished.filter(t => t.archived).length, 20, '归档的标出来');
    assert.ok(r.vanishedUpTo);
    assert.equal(Object.keys(manifest().deleted || {}).length, 0, '一条都没记成删除');
    assert.equal(Object.keys(manifest().vanished['笔记本']).length, 27, '子任务也先留着，跟着一起回答');
    const plan = await C.planRestore(o);
    assert.equal(plan.vanished.length, 22);
    assert.equal(plan.vanishedUpTo, r.vanishedUpTo);
    assert.equal((await C.status(o)).sync.vanished, 22);

    // 问完以后（比如另一台来拿时自动备份）又记下了一批：回答只管问的时候看到的那些，后来的留着下次问
    const man = manifest();
    man.vanished['笔记本'].later1 = { time: '2999-01-01 00:00:00', aliveAt: '2999-01-01 00:00:00', aliveMs: 1, machine: '笔记本' };
    fs.writeFileSync(path.join(vault(s), 'manifest.json'), JSON.stringify(man));
    assert.equal(C.answerVanished(o, 'lost', plan.vanishedUpTo).count, 27);
    assert.deepEqual(Object.keys(manifest().vanished['笔记本']), ['later1'], '后来记下的还在等确认');
    assert.equal(Object.keys(manifest().deleted || {}).length, 0);
    assert.equal(C.answerVanished(o, 'mine').count, 1);
    assert.ok(!manifest().vanished);
    assert.deepEqual(Object.keys(manifest().deleted), ['later1']);

    // 「数据没了」的那些：同步时连归档的、子任务一起加回来
    await C.applyRestore(o);
    assert.equal(a.titles().length, 2 + 20 + 5 + 1);
  } finally { s.cleanup(); }
});

test('24 局域网收到的备份库：「这台」的记录只认这台自己记的；对方的删除时间不能比现在还晚', async () => {
  const s = sandbox();
  try {
    const home = path.join(s.root, '笔记本', '.codex');
    const o = opts(s, '笔记本', home);
    const read = p => JSON.parse(fs.readFileSync(p, 'utf8'));
    const a = laptop(s);
    await C.backup(o);
    const mine = read(path.join(vault(s), 'manifest.json')).machines['笔记本'];
    // 对方发来的备份库里：一份说「笔记本上有 x0…x19」的记录（比这台自己的还新），还有一条时间在很远将来的删除记录
    const stg = path.join(s.data, `.局域网接收-1${C.PART}`, 'Codex');
    fs.cpSync(vault(s), stg, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    const sm = read(path.join(stg, 'manifest.json'));
    sm.machines['笔记本'] = { name: '笔记本', time: '2999-01-01 00:00:00', seenAt: Date.now() + 1e10, ids: Array.from({ length: 20 }, (_, i) => `x${i}`) };
    sm.deleted = { t1: { time: '2999-01-01 00:00:00', aliveAt: '2999-01-01 00:00:00', aliveMs: Date.now() + 1e12, machine: '对方' } };
    fs.writeFileSync(path.join(stg, 'manifest.json'), JSON.stringify(sm));
    C.absorb(o, stg, { from: '对方' });
    let man = read(path.join(vault(s), 'manifest.json'));
    assert.deepEqual(man.machines['笔记本'], mine, '「这台」的记录还是这台自己记的');
    assert.ok(man.deleted.t1.aliveMs <= Date.now(), '删除时间不晚于现在');
    // 再备份：不会因为那份假记录，把这台从没有过的 x0…x19 记成删除或等确认
    const r = await C.backup(o);
    assert.equal(r.vanishedNew, 0);
    man = read(path.join(vault(s), 'manifest.json'));
    assert.ok(!man.vanished);
    assert.deepEqual(Object.keys(man.deleted), ['t1']);
    // t1 在这台接着聊：照样同步（删除时间没被定在将来）
    a.chat('t1', '项目一 接着聊');
    await C.backup(o);
    const plan = await C.planRestore(opts(s, 'pc', path.join(s.root, 'pc', '.codex')));
    assert.ok(plan.toAdd.some(t => t.title === '项目一'), '删除以后又聊过的照常同步');
  } finally { s.cleanup(); }
});

test('25 文件夹链接：备份不顺着备份库里的链接往外写（换成真的文件夹，链接进旧版本）；同步到这台不往这台的链接里写', async () => {
  const s = sandbox();
  try {
    const outside = path.join(s.root, '别的项目');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'SKILL.md'), '别的项目自己的文件');
    const untouched = () => assert.deepEqual(digest(outside), { 'SKILL.md': crypto.createHash('sha256').update('别的项目自己的文件').digest('hex') }, '「别的项目」一个字都没变');
    const home = path.join(s.root, '笔记本', '.codex');
    const o = opts(s, '笔记本', home);
    const a = laptop(s);
    a.write('skills/tool/SKILL.md', '笔记本的技能');
    await C.backup(o);

    // 同步到另一台：那台的 skills/tool 是指向「别的项目」的链接 → 不往里写，链接原样留着
    const pc = path.join(s.root, 'pc', '.codex');
    const b = new FakeCodex(pc);
    b.chat('p1', 'pc 第一句', 'pc 的会话');
    fs.symlinkSync(outside, path.join(pc, 'skills', 'tool'));
    await C.applyRestore(opts(s, 'pc', pc));
    untouched();
    assert.ok(fs.lstatSync(path.join(pc, 'skills', 'tool')).isSymbolicLink(), '这台的链接不动');
    assert.ok(b.titles().includes('项目一'), '会话照常同步过来');

    // 备份库里同一个位置变成了指向「别的项目」的链接（比如另一台上是链接）：备份时不顺着它写
    const vtool = path.join(vault(s), 'codex', 'skills', 'tool');
    fs.rmSync(vtool, { recursive: true, force: true });
    fs.symlinkSync(outside, vtool);
    a.write('skills/tool/SKILL.md', '笔记本的技能 改过');
    a.write('skills/tool/新文件.md', '新的');
    await C.backup(o);
    untouched();
    assert.ok(fs.lstatSync(vtool).isDirectory() && !fs.lstatSync(vtool).isSymbolicLink(), '备份库里换成了真的文件夹');
    assert.equal(fs.readFileSync(path.join(vtool, 'SKILL.md'), 'utf8'), '笔记本的技能 改过');
    assert.equal(fs.readFileSync(path.join(vtool, '新文件.md'), 'utf8'), '新的');
    const kept = walkAll(path.join(vault(s), '旧版本')).filter(p => p.endsWith(path.join('skills', 'tool')));
    assert.equal(kept.length, 1, '原来的链接挪进了旧版本');
    assert.ok(fs.lstatSync(kept[0]).isSymbolicLink());
  } finally { s.cleanup(); }
});

test('26 一下少了的全是归档的：选「数据没了」后算「可以同步过来」，同步时真的加回来；完成时看得见的和归档的分开算', async () => {
  const s = sandbox();
  try {
    const home = path.join(s.root, '笔记本', '.codex');
    const o = opts(s, '笔记本', home);
    const a = new FakeCodex(home);
    for (const id of ['v1', 'v2', 'v3']) a.chat(id, `${id} 第一句`, `看得见${id}`);
    const arch = Array.from({ length: 12 }, (_, i) => `a${i + 1}`);
    for (const id of arch) a.chat(id, `${id} 第一句`, `归档${id}`);
    let c = new DatabaseSync(a.state);
    for (const id of arch) c.prepare('update threads set archived = 1 where id = ?').run(id);
    c.close();
    await C.backup(o);

    // 归档的 12 条一下都没了（左侧看得见的一条没少）
    c = new DatabaseSync(a.state);
    for (const id of arch) c.prepare('delete from threads where id = ?').run(id);
    c.close();
    const r = await C.backup(o);
    assert.equal(r.vanishedNew, 12);
    assert.ok(r.vanished.every(t => t.archived));
    let st = await C.status(o);
    assert.equal(st.sync.vanished, 12);
    assert.equal(st.sync.toHere, 0, '还没回答：不算可以同步过来');
    let plan = await C.planRestore(o);
    assert.equal(plan.archivedAdd, 0, '还没回答：先不加回来');

    // 回答「数据没了」：状态里算「可以同步过来」，同步计划里也有（以前这里会说「已经是最新的」，一条都不加）
    assert.equal(C.answerVanished(o, 'lost', plan.vanishedUpTo).count, 12);
    st = await C.status(o);
    assert.equal(st.sync.vanished, 0);
    assert.equal(st.sync.toHere, 12, '归档的、这台没有的：算可以同步过来');
    plan = await C.planRestore(o);
    assert.equal(plan.toAdd.length, 0, '看得见的没少');
    assert.equal(plan.toUpdate.length, 0);
    assert.equal(plan.archivedAdd, 12, '归档的单独算');
    assert.equal(plan.afterCount, 3, '「同步后共有」还是只算看得见的');

    const res = await C.applyRestore(o);
    assert.equal(res.shownAdded, 0);
    assert.equal(res.shownUpdated, 0);
    assert.equal(res.archivedAdded, 12);
    assert.equal(res.added, 12);
    assert.equal(a.titles().length, 15, '12 条归档的都回来了');
    st = await C.status(o);
    assert.equal(st.sync.toHere, 0);
    assert.equal((await C.planRestore(o)).archivedAdd, 0);

    // 子任务不算在「看得见的」里
    const b = new FakeCodex(path.join(s.root, '台式机', '.codex'));
    b.chat('p1', 'p1 第一句', '台式机的会话'); b.chat('k1', 'k1 子任务', '子任务k1');
    c = new DatabaseSync(b.state);
    c.prepare('update threads set source = ? where id = ?').run('{"subagent":"x"}', 'k1');
    c.close();
    await C.backup(opts(s, '台式机', b.home));
    plan = await C.planRestore(o);
    assert.equal(plan.toAdd.length, 1);
    const res2 = await C.applyRestore(o);
    assert.equal(res2.added, 2, '子任务也跟着进来了');
    assert.equal(res2.shownAdded, 1, '完成时只说看得见的那一条');
    assert.equal(res2.archivedAdded, 0);
  } finally { s.cleanup(); }
});
