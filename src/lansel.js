'use strict';
// 局域网同步「挑着传」：被同步的那台电脑用（在后台线程里跑）。
//   listAll(dataDir)            备份库里要发的全部文件，加上给对方挑选用的目录：
//                               Claude、Codex 的会话各按项目分组，每组、每条有多大
//   select(dataDir, sel, tmp)   对方挑好以后：只含挑中部分的文件清单。Codex 的数据库、侧栏状态等
//                               要另做一份「只含这些会话」的，做在 tmp（系统临时文件夹）里
// 只读备份库：另做的文件都在 tmp 里（用完由主进程删掉），备份库里一个字节都不改。

const fs = require('fs');
const path = require('path');
const K = require('./kernel/core');
const CX = require('./kernel/codex');
const M = require('./kernel/codexmerge');

const UUID1 = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const LEAD_UUID = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const REF = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|local-[0-9a-f]{16,64}/gi;
const ROLL = new Set(['sessions', 'archived_sessions']);
const GLOBAL_DIRS = new Set(['memories', 'skills', 'rules', 'styles', 'prompts']);
const GLOBAL_FILES = new Set(['config.toml', 'AGENTS.md', 'AGENTS.override.md']);
const HEAD_BYTES = 256 * 1024;
const CLAUDE_SKIP = /^(<(command-|local-command|system-reminder|bash-|task-notification|user-prompt-submit-hook)|Caveat: The messages below were generated)/;

const readJson = p => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const relOf = (root, p) => path.relative(root, p).split(path.sep).join('/');
const oneLine = (s, n = 60) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) + '…' : t; };
const normPath = p => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
const under = (p, root) => !!root && (p === root || p.startsWith(root + '/'));

/** 项目的「键」：去掉主目录（两台电脑的用户名可以不一样）。 */
function projectKey(cwd) {
  const p = normPath(cwd);
  if (!p) return '';
  return p.replace(/^(\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\/Users\/[^/]+)(?=\/|$)/i, '~');
}
/** 给人看的项目名：路径最后两级。 */
function labelOf(key) {
  if (!key) return '（不知道是哪个项目）';
  const parts = key.split('/').filter(Boolean);
  if (parts.length === 1 && parts[0] === '~') return '主目录';
  return parts.slice(-2).filter(x => x !== '~').join('/') || key;
}

function statEntry(root, rel) {
  const p = path.join(root, ...rel.split('/'));
  const st = fs.lstatSync(p);
  return st.isSymbolicLink() ? [rel, 0, Math.trunc(st.mtimeMs), fs.readlinkSync(p)] : [rel, st.size, Math.trunc(st.mtimeMs)];
}

/** 备份库里要发的全部文件：Codex（相对 Codex/）和 Claude（相对备份库）。 */
function fileList(dataDir) {
  const out = { codex: [], claude: [] };
  const cv = path.join(dataDir, 'Codex');
  const man = readJson(path.join(cv, 'manifest.json'));
  if (man && man.complete && !fs.existsSync(path.join(cv, '.备份中'))) {
    out.codex.push(statEntry(cv, 'manifest.json'));
    for (const p of CX.entries(path.join(cv, 'codex'))) out.codex.push(statEntry(cv, relOf(cv, p)));
  }
  for (const part of K.claudeParts(dataDir)) {
    for (const p of CX.entries(path.join(dataDir, part))) out.claude.push(statEntry(dataDir, relOf(dataDir, p)));
  }
  return out;
}

