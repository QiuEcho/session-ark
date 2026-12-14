'use strict';
// 局域网「挑着传」的测试：搭一个假的备份库（全是编的数据），挑一个 Codex 项目、几条 Claude 会话，
// 看要发的文件、另做的数据库和侧栏状态对不对；收的一方合进来以后只多了挑中的；备份库一个字节都不变。
// 运行：npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const warn = process.emitWarning; process.emitWarning = () => {};
const { DatabaseSync } = require('node:sqlite');
process.emitWarning = warn;
const C = require('../src/kernel/codex');
const M = require('../src/kernel/codexmerge');
const S = require('../src/lansel');

const HOME = path.join('/Users', 'nobody'); // 编的主目录（隐私检查只放行 nobody 这个编的名字）
const P_SHOP = `${HOME}/示例项目/网店后台`, P_BLOG = `${HOME}/示例项目/博客`, P_MISC = `${HOME}/杂项`;
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`; // 编的会话、项目编号
const T = { shop1: id(1), shop2: id(2), sub1: id(3), blog1: id(4), blogEmpty: id(5), misc: id(6) };
const PR = { shop: id(101), blog: id(102) };
const L = { shop: 'local-' + 'a'.repeat(32), blog: 'local-' + 'b'.repeat(32) };
const DAY = 864e5, NOW = Date.UTC(2026, 10, 20);

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-lansel-'));
  return { root, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}
const write = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); return p; };

/** 一台电脑上的 ~/.codex：两个项目、一个子任务、一条空会话、一条不在项目里的。 */
function fakeCodex(home) {
  fs.mkdirSync(home, { recursive: true });
  const rollout = t => path.join(home, 'sessions', '2026', '11', `rollout-2026-11-01T10-00-00-${t}.jsonl`);
  let db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
  db.exec('create table _sqlx_migrations(version integer primary key, description text)');
  const mig = db.prepare('insert into _sqlx_migrations values(?, ?)');
  for (let v = 1; v <= 62; v++) mig.run(v, 'm');
  db.exec(`create table threads(id text primary key, rollout_path text, updated_at integer, updated_at_ms integer, title text, preview text,
    source text, archived integer, cwd text, project_id text);
    create table projects(id text primary key, name text);
    create table project_roots(project_id text references projects(id), path text, position integer);
    create table thread_spawn_edges(parent_thread_id text, child_thread_id text primary key);
    create index threads_upd on threads(updated_at_ms);`);
  const th = db.prepare('insert into threads values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const add = (t, title, preview, cwd, proj, ms, { archived = 0, source = 'vscode' } = {}) => {
    write(rollout(t), JSON.stringify({ type: 'session_meta', id: t, cwd }) + '\n' + JSON.stringify({ text: title }) + '\n');
    th.run(t, rollout(t), Math.floor(ms / 1000), ms, title, preview, source, archived, cwd, proj);
  };
  add(T.shop1, '订单状态机', '订单状态机', P_SHOP, PR.shop, NOW - 1 * DAY);
  add(T.shop2, '退款流程', '退款流程', `${P_SHOP}/后端`, null, NOW - 3 * DAY, { archived: 1 });
  add(T.sub1, '子任务：查日志', '查日志', P_SHOP, PR.shop, NOW - 1 * DAY,
    { source: JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: T.shop1 } } }) });
  add(T.blog1, '加 RSS', '加 RSS', P_BLOG, PR.blog, NOW - 2 * DAY);
  add(T.blogEmpty, '', '', P_BLOG, PR.blog, NOW - 5 * DAY);
  add(T.misc, '随便问问', '随便问问', P_MISC, null, NOW - 4 * DAY);
  db.prepare('insert into projects values(?, ?)').run(PR.shop, '网店后台');
  db.prepare('insert into projects values(?, ?)').run(PR.blog, '博客');
  db.prepare('insert into project_roots values(?, ?, 0)').run(PR.shop, P_SHOP);
  db.prepare('insert into project_roots values(?, ?, 0)').run(PR.blog, P_BLOG);
  db.prepare('insert into thread_spawn_edges values(?, ?)').run(T.shop1, T.sub1);
  db.close();
  db = new DatabaseSync(path.join(home, 'thread_history_1.sqlite'));
  db.exec(`create table thread_items(thread_id text, n integer, item_json text);
    create table turns(turn_id text primary key, rollout text);
    create table facts(id integer primary key, turn_id text references turns(turn_id), v text);`);
  let n = 0;
  for (const t of Object.values(T)) {
    db.prepare('insert into thread_items values(?, 0, ?)').run(t, 'item ' + t);
    const turn = 'turn-' + (++n);
    db.prepare('insert into turns values(?, ?)').run(turn, t);
    db.prepare('insert into facts(turn_id, v) values(?, ?)').run(turn, 'fact ' + t);
  }
  db.close();
  write(path.join(home, '.codex-global-state.json'), JSON.stringify({
    'local-projects': {
      [L.shop]: { id: L.shop, name: '网店后台', rootPaths: [P_SHOP], createdAt: 1, updatedAt: 2 },
      [L.blog]: { id: L.blog, name: '博客', rootPaths: [P_BLOG], createdAt: 1, updatedAt: 2 },
    },
    'project-order': [L.blog, L.shop],
    'pinned-thread-ids': [T.blog1, T.shop1],
    'projectless-thread-ids': [T.misc],
    'thread-project-assignments': { [T.shop1]: { projectKind: 'local', projectId: L.shop }, [T.blog1]: { projectKind: 'local', projectId: L.blog } },
    'thread-titles': { [T.shop1]: '订单状态机', [T.shop2]: '退款流程', [T.blog1]: '加 RSS', [T.misc]: '随便问问' },
    'app-server-project-id-by-legacy-project-id-by-host': { 'demo-host': { [L.shop]: PR.shop, [L.blog]: PR.blog } },
    'electron-persisted-atom-state': { [`thread-tab-routes-v1:${T.shop1}`]: { tab: 1 }, [`thread-tab-routes-v1:${T.blog1}`]: { tab: 2 }, 'sidebar-width': 280 },
    'electron-owner-value:selected-project:demo': { type: 'local', projectId: L.blog },
    'appearance': 'dark',
  }));
  write(path.join(home, 'session_index.jsonl'), Object.values(T).map(t => JSON.stringify({ id: t, thread_name: 'x' })).join('\n') + '\n');
  write(path.join(home, 'memories', 'MEMORY.md'), '- 编的记忆\n');
  write(path.join(home, 'config.toml'), 'model = "demo"\n');
  write(path.join(home, 'attachments', 'pic.png'), 'png');
  write(path.join(home, 'generated_images', T.blog1, 'img.png'), 'img');
  return home;
}

/** 备份库里的 Claude 部分：两个项目，一条删掉的，一条只有聊天正文的命令行会话。 */
function fakeClaude(dataDir) {
  const acc = id(900), org = id(901);
  const sess = path.join(dataDir, 'sessions', acc, org);
  const enc = p => p.replace(/[^A-Za-z0-9]/g, '-');
  const rec = (sid, cli, title, cwd, ms) => write(path.join(sess, `local_${sid}.json`), JSON.stringify({ sessionId: 'local_' + sid, cliSessionId: cli, title, cwd, lastActivityAt: ms, createdAt: ms - DAY }));
  const tx = (cwd, cli, text) => write(path.join(dataDir, 'projects', enc(cwd), `${cli}.jsonl`),
    JSON.stringify({ type: 'user', cwd, message: { role: 'user', content: text } }) + '\n');
  const c = { shopA: id(201), shopDel: id(202), blogA: id(203), blogCli: id(204) };
  const s = { shopA: id(301), shopDel: id(302), blogA: id(303) };
  rec(s.shopA, c.shopA, '改登录页', P_SHOP, NOW - DAY); tx(P_SHOP, c.shopA, '改登录页');
  rec(s.shopDel, c.shopDel, '删掉的会话', P_SHOP, NOW - 9 * DAY); tx(P_SHOP, c.shopDel, '删掉的会话');
  write(path.join(sess, `deleted_${s.shopDel}`), String(NOW - 8 * DAY));
  rec(s.blogA, c.blogA, '写周报', P_BLOG, NOW - 2 * DAY); tx(P_BLOG, c.blogA, '写周报');
  tx(P_BLOG, c.blogCli, '命令行里问的问题');
  write(path.join(dataDir, 'projects', enc(P_SHOP), 'memory', 'MEMORY.md'), '- 网店的记忆\n');
  write(path.join(dataDir, 'projects', enc(P_BLOG), 'memory', 'MEMORY.md'), '- 博客的记忆\n');
  write(path.join(dataDir, 'projects', enc(P_SHOP), c.shopA, 'subagents', 'a.jsonl'), '{}\n');
  write(path.join(dataDir, 'file-history', c.shopA, 'f@v1'), '旧版本');
  write(path.join(dataDir, 'claude-home', 'CLAUDE.md'), '# 编的全局规则\n');
  write(path.join(sess, 'scheduled-tasks.json'), '[]');
  return { c, s, enc };
}

/** 一个文件夹里每个文件的路径、大小、修改时间、内容指纹。 */
function digest(root) {
  const out = {};
  const walk = d => {
    for (const n of fs.readdirSync(d)) {
      const p = path.join(d, n), st = fs.lstatSync(p);
      if (st.isDirectory()) walk(p);
      else out[path.relative(root, p)] = `${st.size}|${st.mtimeMs}|${st.isSymbolicLink() ? fs.readlinkSync(p) : crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')}`;
    }
  };
  walk(root);
  return out;
}
const rows = (p, sql) => { const db = new DatabaseSync(p, { readOnly: true }); try { return db.prepare(sql).all(); } finally { db.close(); } };
const ids = (p, sql) => rows(p, sql).map(r => Object.values(r)[0]).sort();

