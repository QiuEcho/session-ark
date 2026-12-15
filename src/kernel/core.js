'use strict';
// 会话方舟的备份内核：Claude 桌面 App「Code」栏会话的备份与恢复。
//
// 规则照搬已经在真实环境验证过的 Python 版备份工具，备份文件夹格式也完全一样，
// 两边可以共用同一个备份文件夹。
//
// 安全约定：本内核从不删除用户电脑上的任何文件。
//   备份只往备份文件夹里写；备份里的旧内容要被替换、而新内容没有包含它时，先挪进「旧版本/」。
//   恢复只新建本机缺少的文件，或在备份里的版本更新时替换本机文件；替换前先把本机原文件
//   存进「恢复记录/」，新建和替换了哪些文件也记在那里。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const F = require('./fsutil');

// 只属于原账号的云端会话/定时任务关联，复制到别的账号时清掉
const CLOUD_FIELDS = { bridgeSessionIds: [], scheduledTaskId: null };
const SLACK = 2; // 秒：修改时间相差不到这么多，当作同一时间

class NoTarget extends Error {
  constructor(msg, code) { super(msg); this.code = code || 'NO_TARGET'; }
}

// ---------- 小工具 ----------

const pad = n => String(n).padStart(2, '0');
function now() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function stamp() {
  const d = new Date();
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}
function fmtMs(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function human(n) {
  for (const unit of ['B', 'KB', 'MB']) {
    if (n < 1024) return unit === 'B' ? `${n.toFixed(0)}${unit}` : `${n.toFixed(1)}${unit}`;
    n /= 1024;
  }
  return `${n.toFixed(2)}GB`;
}
const mtime = p => F.statOrNull(p)?.mtimeMs / 1000 || 0;
const size = p => F.statOrNull(p)?.size || 0;

// ---------- 位置 ----------

/** 各平台默认位置。可以整体换成沙盒（测试用）。 */
function defaultPaths(platform = process.platform, home = os.homedir(), env = process.env) {
  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return { supportDir: appData, logsDir: null, claudeHome: path.join(home, '.claude') };
  }
  if (platform === 'darwin') {
    const support = path.join(home, 'Library', 'Application Support');
    return { supportDir: support, logsDir: path.join(home, 'Library', 'Logs'), claudeHome: path.join(home, '.claude') };
  }
  const cfg = env.XDG_CONFIG_HOME || path.join(home, '.config');
  return { supportDir: cfg, logsDir: null, claudeHome: path.join(home, '.claude') };
}

/** 补齐选项：supportDir、claudeHome、dataDir 必填；其余有默认值。 */
function resolve(o) {
  const r = { ...o };
  if (!r.supportDir || !r.claudeHome || !r.dataDir) throw new Error('缺少 supportDir / claudeHome / dataDir');
  if (r.logsDir === undefined) r.logsDir = path.join(path.dirname(r.supportDir), 'Logs');
  r.env = r.env || {};
  r.platform = r.platform || process.platform;
  return r;
}

/** 本机存过「Code」栏会话的 App 数据文件夹：Claude、Claude-3p…… */
function appDirs(support) {
  return F.listDir(support)
    .filter(n => n.startsWith('Claude'))
    .map(n => path.join(support, n))
    .filter(p => F.isDir(path.join(p, 'claude-code-sessions')));
}

function backupRoot(dataDir, appName) {
  // 最早只备份 Claude，放在 sessions/；其他 App 数据文件夹各放一份 sessions-<名字>/
  return path.join(dataDir, appName === 'Claude' ? 'sessions' : `sessions-${appName}`);
}

/** 备份里所有账号的列表文件夹：[[App 数据文件夹名, 账号/组织文件夹]] */
function backupFolders(dataDir) {
  const out = [];
  for (const name of F.listDir(dataDir)) {
    let app;
    if (name === 'sessions') app = 'Claude';
    else if (name.startsWith('sessions-')) app = name.slice('sessions-'.length);
    else continue;
    const root = path.join(dataDir, name);
    for (const acc of F.listDir(root)) {
      for (const org of F.listDir(path.join(root, acc))) {
        const d = path.join(root, acc, org);
        if (F.isDir(d)) out.push([app, d]);
      }
    }
  }
  return out;
}

/** (本机位置, 备份里的位置, 备份里的旧内容被替换前挪去哪)：聊天正文、记忆、文件快照、全局规则。 */
function filePairs(o) {
  const old = path.join(o.dataDir, '旧版本');
  return [
    [path.join(o.claudeHome, 'projects'), path.join(o.dataDir, 'projects'), path.join(old, 'projects')],
    [path.join(o.claudeHome, 'file-history'), path.join(o.dataDir, 'file-history'), path.join(old, 'file-history')],
    [path.join(o.claudeHome, 'CLAUDE.md'), path.join(o.dataDir, 'claude-home', 'CLAUDE.md'), path.join(old, 'claude-home')],
  ];
}

function listPairs(o) {
  return appDirs(o.supportDir).map(app => {
    const dst = backupRoot(o.dataDir, path.basename(app));
    return [path.join(app, 'claude-code-sessions'), dst, path.join(o.dataDir, '旧版本', path.basename(dst))];
  });
}

// ---------- 比较 ----------

function activity(rec) {
  return (rec && (rec.lastActivityAt || rec.createdAt)) || 0;
}

/** 文件 x 相对文件 y：same / newer / older / differ / split（两边各有对方没有的聊天内容）。
 *  聊天正文只往后追加，谁包含谁谁就新；列表记录先看最后活动时间；其他文件看修改时间。 */
