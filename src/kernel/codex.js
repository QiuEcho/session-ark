'use strict';
// Codex（ChatGPT 桌面版里的 Codex）的备份和还原。
// 从 Python 版的 Codex 备份工具移植，备份文件夹的格式和它一样。
//
// Codex 的数据都在 ~/.codex 里，不分账号；同一台电脑换账号不受影响，换电脑才需要还原。
// 要带走的：会话列表和项目（state_*.sqlite）、聊天正文（thread_history_*.sqlite 和 sessions/）、
// 左侧栏状态（.codex-global-state.json）、记忆、配置、技能、生成的图片和附件。
// 不带的：登录信息（auth.json）、日志、插件和缓存。项目文件夹本身（代码）不在备份里。
//
// 安全约定：
//   备份对 ~/.codex 只读，只往备份库里写。备份里要被替换、又没被新内容包含的旧内容，先挪进「旧版本/」。
//   还原只在 Codex 完全退出后进行。这台电脑上原来的数据整体挪进「还原前/<时间>/」，不删除，可以撤销。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const F = require('./fsutil');
const M = require('./codexmerge');

const DIRS = ['sessions', 'archived_sessions', 'memories', 'attachments', 'generated_images',
  'visualizations', 'skills', 'rules', 'styles', 'prompts'];
const FILES = ['.codex-global-state.json', 'session_index.jsonl', 'config.toml', 'AGENTS.md', 'AGENTS.override.md'];
const SIDECARS = ['-wal', '-shm', '-journal'];
const SKIP_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);
const PART = '.codexbak-part';

class CodexError extends Error {
  constructor(message, code, extra) { super(message); this.code = code; Object.assign(this, extra || {}); }
}

// node:sqlite 还是实验功能，加载时会打一行警告，这里不让它打出来
let SQL = null;
function sql() {
  if (!SQL) {
    const warn = process.emitWarning;
    process.emitWarning = () => {};
    try { SQL = require('node:sqlite'); } finally { process.emitWarning = warn; }
  }
  return SQL;
}

const pad = n => String(n).padStart(2, '0');
function now() { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; }
function stamp() { const d = new Date(); return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`; }
/** 这次操作的编号（文件夹名）：精确到毫秒，并且在 bases 下都还没用过，同一秒里做两次也不会撞上。 */
function runId(...bases) {
  for (;;) {
    const ms = Date.now();
    const run = `${stamp()}-${String(ms % 1000).padStart(3, '0')}`;
    if (!bases.some(b => exists(path.join(b, run)) || exists(path.join(b, `${run}.json`)))) return run;
    while (Date.now() === ms) { /* 等到下一毫秒 */ }
  }
}
function fmtMs(ms) { if (!ms) return ''; const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`; }
function human(n) {
  for (const u of ['B', 'KB', 'MB']) { if (n < 1024) return u === 'B' ? `${n.toFixed(0)}${u}` : `${n.toFixed(1)}${u}`; n /= 1024; }
  return `${n.toFixed(2)}GB`;
}

/** 补齐参数：codexHome 默认 ~/.codex，备份放在 dataDir/Codex。 */
function resolve(o) {
  const home = o.codexHome || path.join(os.homedir(), '.codex');
  return { ...o, codexHome: home, vault: o.codexVault || path.join(o.dataDir, 'Codex'), platform: o.platform || process.platform };
}
const isDefaultHome = o => path.resolve(o.codexHome) === path.join(os.homedir(), '.codex');

// ---------- 文件 ----------

function lstat(p) { try { return fs.lstatSync(p); } catch { return null; } }
const exists = p => !!lstat(p);

/** root（文件或文件夹）下的文件和符号链接，不跟进链接；跳过系统杂项和本工具的临时文件。 */
function entries(root) {
  const st = lstat(root);
  if (!st) return [];
  if (st.isSymbolicLink() || st.isFile()) return [root];
  if (!st.isDirectory()) return [];
  const out = [], stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (e.name.includes(PART)) continue;
      const p = path.join(dir, e.name);
      if (e.isSymbolicLink()) out.push(p);
      else if (e.isDirectory()) stack.push(p);
      else if (e.isFile() && !SKIP_NAMES.has(e.name)) out.push(p);
    }
  }
  return out.sort();
}
const treeSize = root => entries(root).reduce((n, p) => n + (lstat(p) || { size: 0 }).size, 0);

/** 两个文件（或链接）是否一样：大小一样、修改时间精确到毫秒一样（备份时保留了修改时间）。 */
function sameEntry(a, b) {
  const sa = lstat(a), sb = lstat(b);
  if (!sa || !sb) return false;
  if (sa.isSymbolicLink() || sb.isSymbolicLink()) return sa.isSymbolicLink() && sb.isSymbolicLink() && fs.readlinkSync(a) === fs.readlinkSync(b);
  return sa.size === sb.size && Math.trunc(sa.mtimeMs) === Math.trunc(sb.mtimeMs);
}
const isPlain = p => { const s = lstat(p); return !!s && s.isFile(); };

/**
 * 从 root 往下到 dst 所在的文件夹，中间第一级是链接（或者不是文件夹）的那一级（相对 root，用 / 分隔）；都正常返回 null，
 * dst 不在 root 里面返回 '..'。不顺着这种链接往里写（也不从里面挪东西）：链接可能指到 root 外面，
 * 比如别的电脑上是链接、这台是普通文件夹的 skills/某个技能，或者局域网另一台发来的链接。root 本身是链接没关系。
 * allowTop：最上面一级是链接可以（用户自己把整个 sessions、skills 挪到别处，再用链接接回 ~/.codex）。
 */
function linkAt(root, dst, allowTop = false) {
  const rel = path.relative(root, path.dirname(dst));
  if (rel === '') return null;
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return '..';
  const segs = rel.split(path.sep);
  let cur = root;
  for (let i = 0; i < segs.length; i++) {
    cur = path.join(cur, segs[i]);
    const st = lstat(cur);
    if (!st) return null; // 还不存在：会新建成普通文件夹
    if (st.isDirectory()) continue;
    if (i === 0 && allowTop && st.isSymbolicLink() && F.isDir(cur)) continue;
    return segs.slice(0, i + 1).join('/');
  }
  return null;
}
const linkInPath = (root, dst) => linkAt(root, dst) !== null;

/** 复制一个文件或链接：先写成临时文件，写完再改名，中途出错不留半截。 */
function copyEntry(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = `${dst}.${process.pid}${PART}`;
  try {
    const st = fs.lstatSync(src);
    if (st.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(src), tmp);
    else { fs.copyFileSync(src, tmp, fs.constants.COPYFILE_FICLONE); fs.utimesSync(tmp, st.atime, st.mtime); } // 同一块苹果磁盘上是「克隆」，不多占空间
    fs.renameSync(tmp, dst);
  } finally {
    if (exists(tmp)) fs.unlinkSync(tmp); // 只会是上面这个本工具自己建的临时文件
  }
}

/** 把 src（文件或文件夹）整个复制到原来不存在的 dst。先复制到临时名字，全部完成再改名。 */
function copyTree(src, dst) {
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink() || st.isFile()) { copyEntry(src, dst); return; }
  const tmp = `${dst}.${process.pid}${PART}`;
  try {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.cpSync(src, tmp, {
      recursive: true, verbatimSymlinks: true, preserveTimestamps: true, errorOnExist: true, force: false,
      filter: s => !SKIP_NAMES.has(path.basename(s)) && !path.basename(s).includes(PART),
    });
    fs.renameSync(tmp, dst);
  } finally {
    if (exists(tmp)) fs.rmSync(tmp, { recursive: true, force: true }); // 只会是本工具自己建的临时文件夹
  }
}

function move(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  if (exists(dst)) throw new CodexError(`目标已存在，不覆盖：${dst}`, 'EXISTS');
  fs.renameSync(src, dst);
}

/** 两个文件内容一样（大小、修改时间一样，或者逐字节一样）。 */
function sameContent(a, b) {
  if (sameEntry(a, b)) return true;
  const sa = lstat(a), sb = lstat(b);
  return !!sa && !!sb && sa.isFile() && sb.isFile() && sa.size === sb.size && F.isPrefix(a, b);
}
/** 拷一份库（和它的 -wal）到 dst：苹果电脑上用「克隆」，不占额外空间，改动后才分开存。 */
function cloneDb(src, dst) {
  for (const s of ['', '-wal']) {
    if (!exists(src + s)) continue;
    try { fs.copyFileSync(src + s, dst + s, fs.constants.COPYFILE_FICLONE | fs.constants.COPYFILE_EXCL); }
    catch (e) { if (e && e.code === 'EEXIST') throw e; fs.copyFileSync(src + s, dst + s, fs.constants.COPYFILE_EXCL); }
  }
  withDb(dst, false, db => db.exec('pragma journal_mode=delete')); // 把 -wal 并进拷贝里，成为单个文件
  dropTempDb(dst);
}

// ---------- 合并 ----------

const ROLL_DIRS = ['sessions', 'archived_sessions'];
/** 聊天原文文件的「名字」：同一条会话压缩前后（.jsonl / .jsonl.zst）、归档前后都算同一个。 */
const rollKey = p => path.basename(String(p)).replace(/\.zst$/, '');

/** state 库里：聊天原文文件名 → 会话 id。 */
function rollOwners(p, into = new Map()) {
  if (!p || !exists(p)) return into;
  try {
    withDb(p, true, db => {
      const cols = new Set(db.prepare('pragma table_info(threads)').all().map(r => r.name));
      if (!cols.has('rollout_path')) return;
      for (const r of db.prepare('select id, rollout_path from threads').all()) if (r.rollout_path) into.set(rollKey(r.rollout_path), String(r.id));
    });
  } catch { /* 读不了就当作没有，文件按「较新的留下」处理 */ }
  return into;
}