/** 只读打开一个数据库是否安全：旁边没有 -wal/-journal（没写到一半），是普通的单文件库。 */
function safeDb(p) {
  if (['-wal', '-journal', '-shm'].some(s => fs.existsSync(p + s))) return false;
  let fd;
  try {
    fd = fs.openSync(p, 'r');
    const b = Buffer.alloc(100);
    if (fs.readSync(fd, b, 0, 100, 0) < 100) return false;
    return b.toString('latin1', 0, 15) === 'SQLite format 3' && b[18] === 1 && b[19] === 1;
  } catch { return false; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

// ---------- Claude ----------

/** 只有聊天正文、没有会话记录的（命令行里开的会话）：从开头找工作文件夹和第一句话。 */
function claudeHead(file) {
  let text = '';
  try {
    const fd = fs.openSync(file, 'r');
    try { const b = Buffer.alloc(HEAD_BYTES); text = b.toString('utf8', 0, fs.readSync(fd, b, 0, HEAD_BYTES, 0)); } finally { fs.closeSync(fd); }
  } catch { return { cwd: '', title: '' }; }
  let cwd = '', title = '';
  for (const line of text.split('\n')) {
    if (cwd && title) break;
    if (!/"type"\s*:\s*"user"/.test(line.slice(0, 4000))) continue;
    let d; try { d = JSON.parse(line); } catch { continue; }
    if (!d || d.type !== 'user' || d.isMeta || d.isSidechain) continue;
    if (!cwd && d.cwd) cwd = String(d.cwd);
    if (title) continue;
    const c = d.message && d.message.content;
    const texts = typeof c === 'string' ? [c] : Array.isArray(c) ? c.filter(b => b && b.type === 'text').map(b => String(b.text || '')) : [];
    const t = texts.map(x => x.trim()).find(x => x && !CLAUDE_SKIP.test(x));
    if (t) title = oneLine(t, 40);
  }
  return { cwd, title };
}

/** Claude 部分里一个文件属于谁。 */
function claudeOwner(rel) {
  const parts = rel.split('/');
  const top = parts[0], name = parts[parts.length - 1];
  if (top === 'sessions' || top.startsWith('sessions-')) {
    if (/^local_.+\.json$/.test(name)) return { kind: 'rec', sid: name.slice('local_'.length, -'.json'.length) };
    if (name.startsWith('deleted_')) return { kind: 'del', id: name.slice('deleted_'.length) };
    return { kind: 'global' }; // 定时任务、归档索引等账号级的小文件
  }
  if (top === 'projects' && parts.length >= 3) {
    const enc = parts[1];
    if (parts.length === 3 && name.endsWith('.jsonl')) return { kind: 'cli', cli: name.slice(0, -'.jsonl'.length), enc };
    const m = LEAD_UUID.exec(parts[2]);
    if (m) return { kind: 'cli', cli: m[1], enc, loose: true }; // <会话>/ 文件夹、<会话>.desktop-released.json 等
    return { kind: 'proj', enc }; // memory/、sessions-index.json 等项目级的
  }
  if (top === 'file-history' && parts.length >= 3) return { kind: 'cli', cli: parts[1] };
  if (top === 'claude-home') return { kind: 'global' };
  return { kind: 'other' };
}

/** Claude 会话的目录：按项目分组。 */
function claudeIndex(dataDir, files) {
  const folders = K.backupFolders(dataDir);
  const records = K.collect(folders);
  let delAt = new Map();
  try { delAt = K.deletedTimes(folders); } catch { /* 读不了删除标记就当没有 */ }
  const tx = K.transcriptFiles(path.join(dataDir, 'projects'));
  const sessions = new Map(); // id（命令行会话 ID，没有就用会话列表 ID）→ 会话
  const bySid = new Map(), byCli = new Map();
  const add = s => { sessions.set(s.id, s); if (s.sid) bySid.set(s.sid, s); if (s.cli) byCli.set(s.cli, s); };
  for (const { rec } of records.values()) {
    const sid = String(rec.sessionId || '').replace(/^local_/, '');
    const cli = String(rec.cliSessionId || '');
    const id = cli || sid;
    if (!id || sessions.has(id)) continue;
    const ms = K.activity(rec) || 0;
    const at = Math.max(delAt.get(sid) || 0, cli ? delAt.get(cli) || 0 : 0);
    const t = cli ? tx.get(cli) : null;
    add({ id, sid, cli, title: oneLine(rec.title, 60) || '（没有标题）', cwd: String(rec.cwd || ''), ms,
      deleted: at > 0 && ms <= at, enc: t ? path.basename(path.dirname(t.path)) : '' });
  }
  for (const [cli, t] of tx) {
    if (byCli.has(cli)) continue;
    const h = claudeHead(t.path);
    let ms = 0; try { ms = fs.statSync(t.path).mtimeMs; } catch { /* */ }
    add({ id: cli, sid: '', cli, title: h.title || '（命令行会话）', cwd: h.cwd, ms, deleted: false, enc: path.basename(path.dirname(t.path)) });
  }
  // 每个文件归到会话或项目，顺便算大小
  const bytesOf = new Map(), encBytes = new Map();
  let globalBytes = 0;
  const own = new Map(); // rel → owner
  for (const [rel, size] of files) {
    const o = claudeOwner(rel);
    own.set(rel, o);
    const s = o.kind === 'rec' ? bySid.get(o.sid) : o.kind === 'del' ? (bySid.get(o.id) || byCli.get(o.id)) : o.kind === 'cli' ? byCli.get(o.cli) : null;
    if (s) bytesOf.set(s.id, (bytesOf.get(s.id) || 0) + (size || 0));
    else if (o.kind === 'proj' || (o.kind === 'cli' && o.enc)) encBytes.set(o.enc, (encBytes.get(o.enc) || 0) + (size || 0));
    else if (o.kind === 'global') globalBytes += size || 0;
  }
  // 分组：按工作文件夹
  const groups = new Map();
  const encGroup = new Map();
  for (const s of sessions.values()) {
    const key = projectKey(s.cwd);
    let g = groups.get(key);
    if (!g) { g = { key, name: key ? labelOf(key) : '（不知道是哪个项目）', path: s.cwd, ms: 0, bytes: 0, hidden: 0, sessions: [], encs: new Set() }; groups.set(key, g); }
    s.group = key;
    if (s.enc) { g.encs.add(s.enc); if (!encGroup.has(s.enc)) encGroup.set(s.enc, key); }
    g.bytes += bytesOf.get(s.id) || 0;
    if (s.deleted) { g.hidden++; continue; }
    g.ms = Math.max(g.ms, s.ms);
    g.sessions.push({ id: s.id, title: s.title, ms: s.ms, bytes: bytesOf.get(s.id) || 0 });
  }
  for (const [enc, n] of encBytes) { const g = groups.get(encGroup.get(enc)); if (g) g.bytes += n; }
  const list = [...groups.values()].filter(g => g.sessions.length || g.hidden)
    .map(g => { g.sessions.sort((a, b) => b.ms - a.ms); return g; })
    .sort((a, b) => b.ms - a.ms);
  return { sessions, bySid, byCli, groups, encGroup, own, globalBytes, list };
}

function claudeCatalog(ix) {
  return {
    ok: true,
    global: { bytes: ix.globalBytes, label: 'CLAUDE.md（全局规则）、定时任务等' },
    projects: ix.list.map(g => ({ key: g.key, name: g.name, path: g.path, ms: g.ms, bytes: g.bytes, hidden: g.hidden, sessions: g.sessions })),
  };
}

/** 对方挑的 Claude 部分 → 要发的文件。 */
function claudeSelect(ix, files, spec) {
  const pick = new Set();
  for (const key of spec.projects || []) {
    if (!ix.groups.has(key)) continue;
    for (const s of ix.sessions.values()) if (s.group === key) pick.add(s.id); // 整个项目：连删掉的一起（删除标记也带上）
  }
  for (const id of spec.sessions || []) if (ix.sessions.has(id)) pick.add(id);
  const sids = new Set(), clis = new Set(), encs = new Set();
  for (const id of pick) {
    const s = ix.sessions.get(id);
    if (s.sid) sids.add(s.sid);
    if (s.cli) clis.add(s.cli);
    const g = ix.groups.get(s.group);
    if (g) for (const e of g.encs) encs.add(e);
  }
  return files.filter(([rel]) => {
    const o = ix.own.get(rel) || claudeOwner(rel);
    switch (o.kind) {
      case 'rec': return sids.has(o.sid);
      case 'del': return sids.has(o.id) || clis.has(o.id);
      case 'cli': return clis.has(o.cli) || (!!o.loose && !ix.byCli.has(o.cli) && encs.has(o.enc));
      case 'proj': return encs.has(o.enc);
      case 'global': return !!spec.global;
      default: return false;
    }
  });
}

// ---------- Codex ----------

function codexIndex(dataDir, files) {
  const cv = path.join(dataDir, 'Codex'), root = path.join(cv, 'codex');
  const dbs = new Set(CX.dbItems(root));
  const stateRel = [...dbs].find(r => /^state(_\d+)?\.sqlite$/.test(r));
  if (!stateRel || !safeDb(path.join(root, stateRel))) return null;
  let cat;
  try { cat = M.catalogOf(CX.sql().DatabaseSync, path.join(root, stateRel)); } catch { cat = null; }
  if (!cat) return null;
  const threads = new Map(cat.threads.map(t => [t.id.toLowerCase(), { ...t, id: t.id.toLowerCase(), parent: t.parent ? t.parent.toLowerCase() : null }]));
  const kids = new Map();
  for (const t of threads.values()) {
    if (t.parent && t.parent !== t.id && threads.has(t.parent)) {
      if (!kids.has(t.parent)) kids.set(t.parent, []);
      kids.get(t.parent).push(t.id);
    }
  }
  const topOf = id => {
    const seen = new Set();
    let cur = id;
    for (;;) {
      const t = threads.get(cur);
      if (!t || !t.sub || !t.parent || !threads.has(t.parent) || seen.has(cur)) return cur;
      seen.add(cur); cur = t.parent;
    }
  };
  const family = id => { // 自己和所有子任务
    const out = new Set(), stack = [id];
    while (stack.length) { const x = stack.pop(); if (out.has(x)) continue; out.add(x); for (const k of kids.get(x) || []) stack.push(k); }
    return out;
  };
  // 项目和它们的文件夹（长的在前：选最贴近的那个）
  const projects = new Map(cat.projects.map(p => [p.id.toLowerCase(), { ...p, id: p.id.toLowerCase(), roots: p.roots.map(normPath).filter(Boolean) }]));
  const roots = [];
  for (const p of projects.values()) for (const r of p.roots) roots.push([r, p.id]);
  roots.sort((a, b) => b[0].length - a[0].length);
  const groupOf = t => {
    if (t.project && projects.has(t.project.toLowerCase())) return 'p:' + t.project.toLowerCase();
    const c = normPath(t.cwd);
    if (!c) return '';
    const hit = roots.find(([r]) => under(c, r));
    return hit ? 'p:' + hit[1] : 'd:' + projectKey(c);
  };
  // 文件归属
  const owners = new Map(); // 聊天原文文件名 → 会话
  for (const t of threads.values()) if (t.rollout) owners.set(CX.rollKey(t.rollout), t.id);
  const own = new Map(), bytesOf = new Map();
  let globalBytes = 0;
  const knownIn = segs => { for (const s of segs) { const m = UUID1.exec(s); if (m && threads.has(m[0].toLowerCase())) return m[0].toLowerCase(); } return null; };
  for (const [rel, size] of files) {
    const parts = rel.split('/');
    let o;
    if (rel === 'manifest.json') o = { kind: 'manifest' };
    else if (parts[0] !== 'codex' || parts.length < 2) o = { kind: 'other' };
    else {
      const inner = parts.slice(1).join('/'), top = parts[1];
      const baseDb = inner.replace(/-(wal|shm|journal)$/, '');
      if (dbs.has(baseDb)) o = { kind: inner === baseDb ? 'db' : 'sidecar', rel: baseDb };
      else if (ROLL.has(top)) { const id = owners.get(CX.rollKey(parts[parts.length - 1])) || knownIn([parts[parts.length - 1]]); o = id ? { kind: 'thread', id } : { kind: 'orphan' }; }
      else if (top === 'generated_images' || top === 'visualizations') { const id = knownIn(parts.slice(2)); o = id ? { kind: 'thread', id } : { kind: 'orphan' }; }
      else if (top === 'attachments') o = { kind: 'always' };
      else if (GLOBAL_DIRS.has(top) || (parts.length === 2 && GLOBAL_FILES.has(top))) o = { kind: 'global' };
      else if (parts.length === 2 && top === '.codex-global-state.json') o = { kind: 'gstate' };
      else if (parts.length === 2 && top === 'session_index.jsonl') o = { kind: 'sindex' };
      else o = { kind: 'other' };
    }
    own.set(rel, o);
    if (o.kind === 'thread') bytesOf.set(o.id, (bytesOf.get(o.id) || 0) + (size || 0));
    else if (o.kind === 'global') globalBytes += size || 0;
  }
  // 分组：左侧栏能看到的会话一条一行（子任务算在它的上级里）；看不到的（没有上级的子任务、空会话）只计数
  const groups = new Map();
  const tops = new Map(); // 顶层会话 → 它和子任务
  for (const t of threads.values()) {
    const top = topOf(t.id);
    if (!tops.has(top)) tops.set(top, new Set());
    tops.get(top).add(t.id);
  }
  for (const [top, members] of tops) {
    const t = threads.get(top);
    const key = groupOf(t);
    let g = groups.get(key);
    if (!g) {
      const p = key.startsWith('p:') ? projects.get(key.slice(2)) : null;
      const pth = p ? (p.roots[0] || '') : t.cwd;
      g = { key, name: (p && p.name) || (key ? labelOf(projectKey(pth)) : '（没有项目文件夹）'), path: pth, ms: 0, bytes: 0, hidden: 0, threads: [], tops: [] };
      groups.set(key, g);
    }
    g.tops.push(top);
    const all = family(top);
    for (const m of members) all.add(m);
    let bytes = 0;
    for (const id of all) bytes += bytesOf.get(id) || 0;
    g.bytes += bytes;
    const shown = !!t.shown;
    if (!shown) { g.hidden += all.size; continue; }
    g.ms = Math.max(g.ms, t.ms);
    g.threads.push({ id: t.id, title: t.title || '（没有标题）', ms: t.ms, archived: t.archived, subs: all.size - 1, bytes });
  }
  const list = [...groups.values()].filter(g => g.threads.length || g.hidden)
    .map(g => { g.threads.sort((a, b) => b.ms - a.ms); return g; })
    .sort((a, b) => b.ms - a.ms);
  return { root, cv, dbs, threads, projects, family, groups, own, globalBytes, list };
}

function codexCatalog(ix) {
  if (!ix) return { ok: false };
  return {
    ok: true,
    global: { bytes: ix.globalBytes, label: '记忆、技能、规则、config.toml、AGENTS.md' },
    projects: ix.list.map(g => ({ key: g.key, name: g.name, path: g.path, ms: g.ms, bytes: g.bytes, hidden: g.hidden, threads: g.threads })),
  };
}

/** 要留下的会话、项目：挑中的项目里的全部会话（连看不到的子任务）、挑中的会话和它们的子任务；项目按文件夹跟着会话走。 */
function codexKeep(ix, spec, gstate) {
  const T = new Set();
  for (const key of spec.projects || []) {
    const g = ix.groups.get(key);
    if (g) for (const top of g.tops) for (const id of ix.family(top)) T.add(id);
  }
  for (const raw of spec.threads || []) {
    const id = String(raw).toLowerCase();
    if (ix.threads.has(id)) for (const x of ix.family(id)) T.add(x);
  }
  const cwds = [...T].map(id => normPath(ix.threads.get(id).cwd)).filter(Boolean);
  const P = new Set();
  for (const p of ix.projects.values()) if (p.roots.some(r => cwds.some(c => under(c, r)))) P.add(p.id);
  for (const id of T) { const pr = ix.threads.get(id).project; if (pr) P.add(pr.toLowerCase()); }
  // 侧栏状态里的项目（local-…）：文件夹对得上、或者挑中的会话归在它下面
  const L = new Set(), allL = new Set();
  const lp = gstate && gstate['local-projects'];
  if (lp && typeof lp === 'object') {
    for (const [k, v] of Object.entries(lp)) {
      const id = String((v && v.id) || k).toLowerCase();
      allL.add(id); allL.add(String(k).toLowerCase());
      const rs = (v && Array.isArray(v.rootPaths) ? v.rootPaths : []).map(normPath).filter(Boolean);
      if (rs.some(r => cwds.some(c => under(c, r)))) { L.add(id); L.add(String(k).toLowerCase()); }
    }
  }
  const tpa = gstate && gstate['thread-project-assignments'];
  if (tpa && typeof tpa === 'object') {
    for (const [t, a] of Object.entries(tpa)) if (T.has(t.toLowerCase()) && a && a.projectId) L.add(String(a.projectId).toLowerCase());
  }
  // 旧项目编号 → 新编号的对照：一边留下，另一边也留下
  const legacy = gstate && gstate['app-server-project-id-by-legacy-project-id-by-host'];
  if (legacy && typeof legacy === 'object') {
    for (const m of Object.values(legacy)) {
      if (!m || typeof m !== 'object') continue;
      for (const [a, b] of Object.entries(m)) {
        const x = String(a).toLowerCase(), y = String(b).toLowerCase();
        if (L.has(x) && ix.projects.has(y)) P.add(y);
        if (P.has(y)) L.add(x);
      }
    }
  }
  const dropped = new Set();
  for (const id of ix.threads.keys()) if (!T.has(id)) dropped.add(id);
  for (const id of ix.projects.keys()) if (!P.has(id)) dropped.add(id);
  for (const id of allL) if (!L.has(id)) dropped.add(id);
  return { T, P, dropped };
}

/** 一段文字里提到的会话、项目编号有没有被去掉的。 */
function mentionsDropped(s, dropped) {
  const m = String(s).match(REF);
  return !!m && m.some(x => dropped.has(x.toLowerCase()));
}
const DROP = Symbol('drop');
/**
 * 侧栏状态（.codex-global-state.json）去掉没挑的会话、项目：
 *   - 名字里带着这些编号的条目去掉；列表里是这些编号的去掉；
 *   - 小的记录（不超过 12 项）里有字段指向它们：整条记录去掉（免得留下半截）；
 *     以编号为键的对照表、大的对象：只去掉那一项。
 * 收的一方合并时只会往自己的状态里加东西，所以多去掉一些不会伤到那台已有的状态。
 */
function pruneState(v, dropped, depth = 0) {
  if (Array.isArray(v)) {
    const out = [];
    for (const x of v) {
      if (typeof x === 'string') { if (x.length <= 300 && mentionsDropped(x, dropped)) continue; out.push(x); continue; }
      const y = pruneState(x, dropped, depth + 1);
      if (y !== DROP) out.push(y);
    }
    return out;
  }
  if (v && typeof v === 'object') {
    const keys = Object.keys(v);
    const idKeys = keys.filter(k => UUID1.test(k) || /local-[0-9a-f]{16,}/i.test(k)).length;
    const isMap = keys.length > 0 && idKeys * 2 >= keys.length;
    const out = {};
    for (const k of keys) {
      if (mentionsDropped(k, dropped)) continue;
      const x = v[k];
      if (typeof x === 'string' && x.length <= 300 && mentionsDropped(x, dropped)) {
        if (isMap || depth === 0 || keys.length > 12) continue;
        return DROP;
      }
      const y = pruneState(x, dropped, depth + 1);
      if (y !== DROP) out[k] = y;
    }
    return out;
  }
  return v;
}

/** session_index.jsonl 只留挑中的会话（看不懂的行原样留着）。 */
function filterIndex(text, T) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let j = null; try { j = JSON.parse(line); } catch { /* 原样留着 */ }
    if (j && j.id && !T.has(String(j.id).toLowerCase())) continue;
    out.push(line);
  }
  return out.join('\n') + (out.length ? '\n' : '');
}