function compare(x, y) {
  const sx = fs.statSync(x), sy = fs.statSync(y);
  if (x.endsWith('.jsonl')) {
    if (sx.size >= sy.size && F.isPrefix(y, x)) return sx.size === sy.size ? 'same' : 'newer';
    return F.isPrefix(x, y) ? 'older' : 'split';
  }
  if (F.isRecord(x)) {
    const rx = F.readJson(x), ry = F.readJson(y);
    if (rx && ry && activity(rx) !== activity(ry)) return activity(rx) > activity(ry) ? 'newer' : 'older';
  }
  if (sx.size === sy.size && F.isPrefix(x, y)) return 'same';
  const mx = sx.mtimeMs / 1000, my = sy.mtimeMs / 1000;
  if (mx > my + SLACK) return 'newer';
  if (mx + SLACK < my) return 'older';
  return 'differ';
}

/** 把本机 src 里新增或变化的文件复制到备份 dst；备份里多出来的文件一律保留。
 *  备份里的版本比本机的还新时（来自别的电脑），留着备份的不动。
 *  备份里的旧内容只要没有被新内容完整包含（聊天正文分了岔、记忆或规则改过、列表记录更新），先挪进 oldDir，不直接覆盖。 */
function mirror(src, dst, oldDir, stats, onFile) {
  const srcIsFile = F.isFile(src);
  for (const s of F.walkFiles(src)) {
    const rel = srcIsFile ? '' : path.relative(src, s);
    const d = srcIsFile ? dst : path.join(dst, rel);
    try {
      const st = fs.statSync(s);
      const dt = F.statOrNull(d);
      if (dt && dt.size === st.size && dt.mtimeMs >= st.mtimeMs) continue;
      if (s.endsWith('.json') && F.readJson(s) === null) continue; // 正被 App 写到一半，下次备份再拿
      if (dt) {
        const how = compare(s, d);
        if (how === 'same') { fs.utimesSync(d, dt.atime, st.mtime); continue; } // 内容一样，对齐时间
        if (how === 'older') { stats.ahead++; continue; }
        // 新内容是在旧内容后面接着写的（聊天正文正常增长）：旧的什么都不会丢，直接更新；其他情况旧的先留一份
        const lossless = s.endsWith('.jsonl') ? how === 'newer' : how !== 'split' && F.isPrefix(d, s);
        if (!lossless) {
          const relParent = srcIsFile ? '' : path.dirname(rel);
          const keep = freePath(path.join(oldDir, relParent === '.' ? '' : relParent, `${path.basename(d)}.${stamp()}`));
          fs.mkdirSync(path.dirname(keep), { recursive: true });
          fs.renameSync(d, keep);
          if (how === 'split') stats.split++;
        }
      }
      F.copyFile(s, d);
      stats.n++;
      stats.size += st.size;
      if (onFile) onFile(s, st.size);
    } catch (e) {
      if (e && e.code === 'ENOENT') continue; // 临时文件刚好被删掉之类
      (stats.failed = stats.failed || []).push(`${s}：${e && e.message || e}`); // 磁盘满、没权限等：记下来，最后告诉用户
    }
  }
}

/** 不和已有文件重名的路径（重名就在后面加 -2、-3…），保证不覆盖。 */
function freePath(p) {
  let n = 1, q = p;
  while (fs.existsSync(q)) q = `${p}-${++n}`;
  return q;
}

function version(rec, f) { return [activity(rec), mtime(f)]; }
function newerVersion(a, b) { return a[0] !== b[0] ? a[0] > b[0] : a[1] > b[1]; }

/** [[App, 账号/组织文件夹]] → Map(local_xxx.json → {app, scope, rec, file})；同一会话在多处都有时取最新的那份。 */
function collect(folders) {
  const out = new Map();
  for (const [app, folder] of folders) {
    for (const name of F.listDir(folder)) {
      if (!(name.startsWith('local_') && name.endsWith('.json'))) continue;
      const f = path.join(folder, name);
      const rec = F.readJson(f);
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
      const cur = out.get(name);
      if (!cur || newerVersion(version(rec, f), version(cur.rec, cur.file))) {
        out.set(name, { app, scope: `${path.basename(path.dirname(folder))}/${path.basename(folder)}`, rec, file: f });
      }
    }
  }
  return out;
}

/** App 给删掉的会话留的标记 deleted_<会话ID>。 */
function deletedIds(folders) {
  return new Set(deletedTimes(folders).keys());
}

/** 删除标记里记的删除时间：Map(会话ID → 毫秒)。标记文件内容就是删除时间（毫秒）；读不出来用文件修改时间。
 *  同一条会话在几处删过，取最晚的那次。 */
function deletedTimes(folders) {
  const m = new Map();
  for (const [, folder] of folders) {
    for (const n of F.listDir(folder)) {
      if (!n.startsWith('deleted_')) continue;
      const p = path.join(folder, n);
      let t = 0;
      try { t = Number(fs.readFileSync(p, 'utf8').trim()); } catch { /* 读不了就看修改时间 */ }
      if (!(t > 1e12 && t < 1e14)) { try { t = fs.statSync(p).mtimeMs; } catch { t = 0; } }
      const id = n.slice('deleted_'.length);
      if (t > (m.get(id) || 0)) m.set(id, t);
    }
  }
  return m;
}

function transcripts(projects) {
  const s = new Set();
  for (const d of F.listDir(projects)) {
    for (const n of F.listDir(path.join(projects, d))) if (n.endsWith('.jsonl')) s.add(n.slice(0, -6));
  }
  return s;
}