/** 别的电脑上的路径 …/.codex/sessions/2026/… 换成这台的 <home>/sessions/2026/…。 */
function pathRewriter(home) {
  return p => {
    const m = /[\\/]((?:archived_)?sessions)[\\/](.+)$/.exec(p);
    return m ? path.join(home, m[1], ...m[2].split(/[\\/]/)) : p;
  };
}

const plainObj = v => v && typeof v === 'object' && !Array.isArray(v);
/** 左侧栏状态等 JSON：以 base 为准，加上 other 多出来的；用 other 那份的会话（update），它的条目用 other 的。 */
function unionJson(b, o, update) {
  if (plainObj(b) && plainObj(o)) {
    const out = { ...b };
    for (const [k, v] of Object.entries(o)) {
      if (!(k in out)) out[k] = v;
      else if (update.has(k)) out[k] = v;
      else out[k] = unionJson(out[k], v, update);
    }
    return out;
  }
  if (Array.isArray(b) && Array.isArray(o)) {
    const seen = new Set(b.map(x => JSON.stringify(x)));
    return [...b, ...o.filter(x => !seen.has(JSON.stringify(x)))];
  }
  return b;
}

/** session_index.jsonl：每条会话一行，按 id 合并，同一条取 updated_at 较新的。 */
function unionIndex(bText, oText, update) {
  const rows = [], byId = new Map();
  const add = (line, fromOther) => {
    if (!line.trim()) return;
    let j = null;
    try { j = JSON.parse(line); } catch { /* 看不懂的行原样留着 */ }
    const id = j && j.id;
    if (!id) { if (!fromOther || !rows.includes(line)) rows.push(line); return; }
    if (!byId.has(id)) { byId.set(id, rows.length); rows.push(line); return; }
    const i = byId.get(id);
    let old = null; try { old = JSON.parse(rows[i]); } catch { /* */ }
    if (fromOther && (update.has(id) || String(j.updated_at || '') > String((old || {}).updated_at || ''))) rows[i] = line;
  };
  for (const l of bText.split('\n')) add(l, false);
  for (const l of oText.split('\n')) add(l, true);
  return rows.join('\n') + (rows.length ? '\n' : '');
}

/**
 * 把 other 文件夹里的非数据库文件合进 base（Codex 数据的文件夹结构）。
 * ctx：
 *   dec      会话去留 {update, add, keep}（Set）
 *   owners   聊天原文文件名 → 会话 id
 *   rels     要处理的顶层项目（文件夹、文件）
 *   keepOld(rel, lossless)  base 里的 rel 要被换掉前调用：留一份旧的（备份库挪进旧版本，本机挪到还原前）
 *   placed(rel)             往 base 放进了 rel
 *   localConfig             true：config.toml 只在 base 没有时才放（本机的设置不动）
 *   vault                   true：base 是备份库（不顺着链接写，遇到链接挡路就把链接挪进旧版本）；否则 base 是本机 ~/.codex
 */
function mergeFiles(base, other, ctx) {
  const { dec, owners, stats } = ctx;
  const put = (rel, how) => {
    const o = path.join(other, rel), b = path.join(base, rel);
    // 所在文件夹是链接：可能指到外面，不顺着它往里写
    const lk = linkAt(base, b, !ctx.vault);
    if (lk === '..') { stats.skipped.push(rel); return; }
    if (lk) {
      // 备份库里这一级是链接（或文件）、另一边是普通文件夹：链接挪进旧版本，换成文件夹（备份库里不留指到外面的路）。
      // 本机（同步到这台）的链接是用户自己的，不动，这些文件跳过
      const ol = lstat(path.join(other, lk));
      if (!(ctx.vault && ol && ol.isDirectory() && !ol.isSymbolicLink())) { stats.skipped.push(rel); return; }
      try { ctx.keepOld(lk, false); } catch (e) { stats.failed.push(`${rel}：${e && e.message || e}`); return; }
    }
    try {
      const ob = lstat(b);
      if (ob) {
        if (how === 'missing' || sameContent(o, b)) return;
        if (how === 'newer' && !((lstat(o).mtimeMs || 0) > (ob.mtimeMs || 0))) return;
        // 本机这里是普通文件夹、另一边是链接：不拿别处的链接换掉这台的文件夹
        if (!ctx.vault && ob.isDirectory()) { stats.skipped.push(rel); return; }
        ctx.keepOld(rel, isPlain(b) && isPlain(o) && F.isPrefix(b, o));
      }
      copyEntry(o, b);
      ctx.placed(rel);
      stats.n++; stats.size += (lstat(o) || { size: 0 }).size;
    } catch (e) {
      if (e instanceof CodexError) throw e;
      if (e && e.code === 'ENOENT') return;
      stats.failed.push(`${rel}：${e && e.message || e}`);
    }
  };
  const writeMerged = (rel, text) => {
    const b = path.join(base, rel);
    if (exists(b) && fs.readFileSync(b, 'utf8') === text) return;
    if (exists(b)) ctx.keepOld(rel, false);
    const tmp = `${b}.${process.pid}${PART}`;
    try { fs.writeFileSync(tmp, text, 'utf8'); fs.renameSync(tmp, b); } finally { if (exists(tmp)) fs.unlinkSync(tmp); } // 只会是本工具自己建的临时文件
    ctx.placed(rel);
    stats.n++; stats.size += Buffer.byteLength(text);
  };
  const rels = new Set(ctx.rels);

  // 1. 聊天原文：跟着会话走，整条用哪边的就用哪边的文件
  const groups = new Map();
  for (const d of ROLL_DIRS) {
    if (!rels.has(d)) continue;
    for (const [side, root] of [['b', base], ['o', other]]) {
      for (const p of entries(path.join(root, d))) {
        const k = rollKey(p);
        const g = groups.get(k) || { b: [], o: [] };
        g[side].push(path.relative(root, p));
        groups.set(k, g);
      }
    }
  }
  for (const [k, g] of groups) {
    if (!g.o.length) continue;
    const t = owners.get(k);
    if (t && dec.skip && dec.skip.has(t)) continue; // 用户在这台删掉的会话：不加回来
    const choice = t && (dec.update.has(t) || dec.add.has(t)) ? 'other' : t && dec.keep.has(t) ? 'base' : 'union';
    if (choice === 'other') {
      const want = new Set(g.o);
      for (const rel of g.b) if (!want.has(rel)) { ctx.keepOld(rel, false); }
      for (const rel of g.o) put(rel, 'replace');
    } else if (choice === 'base') {
      if (!g.b.length) for (const rel of g.o) put(rel, 'missing');
    } else for (const rel of g.o) put(rel, 'newer');
  }

  // 2. 其他文件夹、文件
  for (const top of rels) {
    if (ROLL_DIRS.includes(top)) continue;
    const o = path.join(other, top);
    if (!exists(o)) continue;
    if (top === '.codex-global-state.json' || top === 'session_index.jsonl') {
      const oText = fs.readFileSync(o, 'utf8');
      const b = path.join(base, top);
      if (!exists(b)) { put(top, 'missing'); continue; }
      const bText = fs.readFileSync(b, 'utf8');
      if (top === 'session_index.jsonl') { writeMerged(top, unionIndex(bText, oText, dec.update)); continue; }
      let bj, oj;
      try { oj = JSON.parse(oText); } catch { stats.skipped.push(top); continue; } // 另一边正写到一半：这次先不合
      try { bj = JSON.parse(bText); } catch { put(top, 'replace'); continue; } // 这边的坏了：换成另一边的（旧的留着）
      const merged = unionJson(bj, oj, dec.update);
      if (JSON.stringify(merged) !== JSON.stringify(bj)) writeMerged(top, JSON.stringify(merged));
      continue;
    }
    if (top === 'config.toml' && ctx.localConfig) { put(top, 'missing'); continue; }
    for (const p of entries(o)) put(path.relative(other, p), 'newer');
  }
}

/**
 * 合并数据库：把 otherDb 合进 baseDb 的一份拷贝，返回合好的临时文件（调用方决定怎么换上去）。
 * 没有任何变化时返回 null。
 */
function mergeDbCopy(baseDb, otherDb, tmp, { decisions, rewritePath }) {
  cloneDb(baseDb, tmp);
  try {
    const st = M.mergeDb(sql().DatabaseSync, tmp, otherDb, { decisions, rewritePath });
    const changed = st.changed;
    if (changed && !quickCheck(tmp)) throw new CodexError(`合并后的数据库检查不通过：${path.basename(baseDb)}`, 'BAD_MERGE');
    if (!changed) { removeTemp(tmp); return { tmp: null, stats: st }; }
    return { tmp, stats: st };
  } catch (e) {
    removeTemp(tmp);
    throw e;
  }
}

/** 两边 state 库算出的会话去留（Set 版）。skip 可以是 Set，也可以是「拿 other 的会话时间表算出 Set」的函数。 */
function decisionsFor(baseState, otherState, skip = new Set()) {
  const b = baseState && exists(baseState) ? M.clockOf(sql().DatabaseSync, baseState) : new Map();
  const o = otherState && exists(otherState) ? M.clockOf(sql().DatabaseSync, otherState) : new Map();
  if (typeof skip === 'function') skip = skip(o || new Map());
  const d = M.decide(b || new Map(), o || new Map(), skip);
  return { raw: d, update: new Set(d.update), add: new Set(d.add), keep: new Set(d.keep), skip: new Set(d.skip), baseIds: new Set((b || new Map()).keys()) };
}

// ---------- 删掉的会话 ----------
// 规则（1.2.3 起）：删掉的会话，删了以后有人在别处（别的电脑）接着聊过，就照样同步过来；
// 删了以后没人动过，就不同步（备份库里照样留着）。同步从来不删这台已有的会话。