function codexSelect(ix, files, spec, tmp) {
  const gpath = path.join(ix.root, '.codex-global-state.json');
  const gstate = fs.existsSync(gpath) ? readJson(gpath) : null;
  const { T, P, dropped } = codexKeep(ix, spec, gstate);
  const out = [], gen = {};
  const put = (rel, file) => { const st = fs.statSync(file); out.push([rel, st.size, Math.trunc(st.mtimeMs)]); gen[rel] = file; };
  const keep = { threads: [...T], projects: [...P] };
  let full = false;
  for (const f of files) {
    const rel = f[0], o = ix.own.get(rel) || { kind: 'other' };
    switch (o.kind) {
      case 'manifest': case 'always': out.push(f); break;
      case 'thread': if (T.has(o.id)) out.push(f); break;
      case 'global': if (spec.global) out.push(f); break;
      case 'db': {
        const dst = path.join(tmp, 'codex', ...o.rel.split('/'));
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        if (M.subsetDb(CX.sql().DatabaseSync, path.join(ix.root, ...o.rel.split('/')), dst, keep)) put(rel, dst);
        else { out.push(f); full = true; } // 做不出来：发整份，收的一方会再按 keep 只留挑中的
        break;
      }
      case 'gstate': {
        if (!gstate) break; // 读不了（正写到一半）：这次不发
        const dst = path.join(tmp, 'codex', '.codex-global-state.json');
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.writeFileSync(dst, JSON.stringify(pruneState(gstate, dropped)), 'utf8');
        put(rel, dst);
        break;
      }
      case 'sindex': {
        const dst = path.join(tmp, 'codex', 'session_index.jsonl');
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.writeFileSync(dst, filterIndex(fs.readFileSync(path.join(ix.root, 'session_index.jsonl'), 'utf8'), T), 'utf8');
        put(rel, dst);
        break;
      }
      default: break; // 不属于挑中会话的聊天原文、图片，数据库的 -wal 等：不发
    }
  }
  return { files: out, gen, keep, full };
}