async function setup() {
  const s = sandbox();
  const data = path.join(s.root, '笔记本的备份库');
  const home = fakeCodex(path.join(s.root, '笔记本', '.codex'));
  await C.backup({ codexHome: home, dataDir: data, machine: { id: 'lap', name: '笔记本' }, platform: process.platform });
  const cl = fakeClaude(data);
  return { s, data, home, cl };
}

test('目录：Claude、Codex 各按项目分组；子任务算在上级里，空会话、删掉的只计数', async () => {
  const { s, data, cl } = await setup();
  try {
    const before = digest(data);
    const r = S.listAll(data);
    const cx = r.catalog.codex, cc = r.catalog.claude;
    assert.ok(cx.ok && cc.ok);
    const byName = list => Object.fromEntries(list.map(g => [g.name, g]));
    const g = byName(cx.projects);
    assert.deepEqual(Object.keys(g).sort(), ['博客', '杂项', '网店后台'].sort());
    assert.deepEqual(g['网店后台'].threads.map(t => t.id).sort(), [T.shop1, T.shop2].sort(), '子目录里的会话也归到项目里');
    assert.equal(g['网店后台'].threads.find(t => t.id === T.shop1).subs, 1, '子任务算在上级里');
    assert.equal(g['网店后台'].threads.find(t => t.id === T.shop2).archived, true);
    assert.deepEqual(g['博客'].threads.map(t => t.id), [T.blog1]);
    assert.equal(g['博客'].hidden, 1, '空会话只计数');
    assert.ok(cx.global.bytes > 0);
    const h = byName(cc.projects);
    assert.deepEqual(Object.keys(h).sort(), ['示例项目/博客', '示例项目/网店后台'].sort());
    assert.deepEqual(h['示例项目/网店后台'].sessions.map(x => x.id), [cl.c.shopA]);
    assert.equal(h['示例项目/网店后台'].hidden, 1, '删掉的只计数');
    assert.deepEqual(h['示例项目/博客'].sessions.map(x => x.title).sort(), ['写周报', '命令行里问的问题'].sort(), '只有聊天正文的命令行会话用第一句话当标题');
    assert.ok(JSON.stringify(r.catalog).length < 20000, '目录很小');
    assert.ok(r.files.codex.length > 5 && r.files.claude.length > 5);
    assert.deepEqual(digest(data), before, '只读：备份库一个字节都不变');
  } finally { s.cleanup(); }
});