/** 一条删除记录的时间（毫秒）：这条会话在删掉它的那台电脑上最后一次还在的时间；老记录没有就用记下删除的时间。
 *  算不出来返回 0（等于不拦，宁可多同步）。 */
function deletedAt(d) {
  if (d && Number(d.aliveMs) > 0) return Number(d.aliveMs);
  const s = d && (d.aliveAt || d.time);
  const ms = s ? Date.parse(String(s).replace(' ', 'T')) : NaN;
  return Number.isFinite(ms) ? ms : 0;
}

/** 删掉以后没人再动过的会话 ID（不同步）。clock：Map(id → 会话最后更新时间，毫秒)。 */
function staleDeleted(man, clock) {
  const out = new Set();
  for (const [id, d] of Object.entries((man && man.deleted) || {})) {
    const ms = clock.get(id);
    if (ms === undefined || ms <= deletedAt(d)) out.add(id);
  }
  return out;
}

/** 两份删除记录合起来：同一条会话取较晚的那次删除。 */
function mergeDeleted(a, b) {
  const out = { ...(a || {}) };
  for (const [id, d] of Object.entries(b || {})) if (!out[id] || deletedAt(d) > deletedAt(out[id])) out[id] = d;
  return out;
}

// ---------- 一下少了很多条（1.5.0 起） ----------
// 备份时发现这台比上次一下少了很多条：多半是数据没了（重装系统后先开了 ChatGPT、时间机器恢复了旧数据、挪走了 ~/.codex），
// 不一定是用户删的。这时先记成「等用户确认」（manifest.vanished[这台电脑的编号]，格式和删除记录一样），不记成删除：
// - 不跟着局域网传给别的电脑（absorb 不拿对方的 vanished），别的电脑照常同步；
// - 这台同步时先不加回来（和以前一样），等用户回答：「数据没了」→ 去掉这些记录，同步时加回来；「是我自己删的」→ 照删除算。
// 平时在 ChatGPT 里删一两条，照样直接记成删除，不问。
const VANISH_MANY = 10, VANISH_SOME = 3;
/** 左侧能看到的会话少了 gone 条（上次有 before 条，现在剩 after 条）：要不要先问用户。 */
function bulkVanish(gone, before, after) {
  return gone >= VANISH_MANY || (gone >= VANISH_SOME && gone * 2 >= before) || (gone > 0 && after === 0);
}
/** 这台电脑等用户确认的那些：{ 会话 ID → 记录 }，没有就是 null。 */
const pendingOf = (man, id) => ((man && man.vanished) || {})[id] || null;
/** 等用户确认、之后也没人在别处接着聊过的会话 ID：这台同步时先不加回来。 */
function heldVanished(man, clock, meId) {
  return staleDeleted({ deleted: pendingOf(man, meId) || {} }, clock);
}
/** 备份库（或任何 codex 文件夹）里会话表的会话。 */
function threadsIn(root) {
  const rel = dbItems(root).find(r => family(r) === 'state.sqlite');
  return rel ? threads(path.join(root, rel)) : null;
}
/** 用户看得到的会话：左侧列着的，或者归档了的（子任务、还没说过话的空会话不算）。 */
const worthAsking = t => !t.sub && (t.visible || !!t.archived);
/** 备份库里归档了的会话，这台没有、同步时会放回来的（删了没人再动过的、等用户确认的不算）。 */
const archivedMissing = (t, id, local, stale, held) => !!t && !t.visible && !!t.archived && !t.sub && !local.has(id) && !stale.has(id) && !held.has(id);
/** 这台电脑等用户确认的会话里，备份库里有、同步时会被先留着不加回来的那些（给界面列出来；子任务不列，归档的标出来）。 */
function heldList(man, meId, ths, local, stale) {
  const pend = pendingOf(man, meId);
  if (!pend || !ths) return [];
  const out = [];
  for (const [id, d] of Object.entries(pend)) {
    const t = ths.get(id);
    if (!t || !worthAsking(t) || (local && local.has(id)) || (stale && stale.has(id)) || t.ms > deletedAt(d)) continue;
    out.push({ title: t.title, ms: t.ms, archived: !t.visible && t.archived });
  }
  return out.sort((a, b) => b.ms - a.ms);
}
const times = pend => (pend ? Object.values(pend).map(d => String((d && d.time) || '')).filter(Boolean).sort() : []);
const firstTime = pend => times(pend)[0] || null;
/** 最晚的那批是什么时候记下的：用户回答时带回来，只回答当时看到的那些（之后新记下的下次再问）。 */
const lastTime = pend => times(pend).slice(-1)[0] || null;

/**
 * 用户回答「这台一下少了的那些会话」：'lost' = 数据没了（不当成删除，同步时加回来）；'mine' = 是我自己删的（照删除算）。
 * 只改备份库里的 manifest.json，不碰 ~/.codex，也不删任何文件。
 */
function answerVanished(o, answer, upTo = null) {
  o = resolve(o);
  if (answer !== 'lost' && answer !== 'mine') throw new CodexError('内部错误：不认识的回答。', 'BAD_ANSWER');
  if (exists(path.join(o.vault, '.备份中'))) throw new CodexError('备份还没做完，请稍后再回答。', 'INCOMPLETE');
  const man = loadManifest(o.vault);
  const me = machine(o);
  const pend = pendingOf(man, me.id);
  if (!pend) return { answer, count: 0 };
  // 只回答用户当时看到的那些：之后（比如另一台来拿时自动备份）新记下的，留着下次再问
  const mine = Object.fromEntries(Object.entries(pend).filter(([, d]) => !upTo || String((d && d.time) || '') <= String(upTo)));
  if (answer === 'mine') man.deleted = mergeDeleted(man.deleted, mine);
  for (const id of Object.keys(mine)) delete pend[id];
  if (!Object.keys(pend).length) delete man.vanished[me.id];
  if (!Object.keys(man.vanished).length) delete man.vanished;
  saveManifest(o.vault, man);
  return { answer, count: Object.keys(mine).length };
}

// ---------- 数据库 ----------

/** 要带走的数据库（相对路径）：会话列表、聊天正文、记忆等；日志库不要。 */
function dbItems(home) {
  const top = F.listDir(home).filter(n => n.endsWith('.sqlite') && !n.startsWith('logs_') && isPlain(path.join(home, n)));
  const sub = F.listDir(path.join(home, 'sqlite')).filter(n => n.endsWith('.db') && isPlain(path.join(home, 'sqlite', n)));
  return [...top, ...sub.map(n => `sqlite/${n}`)];
}
const managed = home => [...dbItems(home), ...[...DIRS, ...FILES].filter(x => exists(path.join(home, x)))];

/** 数据库连同它的 -wal/-shm/-journal 一起算。 */
function withSidecars(home, rels) {
  const out = [];
  for (const rel of rels) {
    out.push(rel);
    if (/\.(sqlite|db)$/.test(rel)) for (const s of SIDECARS) out.push(rel + s);
  }
  return [...new Set(out)].filter(r => exists(path.join(home, r)));
}
/** state_5.sqlite → state.sqlite：不同版本的 Codex 会换数据库编号。 */
const family = rel => rel.replace(/_\d+(\.sqlite)$/, '$1');

function openRo(p) { return new (sql().DatabaseSync)(p, { readOnly: true, timeout: 30000 }); }
function withDb(p, ro, fn) {
  const db = ro ? openRo(p) : new (sql().DatabaseSync)(p, { timeout: 30000 });
  try { return fn(db); } finally { db.close(); }
}

/** paths 里正被某个程序打开着的文件（真实路径）。Windows 上没有 lsof：有 -shm 的库就当作开着。 */
function filesInUse(paths, platform) {
  const have = paths.filter(exists);
  if (!have.length) return new Set();
  if (platform === 'win32') return new Set(have.filter(p => exists(p + '-shm')).map(p => fs.realpathSync(p)));
  const lsof = fs.existsSync('/usr/sbin/lsof') ? '/usr/sbin/lsof' : 'lsof';
  const r = spawnSync(lsof, ['-F', 'n', '--', ...have], { encoding: 'utf8' });
  // 查不了（没有 lsof、出错）：当作都开着，只读直接打开，不去拷贝可能写到一半的文件
  if (r.error || (r.status !== 0 && r.status !== 1)) return new Set(have.map(realOf));
  return new Set((r.stdout || '').split('\n').filter(l => l.startsWith('n')).map(l => l.slice(1)));
}
const realOf = p => { try { return fs.realpathSync(p); } catch { return p; } };

/** 用库 p 做 fn。Codex 正开着它：直接只读打开（和 Codex 同时读写没问题）。
 *  没人在用：只读打开也会动到旁边的 -shm 甚至新建它，所以先把库（和 -wal）拷到 scratch，在拷贝上读，原处一点不碰。 */
async function readable(p, scratch, inUse, fn) {
  if (inUse.has(realOf(p))) return await fn(p);
  fs.mkdirSync(scratch, { recursive: true });
  const tmp = path.join(scratch, path.basename(p));
  try {
    for (const s of ['', '-wal']) if (exists(p + s)) fs.copyFileSync(p + s, tmp + s);
    withDb(tmp, false, db => db.exec('pragma journal_mode=delete')); // 把 -wal 并进拷贝里
    return await fn(tmp);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true }); // 只会是本工具自己建的临时文件夹
  }
}
/** 读数据库用的临时文件夹：放在系统临时目录，不往备份库和 ~/.codex 里放东西。 */
const scratchDir = () => path.join(os.tmpdir(), `会话方舟-读取-${process.pid}-${Date.now()}${PART}`);
const dbPaths = (home, rels) => rels.flatMap(r => ['', '-wal'].map(s => path.join(home, r + s)));