function sessionRows(records, tx) {
  const rows = [...records.values()].map(({ app, scope, rec }) => ({
    app, scope,
    sessionId: rec.sessionId || null,
    cliSessionId: rec.cliSessionId || null,
    title: rec.title || '',
    cwd: rec.cwd || '',
    lastActivityMs: activity(rec),
    lastActivity: fmtMs(activity(rec)),
    createdMs: rec.createdAt || 0,
    archived: !!rec.isArchived,
    starred: !!rec.isStarred,
    model: rec.model || '',
    hasTranscript: tx.has(rec.cliSessionId || ''),
  }));
  rows.sort((a, b) => b.lastActivityMs - a.lastActivityMs);
  return rows;
}

// ---------- 判断当前账号 ----------

function lastAccount(app) {
  const cfg = F.readJson(path.join(app, 'config.json'));
  return cfg && typeof cfg === 'object' ? cfg.lastKnownAccountUuid || null : null;
}

function newestRecordTime(folder) {
  let t = 0;
  for (const n of F.listDir(folder)) if (n.startsWith('local_') && n.endsWith('.json')) t = Math.max(t, mtime(path.join(folder, n)));
  return t;
}

function accountOrgs(app, acc) {
  const d = path.join(app, 'claude-code-sessions', acc);
  return F.listDir(d).map(n => path.join(d, n)).filter(F.isDir);
}

/** 这个 App 数据文件夹最近一次被使用的时间：看 App 的日志和当前账号的列表最近什么时候写过。 */
function lastUsed(app, logsDir) {
  const times = [];
  for (const dir of [logsDir && path.join(logsDir, path.basename(app)), path.join(app, 'logs')]) {
    if (!dir) continue;
    for (const n of F.listDir(dir)) if (n.endsWith('.log')) times.push(mtime(path.join(dir, n)));
  }
  const acc = lastAccount(app);
  if (acc) for (const d of accountOrgs(app, acc)) times.push(newestRecordTime(d));
  return Math.max(0, ...times);
}

function appFromEnv(env) {
  const m = /[\\/](Claude[^\\/]*)[\\/]claude-code[\\/]/.exec(env.CLAUDE_CODE_EXECPATH || '');
  return m ? m[1] : null;
}

/** 当前登录的账号：{app, scope, how}。判断不出来时抛 NoTarget。 */
function currentTarget(o) {
  const apps = new Map(appDirs(o.supportDir).map(p => [path.basename(p), p]));
  const envApp = appFromEnv(o.env);
  let app, how;
  if (o.app) {
    if (!apps.has(o.app)) throw new NoTarget(`没有这个 App 数据文件夹：${path.join(o.supportDir, o.app)}`, 'NO_APP');
    app = apps.get(o.app); how = '手动指定';
  } else if (envApp && apps.has(envApp)) {
    app = apps.get(envApp); how = '当前 Claude 会话';
  } else if (apps.size) {
    app = [...apps.values()].reduce((a, b) => (lastUsed(b, o.logsDir) > lastUsed(a, o.logsDir) ? b : a));
    how = 'App 最近使用的数据文件夹';
  } else {
    throw new NoTarget('这台电脑上没找到 Claude 桌面 App 的数据。请先安装 Claude，并在「Code」栏开过至少一个会话。', 'NO_CLAUDE');
  }

  if (o.target) {
    const scope = o.target.replace(/^\/+|\/+$/g, '');
    if (scope.split('/').length !== 2) throw new NoTarget('目标账号的格式是 账号ID/组织ID', 'BAD_TARGET');
    return { app, scope, how: '手动指定' };
  }
  const envAcc = o.env.CLAUDE_CODE_ACCOUNT_UUID, envOrg = o.env.CLAUDE_CODE_ORGANIZATION_UUID;
  if (how === '当前 Claude 会话' && envAcc && envOrg) return { app, scope: `${envAcc}/${envOrg}`, how };
  const acc = lastAccount(app);
  if (!acc) throw new NoTarget('判断不出当前登录的是哪个账号。请先打开 Claude 登录，并在「Code」栏开一个会话。', 'NO_ACCOUNT');
  const orgs = accountOrgs(app, acc);
  const used = orgs.filter(d => newestRecordTime(d));
  if (used.length) return { app, scope: `${acc}/${path.basename(used.reduce((a, b) => (newestRecordTime(b) > newestRecordTime(a) ? b : a)))}`, how };
  if (orgs.length === 1) return { app, scope: `${acc}/${path.basename(orgs[0])}`, how };
  throw new NoTarget('新账号里还没有任何会话，判断不出该放进哪个文件夹。先用新账号在「Code」栏随便开一个会话，再来同步。', 'EMPTY_ACCOUNT');
}

// ---------- 正在运行的 Claude ----------

function claudeRunning(platform = process.platform) {
  try {
    if (platform === 'win32') {
      const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq Claude.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
      return /"Claude\.exe"/i.test(out);
    }
    const out = execFileSync('ps', ['-axo', 'comm'], { encoding: 'utf8' });
    return out.split('\n').some(l => l.endsWith('/Claude.app/Contents/MacOS/Claude'));
  } catch {
    return false;
  }
}

/** 写入真实数据之前用：查不了「Claude 是否在运行」时不冒险，当作在运行。 */
function assertClaudeQuit(platform, what) {
  let running;
  try {
    if (platform === 'win32') {
      const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq Claude.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
      running = /"Claude\.exe"/i.test(out);
    } else {
      const out = execFileSync('ps', ['-axo', 'comm'], { encoding: 'utf8' });
      running = out.split('\n').some(l => l.endsWith('/Claude.app/Contents/MacOS/Claude'));
    }
  } catch {
    throw new NoTarget(`检查不了 Claude App 是否已经关掉，为安全起见现在不${what}。请确认 Claude App 已经整个关掉（不是退出登录）后再试。`, 'CHECK_FAILED');
  }
  if (running) throw new NoTarget(`Claude App 还开着，现在不${what}：它关掉的那一刻会用内存里的列表写回文件。请先把 Claude App 整个关掉（不是退出登录）。`, 'CLAUDE_RUNNING');
}