test('只挑一个 Codex 项目 + 一条 Claude 会话：只发这些；另做的数据库、侧栏状态只含挑中的；备份库不变', async () => {
  const { s, data, cl } = await setup();
  const tmp = path.join(s.root, 'tmp' + C.PART);
  try {
    const before = digest(data);
    const r = S.select(data, { codex: { projects: ['p:' + PR.shop], threads: [], global: false }, claude: { projects: [], sessions: [cl.c.blogA], global: false } }, tmp);
    // Codex
    assert.deepEqual(r.keep.threads.sort(), [T.shop1, T.shop2, T.sub1].sort(), '整个项目：连子任务、归档的');
    assert.deepEqual(r.keep.projects, [PR.shop]);
    assert.equal(r.full, false);
    const rels = r.files.codex.map(f => f[0]);
    const rolls = rels.filter(x => x.includes('/sessions/')).map(x => x.match(/[0-9a-f-]{36}(?=\.jsonl$)/)[0]).sort();
    assert.deepEqual(rolls, [T.shop1, T.shop2, T.sub1].sort(), '只发挑中会话的聊天原文');
    assert.ok(rels.includes('manifest.json'));
    assert.ok(rels.some(x => x.startsWith('codex/attachments/')), '附件总是带上');
    assert.ok(!rels.some(x => x.startsWith('codex/generated_images/')), '没挑的会话的图片不发');
    assert.ok(!rels.some(x => x.startsWith('codex/memories/') || x === 'codex/config.toml'), '没挑全局设置');
    for (const rel of Object.keys(r.gen.codex)) assert.ok(r.gen.codex[rel].startsWith(tmp + path.sep), '另做的文件都在临时文件夹里');
    const st = r.gen.codex['codex/state_5.sqlite'], hi = r.gen.codex['codex/thread_history_1.sqlite'];
    assert.ok(st && hi, '数据库另做了一份');
    assert.deepEqual(ids(st, 'select id from threads'), [T.shop1, T.shop2, T.sub1].sort());
    assert.deepEqual(ids(st, 'select id from projects'), [PR.shop]);
    assert.deepEqual(ids(st, 'select project_id from project_roots'), [PR.shop]);
    assert.deepEqual(ids(st, 'select child_thread_id from thread_spawn_edges'), [T.sub1]);
    assert.equal(rows(st, 'select count(*) n from _sqlx_migrations')[0].n, 62, '不按会话分的表整张留着');
    assert.ok(rows(st, "select name from sqlite_master where type = 'index' and name = 'threads_upd'").length, '索引也带上');
    assert.deepEqual(ids(hi, 'select thread_id from thread_items'), [T.shop1, T.shop2, T.sub1].sort());
    assert.deepEqual(ids(hi, 'select rollout from turns'), [T.shop1, T.shop2, T.sub1].sort());
    assert.equal(rows(hi, 'select count(*) n from facts')[0].n, 3, '跟着上级表（turns）筛');
    assert.equal(rows(st, 'pragma quick_check')[0].quick_check, 'ok');
    const gs = JSON.parse(fs.readFileSync(r.gen.codex['codex/.codex-global-state.json'], 'utf8'));
    assert.deepEqual(Object.keys(gs['local-projects']), [L.shop]);
    assert.deepEqual(gs['project-order'], [L.shop]);
    assert.deepEqual(gs['pinned-thread-ids'], [T.shop1]);
    assert.deepEqual(gs['projectless-thread-ids'], []);
    assert.deepEqual(Object.keys(gs['thread-project-assignments']), [T.shop1]);
    assert.deepEqual(Object.keys(gs['thread-titles']).sort(), [T.shop1, T.shop2].sort());
    assert.deepEqual(gs['app-server-project-id-by-legacy-project-id-by-host'], { 'demo-host': { [L.shop]: PR.shop } });
    assert.deepEqual(Object.keys(gs['electron-persisted-atom-state']).sort(), [`thread-tab-routes-v1:${T.shop1}`, 'sidebar-width'].sort());
    assert.equal(gs['electron-owner-value:selected-project:demo'], undefined, '指向没挑的项目的小记录整条去掉');
    assert.equal(gs.appearance, 'dark', '和会话无关的设置留着');
    const ix = fs.readFileSync(r.gen.codex['codex/session_index.jsonl'], 'utf8').trim().split('\n').map(x => JSON.parse(x).id).sort();
    assert.deepEqual(ix, [T.shop1, T.shop2, T.sub1].sort());
    // Claude：只发挑中那条（会话记录、聊天正文）和它所在项目的记忆
    const crel = r.files.claude.map(f => f[0]).sort();
    assert.ok(crel.some(x => x.endsWith(`local_${cl.s.blogA}.json`)));
    assert.ok(crel.includes(`projects/${cl.enc(P_BLOG)}/${cl.c.blogA}.jsonl`));
    assert.ok(crel.includes(`projects/${cl.enc(P_BLOG)}/memory/MEMORY.md`), '项目的记忆跟着走');
    assert.ok(!crel.some(x => x.startsWith(`projects/${cl.enc(P_SHOP)}/`) || x.includes(cl.c.blogCli) || x.startsWith('claude-home/') || x.startsWith('file-history/')), crel.join('\n'));
    assert.ok(!crel.some(x => x.endsWith('scheduled-tasks.json')), '没挑全局设置');
    assert.deepEqual(digest(data), before, '只读：备份库一个字节都不变');
  } finally { s.cleanup(); }
});