/** {version: 迁移版本, rows: {表: 行数}} */
function dbInfo(p) {
  return withDb(p, true, db => {
    const tables = db.prepare("select name from sqlite_master where type='table'").all().map(r => r.name);
    const rows = {};
    for (const t of tables) rows[t] = db.prepare(`select count(*) as n from "${t.replace(/"/g, '""')}"`).get().n;
    const version = tables.includes('_sqlx_migrations') ? db.prepare('select max(version) as v from _sqlx_migrations').get().v : null;
    return { version, rows };
  });
}

/** state 库里的会话：Map(id → {ms, title, visible, …})。看不懂这个版本的表就返回 null。 */
function threads(p) {
  try {
    return withDb(p, true, db => {
      const cols = new Set(db.prepare('pragma table_info(threads)').all().map(r => r.name));
      if (!cols.has('id')) return null;
      const has = c => cols.has(c);
      const upd = has('updated_at_ms') ? 'coalesce(updated_at_ms, updated_at * 1000)' : has('updated_at') ? 'updated_at * 1000' : '0';
      const labels = ['name', 'title', 'preview', 'first_user_message'].filter(has).map(n => `nullif(${n}, '')`);
      const label = labels.length ? `coalesce(${labels.join(', ')}, '')` : "''";
      const visible = [has('preview') ? "preview <> ''" : '', has('archived') ? 'archived = 0' : '',
        has('source') ? "substr(source, 1, 1) <> '{'" : ''].filter(Boolean).join(' and ') || '1';
      const sub = has('source') ? "substr(source, 1, 1) = '{'" : '0'; // 子任务（另开的小会话）
      const opt = (c, as) => (has(c) ? `${c} as ${as}` : `null as ${as}`);
      const created = has('created_at_ms') ? 'coalesce(created_at_ms, created_at * 1000)' : has('created_at') ? 'created_at * 1000' : 'null';
      const q = `select id, ${upd} as ms, ${label} as label, (${visible}) as vis, (${sub}) as sub, ${created} as created,
        ${opt('cwd', 'cwd')}, ${opt('model', 'model')}, ${opt('is_pinned', 'pinned')}, ${opt('archived', 'archived')},
        ${opt('tokens_used', 'tokens')} from threads`;
      const out = new Map();
      for (const r of db.prepare(q).all()) {
        out.set(r.id, {
          ms: Number(r.ms) || 0, title: String(r.label || '').split(/\s+/).filter(Boolean).join(' ').slice(0, 80),
          visible: !!r.vis, sub: !!r.sub, created: Number(r.created) || 0, cwd: r.cwd || '', model: r.model || '',
          pinned: !!r.pinned, archived: !!r.archived, tokens: Number(r.tokens) || 0,
        });
      }
      return out;
    });
  } catch { return null; }
}

function quickCheck(p) {
  try { return withDb(p, true, db => db.prepare('pragma quick_check').get().quick_check === 'ok'); } catch { return false; }
}
function dropTempDb(tmp) { for (const s of SIDECARS) if (exists(tmp + s)) fs.unlinkSync(tmp + s); }
/** 删掉本工具自己建的临时库（名字里一定带 .codexbak-part；不带的一律拒绝，防止误删真数据）。 */
function removeTemp(tmp) {
  if (!String(tmp).includes(PART)) throw new CodexError(`内部错误：拒绝删除不是临时文件的东西：${tmp}`, 'NOT_TEMP');
  dropTempDb(tmp);
  if (exists(tmp)) fs.unlinkSync(tmp); // 只会是本工具自己建的临时文件
}

/** 用 SQLite 自带的备份功能拷一份完整、一致的库（Codex 开着、正在写也没关系），存成不依赖 -wal 的单个文件。 */
async function snapshot(src, dst, scratch, inUse) {
  const tmp = `${dst}.${process.pid}${PART}`;
  fs.mkdirSync(path.dirname(tmp), { recursive: true });
  try {
    await readable(src, scratch, inUse, async p => {
      const s = openRo(p);
      try { await sql().backup(s, tmp); } finally { s.close(); }
    });
    withDb(tmp, false, db => db.exec('pragma journal_mode=delete'));
    dropTempDb(tmp);
    if (!quickCheck(tmp)) throw new CodexError(`拷出来的数据库检查不通过：${src}`, 'BAD_SNAPSHOT');
    return tmp;
  } catch (e) {
    if (exists(tmp)) fs.unlinkSync(tmp);
    dropTempDb(tmp);
    throw e;
  }
}

// ---------- 机器、进程 ----------

function machineId(platform = process.platform) {
  try {
    if (platform === 'darwin') {
      const out = spawnSync('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8' }).stdout || '';
      const m = /"IOPlatformUUID" = "([^"]+)"/.exec(out);
      if (m) return m[1];
    } else if (platform === 'win32') {
      const out = spawnSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], { encoding: 'utf8' }).stdout || '';
      const m = /MachineGuid\s+REG_SZ\s+(\S+)/.exec(out);
      if (m) return m[1];
    } else {
      return fs.readFileSync('/etc/machine-id', 'utf8').trim();
    }
  } catch { /* 拿不到就用电脑名 */ }
  return os.hostname();
}
const machine = o => o.machine || { id: machineId(o.platform), name: os.hostname().replace(/\.local$/, '') };

const CANT_CHECK = '（检查不了有没有程序在用 Codex 的数据，为安全起见先不写入）';
/** 还在运行、可能会写 ~/.codex 的程序。 */
function codexProcesses(o) {
  o = resolve(o);
  if (o.checkRunning === false) return [];
  const found = [];
  if (isDefaultHome(o)) {
    if (o.platform === 'win32') {
      const r = spawnSync('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
      if (r.error || r.status !== 0) found.push(CANT_CHECK); // 查不了就当作还在运行，不冒险写入
      const out = r.stdout || '';
      for (const line of out.split(/\r?\n/)) {
        const name = (/^"([^"]+)"/.exec(line) || [])[1];
        if (name && ['chatgpt.exe', 'codex.exe', 'codex-x.exe'].includes(name.toLowerCase())) found.push(name);
      }
    } else {
      const r = spawnSync('ps', ['-axo', 'comm'], { encoding: 'utf8' });
      if (r.error || r.status !== 0) found.push(CANT_CHECK);
      const out = r.stdout || '';
      for (const line of out.split('\n')) {
        const base = line.split('/').pop().trim().toLowerCase();
        if (line.endsWith('/ChatGPT.app/Contents/MacOS/ChatGPT') || line.includes('/Codex.app/Contents/MacOS/') || ['codex', 'codex-x'].includes(base)) found.push(line.trim());
      }
    }
  }
  if (o.platform !== 'win32') {
    const files = withSidecars(o.codexHome, dbItems(o.codexHome)).filter(r => !r.endsWith('-shm')).map(r => path.join(o.codexHome, r));
    if (files.length) {
      const lsof = fs.existsSync('/usr/sbin/lsof') ? '/usr/sbin/lsof' : 'lsof';
      const r = spawnSync(lsof, ['-F', 'c', '--', ...files], { encoding: 'utf8' });
      if (r.error || (r.status !== 0 && r.status !== 1)) found.push(CANT_CHECK);
      const out = r.stdout || '';
      for (const l of out.split('\n')) if (l.startsWith('c')) found.push(`${l.slice(1)}（正在使用 Codex 的数据库）`);
    }
  }
  return [...new Set(found)].sort();
}

function codexVersion(o) {
  if (!isDefaultHome(o) || o.platform !== 'darwin') return '';
  const exe = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
  if (!fs.existsSync(exe)) return '';
  const r = spawnSync(exe, ['--version'], { encoding: 'utf8', timeout: 20000 });
  return (r.stdout || '').trim();
}

// ---------- 备份 ----------

const loadManifest = vault => F.readJson(path.join(vault, 'manifest.json'));
const saveManifest = (vault, man) => F.writeJson(man, path.join(vault, 'manifest.json'));
const lostRows = (old, neu) => Object.entries(old.rows).filter(([t, n]) => (neu.rows[t] || 0) < n).map(([t]) => t);

/** 旧库 oldP 里有没有新库 newP 没有的行（按主键比，没有主键按 rowid 比）。
 *  只要有一行对不上、或者比不了，就当作「会丢东西」，旧库要留着。两个库都只读打开。 */
function losesRows(oldP, newP) {
  try {
    return withDb(oldP, true, db => {
      db.exec(`attach database '${newP.replace(/'/g, "''")}' as n`);
      const q = s => `"${s.replace(/"/g, '""')}"`;
      const newTables = new Set(db.prepare("select name from n.sqlite_master where type='table'").all().map(r => r.name));
      for (const { name, sql: ddl } of db.prepare("select name, sql from main.sqlite_master where type='table' and name not like 'sqlite_%'").all()) {
        const has = db.prepare(`select 1 as x from main.${q(name)} limit 1`).get();
        if (!has) continue;
        if (!newTables.has(name)) return true;
        const pk = db.prepare(`pragma main.table_info(${q(name)})`).all().filter(c => c.pk > 0).sort((a, b) => a.pk - b.pk).map(c => q(c.name));
        const withoutRowid = /without\s+rowid/i.test(ddl || '');
        const key = pk.length ? pk.join(', ') : withoutRowid ? null : 'rowid';
        if (!key) return true;
        const k = pk.length > 1 ? `(${key})` : key;
        const miss = db.prepare(`select 1 as x from main.${q(name)} where ${k} not in (select ${key} from n.${q(name)}) limit 1`).get();
        if (miss) return true;
      }
      return false;
    });
  } catch { return true; }
}

