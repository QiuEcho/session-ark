'use strict';
// 数字资产顾问 · 只读资料库
//
// 从备份库（dataDir）里整理出：会话清单（Claude Code、Codex、网页导出）、按项目的统计、每条会话的正文、关键词搜索、
// 用户留给 AI 的规则和记忆（CLAUDE.md、AGENTS.md、项目记忆）。
//
// 铁律：这里只读。不写、不删、不挪、不改任何文件，也不碰本机的 ~/.claude、~/.codex，只看备份库。
//   - 内核里只用这几个只读函数：core.backupFolders / collect / transcriptFiles / activity / deletedTimes，codex.threads。
//   - Codex 的数据库只在「普通日志模式、旁边没有 -wal/-journal」时才只读打开（这样打开不会生成任何文件）；否则不打开，改从聊天正文里取标题。
//   - test/safety.test.js 会检查这个文件里不出现任何写文件的写法；test/advisor.test.js 会核对跑完所有工具后备份库一个字节都没变。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const K = require('../kernel/core');
const CX = require('../kernel/codex');
const { normalize } = require('../webnormalize');

const MAX_LINE = 1.5 * 1024 * 1024;   // 超过这么长的一行（多半是截图、超大的工具输出）不解析
const HEAD_BYTES = 256 * 1024;         // 只看开头时最多读多少
const MSG_MAX = 4000;                  // 一条消息最多给模型看多少字（太长的留头留尾）
const PART_CHARS = 25000;              // 读会话时每一段多少字
const NOTE_MAX = 30000;                // 一份笔记最多给多少字
const CACHE_MAX = 40e6;               // 抽出来的正文在内存里最多缓存多少字
const INDEX_TTL = 60e3;                // 会话清单多久重新整理一次

const SOURCES = { claude: 'Claude Code', codex: 'Codex', web: '网页对话' };
const SOURCE_ARG = { claude_code: 'claude', codex: 'codex', web: 'web' };

// ---------- 小工具（全部只读） ----------