test('整个 Claude 项目：连删掉的会话和删除标记一起；挑全局设置时带上 CLAUDE.md、定时任务', async () => {
  const { s, data, cl } = await setup();
  try {
    const r = S.select(data, { claude: { projects: [S._test.projectKey(P_SHOP)], sessions: [], global: true } }, path.join(s.root, 'tmp' + C.PART));
    const crel = r.files.claude.map(f => f[0]);
    for (const want of [`local_${cl.s.shopA}.json`, `local_${cl.s.shopDel}.json`, `deleted_${cl.s.shopDel}`, `${cl.c.shopA}.jsonl`, `${cl.c.shopDel}.jsonl`,
      `${cl.c.shopA}/subagents/a.jsonl`, `file-history/${cl.c.shopA}/f@v1`, 'claude-home/CLAUDE.md', 'scheduled-tasks.json', `${cl.enc(P_SHOP)}/memory/MEMORY.md`]) {
      assert.ok(crel.some(x => x.endsWith(want)), want);
    }
    assert.ok(!crel.some(x => x.startsWith(`projects/${cl.enc(P_BLOG)}/`) || x.includes(cl.c.blogA) || x.includes(cl.s.blogA)), crel.join('\n'));
    assert.deepEqual(r.files.codex, [], '没挑 Codex');
    assert.equal(r.keep, null);
  } finally { s.cleanup(); }
});