/**
 * 把一份 Codex 数据合进备份库 saved：src.dbs 是可以随便改、用完就删的库拷贝（rel → 临时文件），
 * src.root 下是其他文件。两边的会话都留下，同一条取较新的；备份库里要被换掉、又没被新内容包含的，先挪进 oldDir。
 * 返回两个方向的会话去留（decSrc：以 src 为底；decVault：以备份库为底）。
 */
function mergeIntoVault(saved, oldDir, src, stats, onProgress) {
  const keepOld = (rel, lossless) => { if (!lossless) { move(path.join(saved, rel), path.join(oldDir, rel)); stats.displaced++; } };
  const snaps = { ...src.dbs };
  try {
    const dbs = Object.keys(snaps);
    const famVault = new Map(dbItems(saved).map(r => [family(r), r]));
    const srcState = dbs.find(r => family(r) === 'state.sqlite');
    const vaultState = famVault.get('state.sqlite');
    const srcStateP = srcState ? snaps[srcState] : null, vaultStateP = vaultState ? path.join(saved, vaultState) : null;
    const decSrc = decisionsFor(srcStateP, vaultStateP);     // 以 src 为底：备份里较新的才用备份的
    const decVault = decisionsFor(vaultStateP, srcStateP);   // 以备份为底：src 较新的才用 src 的
    stats.added = decVault.raw.add.length; stats.updated = decVault.raw.update.length;
    const owners = rollOwners(vaultStateP, rollOwners(srcStateP));
    for (const rel of dbs) {
      const snap = snaps[rel];
      const vrel = famVault.get(family(rel));
      const vdb = vrel ? path.join(saved, vrel) : null;
      let finalRel = rel;
      if (!vdb) { fs.mkdirSync(path.dirname(path.join(saved, rel)), { recursive: true }); fs.renameSync(snap, path.join(saved, rel)); delete snaps[rel]; }
      else {
        const lv = M.schemaVersion(sql().DatabaseSync, snap), vv = M.schemaVersion(sql().DatabaseSync, vdb);
        let merged = null;
        if ((lv || 0) >= (vv || 0)) {
          // src 的 Codex 不比备份旧：在 src 的拷贝上把备份里的合进来
          M.mergeDb(sql().DatabaseSync, snap, vdb, { decisions: decSrc.raw });
          if (!quickCheck(snap)) throw new CodexError(`合并后的数据库检查不通过：${rel}`, 'BAD_MERGE');
          merged = snap;
        } else {
          // 备份来自更新版本的 Codex：在备份的拷贝上把 src 的合进来（只合两边都有的列）
          const r = mergeDbCopy(vdb, snap, `${vdb}.m${process.pid}${PART}`, { decisions: decVault.raw });
          removeTemp(snap);
          delete snaps[rel];
          merged = r.tmp; finalRel = vrel;
        }
        if (merged) {
          // 旧库里有合并结果没有的行（两边都改过同一条会话），或者是换了编号的旧库：旧的整份挪进「旧版本」
          if (vrel !== finalRel || losesRows(vdb, merged)) keepOld(vrel, false);
          fs.renameSync(merged, path.join(saved, finalRel));
          delete snaps[rel];
        }
      }
      stats.n++;
      stats.size += fs.statSync(path.join(saved, finalRel)).size;
      if (onProgress) onProgress({ phase: 'copy', file: finalRel });
    }
    // 文件：聊天原文跟着会话走；其他文件新的留下、旧的挪进「旧版本」；备份里有、src 没有的一律保留
    mergeFiles(saved, src.root, { dec: decVault, owners, stats, rels: src.rels, keepOld, placed: () => {}, localConfig: false, vault: true });
    return { decSrc, decVault };
  } finally {
    for (const tmp of Object.values(snaps)) removeTemp(tmp);
  }
}

/** 备份写完：更新 manifest 和备份记录。 */
function finishVault(o, man, saved, run, me, stats, marker, who) {
  const state = dbItems(saved).find(r => family(r) === 'state.sqlite');
  const ths = state ? threads(path.join(saved, state)) : null;
  const visible = [...(ths || new Map()).values()].filter(t => t.visible).sort((a, b) => b.ms - a.ms);
  Object.assign(man, {
    backupId: `${run}-${me.id.slice(0, 8)}`, time: now(), machine: me, merged: true,
    codexVersion: man.codexVersion || '', items: managed(saved),
    dbs: Object.fromEntries(dbItems(saved).map(r => [r, { version: dbInfo(path.join(saved, r)).version }])),
    threads: ths ? ths.size : 0, visibleThreads: visible.length,
    latest: visible.slice(0, 10).map(t => [fmtMs(t.ms), t.title]), complete: !stats.failed.length,
  });
  man.restoredOn = man.restoredOn || {};
  saveManifest(o.vault, man);
  fs.unlinkSync(marker);
  const line = `${now()}  ${who}：更新 ${stats.n} 个文件（${human(stats.size)}），左侧会话 ${visible.length} 条（含子任务共 ${ths ? ths.size : 0} 条）`;
  fs.appendFileSync(path.join(o.vault, '备份记录.txt'), line + '\n', 'utf8');
  if (stats.failed.length) {
    throw new CodexError(`备份没有全部完成：有 ${stats.failed.length} 个文件没复制成功（第一个：${stats.failed[0]}）。已经复制好的都在备份库里，没有丢。请检查磁盘空间后再备份一次。`, 'PARTIAL');
  }
  return { visible, ths, line };
}

function startVault(o) {
  const saved = path.join(o.vault, 'codex');
  fs.mkdirSync(saved, { recursive: true });
  const marker = path.join(o.vault, '.备份中');
  fs.writeFileSync(marker, now(), 'utf8');
  const run = runId(path.join(o.vault, '旧版本'));
  return { saved, marker, run, oldDir: path.join(o.vault, '旧版本', run, 'codex'),
    stats: { n: 0, size: 0, displaced: 0, skipped: [], failed: [], added: 0, updated: 0 } };
}

/** 备份：把这台的 Codex 合进备份库。对 ~/.codex 只读，Codex 开着也行。 */
async function backup(o, { onProgress } = {}) {
  o = resolve(o);
  const home = o.codexHome;
  if (!(F.isDir(home) && dbItems(home).length)) throw new CodexError(`没找到 Codex 的数据：${home}`, 'NO_CODEX');
  const man = loadManifest(o.vault) || {};
  const me = machine(o);
  const t0 = Date.now();
  const { saved, marker, run, oldDir, stats } = startVault(o);
  const dbs = dbItems(home);
  const inUse = filesInUse(dbPaths(home, dbs), o.platform);
  const snaps = {};
  let dec;
  try {
    // 本机的库各拷一份一致的快照（Codex 开着也行），放在备份库里的临时名字下
    for (const rel of dbs) {
      if (onProgress) onProgress({ phase: 'db', file: rel });
      snaps[rel] = await snapshot(path.join(home, rel), path.join(saved, rel), scratchDir(), inUse);
    }
  } catch (e) { for (const t of Object.values(snaps)) removeTemp(t); throw e; }
  dec = mergeIntoVault(saved, oldDir, { dbs: snaps, root: home, rels: [...DIRS, ...FILES].filter(x => exists(path.join(home, x))) }, stats, onProgress);
  // 上次备份或同步时这台还有、现在没了的会话：是在这台上删掉的，记下来。aliveAt = 上次还看见它的时间；
  // 之后别处有人接着聊过（会话时间晚于 aliveAt）就照样同步，没人动过就不同步（见上面「删掉的会话」）
  const liveIds = dec.decSrc.baseIds;
  const prev = (man.machines || {})[me.id] || {};
  const prevIds = prev.ids;
  const aliveAt = String((prev.synced > prev.time ? prev.synced : prev.time) || '') || now();
  const aliveMs = Number(prev.seenAt) || deletedAt({ time: aliveAt }) || Date.now(); // seenAt：上次记下 ids 的时间（毫秒）
  man.deleted = man.deleted || {};
  const gone = prevIds ? prevIds.filter(id => !liveIds.has(id)) : [];
  // 按会话来数：子任务（另开的小会话）不算，归档的也算；备份库里查不到的也算上（宁可多问，不悄悄记成删除）
  const vth = gone.length ? threadsIn(saved) : null;
  const counts = id => { const t = vth && vth.get(id); return !t || worthAsking(t); };
  const goneN = gone.filter(counts).length;
  let vanishedNew = 0;
  if (gone.length && bulkVanish(goneN, prevIds.filter(counts).length, [...liveIds].filter(counts).length)) {
    // 一下少了很多条：先记成「等用户确认」，不当成删除（见上面「一下少了很多条」）
    man.vanished = man.vanished || {};
    const pend = man.vanished[me.id] = man.vanished[me.id] || {};
    for (const id of gone) pend[id] = { time: now(), aliveAt, aliveMs, machine: me.name };
    vanishedNew = goneN;
  } else {
    // 同一条删了、同步回来、又删：是新的一次删除，记录换成这次的
    for (const id of gone) man.deleted[id] = { time: now(), aliveAt, aliveMs, machine: me.name };
  }
  // 等确认的那些又回到了这台（比如从时间机器恢复了）：不用再问
  const pendNow = pendingOf(man, me.id);
  if (pendNow) {
    for (const id of Object.keys(pendNow)) if (liveIds.has(id)) delete pendNow[id];
    if (!Object.keys(pendNow).length) { delete man.vanished[me.id]; if (!Object.keys(man.vanished).length) delete man.vanished; }
  }
  man.machines = man.machines || {};
  if (man.machine && !man.machines[man.machine.id]) man.machines[man.machine.id] = { name: man.machine.name, time: man.time };
  man.machines[me.id] = { ...(man.machines[me.id] || {}), name: me.name, time: now(), seenAt: Date.now(), ids: [...liveIds] };
  man.codexHome = home;
  man.codexVersion = codexVersion(o) || man.codexVersion || '';
  const { visible, ths, line } = finishVault(o, man, saved, run, me, stats, marker, me.name);
  return {
    time: man.time, run, files: stats.n, bytes: stats.size, displaced: stats.displaced, skipped: stats.skipped,
    added: stats.added, updated: stats.updated,
    // 这次发现一下少了多少条（左侧能看到的）、现在等用户确认的有哪些
    vanishedNew, vanished: heldList(man, me.id, ths, liveIds, staleDeleted(man, new Map([...(ths || new Map())].map(([id, t]) => [id, t.ms])))), vanishedAt: firstTime(pendingOf(man, me.id)), vanishedUpTo: lastTime(pendingOf(man, me.id)),
    visible: visible.length, total: ths ? ths.size : 0, latest: man.latest, size: treeSize(saved), seconds: (Date.now() - t0) / 1000, line,
  };
}