const pad = n => String(n).padStart(2, '0');
function day(ms) { if (!ms) return ''; const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function minute(ms) { if (!ms) return ''; const d = new Date(ms); return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`; }
function range(a, b) { if (!a && !b) return '时间不详'; if (!a || day(a) === day(b)) return day(b || a); return `${day(a)} ~ ${day(b)}`; }
function kb(n) { return n >= 1048576 ? `${(n / 1048576).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1024))}KB`; }
function statOrNull(p) { try { return fs.statSync(p); } catch { return null; } }
function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }
function listDir(d) { try { return fs.readdirSync(d).sort(); } catch { return []; } }
const shortHash = s => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 10);

/** 文件夹下所有文件（跳过符号链接和系统杂项）。 */
function walk(root, keep = () => true) {
  const out = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile() && !e.name.startsWith('.') && keep(e.name)) out.push(p);
    }
  }
  return out.sort();
}

/** 一行一行读文件（只读打开）。超长的行不解析，回调收到 null。回调返回 false 就停。maxBytes：最多读多少字节。 */
function eachLine(file, fn, maxBytes = Infinity) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return; }
  const buf = Buffer.alloc(1 << 20);
  let pieces = [], len = 0, skipping = false, total = 0;
  try {
    for (;;) {
      if (total >= maxBytes) return;
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      let start = 0;
      for (;;) {
        let nl = buf.indexOf(10, start);
        if (nl >= n) nl = -1;
        if (nl < 0) {
          if (!skipping) {
            const piece = Buffer.from(buf.subarray(start, n));
            pieces.push(piece); len += piece.length;
            if (len > MAX_LINE) { pieces = []; len = 0; skipping = true; }
          }
          break;
        }
        let r;
        if (skipping) r = fn(null);
        else { pieces.push(buf.subarray(start, nl)); r = fn(Buffer.concat(pieces).toString('utf8')); }
        pieces = []; len = 0; skipping = false; start = nl + 1;
        if (r === false) return;
      }
    }
    if (!skipping && len && total < maxBytes) fn(Buffer.concat(pieces).toString('utf8'));
  } finally { fs.closeSync(fd); }
}

/** 太长的文字留头留尾。 */
function clip(text, max = MSG_MAX) {
  text = String(text || '');
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.75), tail = max - head;
  return `${text.slice(0, head)}\n…（中间省略 ${text.length - head - tail} 字）…\n${text.slice(-tail)}`;
}
const oneLine = (s, n = 80) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) + '…' : t; };
function toolLine(names) {
  const uniq = [...new Set(names)].slice(0, 6);
  return `〔调用工具 ×${names.length}：${uniq.join(', ')}${new Set(names).size > uniq.length ? ' 等' : ''}〕`;
}

/** 项目：工作文件夹去掉主目录，最后两级当名字（同名的再多带一级）。 */
function projectKey(cwd) {
  if (!cwd) return '';
  let p = String(cwd).replace(/\\/g, '/').replace(/\/+$/, '');
  p = p.replace(/^(\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\/Users\/[^/]+)(?=\/|$)/, '~');
  return p;
}
function labelOf(key, depth = 2) {
  if (!key) return '（不知道是哪个项目）';
  if (key.startsWith('网页对话/')) return key;
  const parts = key.split('/').filter(Boolean);
  if (parts.length === 1 && parts[0] === '~') return '主目录';
  const tail = parts.slice(-depth).filter(x => x !== '~');
  return tail.join('/') || key;
}

// ---------- 正文抽取 ----------

const CLAUDE_SKIP = /^(<(command-|local-command|system-reminder|bash-|task-notification|user-prompt-submit-hook)|Caveat: The messages below were generated)/;
const CODEX_INJECT = /^\s*(<[A-Za-z_][\w-]*[\s>/]|# AGENTS\.md instructions)/;
const TYPE_RE = /"type"\s*:\s*"(user|assistant)"/;

function newChat() { return { messages: [], cwd: '', model: '', first: 0, last: 0, tools: [] }; }
function stampChat(c, t) { if (t) { if (!c.first || t < c.first) c.first = t; if (t > c.last) c.last = t; } }
function pushText(c, role, text, time) {
  text = String(text || '').trim();
  if (!text) return;
  if (c.tools.length) { c.messages.push({ role: 'tool', text: toolLine(c.tools), time }); c.tools = []; }
  const prev = c.messages[c.messages.length - 1];
  if (prev && prev.role === role && role === 'assistant') { prev.text += '\n\n' + text; return; }
  c.messages.push({ role, text, time });
}
function endChat(c) {
  if (c.tools.length) { c.messages.push({ role: 'tool', text: toolLine(c.tools), time: 0 }); c.tools = []; }
  delete c.tools;
  c.turns = c.messages.filter(m => m.role === 'user').length;
  return c;
}

/** Claude Code 的聊天正文（projects/<目录>/<会话>.jsonl）：只取你和 AI 的文字，工具调用只留名字。 */
function claudeChat(file, { head = false } = {}) {
  const c = newChat();
  eachLine(file, line => {
    if (line === null || !TYPE_RE.test(line.slice(0, 4000))) return;
    let d;
    try { d = JSON.parse(line); } catch { return; }
    if (!d || (d.type !== 'user' && d.type !== 'assistant') || d.isMeta || d.isSidechain) return;
    if (!c.cwd && d.cwd) c.cwd = d.cwd;
    const t = d.timestamp ? Date.parse(d.timestamp) || 0 : 0;
    stampChat(c, t);
    const m = d.message || {};
    const role = m.role === 'assistant' || d.type === 'assistant' ? 'assistant' : 'user';
    if (role === 'assistant' && m.model && !c.model && !/^<synthetic>$/.test(m.model)) c.model = m.model;
    const add = text => { if (role === 'user' && CLAUDE_SKIP.test(String(text).trim())) return; pushText(c, role, text, t); };
    if (typeof m.content === 'string') add(m.content);
    else if (Array.isArray(m.content)) {
      for (const b of m.content) {
        if (!b) continue;
        if (b.type === 'text' && typeof b.text === 'string') add(b.text);
        else if (b.type === 'tool_use') c.tools.push(b.name || '工具');
        // 工具结果、思考过程、图片：跳过
      }
    }
    if (head && c.messages.some(x => x.role === 'user') && c.cwd) return false;
  }, head ? HEAD_BYTES : Infinity);
  return endChat(c);
}

/** Codex 的聊天正文（sessions/…/rollout-*.jsonl）：user、assistant 的文字；Codex 自己塞进来的环境说明跳过。 */
function codexChat(file, { head = false } = {}) {
  const c = newChat();
  const events = [];
  eachLine(file, line => {
    if (line === null) return;
    let d;
    try { d = JSON.parse(line); } catch { return; }
    if (!d) return;
    const p = d.payload || {};
    const t = d.timestamp ? Date.parse(d.timestamp) || 0 : 0;
    if (d.type === 'session_meta' || d.type === 'turn_context') {
      if (!c.cwd && p.cwd) c.cwd = p.cwd;
      if (!c.model && p.model) c.model = p.model;
      return;
    }
    if (d.type === 'response_item') {
      if (p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) {
        const parts = (Array.isArray(p.content) ? p.content : []).filter(x => x && typeof x.text === 'string').map(x => x.text)
          .filter(x => !(p.role === 'user' && CODEX_INJECT.test(x)));
        if (parts.join('').trim()) { stampChat(c, t); pushText(c, p.role, parts.join('\n\n'), t); }
      } else if (/call$/.test(p.type || '')) c.tools.push(p.name || p.type);
    } else if (d.type === 'event_msg' && (p.type === 'user_message' || p.type === 'agent_message') && typeof p.message === 'string') {
      events.push({ role: p.type === 'user_message' ? 'user' : 'assistant', text: p.message, time: t });
    } else if (d.type === 'message' && typeof d.text === 'string') { // 很老的格式
      stampChat(c, t); pushText(c, d.role === 'user' ? 'user' : 'assistant', d.text, t);
    }
    if (head && c.messages.some(x => x.role === 'user')) return false;
  }, head ? HEAD_BYTES : Infinity);
  if (!c.messages.some(m => m.role !== 'tool') && events.length) {
    c.messages = []; c.tools = [];
    for (const e of events) { stampChat(c, e.time); pushText(c, e.role, e.text, e.time); }
  }
  return endChat(c);
}

/** 网页导出：存下来的原始 JSON → 统一格式。 */
function webChat(file, site) {
  const c = newChat();
  const j = readJson(file);
  if (!j) return endChat(c);
  const conv = normalize(j.site || site, j.raw || j);
  for (const m of conv.messages || []) { stampChat(c, m.time); pushText(c, m.role === 'user' ? 'user' : 'assistant', m.text, m.time); }
  if (!c.first) c.first = conv.created || 0;
  if (!c.last) c.last = conv.updated || conv.created || 0;
  return endChat(c);
}

// 抽出来的正文缓存在内存里（按 路径 + 大小 + 修改时间），第二次读、搜索就快了
const CACHE = new Map();
let cacheChars = 0;
function chatOf(s) {
  if (!s.file) return null;
  const st = statOrNull(s.file);
  if (!st || !st.isFile()) return null;
  const hit = CACHE.get(s.file);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) { CACHE.delete(s.file); CACHE.set(s.file, hit); return hit.chat; }
  if (hit) { CACHE.delete(s.file); cacheChars -= hit.chars; }
  const chat = s.source === 'claude' ? claudeChat(s.file) : s.source === 'codex' ? codexChat(s.file) : webChat(s.file, s.site);
  const chars = chat.messages.reduce((n, m) => n + m.text.length, 0);
  CACHE.set(s.file, { size: st.size, mtimeMs: st.mtimeMs, chat, chars });
  cacheChars += chars;
  while (cacheChars > CACHE_MAX && CACHE.size > 1) {
    const [k, v] = CACHE.entries().next().value;
    CACHE.delete(k); cacheChars -= v.chars;
  }
  return chat;
}

// ---------- 会话清单 ----------

/** 数据库能不能安全地只读打开：普通日志模式（文件头第 18、19 字节都是 1），旁边没有 -wal、-journal。 */
function safeDb(p) {
  if (['-wal', '-journal', '-shm'].some(s => statOrNull(p + s))) return false;
  let fd;
  try {
    fd = fs.openSync(p, 'r');
    const b = Buffer.alloc(100);
    if (fs.readSync(fd, b, 0, 100, 0) < 100) return false;
    return b.toString('latin1', 0, 15) === 'SQLite format 3' && b[18] === 1 && b[19] === 1;
  } catch { return false; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function claudeSessions(dataDir, out, notesDirs, warnings) {
  const folders = K.backupFolders(dataDir);
  const records = K.collect(folders);
  const tx = K.transcriptFiles(path.join(dataDir, 'projects'));
  let delAt = new Map();
  try { delAt = K.deletedTimes(folders); } catch { /* 读不了删除标记就当没有 */ }
  const seen = new Set();
  for (const { rec } of records.values()) {
    const cli = rec.cliSessionId || '';
    const id = 'cc-' + (cli || String(rec.sessionId || '').replace(/^local_/, ''));
    if (seen.has(id)) continue;
    seen.add(id);
    const t = cli ? tx.get(cli) : null;
    if (t) notesDirs.set(path.basename(path.dirname(t.path)), projectKey(rec.cwd));
    const at = Math.max(delAt.get(String(rec.sessionId || '').replace(/^local_/, '')) || 0, delAt.get(cli) || 0);
    out.push({
      id, source: 'claude', title: rec.title || '（没有标题）', key: projectKey(rec.cwd), cwd: rec.cwd || '',
      created: rec.createdAt || 0, updated: K.activity(rec) || 0, bytes: t ? t.bytes : 0, file: t ? t.path : null,
      archived: !!rec.isArchived, deleted: at > 0 && K.activity(rec) <= at, model: rec.model || '',
    });
    if (cli) seen.add('cc-' + cli);
  }
  // 只有聊天正文、没有会话列表记录的（命令行里开的会话等）
  for (const [cli, t] of tx) {
    const id = 'cc-' + cli;
    if (seen.has(id)) continue;
    seen.add(id);
    const h = claudeChat(t.path, { head: true });
    const firstUser = h.messages.find(m => m.role === 'user');
    const st = statOrNull(t.path);
    const key = projectKey(h.cwd);
    if (key) notesDirs.set(path.basename(path.dirname(t.path)), key);
    out.push({
      id, source: 'claude', title: firstUser ? oneLine(firstUser.text, 40) : '（命令行会话）', key, cwd: h.cwd,
      created: h.first || 0, updated: st ? st.mtimeMs : h.last, bytes: t.bytes, file: t.path, archived: false, deleted: false, model: h.model,
    });
  }
  if (!records.size && !tx.size) warnings.push('备份库里还没有 Claude 的会话。');
}

function codexSessions(dataDir, out, warnings) {
  const vault = path.join(dataDir, 'Codex');
  const root = path.join(vault, 'codex');
  const man = readJson(path.join(vault, 'manifest.json'));
  if (!man) return;
  // 聊天正文文件：按文件名里的会话 ID 对上
  const rollouts = new Map();
  for (const sub of ['sessions', 'archived_sessions']) {
    for (const f of walk(path.join(root, sub), n => /^rollout-.*\.jsonl$/.test(n))) {
      const name = path.basename(f, '.jsonl');
      const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(name);
      rollouts.set(m ? m[1] : name.replace(/^rollout-/, ''), f);
    }
  }
  let threads = null;
  const stateRel = Object.keys(man.dbs || {}).find(r => /(^|\/)state(_\d+)?\.sqlite$/.test(r));
  if (stateRel) {
    const p = path.join(root, ...stateRel.split('/'));
    if (safeDb(p)) threads = CX.threads(p);
    else if (statOrNull(p)) warnings.push('Codex 备份的会话列表数据库现在不方便只读打开，Codex 会话的标题改从聊天正文里取。');
  }
  const deleted = man.deleted || {};
  const deletedAt = d => (d && Number(d.aliveMs) > 0 ? Number(d.aliveMs) : (Date.parse(String((d && (d.aliveAt || d.time)) || '').replace(' ', 'T')) || 0));
  const seen = new Set();
  for (const [id, t] of threads || []) {
    if (!t.visible && !(t.archived && t.title)) continue; // 子任务之类左侧栏不显示的跳过
    seen.add(id);
    const file = rollouts.get(id) || null;
    const st = file ? statOrNull(file) : null;
    out.push({
      id: 'cx-' + id, source: 'codex', title: t.title || '（没有标题）', key: projectKey(t.cwd), cwd: t.cwd || '',
      created: t.created || 0, updated: t.ms || 0, bytes: st ? st.size : 0, file, archived: !!t.archived,
      deleted: !!deleted[id] && (t.ms || 0) <= deletedAt(deleted[id]), model: t.model || '',
    });
  }
  // 数据库里没有（或没能打开数据库）的聊天正文
  for (const [id, file] of rollouts) {
    if (seen.has(id)) continue;
    const h = codexChat(file, { head: true });
    if (!h.messages.some(m => m.role === 'user')) continue;
    const st = statOrNull(file);
    out.push({
      id: 'cx-' + id, source: 'codex', title: oneLine(h.messages.find(m => m.role === 'user').text, 40), key: projectKey(h.cwd), cwd: h.cwd,
      created: h.first || 0, updated: st ? st.mtimeMs : h.last, bytes: st ? st.size : 0, file, archived: false,
      deleted: !!deleted[id], model: h.model,
    });
  }
}

function webSessions(dataDir, out) {
  const dir = path.join(dataDir, '网页导出');
  const recs = readJson(path.join(dir, '导出记录.json'));
  if (!Array.isArray(recs)) return;
  const root = path.resolve(dataDir) + path.sep;
  const SITE = { chatgpt: 'ChatGPT', claude: 'Claude' };
  const seen = new Set();
  for (const r of recs) { // 记录从新到旧；同一个分享导出过几次（内容更新过、换过格式）只看最新的那次
    if (!r || !SITE[r.site] || !r.json) continue;
    const key = shortHash(r.id || r.json);
    if (seen.has(key)) continue;
    // 记录里是导出时的完整路径；备份库搬过家就按 网页导出/<站点>/<文件名> 再找。只读备份库里面的文件。
    const cands = [String(r.json), path.join(dir, SITE[r.site], path.basename(String(r.json)))];
    const file = cands.map(p => path.resolve(p)).find(p => p.startsWith(root) && statOrNull(p) && statOrNull(p).isFile());
    if (!file) continue;
    seen.add(key);
    out.push({
      id: `web-${r.site}-${key}`, source: 'web', site: r.site, title: r.title || '网页对话', key: `网页对话/${SITE[r.site]}`, cwd: '',
      created: r.created || r.exportedAt || 0, updated: r.exportedAt || r.created || 0, bytes: statOrNull(file).size, file,
      archived: false, deleted: false, model: '',
    });
  }
}

function notesOf(dataDir, notesDirs) {
  const out = [];
  const add = (file, label, key = '') => {
    const st = statOrNull(file);
    if (!st || !st.isFile()) return;
    const rel = path.relative(dataDir, file).split(path.sep).join('/');
    out.push({ name: 'note-' + shortHash(rel), label, file, bytes: st.size, updated: st.mtimeMs, key });
  };
  add(path.join(dataDir, 'claude-home', 'CLAUDE.md'), 'Claude 全局规则（CLAUDE.md）');
  const projects = path.join(dataDir, 'projects');
  for (const d of listDir(projects)) {
    const key = notesDirs.get(d) || '';
    for (const f of walk(path.join(projects, d, 'memory'), n => /\.(md|txt)$/i.test(n))) {
      add(f, `项目记忆：${key ? labelOf(key) : d.slice(-30)} / ${path.basename(f)}`, key);
    }
  }
  const cx = path.join(dataDir, 'Codex', 'codex');
  add(path.join(cx, 'AGENTS.md'), 'Codex 全局规则（AGENTS.md）');
  for (const f of walk(path.join(cx, 'memories'), n => /\.(md|txt|json)$/i.test(n))) add(f, `Codex 记忆：${path.relative(path.join(cx, 'memories'), f)}`);
  return out;
}

/** 整理整个备份库（只读）。 */
function buildIndex(dataDir) {
  const sessions = [], warnings = [];
  const notesDirs = new Map();
  try { claudeSessions(dataDir, sessions, notesDirs, warnings); } catch (e) { warnings.push('读 Claude 备份时出错：' + e.message); }
  try { codexSessions(dataDir, sessions, warnings); } catch (e) { warnings.push('读 Codex 备份时出错：' + e.message); }
  try { webSessions(dataDir, sessions); } catch (e) { warnings.push('读网页导出时出错：' + e.message); }
  // 项目名：同名的多带一级
  const byLabel = new Map();
  for (const s of sessions) { const l = labelOf(s.key); if (!byLabel.has(l)) byLabel.set(l, new Set()); byLabel.get(l).add(s.key); }
  for (const s of sessions) s.project = byLabel.get(labelOf(s.key)).size > 1 ? labelOf(s.key, 3) : labelOf(s.key);
  sessions.sort((a, b) => b.updated - a.updated);
  return { dataDir, builtAt: Date.now(), sessions, byId: new Map(sessions.map(s => [s.id, s])), notes: notesOf(dataDir, notesDirs), warnings };
}

let IDX = null;
function index(dataDir, { fresh = false } = {}) {
  if (fresh || !IDX || IDX.dataDir !== dataDir || Date.now() - IDX.builtAt > INDEX_TTL) IDX = buildIndex(dataDir);
  return IDX;
}
function reset() { IDX = null; CACHE.clear(); cacheChars = 0; }

// ---------- 范围 ----------

/** scope：{ claude, codex, web（false = 不看）, includeDeleted, excludeProjects: [项目 key…], notes（false = 不看笔记） } */
function normScope(scope = {}) {
  return {
    claude: scope.claude !== false, codex: scope.codex !== false, web: scope.web !== false,
    includeDeleted: !!scope.includeDeleted, notes: scope.notes !== false,
    excludeProjects: new Set(Array.isArray(scope.excludeProjects) ? scope.excludeProjects.map(String) : []),
  };
}
function inScope(s, sc) { return sc[s.source] && (sc.includeDeleted || !s.deleted) && !sc.excludeProjects.has(s.key); }
function visible(dataDir, scope) { const sc = normScope(scope); return index(dataDir).sessions.filter(s => inScope(s, sc)); }

class ToolError extends Error {}

function dayStart(s, end) {
  if (!s) return null;
  const m = /^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/.exec(String(s).trim());
  if (!m) throw new ToolError(`日期「${s}」看不懂，请用 YYYY-MM-DD，例如 2026-11-01。`);
  const d = m[3] ? new Date(+m[1], +m[2] - 1, +m[3]) : new Date(+m[1], +m[2] - 1 + (end ? 1 : 0), 1);
  if (end) return (m[3] ? d.getTime() + 864e5 : d.getTime()) - 1;
  return d.getTime();
}
function filterSessions(list, { project, source, since, until, title } = {}) {
  let out = list;
  if (project) {
    const q = String(project).toLowerCase();
    const exact = out.filter(s => s.project.toLowerCase() === q);
    out = exact.length ? exact : out.filter(s => s.project.toLowerCase().includes(q) || s.key.toLowerCase().includes(q));
  }
  if (source) {
    const src = SOURCE_ARG[source] || source;
    if (!SOURCES[src]) throw new ToolError(`source 只能是 claude_code、codex、web。`);
    out = out.filter(s => s.source === src);
  }
  const a = dayStart(since, false), b = dayStart(until, true);
  if (a != null) out = out.filter(s => (s.updated || s.created) >= a);
  if (b != null) out = out.filter(s => (s.created || s.updated) <= b);
  if (title) { const q = String(title).toLowerCase(); out = out.filter(s => s.title.toLowerCase().includes(q)); }
  return out;
}
function sessionLine(s) {
  const bits = [SOURCES[s.source], s.project, range(s.created, s.updated)];
  if (s.bytes) bits.push(`正文 ${kb(s.bytes)}`); else bits.push('没有正文');
  if (s.archived) bits.push('已归档');
  if (s.deleted) bits.push('已在 App 里删除');
  return `- 「${oneLine(s.title, 60)}」 id=${s.id} · ${bits.join(' · ')}`;
}

// ---------- 给模型用的查阅功能 ----------

/** 备份库概况：放进系统提示，每个对话开始时算一次。 */
function overview(dataDir, scope, now = Date.now()) {
  const idx = index(dataDir, { fresh: true });
  const sc = normScope(scope);
  const list = idx.sessions.filter(s => inScope(s, sc));
  const count = src => list.filter(s => s.source === src).length;
  const d = new Date(now);
  const lines = [`今天是 ${day(now)}（星期${'日一二三四五六'[d.getDay()]}）。`];
  if (!list.length) {
    lines.push('顾问能看的范围里还没有任何会话（备份库是空的，或者都被排除了）。');
  } else {
    const first = Math.min(...list.map(s => s.created || s.updated).filter(Boolean));
    const last = Math.max(...list.map(s => s.updated || 0));
    const parts = ['claude', 'codex', 'web'].filter(k => count(k)).map(k => `${SOURCES[k]} ${count(k)} 条`);
    lines.push(`备份库里你能看的会话：${parts.join('、')}，共 ${list.length} 条，时间从 ${day(first)} 到 ${day(last)}。`);
    // 最近 12 个月每月的会话数（按最后活动时间）
    const months = new Map();
    for (const s of list) { if (!s.updated) continue; const k = day(s.updated).slice(0, 7); months.set(k, (months.get(k) || 0) + 1); }
    const ms = [...months.keys()].sort().slice(-12);
    if (ms.length) lines.push(`每月有活动的会话数：${ms.map(k => `${k} ${months.get(k)} 条`).join(' · ')}`);
    const projects = projectStats(list).slice(0, 40);
    lines.push(`项目（按最近活动排序${projectStats(list).length > 40 ? '，只列前 40 个，其余用 list_projects 查' : ''}）：`);
    for (const p of projects) lines.push(`- ${p.label}：${p.count} 条，${range(p.first, p.last)}（${p.sources}）`);
  }
  const notes = sc.notes ? idx.notes.filter(n => !n.key || !sc.excludeProjects.has(n.key)) : [];
  lines.push(notes.length ? `笔记 ${notes.length} 份（用户写给 AI 的规则和记忆，用 read_notes 读）：${notes.slice(0, 12).map(n => n.label).join('；')}${notes.length > 12 ? ' 等' : ''}` : '没有可读的笔记。');
  const hidden = [];
  if (sc.excludeProjects.size) hidden.push(`用户排除了 ${sc.excludeProjects.size} 个项目`);
  const del = idx.sessions.filter(s => s.deleted && !sc.includeDeleted).length;
  if (del) hidden.push(`${del} 条用户在 App 里删掉的会话不看`);
  for (const k of ['claude', 'codex', 'web']) if (!sc[k]) hidden.push(`不看 ${SOURCES[k]}`);
  if (hidden.length) lines.push(`（按用户的设置：${hidden.join('；')}。这些内容你看不到，也不要猜。）`);
  for (const w of idx.warnings) lines.push(`（提示：${w}）`);
  return { text: lines.join('\n'), stats: { claude: count('claude'), codex: count('codex'), web: count('web'), total: list.length, notes: notes.length, projects: projectStats(list).length } };
}

function projectStats(list) {
  const m = new Map();
  for (const s of list) {
    if (!m.has(s.key)) m.set(s.key, { key: s.key, label: s.project, count: 0, first: 0, last: 0, by: {} });
    const p = m.get(s.key);
    p.count++;
    const c = s.created || s.updated;
    if (c && (!p.first || c < p.first)) p.first = c;
    if ((s.updated || 0) > p.last) p.last = s.updated;
    p.by[s.source] = (p.by[s.source] || 0) + 1;
  }
  return [...m.values()].sort((a, b) => b.last - a.last)
    .map(p => ({ ...p, sources: Object.entries(p.by).map(([k, n]) => `${SOURCES[k]} ${n}`).join(' · ') }));
}

function listProjects(dataDir, scope) {
  const ps = projectStats(visible(dataDir, scope));
  if (!ps.length) return { text: '能看的范围里没有任何会话。', info: { count: 0 } };
  return {
    text: `共 ${ps.length} 个项目（按最近活动排序）：\n` + ps.map(p => `- ${p.label}：${p.count} 条会话，${range(p.first, p.last)}（${p.sources}）`).join('\n'),
    info: { count: ps.length },
  };
}

function listSessions(dataDir, scope, args = {}) {
  const all = filterSessions(visible(dataDir, scope), { project: args.project, source: args.source, since: args.since, until: args.until, title: args.title_contains });
  const limit = Math.min(100, Math.max(1, args.limit || 30));
  const offset = Math.max(0, args.offset || 0);
  const page = all.slice(offset, offset + limit);
  if (!all.length) return { text: '没有符合条件的会话。可以放宽条件，或用 list_projects 看看项目名。', info: { count: 0 } };
  const more = offset + page.length < all.length ? `\n（还有 ${all.length - offset - page.length} 条，用 offset=${offset + page.length} 继续）` : '';
  return { text: `符合条件的会话共 ${all.length} 条（从新到旧，第 ${offset + 1}–${offset + page.length} 条）：\n${page.map(sessionLine).join('\n')}${more}`, info: { count: all.length } };
}

function findSession(dataDir, scope, id) {
  const idx = index(dataDir);
  const sc = normScope(scope);
  let s = idx.byId.get(String(id || '').trim());
  if (!s) {
    // 模型有时会直接给标题
    const q = String(id || '').trim().replace(/^「|」$/g, '');
    const m = idx.sessions.filter(x => x.title === q && inScope(x, sc));
    if (m.length === 1) s = m[0];
  }
  if (!s) throw new ToolError(`找不到 id 为「${id}」的会话。id 要用 list_sessions 或 search 结果里的 id=… 那一段。`);
  if (!inScope(s, sc)) throw new ToolError('这条会话不在顾问能看的范围里（用户在设置里排除了它）。');
  return s;
}

function readSession(dataDir, scope, args = {}) {
  const s = findSession(dataDir, scope, args.id);
  const chat = chatOf(s);
  const head = `【会话】「${s.title}」\nid=${s.id} · ${SOURCES[s.source]} · 项目：${s.project} · ${range(s.created, s.updated)}${s.model ? ` · 模型 ${s.model}` : ''}`;
  if (!chat || !chat.messages.length) {
    return { text: `${head}\n这条会话没有可读的正文（聊天正文可能已经被清理，备份里只有标题和时间）。`, info: { title: s.title, parts: 0 } };
  }
  const lines = chat.messages.map(m => (m.role === 'tool' ? m.text : `[${m.role === 'user' ? `${minute(m.time) ? minute(m.time) + ' ' : ''}用户` : 'AI'}] ${clip(m.text)}`));
  const parts = [];
  let cur = [], len = 0;
  for (const l of lines) {
    if (len + l.length > PART_CHARS && cur.length) { parts.push(cur); cur = []; len = 0; }
    cur.push(l); len += l.length + 1;
  }
  if (cur.length) parts.push(cur);
  const n = Math.min(parts.length, Math.max(1, args.part || 1));
  const note = parts.length > 1 ? `\n（共 ${parts.length} 部分，这是第 ${n} 部分${n < parts.length ? `；下一部分用 read_session 加 part=${n + 1}` : '，最后一部分'}）` : '';
  return {
    text: `${head} · 用户说了 ${chat.turns} 次${note}\n---\n${parts[n - 1].join('\n')}`,
    info: { title: s.title, part: n, parts: parts.length },
  };
}

function search(dataDir, scope, args = {}) {
  const query = String(args.query || '').trim();
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
  if (!terms.length) throw new ToolError('query 不能是空的。');
  const list = filterSessions(visible(dataDir, scope), { project: args.project, source: args.source, since: args.since, until: args.until });
  const limit = Math.min(50, Math.max(1, args.limit || 20));
  const results = [];
  let sessions = 0, places = 0;
  for (const s of list) {
    const hits = [];
    const titleHit = terms.every(t => `${s.title} ${s.project}`.toLowerCase().includes(t));
    const chat = chatOf(s);
    for (const m of (chat && chat.messages) || []) {
      if (m.role === 'tool') continue;
      const low = m.text.toLowerCase();
      if (!terms.every(t => low.includes(t))) continue;
      places++;
      if (hits.length < 3) {
        const i = Math.max(0, low.indexOf(terms[0]));
        const a = Math.max(0, i - 70), b = Math.min(m.text.length, i + terms[0].length + 90);
        hits.push(`    [${m.role === 'user' ? '用户' : 'AI'}${minute(m.time) ? ' ' + minute(m.time) : ''}] ${a ? '…' : ''}${m.text.slice(a, b).replace(/\s+/g, ' ')}${b < m.text.length ? '…' : ''}`);
      }
    }
    if (!hits.length && !titleHit) continue;
    sessions++;
    if (results.length < limit) results.push(`${sessionLine(s)}${titleHit && !hits.length ? '（标题或项目名里有）' : ''}${hits.length ? '\n' + hits.join('\n') : ''}`);
  }
  if (!sessions) return { text: `搜索「${query}」：没有找到。可以换个说法、少用几个词，或者用英文/中文各试一次。`, info: { sessions: 0, places: 0 } };
  return {
    text: `搜索「${query}」：${sessions} 条会话里有 ${places} 处提到（从新到旧，列出前 ${results.length} 条会话，每条最多 3 处）：\n${results.join('\n')}`,
    info: { sessions, places },
  };
}

function readNotes(dataDir, scope, args = {}) {
  const sc = normScope(scope);
  if (!sc.notes) throw new ToolError('用户设置了不让顾问看笔记。');
  const notes = index(dataDir).notes.filter(n => !n.key || !sc.excludeProjects.has(n.key));
  if (!args.name) {
    if (!notes.length) return { text: '备份库里没有笔记（CLAUDE.md、AGENTS.md、项目记忆都没有）。', info: { count: 0 } };
    return { text: `笔记共 ${notes.length} 份（用 read_notes 加 name 读某一份）：\n${notes.map(n => `- ${n.label} name=${n.name} · ${kb(n.bytes)} · ${day(n.updated)}`).join('\n')}`, info: { count: notes.length } };
  }
  const n = notes.find(x => x.name === String(args.name).trim()) || notes.find(x => x.label === String(args.name).trim());
  if (!n) throw new ToolError(`没有 name 为「${args.name}」的笔记。先不带 name 调用 read_notes 看清单。`);
  let text = '';
  try { text = fs.readFileSync(n.file, 'utf8'); } catch (e) { throw new ToolError('这份笔记读不出来：' + e.message); }
  return { text: `【笔记】${n.label}（${day(n.updated)} 更新）\n---\n${clip(text, NOTE_MAX)}`, info: { label: n.label } };
}

/** 设置页用：所有项目（不管排没排除），和各来源的数量。 */
function catalog(dataDir) {
  const idx = index(dataDir, { fresh: true });
  const ps = projectStats(idx.sessions);
  const by = src => idx.sessions.filter(s => s.source === src).length;
  return {
    projects: ps.map(p => ({ key: p.key, label: p.label, count: p.count, last: p.last })),
    counts: { claude: by('claude'), codex: by('codex'), web: by('web'), deleted: idx.sessions.filter(s => s.deleted).length, notes: idx.notes.length },
    warnings: idx.warnings,
  };
}

module.exports = {
  index, reset, overview, listProjects, listSessions, readSession, search, readNotes, catalog, normScope, ToolError,
  // 测试用
  claudeChat, codexChat, projectKey, labelOf, clip, safeDb,
};