test('收的一方：只多了挑中的会话，自己原有的都在；对方发来整份数据库时按 keep 只留挑中的', async () => {
  const { s, data } = await setup();
  const tmp = path.join(s.root, 'tmp' + C.PART);
  try {
    // mini：自己有一条会话
    const miniHome = path.join(s.root, 'mini', '.codex');
    fs.mkdirSync(miniHome, { recursive: true });
    let db = new DatabaseSync(path.join(miniHome, 'state_5.sqlite'));
    db.exec('create table _sqlx_migrations(version integer primary key, description text)');
    for (let v = 1; v <= 62; v++) db.prepare('insert into _sqlx_migrations values(?, ?)').run(v, 'm');
    db.exec('create table threads(id text primary key, rollout_path text, updated_at integer, updated_at_ms integer, title text, preview text, source text, archived integer, cwd text, project_id text)');
    const mine = id(777);
    db.prepare('insert into threads values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(mine, path.join(miniHome, 'sessions', `rollout-x-${mine}.jsonl`), 1, NOW, 'mini 自己的', 'mini 自己的', 'vscode', 0, '/Users/nobody/另一台/别的', null);
    db.close();
    write(path.join(miniHome, 'sessions', `rollout-x-${mine}.jsonl`), '{}\n');
    const miniData = path.join(s.root, 'mini 的备份库');
    const mo = { codexHome: miniHome, dataDir: miniData, machine: { id: 'mini', name: 'mini' }, platform: process.platform };
    await C.backup(mo);
    // 笔记本挑了「网店后台」：按清单把文件放进 mini 备份库里的临时文件夹
    const r = S.select(data, { codex: { projects: ['p:' + PR.shop], threads: [], global: false } }, tmp);
    const staging = path.join(miniData, `.局域网接收-1${C.PART}`, 'Codex');
    for (const [rel] of r.files.codex) {
      const src = r.gen.codex[rel] || path.join(data, 'Codex', ...rel.split('/'));
      write(path.join(staging, ...rel.split('/')), fs.readFileSync(src));
    }
    const res = C.absorb(mo, staging, { from: '笔记本' });
    assert.equal(res.added, 3);
    const vst = path.join(miniData, 'Codex', 'codex', 'state_5.sqlite');
    assert.deepEqual(ids(vst, 'select id from threads'), [T.shop1, T.shop2, T.sub1, mine].sort(), '只多了挑中的，自己的还在');
    // 对方做不出另一份时发整份：收的一方按 keep 去掉没挑的（只在临时文件夹里的拷贝上做）
    const full = path.join(s.root, 'full' + C.PART + '.sqlite');
    fs.copyFileSync(path.join(data, 'Codex', 'codex', 'state_5.sqlite'), full);
    const n = M.keepOnly(DatabaseSync, full, r.keep);
    assert.ok(n > 0);
    assert.deepEqual(ids(full, 'select id from threads'), [T.shop1, T.shop2, T.sub1].sort());
    assert.deepEqual(ids(full, 'select id from projects'), [PR.shop]);
    assert.equal(rows(full, 'pragma quick_check')[0].quick_check, 'ok');
  } finally { s.cleanup(); }
});

test('挑选格式：不认识的东西丢掉；读不了 Codex 会话列表时不乱发', async () => {
  const { cleanSpec } = S._test;
  assert.equal(cleanSpec(null), null);
  assert.deepEqual(cleanSpec({ all: true, projects: ['x'] }), { all: true });
  assert.deepEqual(cleanSpec({ projects: ['a', 3, {}], sessions: 'x', global: 'yes' }), { projects: ['a'], sessions: [], threads: [], global: false });
  const { s, data } = await setup();
  try {
    // 数据库正写到一半（旁边有 -journal）：只能整个同步
    write(path.join(data, 'Codex', 'codex', 'state_5.sqlite-journal'), '');
    assert.equal(S.listAll(data).catalog.codex.ok, false);
    assert.throws(() => S.select(data, { codex: { projects: ['p:' + PR.shop] } }, path.join(s.root, 't' + C.PART)), e => e.code === 'NO_CATALOG');
    const all = S.select(data, { codex: { all: true } }, path.join(s.root, 't' + C.PART));
    assert.ok(all.files.codex.length > 5);
  } finally { s.cleanup(); }
});