/**
 * 局域网收到另一台电脑的备份库（srcVault，里面有 manifest.json 和 codex/；是临时拷贝，用完会被删掉）：合进这台的备份库。
 * 只动备份库，不动这台的 ~/.codex；之后再用「同步到这台」合进来。
 */
function absorb(o, srcVault, { from = '另一台电脑', onProgress } = {}) {
  o = resolve(o);
  if (!String(srcVault).includes(PART)) throw new CodexError('内部错误：收到的数据要放在临时文件夹里。', 'NOT_TEMP');
  const sman = loadManifest(srcVault);
  if (!sman || !sman.complete) throw new CodexError(`「${from}」上还没有完整的 Codex 备份。`, 'NO_BACKUP');
  const sroot = path.join(srcVault, 'codex');
  const srcDbs = {};
  for (const rel of dbItems(sroot)) {
    if (!quickCheck(path.join(sroot, rel))) throw new CodexError(`收到的数据库检查不通过：${rel}（传输出错？再同步一次）`, 'BAD_DB');
    srcDbs[rel] = path.join(sroot, rel);
  }
  const man = loadManifest(o.vault) || {};
  const me = machine(o);
  const t0 = Date.now();
  const { saved, marker, run, oldDir, stats } = startVault(o);
  mergeIntoVault(saved, oldDir, { dbs: srcDbs, root: sroot, rels: [...DIRS, ...FILES].filter(x => exists(path.join(sroot, x))) }, stats, onProgress);
  // 删除记录、各台电脑的记录：两边合起来，同一台取较新的那条。
  // 「一下少了、等用户确认」的记录（vanished）只对记下它的那台电脑有用，不从对方拿，这台自己的原样留着
  // 对方的删除记录：时间不能晚于现在（对方时钟不准，或者记录不对，都不能让会话永远同步不回来）
  const nowMs = Date.now(), theirs = {};
  for (const [id, d] of Object.entries((sman.deleted && typeof sman.deleted === 'object') ? sman.deleted : {})) {
    if (!d || typeof d !== 'object') continue;
    theirs[id] = deletedAt(d) > nowMs ? { ...d, aliveMs: nowMs } : d;
  }
  man.deleted = mergeDeleted(man.deleted, theirs);
  man.machines = man.machines || {};
  const when = m => String((m && (m.synced > m.time ? m.synced : m.time)) || '');
  // 「这台电脑」自己的记录只认这台记下的，不拿对方那里的（对方那份要么更旧，要么不该由它来定）
  for (const [id, m] of Object.entries(sman.machines || {})) if (id !== me.id && (!man.machines[id] || when(m) > when(man.machines[id]))) man.machines[id] = m;
  if (!man.codexVersion) man.codexVersion = sman.codexVersion || '';
  const { visible, ths, line } = finishVault(o, man, saved, run, me, stats, marker, `${me.name}（收到「${from}」）`);
  return { time: man.time, run, files: stats.n, bytes: stats.size, displaced: stats.displaced, added: stats.added, updated: stats.updated,
    visible: visible.length, total: ths ? ths.size : 0, seconds: (Date.now() - t0) / 1000, line };
}

// ---------- 分类 ----------

/** 备份里的东西按用途分组。test 按相对路径（第一段）判断属于哪一类；第一个对上的算数。 */
const CATEGORIES = [
  { key: 'list', name: '会话列表与项目', desc: '左侧会话列表、项目、置顶、归档、侧栏顺序',
    test: r => /^state_\d+\.sqlite$/.test(r) || ['.codex-global-state.json', 'session_index.jsonl'].includes(r) },
  { key: 'chat', name: '聊天正文', desc: '每条会话的完整聊天记录',
    test: r => /^thread_history_\d+\.sqlite$/.test(r) || /^(sessions|archived_sessions)(\/|$)/.test(r) },
  { key: 'memory', name: '记忆', desc: 'Codex 记住的事情',
    test: r => /^memories(_\d+\.sqlite)?(\/|$)/.test(r) },
  { key: 'skills', name: '技能与规则', desc: '技能、规则、提示词、风格、AGENTS.md',
    test: r => /^(skills|rules|prompts|styles)(\/|$)/.test(r) || /^AGENTS(\.override)?\.md$/.test(r) },
  { key: 'config', name: '配置', desc: 'config.toml',
    test: r => r === 'config.toml' },
  { key: 'media', name: '图片与附件', desc: '生成的图片、上传的附件、可视化',
    test: r => /^(generated_images|attachments|visualizations)(\/|$)/.test(r) },
  { key: 'other', name: '其他数据', desc: '目标、队列等 Codex 内部数据库', test: () => true },
];

/** 备份（或任意 codex 文件夹）按类别统计：大小、文件数、里面的条目（第二层，最多 200 个）。 */
function categories(root) {
  const out = CATEGORIES.map(c => ({ key: c.key, name: c.name, desc: c.desc, bytes: 0, files: 0, items: new Map() }));
  for (const p of entries(root)) {
    const rel = path.relative(root, p).split(path.sep).join('/');
    const i = CATEGORIES.findIndex(c => c.test(rel));
    const c = out[i];
    const size = (lstat(p) || { size: 0 }).size;
    c.bytes += size; c.files++;
    // 条目：文件夹类按第二层分（某个技能、某个记忆文件），单个文件就是它自己
    const parts = rel.split('/');
    const name = parts.length > 1 ? parts.slice(0, 2).join('/') : rel;
    const it = c.items.get(name) || { name, bytes: 0, files: 0, dir: parts.length > 2 };
    it.bytes += size; it.files++;
    c.items.set(name, it);
  }
  return out.map(c => ({ ...c, items: [...c.items.values()].sort((a, b) => b.bytes - a.bytes).slice(0, 200), itemCount: c.items.size }))
    .filter(c => c.files || c.key !== 'other');
}

// ---------- 查看 ----------

function history(o) {
  o = resolve(o);
  const ev = [];
  const log = path.join(o.vault, '备份记录.txt');
  if (F.isFile(log)) {
    for (const line of fs.readFileSync(log, 'utf8').split('\n')) {
      const m = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\s+(.*?)：更新 (\d+) 个文件（([^）]*)），左侧会话 (\d+) 条/.exec(line.trim());
      if (m) ev.push({ kind: 'backup', app: 'codex', time: m[1], machine: m[2], files: +m[3], size: m[4], sessions: +m[5] });
    }
  }
  for (const n of F.listDir(path.join(o.vault, '还原记录'))) {
    if (!n.endsWith('.json')) continue;
    const r = F.readJson(path.join(o.vault, '还原记录', n));
    if (!r || r.failed) continue;
    ev.push({ kind: 'restore', app: 'codex', time: r.time, run: r.run, record: r.run, machine: (r.machine || {}).name || '',
      backupId: r.backupId, undone: !!r.undone, placed: (r.placed || []).length, moved: (r.moved || []).length });
  }
  ev.sort((a, b) => (a.time < b.time ? 1 : -1));
  return ev;
}

/** 备份的情况，加上这台电脑上 Codex 的情况（只读）。 */
async function status(o) {
  o = resolve(o);
  const man = loadManifest(o.vault);
  const saved = path.join(o.vault, 'codex');
  const me = machine(o);
  let list = [], vths = null;
  if (man && man.complete) {
    const state = Object.keys(man.dbs || {}).find(r => family(r) === 'state.sqlite');
    const ths = state && exists(path.join(saved, state)) ? threads(path.join(saved, state)) : null;
    vths = ths;
    list = [...(ths || new Map())].filter(([, t]) => t.visible).map(([id, t]) => ({ id, ...t })).sort((a, b) => b.ms - a.ms);
  }
  // 这台电脑上的 Codex
  const home = o.codexHome;
  const dbs = F.isDir(home) ? dbItems(home) : [];
  let live = { exists: dbs.length > 0, visible: 0, total: 0, latest: null };
  const state = dbs.find(r => family(r) === 'state.sqlite');
  let liveTh = null;
  if (state) {
    const inUse = filesInUse(dbPaths(home, [state]), o.platform);
    const ths = await readable(path.join(home, state), scratchDir(), inUse, async p => threads(p));
    liveTh = ths;
    if (ths) {
      const vis = [...ths.values()].filter(t => t.visible).sort((a, b) => b.ms - a.ms);
      live = { exists: true, visible: vis.length, total: ths.size, latest: vis[0] ? { title: vis[0].title, ms: vis[0].ms } : null };
    }
  }
  if (live.exists) live.bytes = managed(home).reduce((n, r) => n + treeSize(path.join(home, r)), 0);
  // 两边差多少：备份里有、这台没有或比这台新的（同步过来）；这台有、备份里没有或比备份新的（还没备份）
  let sync = null;
  if (man && man.complete) {
    const mine = liveTh || new Map();
    const theirs = new Map(list.map(t => [t.id, t]));
    const clock = new Map(list.map(t => [t.id, t.ms]));
    const stale = staleDeleted(man, clock), held = heldVanished(man, clock, me.id);
    const toHere = list.filter(t => (mine.has(t.id) ? t.ms > mine.get(t.id).ms : !stale.has(t.id) && !held.has(t.id))).map(t => ({ title: t.title, ms: t.ms }));
    if (vths) { // 归档了的、这台没有的：同步时一样放回来
      const all = new Map([...vths].map(([id, t]) => [id, t.ms]));
      const st2 = staleDeleted(man, all), hd2 = heldVanished(man, all, me.id);
      for (const [id, t] of vths) if (archivedMissing(t, id, mine, st2, hd2)) toHere.push({ title: t.title, ms: t.ms, archived: true });
    }
    const vanished = heldList(man, me.id, vths, new Set(mine.keys()), stale).length;
    const toVault = [...mine].filter(([id, t]) => t.visible && (!theirs.has(id) ? true : t.ms > theirs.get(id).ms)).map(([, t]) => ({ title: t.title, ms: t.ms }));
    sync = { toHere: toHere.length, toVault: toVault.length, toHereList: toHere.slice(0, 20), toVaultList: toVault.slice(0, 20), vanished,
      machines: Object.values(man.machines || {}).map(m => ({ name: m.name, time: m.time, synced: m.synced || null })) };
  }
  const cats = man && man.complete ? categories(saved) : [];
  return {
    vault: o.vault, codexHome: home, me,
    backup: man && man.complete ? {
      categories: cats,
      time: man.time, machine: man.machine, backupId: man.backupId, codexVersion: man.codexVersion || '',
      visible: man.visibleThreads, total: man.threads, latest: man.latest || [], bytes: cats.reduce((n, c) => n + c.bytes, 0),
      incomplete: exists(path.join(o.vault, '.备份中')),
      fromHere: !!man.machine && man.machine.id === me.id,
      restoredHere: (man.restoredOn || {})[me.id] === man.backupId,
    } : null,
    threads: list, live, sync, history: history(o),
  };
}