// ---------- 概况（本机账号 + 备份） ----------

/** 本机所有账号的列表情况，标出当前账号。 */
function liveAccounts(o) {
  o = resolve(o);
  let cur = null;
  try { cur = currentTarget(o); } catch { /* 没有也照样列 */ }
  const out = [];
  for (const app of appDirs(o.supportDir)) {
    const base = path.join(app, 'claude-code-sessions');
    for (const acc of F.listDir(base)) {
      for (const org of F.listDir(path.join(base, acc))) {
        const folder = path.join(base, acc, org);
        if (!F.isDir(folder)) continue;
        const recs = F.listDir(folder).filter(n => n.startsWith('local_') && n.endsWith('.json'));
        let last = 0, bytes = 0;
        for (const n of recs) {
          const r = F.readJson(path.join(folder, n));
          last = Math.max(last, activity(r));
          bytes += size(path.join(folder, n));
        }
        const scope = `${acc}/${org}`;
        out.push({
          app: path.basename(app), scope, sessions: recs.length, lastActivityMs: last,
          lastActivity: fmtMs(last), recordBytes: bytes,
          current: !!cur && cur.app === app && cur.scope === scope,
          lastLoginAccount: lastAccount(app) === acc,
        });
      }
    }
  }
  out.sort((a, b) => (b.current - a.current) || (b.lastActivityMs - a.lastActivityMs));
  return { accounts: out, current: cur ? { app: path.basename(cur.app), scope: cur.scope, how: cur.how } : null };
}

// ---------- 备份 ----------

function backup(o, onProgress) {
  o = resolve(o);
  fs.mkdirSync(o.dataDir, { recursive: true });
  const stats = { n: 0, size: 0, ahead: 0, split: 0, failed: [] };
  const pairs = [...listPairs(o), ...filePairs(o)];
  pairs.forEach(([src, dst, oldDir], i) => {
    if (onProgress) onProgress({ phase: 'scan', index: i, total: pairs.length, what: src });
    mirror(src, dst, oldDir, stats, onProgress && ((f, n) => onProgress({ phase: 'copy', file: f, bytes: n })));
  });
  const folders = backupFolders(o.dataDir);
  const records = collect(folders);
  const rows = sessionRows(records, transcripts(path.join(o.dataDir, 'projects')));
  let current = null, currentCount = 0, currentInBackup = 0;
  try {
    const t = currentTarget(o);
    const live = path.join(t.app, 'claude-code-sessions', t.scope);
    const saved = path.join(backupRoot(o.dataDir, path.basename(t.app)), t.scope);
    const names = F.listDir(live).filter(n => n.startsWith('local_') && n.endsWith('.json'));
    current = `${path.basename(t.app)}/${t.scope}`;
    currentCount = names.length;
    currentInBackup = names.filter(n => F.isFile(path.join(saved, n))).length;
  } catch { /* 没有当前账号也能备份 */ }
  const time = now();
  const manifest = { lastBackup: time, current, sessions: rows };
  F.writeJson(manifest, path.join(o.dataDir, 'manifest.json')); // 先写临时文件再改名，不留半截
  const line = `${time}  新增/更新 ${stats.n} 个文件（${human(stats.size)}），备份里共 ${rows.length} 条会话${stats.failed.length ? `，${stats.failed.length} 个文件没复制成功` : ''}`;
  fs.appendFileSync(path.join(o.dataDir, '备份记录.txt'), line + '\n', 'utf8');
  if (stats.failed.length) {
    throw new NoTarget(`备份没有全部完成：有 ${stats.failed.length} 个文件没复制成功（第一个：${stats.failed[0]}）。已经复制好的都在备份库里，没有丢。请检查磁盘空间后再备份一次。`, 'PARTIAL');
  }
  return {
    time, files: stats.n, bytes: stats.size, ahead: stats.ahead, split: stats.split,
    sessions: rows.length, current, currentCount, currentInBackup,
    totalBytes: F.dirSize(o.dataDir), line,
  };
}

/** 备份库里属于 Claude 的部分（相对 dataDir）：各 App 的会话列表、聊天正文、文件快照、全局规则。 */
function claudeParts(dataDir) {
  return [...F.listDir(dataDir).filter(n => n === 'sessions' || n.startsWith('sessions-')), 'projects', 'file-history', 'claude-home']
    .filter(n => fs.existsSync(path.join(dataDir, n)));
}

/** 局域网收到另一台电脑的备份库（srcDir 是临时拷贝）：Claude 部分合进这台的备份库，规则和备份一样（新的留下，旧的进「旧版本」）。 */
function absorb(o, srcDir, onProgress) {
  o = resolve(o);
  fs.mkdirSync(o.dataDir, { recursive: true });
  const stats = { n: 0, size: 0, ahead: 0, split: 0, failed: [] };
  const old = path.join(o.dataDir, '旧版本');
  for (const part of claudeParts(srcDir)) {
    mirror(path.join(srcDir, part), path.join(o.dataDir, part), path.join(old, part), stats,
      onProgress && ((f, n) => onProgress({ phase: 'copy', file: f, bytes: n })));
  }
  if (stats.failed.length) {
    throw new NoTarget(`收到的 Claude 备份没有全部合进来：有 ${stats.failed.length} 个文件没复制成功（第一个：${stats.failed[0]}）。已经复制好的都在备份库里。`, 'PARTIAL');
  }
  return { files: stats.n, bytes: stats.size, split: stats.split };
}