// ---------- 对外 ----------

function listAll(dataDir) {
  const files = fileList(dataDir);
  let codex = { ok: false }, claude = { ok: false };
  try { if (files.codex.length) codex = codexCatalog(codexIndex(dataDir, files.codex)); } catch { codex = { ok: false }; }
  try { if (files.claude.length) claude = claudeCatalog(claudeIndex(dataDir, files.claude)); } catch { claude = { ok: false }; }
  return { files, catalog: { v: 1, claude, codex } };
}

/** 对方发来的挑选：整理成干净的格式（不认识的东西丢掉）。 */
function cleanSpec(x) {
  if (!x || typeof x !== 'object') return null;
  if (x.all === true) return { all: true };
  const ids = a => (Array.isArray(a) ? a.filter(s => typeof s === 'string' && s.length <= 300).slice(0, 100000) : []);
  return { projects: ids(x.projects), sessions: ids(x.sessions), threads: ids(x.threads), global: x.global === true };
}

/**
 * sel：{ claude: null | {all:true} | {projects, sessions, global}, codex: null | {all:true} | {projects, threads, global} }
 * 返回 { files: {claude, codex}, gen: {codex: {rel: 临时文件}}, keep: {threads, projects} | null, full }
 */
function select(dataDir, sel, tmp) {
  const files = fileList(dataDir);
  const out = { files: { claude: [], codex: [] }, gen: { claude: {}, codex: {} }, keep: null, full: false };
  const cs = cleanSpec(sel && sel.claude), xs = cleanSpec(sel && sel.codex);
  if (cs && cs.all) out.files.claude = files.claude;
  else if (cs) out.files.claude = claudeSelect(claudeIndex(dataDir, files.claude), files.claude, cs);
  if (xs && xs.all) out.files.codex = files.codex;
  else if (xs && files.codex.length) {
    const ix = codexIndex(dataDir, files.codex);
    if (!ix) {
      const e = new Error('这台电脑的 Codex 备份现在读不了会话列表，只能整个同步。');
      e.code = 'NO_CATALOG';
      throw e;
    }
    const r = codexSelect(ix, files.codex, xs, tmp);
    out.files.codex = r.files; out.gen.codex = r.gen; out.keep = r.keep; out.full = r.full;
  }
  return out;
}

module.exports = { listAll, select, _test: { claudeOwner, claudeIndex, codexIndex, codexKeep, pruneState, filterIndex, projectKey, labelOf, cleanSpec } };