// ---------- 还原 ----------

function checkBackup(vault) {
  const man = loadManifest(vault);
  if (!man || !man.complete) throw new CodexError('备份库里还没有完整的 Codex 备份。', 'NO_BACKUP');
  if (exists(path.join(vault, '.备份中'))) throw new CodexError('上次备份没做完（可能中途关了窗口）。请在原来那台电脑上重新备份一次再还原。', 'INCOMPLETE');
  const saved = path.join(vault, 'codex');
  const missing = (man.items || []).filter(r => !exists(path.join(saved, r)));
  if (missing.length) throw new CodexError(`备份不完整，缺少：${missing.join('、')}`, 'MISSING');
  const bad = Object.keys(man.dbs || {}).filter(r => !quickCheck(path.join(saved, r)));
  if (bad.length) throw new CodexError(`备份里的数据库检查不通过：${bad.join('、')}，请在原来那台电脑上重新备份。`, 'BAD_DB');
  return { man, saved };
}

function sameDevice(a, b) {
  let x = a; while (!exists(x)) x = path.dirname(x);
  let y = b; while (!exists(y)) y = path.dirname(y);
  return fs.statSync(x).dev === fs.statSync(y).dev;
}
/** 还原前的旧数据挪去哪：和 ~/.codex 在同一块磁盘上才能瞬间挪走（只改名）。 */
function asideRoot(o) {
  return sameDevice(o.codexHome, o.vault) ? path.join(o.vault, '还原前') : path.join(path.dirname(o.codexHome), '.codex-会话方舟还原前');
}

/** 还原（同步到这台）预览：不改任何文件。 */
async function planRestore(o) {
  o = resolve(o);
  const home = o.codexHome;
  const { man, saved } = checkBackup(o.vault);
  const me = machine(o);
  const scratch = scratchDir();
  const mine = F.isDir(home) ? dbItems(home) : [];
  const inUse = filesInUse(dbPaths(home, mine), o.platform);
  const famMine = new Map(mine.map(r => [family(r), r]));
  const num = r => Number((/_(\d+)\.sqlite$/.exec(r) || [])[1] || 0);
  const olderLocal = [];
  for (const [rel, info] of Object.entries(man.dbs)) {
    const other = famMine.get(family(rel));
    if (other && other !== rel && num(rel) > num(other)) {
      throw new CodexError(`这台电脑上的 Codex 比备份那台旧（数据库 ${other}，备份里是 ${rel}）。请先把这台电脑的 ChatGPT 更新到最新版，打开一次再关掉，然后再同步。`, 'CODEX_OLDER');
    }
    if (other && other === rel && info.version != null) {
      const v = await readable(path.join(home, other), scratch, inUse, async p => dbInfo(p).version);
      // 同一个库、这台的格式旧几个小版本：照样能同步。同步是在这台自己那份库的拷贝上把备份里的会话合进来，
      // 表结构和版本号都保持这台原来的（迁移记录不跟着合），只合两边都有的列；新版本才有的列这次不带过来。
      // 以前这里直接拒绝，结果这台的 ChatGPT 一直没升到那个版本时，就怎么也同步不了。
      if (v != null && info.version > v) olderLocal.push({ rel, mine: v, theirs: info.version });
    }
  }
  const state = Object.keys(man.dbs).find(r => family(r) === 'state.sqlite');
  const mineState = famMine.get('state.sqlite');
  let mineTh = new Map();
  if (mineState) mineTh = await readable(path.join(home, mineState), scratch, inUse, async p => threads(p));
  const theirs = state ? threads(path.join(saved, state)) : null;
  const plan = {
    from: man.machine, time: man.time, backupId: man.backupId, me, sameMachine: !!man.machine && man.machine.id === me.id,
    machines: Object.values(man.machines || {}).map(m => m.name),
    comparable: !!(mineTh && theirs), mineCount: 0, theirsCount: 0, mineLatest: null, theirsLatest: null,
    toAdd: [], toUpdate: [], skippedDeleted: [], vanished: [], vanishedAt: firstTime(pendingOf(man, me.id)), vanishedUpTo: lastTime(pendingOf(man, me.id)),
    archivedAdd: 0, mineOnly: 0, newer: [], olderLocal,
    bytes: treeSize(saved), items: (man.items || []).length, aside: asideRoot(o), running: codexProcesses(o),
  };
  if (plan.comparable) {
    const vis = m => [...m.values()].filter(t => t.visible).sort((a, b) => b.ms - a.ms);
    const vm = vis(mineTh), vt = vis(theirs);
    plan.mineCount = vm.length; plan.theirsCount = vt.length;
    plan.mineLatest = vm[0] ? { title: vm[0].title, ms: vm[0].ms } : null;
    plan.theirsLatest = vt[0] ? { title: vt[0].title, ms: vt[0].ms } : null;
    const clock = new Map([...theirs].map(([id, t]) => [id, t.ms]));
    const stale = staleDeleted(man, clock), held = heldVanished(man, clock, me.id);
    for (const [id, t] of theirs) {
      if (!t.visible) {
        // 归档了的会话（不在左侧列表里）：这台没有的，同步时一样放回来；单独计数，界面上另外说
        if (archivedMissing(t, id, mineTh, stale, held)) plan.archivedAdd++;
        continue;
      }
      const m = mineTh.get(id);
      if (!m && stale.has(id)) plan.skippedDeleted.push({ title: t.title, ms: t.ms });
      else if (!m && held.has(id)) continue; // 一下少了的、用户还没确认：先不加回来（下面单独列）
      else if (!m) plan.toAdd.push({ title: t.title, ms: t.ms });
      else if (t.ms > m.ms) plan.toUpdate.push({ title: t.title, ms: t.ms });
    }
    plan.toAdd.sort((a, b) => b.ms - a.ms); plan.toUpdate.sort((a, b) => b.ms - a.ms); plan.skippedDeleted.sort((a, b) => b.ms - a.ms);
    plan.vanished = heldList(man, me.id, theirs, new Set(mineTh.keys()), stale);
    plan.mineOnly = [...mineTh].filter(([id, t]) => t.visible && !theirs.has(id)).length;
    plan.afterCount = vm.length + plan.toAdd.length;
  }
  return plan;
}

function freeBytes(p) {
  let x = p; while (!exists(x)) x = path.dirname(x);
  try { const s = fs.statfsSync(x); return Number(s.bavail) * Number(s.bsize); } catch { return Infinity; }
}

/**
 * 同步到这台电脑：把备份合进本机的 Codex。本机原有的会话都留着；同一条会话取较新的那份。
 * 被换掉的本机文件挪进「还原前/<时间>/」，不删除，可以撤销。
 */