// ---------- 查看备份 ----------

function status(o) {
  o = resolve(o);
  const folders = backupFolders(o.dataDir);
  const records = collect(folders);
  const rows = sessionRows(records, transcripts(path.join(o.dataDir, 'projects')));
  // 每条会话在备份里哪些账号里出现过
  const where = new Map();
  for (const [app, folder] of folders) {
    const scope = `${path.basename(path.dirname(folder))}/${path.basename(folder)}`;
    for (const n of F.listDir(folder)) {
      if (!(n.startsWith('local_') && n.endsWith('.json'))) continue;
      if (!where.has(n)) where.set(n, []);
      where.get(n).push(`${app}/${scope}`);
    }
  }
  const txf = transcriptFiles(path.join(o.dataDir, 'projects'));
  for (const r of rows) {
    r.accounts = where.get(`${r.sessionId}.json`) || [];
    r.transcriptBytes = (txf.get(r.cliSessionId || '') || {}).bytes || 0;
  }
  return {
    exists: F.isDir(o.dataDir),
    dataDir: o.dataDir,
    folders: folders.map(([app, folder]) => ({
      app, scope: `${path.basename(path.dirname(folder))}/${path.basename(folder)}`,
      sessions: F.listDir(folder).filter(n => n.startsWith('local_') && n.endsWith('.json')).length,
    })),
    sessions: rows,
    withTranscript: rows.filter(r => r.hasTranscript).length,
    totalBytes: F.dirSize(o.dataDir),
    history: history(o),
  };
}

/** 备份记录和恢复记录，按时间倒序。 */
function history(o) {
  const ev = [];
  const log = path.join(o.dataDir, '备份记录.txt');
  if (F.isFile(log)) {
    for (const line of fs.readFileSync(log, 'utf8').split('\n')) {
      const m = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\s+新增\/更新 (\d+) 个文件（([^）]*)），备份里共 (\d+) 条会话/.exec(line.trim());
      if (m) ev.push({ kind: 'backup', time: m[1], files: +m[2], size: m[3], sessions: +m[4] });
    }
  }
  const rdir = path.join(o.dataDir, '恢复记录');
  for (const n of F.listDir(rdir)) {
    if (!n.endsWith('.txt')) continue;
    const text = fs.readFileSync(path.join(rdir, n), 'utf8');
    const m = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) 恢复到 (\S+)，新建 (\d+) 个文件，替换 (\d+) 个文件(（没做完)?/.exec(text);
    const lines = text.split('\n');
    // 个数按清单行数算：没做完的恢复，第一行的数字是 0
    if (m) ev.push({ kind: 'restore', time: m[1], target: m[2], record: n, partial: !!m[5],
      added: lines.filter(l => l.startsWith('新建 ')).length, replaced: lines.filter(l => l.startsWith('替换 ')).length,
      undone: F.isFile(path.join(rdir, n.replace(/\.txt$/, '.undone'))) });
  }
  ev.sort((a, b) => (a.time < b.time ? 1 : -1));
  return ev;
}

// ---------- 恢复 ----------

function recordForTarget(rec, old, cross) {
  const out = { ...rec };
  for (const [k, empty] of Object.entries(CLOUD_FIELDS)) {
    if (old && k in old) out[k] = old[k];
    else if (k in out && cross) {
      if (empty === null) delete out[k];
      else out[k] = empty;
    }
  }
  return out;
}

/** 和 Python 的 == 一样比较两个 JSON 值：对象不看键的顺序，缺少的键当作 null。 */
function sameJson(a, b) {
  a = a === undefined ? null : a; b = b === undefined ? null : b;
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((v, i) => sameJson(v, b[i]));
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every(k => Object.prototype.hasOwnProperty.call(b, k) && sameJson(a[k], b[k]));
}

/** 备份里的这条比目标账号里的新：之后又聊过（最后活动时间更晚），或改过名、置顶、归档。 */
function worthUpdating(rec, f, old, oldF) {
  if (activity(rec) !== activity(old)) return activity(rec) > activity(old);
  return ['title', 'isStarred', 'isArchived'].some(k => !sameJson(rec[k], old[k]))
    && mtime(f) > mtime(oldF) + SLACK;
}

/** 聊天正文、记忆、文件快照里：本机缺少的、备份里更新的、两边分了岔的。 */
function planFiles(o) {
  const add = [], update = [], split = [];
  for (const [live, saved] of filePairs(o)) {
    const savedIsFile = F.isFile(saved);
    for (const s of F.walkFiles(saved)) {
      const rel = savedIsFile ? '' : path.relative(saved, s);
      const d = savedIsFile ? live : path.join(live, rel);
      const ds = F.statOrNull(d);
      if (!ds) {
        const parts = rel.split(path.sep);
        if (parts[1] === 'memory') {
          // 本机这个记忆文件夹在这个文件之后还改动过，少掉的文件多半是有意删的
          const mem = path.join(live, parts[0], 'memory');
          if (F.isDir(mem) && mtime(s) <= mtime(mem) + SLACK) continue;
        }
        add.push([s, d]);
        continue;
      }
      const ss = fs.statSync(s);
      if (ss.size <= ds.size && ss.mtimeMs / 1000 <= ds.mtimeMs / 1000 + SLACK) continue; // 本机的不比备份旧
      const how = compare(s, d);
      if (how === 'newer') update.push([s, d]);
      else if (how === 'split') split.push(d);
    }
  }
  return { add, update, split };
}

/** 预览恢复：返回计划，不写任何文件。 */
function planRestore(o) {
  o = resolve(o);
  const t = currentTarget(o);
  const target = path.join(t.app, 'claude-code-sessions', t.scope);
  const acc = t.scope.split('/')[0];
  const folders = backupFolders(o.dataDir);
  const records = collect(folders);
  if (!records.size) throw new NoTarget('备份里还没有会话，请先备份。', 'EMPTY_BACKUP');

  const existing = collect([[path.basename(t.app), target]]);
  // 删掉的会话（App 留了 deleted_<ID> 标记）：规则（1.2.3 起）——删了以后有人在别处（别的账号、别的电脑）
  // 接着聊过，就照样恢复过来；删了以后没人动过，就不恢复（备份里照样留着）。标记文件是 App 自己的，这里不碰。
  const delAt = deletedTimes([...folders, [path.basename(t.app), target]]);
  const staleDeleted = rec => {
    const at = Math.max(delAt.get(String(rec.sessionId || '').replace('local_', '')) || 0, delAt.get(rec.cliSessionId) || 0);
    return at > 0 && activity(rec) <= at;
  };

  const newRecords = [], updatedRecords = [], skippedDeleted = [];
  let upToDate = 0;
  for (const name of [...records.keys()].sort()) {
    const { scope, rec, file } = records.get(name);
    const cross = scope.split('/')[0] !== acc;
    if (existing.has(name)) {
      const { rec: old, file: oldF } = existing.get(name);
      const out = recordForTarget(rec, old, cross);
      if (worthUpdating(rec, file, old, oldF) && !sameJson(out, old)) updatedRecords.push({ name, file, rec, out });
      else upToDate++;
    } else if (staleDeleted(rec)) {
      skippedDeleted.push(name);
    } else {
      newRecords.push({ name, file, rec, out: recordForTarget(rec, null, cross) });
    }
  }
  const { add, update, split } = planFiles(o);
  const tx = new Set([...transcripts(path.join(o.claudeHome, 'projects')), ...transcripts(path.join(o.dataDir, 'projects'))]);
  const noTx = newRecords.filter(r => !tx.has(r.rec.cliSessionId)).length;
  const lostCwd = [...new Set([...newRecords, ...updatedRecords].map(r => r.rec.cwd).filter(c => c && !fs.existsSync(c)))].sort();
  let latest = null;
  for (const v of existing.values()) if (!latest || activity(v.rec) > activity(latest)) latest = v.rec;

  return {
    app: path.basename(t.app), appDir: t.app, scope: t.scope, how: t.how, targetDir: target,
    existingCount: existing.size, latestTitle: latest ? latest.title || '未命名' : null,
    newRecords, updatedRecords, upToDate, skippedDeleted,
    add, update, split,
    addBytes: add.reduce((n, [s]) => n + size(s), 0),
    noTranscript: noTx, lostCwd,
    nothingToDo: !(newRecords.length || updatedRecords.length || add.length || update.length),
  };
}

/** 计划的摘要（给界面看，不带文件内容）。 */
function summarize(plan) {
  return {
    app: plan.app, scope: plan.scope, how: plan.how,
    existingCount: plan.existingCount, latestTitle: plan.latestTitle,
    newRecords: plan.newRecords.length, updatedRecords: plan.updatedRecords.length,
    upToDate: plan.upToDate, skippedDeleted: plan.skippedDeleted.length,
    addFiles: plan.add.length, addBytes: plan.addBytes, updateFiles: plan.update.length,
    split: plan.split.length, noTranscript: plan.noTranscript, lostCwd: plan.lostCwd,
    nothingToDo: plan.nothingToDo,
    newTitles: plan.newRecords.map(r => r.rec.title || '未命名'),
    updatedTitles: plan.updatedRecords.map(r => r.rec.title || '未命名'),
  };
}