async function applyRestore(o, { onProgress } = {}) {
  o = resolve(o);
  const plan = await planRestore(o);
  if (plan.running.length) throw new CodexError('ChatGPT（Codex）还开着。请先把 ChatGPT App 整个关掉（不是退出登录），再同步。', 'CODEX_RUNNING', { running: plan.running });
  const home = o.codexHome;
  const { man, saved } = checkBackup(o.vault);
  const mineDbs = F.isDir(home) ? dbItems(home) : [];
  const need = mineDbs.reduce((n, r) => n + (lstat(path.join(home, r)) || { size: 0 }).size, 0) + plan.bytes;
  if (freeBytes(home) < need * 1.1) throw new CodexError(`磁盘空间不够：同步最多需要 ${human(need)}。`, 'NO_SPACE');
  const root = asideRoot(o);
  const run = runId(root, path.join(o.vault, '还原记录'));
  const aside = path.join(root, run);
  const me = machine(o);
  const record = { mode: 'merge', time: now(), run, backupId: man.backupId, machine: me, asideDir: aside,
    previousRestoredOn: (man.restoredOn || {})[me.id] || null, previousIds: ((man.machines || {})[me.id] || {}).ids || null, moved: [], placed: [] };
  const recFile = path.join(o.vault, '还原记录', `${run}.json`);
  const save = () => F.writeJson(record, recFile);
  fs.mkdirSync(home, { recursive: true });
  const famMine = new Map(mineDbs.map(r => [family(r), r]));
  const tmps = {};
  const stats = { n: 0, size: 0, skipped: [], failed: [] };
  let dec;
  try {
    // 1. 先在本机库的拷贝上合并（克隆，不占空间），这一步不动本机任何文件
    for (const rel of Object.keys(man.dbs)) {
      const mrel = famMine.get(family(rel));
      if (mrel) { tmps[mrel] = `${path.join(home, mrel)}.${process.pid}${PART}`; cloneDb(path.join(home, mrel), tmps[mrel]); }
    }
    const mineState = famMine.get('state.sqlite');
    const theirState = Object.keys(man.dbs).find(r => family(r) === 'state.sqlite');
    // 删了以后没人动过的不同步；一下少了、用户还没确认的也先不加回来
    dec = decisionsFor(mineState ? tmps[mineState] : null, theirState ? path.join(saved, theirState) : null,
      o2 => new Set([...staleDeleted(man, o2), ...heldVanished(man, o2, me.id)]));
    const owners = rollOwners(theirState ? path.join(saved, theirState) : null, rollOwners(mineState ? tmps[mineState] : null));
    const changed = [];
    for (const rel of Object.keys(man.dbs)) {
      if (onProgress) onProgress({ phase: 'restore', file: rel });
      const mrel = famMine.get(family(rel));
      if (!mrel) continue;
      const st = M.mergeDb(sql().DatabaseSync, tmps[mrel], path.join(saved, rel), { decisions: dec.raw, rewritePath: pathRewriter(home) });
      if (st.changed) {
        if (!quickCheck(tmps[mrel])) throw new CodexError(`合并后的数据库检查不通过：${mrel}`, 'BAD_MERGE');
        changed.push(mrel);
      }
    }
    // 2. 换上合好的库：本机原来的库（连同 -wal/-shm）挪进「还原前」
    for (const mrel of changed) {
      for (const r of withSidecars(home, [mrel])) { move(path.join(home, r), path.join(aside, r)); record.moved.push(r); save(); }
      fs.renameSync(tmps[mrel], path.join(home, mrel)); delete tmps[mrel];
      record.placed.push(mrel); save();
    }
    // 本机没有的库：整份放进来（用户在别处删掉的会话去掉）
    for (const rel of Object.keys(man.dbs)) {
      if (famMine.get(family(rel)) || exists(path.join(home, rel))) continue;
      const dst = path.join(home, rel), tmp = `${dst}.${process.pid}${PART}`;
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      tmps[rel] = tmp;
      cloneDb(path.join(saved, rel), tmp);
      if (dec.skip.size) M.dropThreads(sql().DatabaseSync, tmp, [...dec.skip]);
      M.rewritePaths(sql().DatabaseSync, tmp, pathRewriter(home));
      fs.renameSync(tmp, dst); delete tmps[rel];
      record.placed.push(rel); save();
    }
    // 3. 文件：聊天原文跟着会话走；其他文件缺的补上、备份里较新的换上；本机的设置（config.toml）不动
    mergeFiles(home, saved, {
      dec, owners, stats, rels: (man.items || []).filter(r => !/\.(sqlite|db)$/.test(r)),
      keepOld: rel => { move(path.join(home, rel), path.join(aside, rel)); record.moved.push(rel); save(); },
      placed: rel => { record.placed.push(rel); save(); },
      localConfig: true,
    });
    if (stats.failed.length) throw new CodexError(`有 ${stats.failed.length} 个文件没复制成功（第一个：${stats.failed[0]}）`, 'COPY_FAILED');
    // 4. 核对
    for (const rel of record.placed) if (/\.(sqlite|db)$/.test(rel) && !quickCheck(path.join(home, rel))) throw new CodexError(`同步后的数据库检查不通过：${rel}`, 'VERIFY');
  } catch (e) {
    for (const t of Object.values(tmps)) removeTemp(t);
    record.failed = String(e && e.message || e); save(); // 先记下来：之后不会被当成一次正常的还原
    try {
      rollback(home, record, path.join(root, `${run}-出错时`), record.placed);
    } catch (e2) {
      record.rollbackFailed = String(e2 && e2.message || e2); save();
      throw new CodexError(`同步出错：${record.failed}。自动放回时也出错了：${record.rollbackFailed}。原来的数据都还在「${aside}」里，没有删除，请不要再操作，把这段话告诉开发者。`, 'ROLLBACK_FAILED');
    }
    throw new CodexError(`同步出错：${record.failed}。已恢复成同步前的样子，什么都没丢。`, 'RESTORE_FAILED');
  }
  for (const t of Object.values(tmps)) removeTemp(t); // 没有变化的库的拷贝
  man.restoredOn = man.restoredOn || {};
  man.restoredOn[me.id] = man.backupId;
  man.machines = man.machines || {};
  man.machines[me.id] = { ...(man.machines[me.id] || { name: me.name }), synced: now(), seenAt: Date.now(), ids: [...new Set([...dec.baseIds, ...dec.raw.add])] };
  saveManifest(o.vault, man);
  save();
  const vt = threadsIn(saved);
  const shown = id => { const t = vt && vt.get(id); return !t || t.visible; };
  const archived = id => { const t = vt && vt.get(id); return !!t && !t.visible && !!t.archived && !t.sub; };
  return { run, aside, placed: record.placed.length, moved: record.moved.length, added: dec.raw.add.length, updated: dec.raw.update.length,
    shownAdded: dec.raw.add.filter(shown).length, shownUpdated: dec.raw.update.filter(shown).length, archivedAdded: dec.raw.add.filter(archived).length,
    theirsCount: plan.theirsCount, afterCount: plan.afterCount, newer: 0 };
}

/** 把 current（还原放进来的，或现在的全部）挪到 away，再把还原前的东西挪回去。
 *  已经挪过的跳过，所以中途出错后可以再做一次。 */
function rollback(home, record, away, current) {
  for (const rel of withSidecars(home, current)) move(path.join(home, rel), path.join(away, rel));
  for (const rel of record.moved) {
    const from = path.join(record.asideDir, rel), to = path.join(home, rel);
    if (!lstat(from) && lstat(to)) continue; // 上次已经放回去了
    move(from, to);
  }
  return away;
}

async function undo(o, run) {
  o = resolve(o);
  const dir = path.join(o.vault, '还原记录');
  let record = null, recFile = null;
  for (const n of F.listDir(dir).filter(n => n.endsWith('.json')).reverse()) {
    const r = F.readJson(path.join(dir, n));
    if (r && !r.undone && !r.failed && (!run || r.run === run)) { record = r; recFile = path.join(dir, n); break; }
  }
  if (!record) throw new CodexError('没有可以撤销的还原。', 'NO_RECORD');
  // 只能撤销最近一次还原：撤销更早的那次，会把之后那次还原以来的进度挪到没人记得的地方
  const latest = F.listDir(dir).filter(n => n.endsWith('.json')).map(n => F.readJson(path.join(dir, n)))
    .filter(r => r && !r.undone && !r.failed).sort((a, b) => String(b.run).localeCompare(String(a.run)))[0];
  if (latest && latest.run !== record.run) throw new CodexError('只能撤销最近的一次还原。请先撤销后面那次。', 'NOT_LATEST');
  const running = codexProcesses(o);
  if (running.length) throw new CodexError('ChatGPT（Codex）还开着。请先把 ChatGPT App 整个关掉（不是退出登录），再撤销。', 'CODEX_RUNNING', { running });
  record.asideDir = record.asideDir || path.join(o.vault, '还原前', record.run); // Python 版的记录没有这一项
  const home = o.codexHome;
  // 动手之前先核对：还原前的数据必须都还在，否则一样都不动
  const gone = (record.moved || []).filter(rel => !lstat(path.join(record.asideDir, rel)));
  if (gone.length) {
    throw new CodexError(`还原前的数据不全了（在「${record.asideDir}」里找不到：${gone.slice(0, 3).join('、')}${gone.length > 3 ? ' 等' : ''}）。为了不弄丢现在的数据，这次没有撤销，什么都没动。`, 'ASIDE_MISSING');
  }
  // 还原之后 Codex 可能又新建了东西，所以把现在负责的全部挪走
  // 合并式的同步只换了一部分文件，就只把这些换回去；旧的整体还原把现在负责的全部挪走
  const current = record.mode === 'merge' ? record.placed : [...new Set([...managed(home), ...record.placed])].sort();
  const away = rollback(home, record, path.join(path.dirname(record.asideDir), `${runId(path.dirname(record.asideDir))}-撤销时`), current);
  record.undone = now();
  F.writeJson(record, recFile);
  const man = loadManifest(o.vault);
  if (man) {
    man.restoredOn = man.restoredOn || {};
    if (record.previousRestoredOn) man.restoredOn[record.machine.id] = record.previousRestoredOn;
    else delete man.restoredOn[record.machine.id];
    // 撤销后这台又回到同步前的会话：不能把撤掉的那些当成「用户删掉的」
    const mm = (man.machines || {})[record.machine.id];
    if (mm && record.mode === 'merge') { if (record.previousIds) mm.ids = record.previousIds; else delete mm.ids; }
    saveManifest(o.vault, man);
  }
  return { run: record.run, away };
}

module.exports = {
  resolve, backup, absorb, status, history, planRestore, applyRestore, undo, answerVanished, codexProcesses, machineId, DIRS, FILES, linkInPath,
  dbItems, managed, threads, entries, treeSize, categories, CATEGORIES, CodexError, PART, sql, rollKey, readable, scratchDir,
};