/** 按计划写入。调用前必须确认 Claude 已经完全退出（checkRunning 为真时会自己检查）。 */
function applyRestore(o, plan, { checkRunning = true, onProgress } = {}) {
  o = resolve(o);
  if (checkRunning) assertClaudeQuit(o.platform, '写入');
  if (plan.nothingToDo) return { added: 0, replaced: 0, record: null };
  const rdir = path.join(o.dataDir, '恢复记录');
  let run = stamp();
  for (let n = 2; fs.existsSync(path.join(rdir, `${run}.txt`)) || fs.existsSync(path.join(rdir, `${run}-替换前`)); n++) run = `${stamp()}-${n}`;
  const undo = path.join(rdir, `${run}-替换前`);
  // 恢复记录边做边写：中途出错或被关掉，已经写进去的文件也都记着，能撤销
  const log = path.join(rdir, `${run}.txt`);
  fs.mkdirSync(rdir, { recursive: true });
  const started = now();
  fs.writeFileSync(log, `${started} 恢复到 ${plan.app}/${plan.scope}，新建 0 个文件，替换 0 个文件（没做完：下面是已经写入的文件）\n被替换的本机原文件按原路径存在：${undo}\n`, 'utf8');
  const note = line => fs.appendFileSync(log, line + '\n', 'utf8');
  const added = [], replaced = [];
  const total = plan.newRecords.length + plan.updatedRecords.length + plan.add.length + plan.update.length;
  let done = 0;
  const tick = (what) => { done++; if (onProgress) onProgress({ done, total, what }); };

  const keepOld = d => {
    const dst = path.join(undo, F.stripRoot(d));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (fs.existsSync(dst)) throw new NoTarget(`原文件的备份位置已经有东西了，不覆盖：${dst}`, 'EXISTS');
    fs.copyFileSync(d, dst, fs.constants.COPYFILE_EXCL);
    const s = fs.statSync(d);
    fs.utimesSync(dst, s.atime, s.mtime);
  };

  try {
    for (const { name, file, rec, out } of plan.newRecords) {
      const dst = path.join(plan.targetDir, name);
      if (!fs.existsSync(dst)) {
        note(`新建 ${dst}`);
        if (sameJson(out, rec)) F.copyFile(file, dst, false); // 修改时间设为现在，免得被自动清理当成过期
        else F.writeJson(out, dst);
        added.push(dst);
      }
      tick(rec.title);
    }
    for (const { name, rec, out } of plan.updatedRecords) {
      const dst = path.join(plan.targetDir, name);
      keepOld(dst);
      note(`替换 ${dst}`);
      F.writeJson(out, dst);
      replaced.push(dst);
      tick(rec.title);
    }
    for (const [s, d] of plan.add) {
      if (!fs.existsSync(d)) { note(`新建 ${d}`); F.copyFile(s, d, false); added.push(d); }
      tick(path.basename(d));
    }
    for (const [s, d] of plan.update) {
      keepOld(d);
      note(`替换 ${d}`);
      F.copyFile(s, d, false);
      replaced.push(d);
      tick(path.basename(d));
    }
  } catch (e) {
    note(`中途出错：${e && e.message || e}`);
    throw new NoTarget(`恢复到一半出错了：${e && e.message || e}。已经写进去的 ${added.length + replaced.length} 个文件都记在恢复记录里，被替换的原文件都留着，可以在「安全中心」撤销这次恢复。`, 'RESTORE_PARTIAL');
  }
  // 做完了：换成和 Python 版一样的完整记录（先写临时文件再改名）
  let head = `${started} 恢复到 ${plan.app}/${plan.scope}，新建 ${added.length} 个文件，替换 ${replaced.length} 个文件\n`;
  if (replaced.length) head += `被替换的本机原文件按原路径存在：${undo}\n`;
  const tmp = `${log}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, head + added.map(p => `新建 ${p}\n`).join('') + replaced.map(p => `替换 ${p}\n`).join(''), 'utf8');
  fs.renameSync(tmp, log);
  return { added: added.length, replaced: replaced.length, record: log, undoDir: replaced.length ? undo : null };
}

// ---------- 界面需要的额外信息 ----------

/** 备份里聊天正文的位置和大小：会话 ID → {path, bytes} */
function transcriptFiles(projects) {
  const m = new Map();
  for (const d of F.listDir(projects)) {
    for (const n of F.listDir(path.join(projects, d))) {
      if (!n.endsWith('.jsonl')) continue;
      const p = path.join(projects, d, n);
      const s = F.statOrNull(p);
      if (s && s.isFile()) m.set(n.slice(0, -6), { path: p, bytes: s.size });
    }
  }
  return m;
}

/** 备份库的构成：聊天正文、记忆、文件快照、全局规则。 */
function vaultStats(o) {
  o = resolve(o);
  const projects = path.join(o.dataDir, 'projects');
  const tx = transcriptFiles(projects);
  let memoryFiles = 0;
  for (const d of F.listDir(projects)) memoryFiles += F.walkFiles(path.join(projects, d, 'memory')).length;
  return {
    transcripts: tx.size,
    transcriptBytes: [...tx.values()].reduce((n, v) => n + v.bytes, 0),
    memoryFiles,
    fileHistoryFiles: F.walkFiles(path.join(o.dataDir, 'file-history')).length,
    claudeMd: F.isFile(path.join(o.dataDir, 'claude-home', 'CLAUDE.md')),
  };
}

/** Claude 自己的「聊天保留期」设置（~/.claude/settings.json 的 cleanupPeriodDays，没设时 Claude 默认 30 天）。只读。 */
function retentionDays(claudeHome) {
  const s = F.readJson(path.join(claudeHome, 'settings.json'));
  const v = s && typeof s === 'object' ? s.cleanupPeriodDays : undefined;
  return { days: typeof v === 'number' ? v : 30, isDefault: typeof v !== 'number' };
}

/** 一键同步动画要用的分组：来源账号各有哪些会话，目标账号已有哪些，哪些会新建/更新/跳过。 */
function syncModel(o) {
  o = resolve(o);
  const plan = planRestore(o);
  const folders = backupFolders(o.dataDir);
  const names = folder => F.listDir(folder).filter(n => n.startsWith('local_') && n.endsWith('.json'));
  const sources = folders
    .map(([app, folder]) => ({ app, scope: `${path.basename(path.dirname(folder))}/${path.basename(folder)}`, names: names(folder) }))
    .filter(s => !(s.app === plan.app && s.scope === plan.scope) && s.names.length);
  const updated = new Set(plan.updatedRecords.map(r => r.name));
  return {
    summary: summarize(plan),
    sources,
    target: { app: plan.app, scope: plan.scope, names: names(plan.targetDir) },
    newNames: plan.newRecords.map(r => r.name),
    updatedNames: [...updated],
    deletedNames: plan.skippedDeleted,
  };
}

// ---------- 撤销某次恢复 ----------

function parseRestoreLog(file) {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n');
  const m = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) 恢复到 (\S+)，/.exec(lines[0] || '');
  const undoDir = path.join(path.dirname(file), path.basename(file, '.txt') + '-替换前');
  return {
    time: m ? m[1] : null, target: m ? m[2] : null, undoDir,
    added: lines.filter(l => l.startsWith('新建 ')).map(l => l.slice(3)),
    replaced: lines.filter(l => l.startsWith('替换 ')).map(l => l.slice(3)),
  };
}

/** 撤销一次恢复：这次新建的文件挪进「<时间>-撤销移出/」，被替换的文件放回原来的版本。
 *  恢复之后又被改动过的文件（比如接着聊过）一律不动，列在 kept 里。不删除任何文件。 */
function undoRestore(o, recordName, { checkRunning = true } = {}) {
  o = resolve(o);
  if (checkRunning) assertClaudeQuit(o.platform, '撤销');
  const rdir = path.join(o.dataDir, '恢复记录');
  const file = path.join(rdir, path.basename(recordName));
  if (!F.isFile(file)) throw new NoTarget('找不到这次恢复的记录。', 'NO_RECORD');
  const done = file.replace(/\.txt$/, '.undone');
  if (F.isFile(done)) throw new NoTarget('这次恢复已经撤销过了。', 'ALREADY_UNDONE');
  const log = parseRestoreLog(file);
  const limit = mtime(file) + SLACK; // 恢复写完清单的时间；之后改过的文件不动
  const aside = path.join(rdir, path.basename(file, '.txt') + '-撤销移出');
  const moved = [], restored = [], kept = [];

  const moveAside = p => {
    const dst = path.join(aside, F.stripRoot(p));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    try { fs.renameSync(p, dst); } catch (e) {
      if (e.code !== 'EXDEV') throw e;
      F.copyFile(p, dst, true); // 不在同一个磁盘：先完整复制过去，再挪走原文件
      fs.unlinkSync(p);
    }
  };

  for (const p of log.added) {
    if (!F.isFile(p)) continue;
    if (mtime(p) > limit) { kept.push(p); continue; }
    moveAside(p); moved.push(p);
  }
  for (const p of log.replaced) {
    const orig = path.join(log.undoDir, F.stripRoot(p));
    if (!F.isFile(orig)) { kept.push(p); continue; }
    if (F.isFile(p)) {
      if (mtime(p) > limit) { kept.push(p); continue; }
      const dst = path.join(aside, F.stripRoot(p));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      F.copyFile(p, dst, true);
    }
    F.copyFile(orig, p, true);
    restored.push(p);
  }
  fs.writeFileSync(done, `${now()} 撤销：移出 ${moved.length} 个新建的文件，放回 ${restored.length} 个原文件，保留 ${kept.length} 个之后改动过的文件\n`
    + moved.map(p => `移出 ${p}\n`).join('') + restored.map(p => `放回 ${p}\n`).join('') + kept.map(p => `保留 ${p}\n`).join(''), 'utf8');
  return { moved: moved.length, restored: restored.length, kept, asideDir: aside };
}

// ---------- 看聊天内容 ----------

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n');
}

/** 读一份聊天正文，返回对话里真正的文字（跳过工具调用、系统提示）。 */
function readChat(file, limit = Infinity) {
  const out = [];
  let turns = 0;
  let data;
  try { data = fs.readFileSync(file, 'utf8'); } catch { return { messages: [], turns: 0 }; }
  for (const line of data.split('\n')) {
    if (!line) continue;
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    if (!d || (d.type !== 'user' && d.type !== 'assistant') || d.isMeta || d.isSidechain) continue;
    const role = d.message && d.message.role;
    let text = textOf(d.message && d.message.content).trim();
    if (!text || /^<(command-|local-command|system-reminder|bash-|task-notification)/.test(text)) continue;
    if (role === 'user') turns++;
    if (out.length < limit) out.push({ role, text, time: d.timestamp || null });
  }
  return { messages: out, turns };
}

function findTranscript(o, cliSessionId) {
  for (const projects of [path.join(o.dataDir, 'projects'), path.join(o.claudeHome, 'projects')]) {
    for (const d of F.listDir(projects)) {
      const p = path.join(projects, d, `${cliSessionId}.jsonl`);
      if (F.isFile(p)) return p;
    }
  }
  return null;
}

function preview(o, cliSessionId, limit = 6) {
  o = resolve(o);
  const file = findTranscript(o, cliSessionId);
  if (!file) return { file: null, messages: [], turns: 0 };
  const r = readChat(file, limit);
  r.messages = r.messages.map(m => ({ ...m, text: m.text.length > 280 ? m.text.slice(0, 280) + '…' : m.text }));
  return { file, ...r };
}

function toMarkdown(o, cliSessionId, title) {
  o = resolve(o);
  const file = findTranscript(o, cliSessionId);
  if (!file) return null;
  const { messages } = readChat(file);
  let md = `# ${title || '未命名会话'}\n\n`;
  for (const m of messages) md += `## ${m.role === 'user' ? '你' : 'Claude'}${m.time ? `  ·  ${m.time.replace('T', ' ').slice(0, 16)}` : ''}\n\n${m.text}\n\n`;
  return md;
}

module.exports = {
  absorb, claudeParts, vaultStats, retentionDays, syncModel, parseRestoreLog, undoRestore, readChat, findTranscript, preview, toMarkdown, transcriptFiles,
  CLOUD_FIELDS, SLACK, NoTarget,
  now, stamp, fmtMs, human,
  defaultPaths, resolve, appDirs, backupRoot, backupFolders, filePairs, listPairs,
  activity, compare, mirror, collect, deletedIds, deletedTimes, transcripts, sessionRows,
  lastAccount, currentTarget, claudeRunning, liveAccounts,
  backup, status, history, planRestore, summarize, applyRestore,
};
