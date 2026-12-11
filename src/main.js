'use strict';
// 会话方舟 · 主进程：开窗口、保存设置、把界面的请求交给后台线程里的备份内核。
//
// 开发时可以用两个环境变量把一切关进沙盒（见 README）：
//   ARK_USERDATA   App 自己的设置和缓存放在哪（默认是系统给 App 的数据文件夹）
//   ARK_SANDBOX    一个假的「电脑」文件夹：里面的 Library/Application Support、.claude、备份库都是假的

const { app, BrowserWindow, ipcMain, dialog, shell, Menu, nativeTheme, net, safeStorage } = require('electron');
const { Worker } = require('worker_threads');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const K = require('./kernel/core');
const W = require('./webexport');
const CXK = require('./kernel/codex');
const { Lan } = require('./lan');
const crypto = require('crypto');

const APP_NAME = '会话方舟';
app.setName(APP_NAME);
if (process.env.ARK_USERDATA) app.setPath('userData', path.resolve(process.env.ARK_USERDATA));
nativeTheme.themeSource = 'dark';

const SANDBOX = process.env.ARK_SANDBOX ? path.resolve(process.env.ARK_SANDBOX) : null;

// ---------- 设置 ----------

const prefsFile = () => path.join(app.getPath('userData'), 'settings.json');
function loadPrefs() {
  let p = {};
  try { p = JSON.parse(fs.readFileSync(prefsFile(), 'utf8')); } catch { /* 第一次打开 */ }
  if (!p.dataDir) p.dataDir = SANDBOX ? path.join(SANDBOX, '备份库') : path.join(app.getPath('documents'), '会话方舟备份');
  if (p.sfx === undefined) p.sfx = true;
  if (p.particles === undefined) p.particles = true;
  if (p.bootAnim === undefined) p.bootAnim = true;
  return p;
}
let prefs;
function savePrefs() {
  fs.mkdirSync(path.dirname(prefsFile()), { recursive: true });
  fs.writeFileSync(prefsFile(), JSON.stringify(prefs, null, 2), { encoding: 'utf8', mode: 0o600 }); // 里面有局域网配对的钥匙，只给自己看
}

function kernelOpts() {
  const base = SANDBOX
    ? { supportDir: path.join(SANDBOX, 'Library', 'Application Support'), logsDir: path.join(SANDBOX, 'Library', 'Logs'), claudeHome: path.join(SANDBOX, '.claude') }
    : K.defaultPaths();
  // 不看环境变量：App 不是从 Claude 会话里启动的，当前账号按 Claude 最近使用的数据判断
  // 沙盒里不检查真实的 Claude 是否在运行（除非设置了 ARK_SANDBOX_CHECK_CLAUDE）
  const checkRunning = !SANDBOX || !!process.env.ARK_SANDBOX_CHECK_CLAUDE;
  // Codex 的数据（~/.codex）；沙盒里用假的。ARK_SANDBOX_MACHINE=编号/名字 可以假装是另一台电脑
  const codexHome = SANDBOX ? path.join(SANDBOX, '.codex') : path.join(os.homedir(), '.codex');
  const sm = (process.env.ARK_SANDBOX_MACHINE || '').split('/');
  const machine = SANDBOX && sm[0] ? { id: sm[0], name: sm[1] || sm[0] } : undefined;
  return { ...base, dataDir: prefs.dataDir, env: {}, platform: process.platform, checkRunning, codexHome, machine };
}

// ---------- 本机信息 ----------

function deviceInfo() {
  let osName = `${os.type()} ${os.release()}`;
  let model = '';
  try {
    if (process.platform === 'darwin') {
      osName = 'macOS ' + execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim();
      model = execFileSync('sysctl', ['-n', 'hw.model'], { encoding: 'utf8' }).trim();
    } else if (process.platform === 'win32') {
      const v = os.release().split('.');
      osName = (+v[2] >= 22000 ? 'Windows 11' : 'Windows 10') + ` (${os.release()})`;
    }
  } catch { /* 拿不到就用默认的 */ }
  let name = os.hostname().replace(/\.local$/, '');
  if (process.platform === 'darwin') {
    try { name = execFileSync('scutil', ['--get', 'ComputerName'], { encoding: 'utf8' }).trim() || name; } catch { /* 用主机名 */ }
  }
  return { name, model, os: osName, arch: process.arch, user: os.userInfo().username, home: os.homedir() };
}

// ---------- 后台任务 ----------

let busy = false;
function runKernel(op, args, sender) {
  return new Promise((resolve, reject) => {
    const w = new Worker(path.join(__dirname, 'worker.js'), { workerData: { op, opts: kernelOpts(), args } });
    w.on('message', m => {
      if (m.type === 'progress') { if (sender && !sender.isDestroyed()) sender.send('ark:progress', { op, ...m.data }); }
      else if (m.type === 'done') { resolve(m.data); w.terminate(); } // 做完就收掉线程：万一线程里还有没关的东西，退出 App 时也不会卡住
      else if (m.type === 'error') { const e = new Error(m.data.message); Object.assign(e, m.data); reject(e); w.terminate(); }
    });
    w.on('error', reject);
    // 后台线程意外退出、什么都没说：也要结束，不然界面会一直等、之后的操作都被挡住
    w.on('exit', code => { const e = new Error(`后台任务意外退出（代码 ${code}）。已经写入的部分都有记录，可以在「安全中心」查看。`); e.code = 'WORKER_EXIT'; reject(e); });
  });
}

// 把错误原样带给界面（Electron 默认会给 message 加前缀，所以包一层）
const wrap = fn => async (e, ...a) => {
  try { return { ok: true, data: await fn(e, ...a) }; } catch (err) {
    return { ok: false, error: { code: err.code || 'ERROR', message: err.message, from: err.from, time: err.time, running: err.running } };
  }
};
// 写入类操作一次只做一个
const exclusive = fn => async (...a) => {
  if (busy) { const e = new Error('上一个任务还没做完，请稍等。'); e.code = 'BUSY'; throw e; }
  busy = true;
  try { return await fn(...a); } finally { busy = false; }
};

ipcMain.handle('ark:state', wrap(async e => ({
  ...(await runKernel('state', {}, e.sender)),
  prefs, device: deviceInfo(), sandbox: !!SANDBOX, version: app.getVersion(),
})));
ipcMain.handle('ark:backup', wrap(exclusive(async e => runKernel('backup', {}, e.sender))));
ipcMain.handle('ark:syncModel', wrap(async e => runKernel('syncModel', {}, e.sender)));
ipcMain.handle('ark:restore', wrap(exclusive(async e => runKernel('restore', {}, e.sender))));
ipcMain.handle('ark:undo', wrap(exclusive(async (e, record) => runKernel('undo', { record }, e.sender))));
ipcMain.handle('ark:claudeRunning', wrap(async () => (SANDBOX && !process.env.ARK_SANDBOX_CHECK_CLAUDE ? false : K.claudeRunning())));
ipcMain.handle('ark:preview', wrap(async (e, cliSessionId) => runKernel('preview', { cliSessionId }, e.sender)));
ipcMain.handle('ark:exportMarkdown', wrap(async (e, cliSessionId, title) => {
  const md = await runKernel('markdown', { cliSessionId, title }, e.sender);
  if (!md) { const err = new Error('这条会话没有聊天正文。'); err.code = 'NO_TRANSCRIPT'; throw err; }
  const safe = String(title || '会话').replace(/[\\/:*?"<>|]/g, '_').slice(0, 80);
  const r = await dialog.showSaveDialog(BrowserWindow.fromWebContents(e.sender), {
    title: '导出为 Markdown', defaultPath: path.join(app.getPath('documents'), `${safe}.md`),
    filters: [{ name: 'Markdown', extensions: ['md'] }],
  });
  if (r.canceled || !r.filePath) return null;
  fs.writeFileSync(r.filePath, md, 'utf8');
  return r.filePath;
}));
ipcMain.handle('ark:codexState', wrap(async e => runKernel('codexState', {}, e.sender)));
ipcMain.handle('ark:codexBackup', wrap(exclusive(async e => runKernel('codexBackup', {}, e.sender))));
ipcMain.handle('ark:codexPlan', wrap(async e => runKernel('codexPlan', {}, e.sender)));
ipcMain.handle('ark:codexRestore', wrap(exclusive(async e => runKernel('codexRestore', {}, e.sender))));
ipcMain.handle('ark:codexUndo', wrap(exclusive(async (e, run) => runKernel('codexUndo', { run }, e.sender))));
ipcMain.handle('ark:codexRunning', wrap(async e => runKernel('codexRunning', {}, e.sender)));
// 网页导出（附加小工具）：一次只导出一个
let exporting = false;
ipcMain.handle('ark:webExport', wrap(async (e, link, format) => {
  if (exporting) { const err = new Error('上一个链接还在导出，请稍等。'); err.code = 'BUSY'; throw err; }
  exporting = true;
  try {
    const got = await W.fetchShare(link, {
      parent: BrowserWindow.fromWebContents(e.sender),
      onStatus: text => { if (!e.sender.isDestroyed()) e.sender.send('ark:progress', { op: 'webExport', text }); },
    });
    const f = W.FORMATS[format] ? format : (prefs.webFormat || 'md');
    if (prefs.webFormat !== f) { prefs.webFormat = f; savePrefs(); } // 记住上次选的格式
    return W.save(prefs.dataDir, got, Date.now(), { format: f });
  } finally { exporting = false; }
}));
ipcMain.handle('ark:webExports', wrap(async () => ({ dir: W.exportDir(prefs.dataDir), list: W.list(prefs.dataDir) })));
ipcMain.handle('ark:webDetect', wrap(async (e, link) => W.detect(link)));
// 只能打开网页导出文件夹里的文件
ipcMain.handle('ark:openExport', wrap(async (e, file) => {
  const root = path.resolve(W.exportDir(prefs.dataDir)) + path.sep;
  const f = path.resolve(String(file || ''));
  if (!f.startsWith(root) || !fs.existsSync(f)) { const err = new Error('文件不存在（可能被挪走了）。'); err.code = 'NO_FILE'; throw err; }
  const msg = await shell.openPath(f);
  if (msg) throw new Error(msg);
  return true;
}));
ipcMain.handle('ark:reveal', wrap(async (e, p) => { if (p && fs.existsSync(p)) shell.showItemInFolder(p); return true; }));
// ---------- 局域网同步 ----------
// 被同步的一方：打开「允许其他电脑来同步」后监听；对方来要数据时先给自己备份一次，再把备份库里的文件加密发过去。
// 发起的一方：把对方的备份库拿过来（没变的文件直接从本机备份库克隆，不重复传），合进这台的备份库。

let lan = null;
let lanTimer = null;
function lanPrefs() {
  prefs.lan = prefs.lan || {};
  if (!prefs.lan.id) { prefs.lan.id = crypto.randomBytes(16).toString('hex'); savePrefs(); }
  prefs.lan.peers = prefs.lan.peers || {};
  return prefs.lan;
}
const lanSend = (ch, data) => { for (const w of BrowserWindow.getAllWindows()) if (!w.webContents.isDestroyed()) w.webContents.send(ch, data); };
/** 备份库里要发给对方的文件：Codex（Codex/manifest.json、Codex/codex/…）和 Claude（各 App 的会话列表、聊天正文、文件快照、全局规则）。 */
function lanFileList() {
  const out = { codex: [], claude: [] };
  const stat = (root, rel) => {
    const p = path.join(root, rel); const st = fs.lstatSync(p);
    return st.isSymbolicLink() ? [rel, 0, Math.trunc(st.mtimeMs), fs.readlinkSync(p)] : [rel, st.size, Math.trunc(st.mtimeMs)];
  };
  const cv = path.join(prefs.dataDir, 'Codex');
  const man = (() => { try { return JSON.parse(fs.readFileSync(path.join(cv, 'manifest.json'), 'utf8')); } catch { return null; } })();
  if (man && man.complete && !fs.existsSync(path.join(cv, '.备份中'))) {
    out.codex.push(stat(cv, 'manifest.json'));
    for (const p of CXK.entries(path.join(cv, 'codex'))) out.codex.push(stat(cv, path.relative(cv, p).split(path.sep).join('/')));
  }
  for (const part of K.claudeParts(prefs.dataDir)) {
    for (const p of CXK.entries(path.join(prefs.dataDir, part))) out.claude.push(stat(prefs.dataDir, path.relative(prefs.dataDir, p).split(path.sep).join('/')));
  }
  return out;
}
let lanServing = null; // {peer, files: {codex: Set, claude: Set}}
// 别的电脑上显示的名字（沙盒里用假装的那台电脑的名字，免得两个沙盒同名）
const lanName = () => (kernelOpts().machine && kernelOpts().machine.name) || deviceInfo().name;
function lanInstance() {
  if (lan) return lan;
  const lp = lanPrefs();
  lan = new Lan({
    id: lp.id, name: lanName(), version: app.getVersion(),
    // 开发自测（只在沙盒里生效）：只监听本机、固定配对码、换一个发现端口
    discPort: SANDBOX && process.env.ARK_LAN_DISC_PORT ? +process.env.ARK_LAN_DISC_PORT : undefined,
    bindHost: SANDBOX ? process.env.ARK_LAN_BIND : undefined,
    fixedCode: SANDBOX ? process.env.ARK_LAN_TEST_CODE : undefined,
    extraTargets: SANDBOX && process.env.ARK_LAN_BIND ? ['127.0.0.1'] : undefined,
    peers: () => lanPrefs().peers,
    savePeer: (id, info) => { const ps = lanPrefs().peers; ps[id] = { ...(ps[id] || {}), ...info }; savePrefs(); lanSend('ark:lan', { type: 'peers' }); },
    prepare: async peer => {
      if (busy) { const e = new Error('那台电脑正在做别的任务（备份、恢复或同步），请稍后再试。'); e.code = 'BUSY'; throw e; }
      busy = true; // 一直占着，直到对方拿完（finish）
      try {
        lanSend('ark:lan', { type: 'serving', peer, phase: 'backup' });
        let codex = null, claude = null;
        try { codex = await runKernel('codexBackup', {}, null); } catch (e) { if (e.code !== 'NO_CODEX') throw e; }
        try { claude = await runKernel('backup', {}, null); } catch (e) { claude = { error: e.message }; }
        const files = lanFileList();
        lanServing = { peer, files: { codex: new Set(files.codex.map(f => f[0])), claude: new Set(files.claude.map(f => f[0])) } };
        lanSend('ark:lan', { type: 'serving', peer, phase: 'send', files: files.codex.length + files.claude.length });
        return { files, from: { name: lanName() }, codex: codex ? { visible: codex.visible } : null, claude: claude && !claude.error ? { sessions: claude.sessions } : null };
      } catch (e) { busy = false; lanServing = null; throw e; }
    },
    fileOf: (part, rel) => {
      if (!lanServing || !lanServing.files[part] || !lanServing.files[part].has(rel)) return null;
      const root = part === 'codex' ? path.join(prefs.dataDir, 'Codex') : prefs.dataDir;
      const f = path.join(root, ...rel.split('/'));
      try { if (!fs.lstatSync(f).isFile()) return null; } catch { return null; }
      return f;
    },
    finish: async peer => { if (lanServing) { lanServing = null; busy = false; lanSend('ark:lan', { type: 'served', peer }); } },
    onEvent: ev => lanSend('ark:lan', ev),
  });
  return lan;
}
async function lanStart() {
  const l = lanInstance();
  if (!l.running) await l.start(lanPrefs().port || 0);
  if (!lanPrefs().port) { lanPrefs().port = l.port; savePrefs(); } // 记住端口，下次尽量用同一个，对方存的地址还能用
  if (!lanTimer) lanTimer = setInterval(() => { if (lan) lan.sweep(); }, 30000);
}
async function lanStop() {
  if (lan) await lan.stop();
  if (lanTimer) { clearInterval(lanTimer); lanTimer = null; }
}
function lanState() {
  const lp = lanPrefs();
  const p = lan && lan.activePairing();
  return {
    enabled: !!lp.enabled, running: !!(lan && lan.running), port: lan ? lan.port : 0, id: lp.id, name: lanName(),
    addresses: require('./lan').addresses().map(a => a.address),
    pairing: p ? { code: p.code, expires: p.expires } : null,
    serving: lanServing ? lanServing.peer : null,
    peers: Object.entries(lp.peers).map(([id, x]) => ({ id, name: x.name, host: x.host || null, port: x.port || null, pairedAt: x.pairedAt || null, lastSync: x.lastSync || null })),
  };
}
ipcMain.handle('ark:lanState', wrap(async () => lanState()));
ipcMain.handle('ark:lanEnable', wrap(async (e, on) => {
  lanPrefs().enabled = !!on; savePrefs();
  if (on) await lanStart(); else await lanStop();
  return lanState();
}));
ipcMain.handle('ark:lanPairBegin', wrap(async () => { if (!lan || !lan.running) await lanStart(); return lan.beginPairing(); }));
ipcMain.handle('ark:lanPairCancel', wrap(async () => { if (lan) lan.cancelPairing(); return true; }));
ipcMain.handle('ark:lanDiscover', wrap(async () => {
  const found = await lanInstance().discover(1500);
  const ps = lanPrefs().peers;
  let changed = false;
  for (const f of found) if (ps[f.id] && (ps[f.id].host !== f.host || ps[f.id].port !== f.port)) { ps[f.id].host = f.host; ps[f.id].port = f.port; ps[f.id].name = f.name || ps[f.id].name; changed = true; }
  if (changed) savePrefs();
  return found.map(f => ({ ...f, paired: !!ps[f.id] }));
}));
ipcMain.handle('ark:lanPair', wrap(async (e, host, port, code) => {
  const r = await lanInstance().pair(String(host), +port, String(code));
  return r;
}));
ipcMain.handle('ark:lanUnpair', wrap(async (e, id) => { delete lanPrefs().peers[id]; savePrefs(); return lanState(); }));
ipcMain.handle('ark:lanPull', wrap(exclusive(async (e, id) => {
  const peer = lanPrefs().peers[id];
  if (!peer) { const err = new Error('还没有和这台电脑配对。'); err.code = 'NOT_PAIRED'; throw err; }
  if (!peer.host || !peer.port) { const err = new Error('找不到这台电脑的地址。请确认它开着会话方舟、打开了「允许其他电脑来同步」，然后点「搜索」。'); err.code = 'NO_ADDR'; throw err; }
  const send = d => { if (!e.sender.isDestroyed()) e.sender.send('ark:progress', { op: 'lan', ...d }); };
  const l = lanInstance();
  send({ phase: 'connect', peer: peer.name });
  await l.call(peer, 'hello', {}, 10000);
  send({ phase: 'prepare', peer: peer.name });
  const list = await l.call(peer, 'prepare', {}, 30 * 60 * 1000);
  const staging = path.join(prefs.dataDir, `.局域网接收-${Date.now()}${CXK.PART}`);
  let finished = false;
  try {
    const jobs = [];
    for (const [part, files] of Object.entries(list.files || {})) {
      for (const [rel, size, mtime, link] of files) {
        if (!require('./lan').safeRel(rel)) throw new Error('对方发来的文件路径不对：' + rel);
        const base = part === 'codex' ? path.join(prefs.dataDir, 'Codex') : prefs.dataDir;
        const sbase = part === 'codex' ? path.join(staging, 'Codex') : staging;
        jobs.push({ part, rel, size, mtime, link, local: path.join(base, ...rel.split('/')), stage: path.join(sbase, ...rel.split('/')) });
      }
    }
    // 没变的文件（大小、修改时间都一样）直接从本机备份库克隆，不用传
    const same = j => { if (j.link != null || j.rel === 'manifest.json') return false; try { const st = fs.lstatSync(j.local); return st.isFile() && st.size === j.size && Math.trunc(st.mtimeMs) === j.mtime; } catch { return false; } };
    // Claude 那部分：这台备份库里的已经一样新或更新（大小一样、时间不早于对方），合并时本来就会跳过，干脆不拿
    const skip = j => { if (j.part !== 'claude' || j.link != null) return false; try { const st = fs.lstatSync(j.local); return st.isFile() && st.size === j.size && Math.trunc(st.mtimeMs) >= j.mtime; } catch { return false; } };
    const skipped = jobs.filter(skip).length;
    for (let i = jobs.length - 1; i >= 0; i--) if (skip(jobs[i])) jobs.splice(i, 1);
    const need = jobs.filter(j => !same(j));
    const total = need.reduce((n, j) => n + (j.size || 0), 0);
    let got = 0, cloned = 0;
    send({ phase: 'transfer', total, files: need.length, all: jobs.length });
    for (const j of jobs) {
      fs.mkdirSync(path.dirname(j.stage), { recursive: true });
      if (j.link != null) { fs.symlinkSync(j.link, j.stage); continue; }
      if (same(j)) { fs.copyFileSync(j.local, j.stage, fs.constants.COPYFILE_FICLONE); cloned++; }
      else {
        await l.download(peer, j.part, j.rel, j.stage, j.size, n => { got += n; send({ phase: 'transfer', total, got, file: j.rel }); });
      }
      const t = new Date(j.mtime); fs.utimesSync(j.stage, t, t); // 保留对方的修改时间：合并时按它判断新旧
    }
    await l.call(peer, 'finish', { ok: true }, 10000).catch(() => {});
    finished = true;
    send({ phase: 'merge' });
    const r = await runKernel('lanAbsorb', { staging, from: peer.name }, e.sender);
    lanPrefs().peers[id].lastSync = Date.now(); savePrefs();
    return { ...r, from: peer.name, downloaded: need.length, bytes: got, cloned: cloned + skipped };
  } finally {
    if (!finished) await l.call(peer, 'finish', { ok: false }, 5000).catch(() => {});
    if (staging.includes(CXK.PART) && fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true }); // 只会是本工具自己建的临时文件夹（收到的数据已经合进备份库）
  }
})));

// 备份库不能放在这些地方：Claude、Codex 自己的数据文件夹（或它们里面、或包含它们），本 App 的设置文件夹，用户主目录、磁盘根目录
function badDataDir(dir) {
  const norm = p => { let x = path.resolve(p); try { x = fs.realpathSync(x); } catch { /* 还不存在 */ } return process.platform === 'darwin' || process.platform === 'win32' ? x.toLowerCase() : x; };
  const d = norm(dir);
  const inside = (a, b) => a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
  const o = kernelOpts();
  const live = [o.claudeHome, o.codexHome, app.getPath('userData'),
    ...F_listApps(o.supportDir)].filter(Boolean).map(norm);
  for (const l of live) {
    if (inside(d, l)) return `不能把备份库放在「${l}」里面：那是 App 自己的数据，备份要和原件分开放。`;
    if (inside(l, d)) return `不能选「${dir}」：它包含了 App 自己的数据（${l}），备份要和原件分开放。`;
  }
  const home = norm(os.homedir());
  if (d === home || d === norm(path.parse(d).root) || d === norm(app.getPath('documents')) || d === norm(app.getPath('desktop'))) {
    return `不能直接用「${dir}」当备份库，请在里面新建一个专门的文件夹。`;
  }
  return null;
}
function F_listApps(supportDir) {
  try { return fs.readdirSync(supportDir).filter(n => /^Claude/.test(n)).map(n => path.join(supportDir, n)); } catch { return []; }
}
const looksLikeVault = dir => ['manifest.json', '备份记录.txt', 'sessions', 'projects', 'Codex', '网页导出', '恢复记录'].some(n => fs.existsSync(path.join(dir, n)));

ipcMain.handle('ark:chooseDataDir', wrap(async e => {
  const r = await dialog.showOpenDialog(BrowserWindow.fromWebContents(e.sender), {
    title: '选择备份库文件夹', buttonLabel: '用这个文件夹',
    message: '可以选一个空文件夹，也可以选以前的备份库（里面有 sessions、projects 这些文件夹）',
    defaultPath: prefs.dataDir, properties: ['openDirectory', 'createDirectory'],
  });
  if (r.canceled || !r.filePaths[0]) return null;
  const chosen = r.filePaths[0];
  const bad = badDataDir(chosen);
  if (bad) { const err = new Error(bad); err.code = 'BAD_DATADIR'; throw err; }
  if (!looksLikeVault(chosen) && fs.readdirSync(chosen).filter(n => !n.startsWith('.')).length) {
    const c = await dialog.showMessageBox(BrowserWindow.fromWebContents(e.sender), {
      type: 'warning', buttons: ['换一个文件夹', '仍然用这个'], defaultId: 0, cancelId: 0,
      message: '这个文件夹里已经有别的东西了', detail: `「${chosen}」不是空的，也不像以前的备份库。建议新建一个空文件夹专门放备份，免得和别的文件混在一起。`,
    });
    if (c.response !== 1) return null;
  }
  prefs.dataDir = chosen;
  savePrefs();
  return prefs.dataDir;
}));
// ---------- 数字资产顾问 ----------
// 只读备份库，给项目和成长上的建议。顾问自己的设置、加密后的 API Key、对话只存在 App 数据文件夹的 advisor/ 里，
// 不进备份库，也不跟着局域网同步。第一次用到时才加载（里面有官方 SDK，不拖慢 App 启动）。
let advisor = null;
function getAdvisor() {
  if (!advisor) {
    advisor = require('./advisor').createAdvisor({
      dir: path.join(app.getPath('userData'), 'advisor'),
      getDataDir: () => prefs.dataDir,
      sandbox: !!SANDBOX,
      crypt: { available: () => safeStorage.isEncryptionAvailable(), encrypt: s => safeStorage.encryptString(s), decrypt: b => safeStorage.decryptString(b) },
      fetch: (url, init) => net.fetch(url, init), // 跟系统代理走
      send: ev => lanSend('ark:advisor', ev), // 只推给本机的 App 窗口（lanSend 就是给所有窗口发消息），不走网络
    });
  }
  return advisor;
}
ipcMain.handle('ark:advisorState', wrap(async () => getAdvisor().state()));
ipcMain.handle('ark:advisorSave', wrap(async (e, patch) => getAdvisor().save(patch && typeof patch === 'object' ? patch : {})));
ipcMain.handle('ark:advisorTest', wrap(async (e, o) => getAdvisor().test(o && typeof o === 'object' ? o : {})));
ipcMain.handle('ark:advisorModels', wrap(async (e, o) => getAdvisor().models(o && typeof o === 'object' ? o : {})));
ipcMain.handle('ark:advisorOpen', wrap(async (e, id) => getAdvisor().open(String(id || ''))));
ipcMain.handle('ark:advisorSend', wrap(async (e, m) => getAdvisor().chat(m && typeof m === 'object' ? m : {})));
ipcMain.handle('ark:advisorStop', wrap(async (e, id) => getAdvisor().stop(id ? String(id) : '')));
ipcMain.handle('ark:advisorProjects', wrap(async () => getAdvisor().projects()));

ipcMain.handle('ark:setPref', wrap(async (e, k, v) => {
  if (!['sfx', 'particles', 'bootAnim'].includes(k)) throw new Error('不能改这个设置');
  prefs[k] = !!v; savePrefs(); return prefs;
}));

// ---------- 窗口 ----------

function createWindow() {
  const mac = process.platform === 'darwin';
  const win = new BrowserWindow({
    width: 1600, height: 900, minWidth: 1180, minHeight: 680, show: false,
    title: APP_NAME, backgroundColor: '#03060c',
    titleBarStyle: mac ? 'hiddenInset' : 'hidden',
    trafficLightPosition: mac ? { x: 20, y: 19 } : undefined,
    titleBarOverlay: mac ? undefined : { color: '#050b16', symbolColor: '#d9f4ff', height: 52 },
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
  win.once('ready-to-show', () => win.show());
  if (SANDBOX && process.env.ARK_SHOTS) win.webContents.once('did-finish-load', () => runShots(win, process.env.ARK_SHOTS));
  win.on('enter-full-screen', () => win.webContents.send('ark:fullscreen', true));
  win.on('leave-full-screen', () => win.webContents.send('ark:fullscreen', false));
  // 界面里的链接一律不在 App 里打开
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', ev => ev.preventDefault());
  // 正在写文件时点了关闭：先问一下
  win.on('close', ev => {
    if (quitting || !(busy || exporting)) return;
    ev.preventDefault();
    const r = dialog.showMessageBoxSync(win, {
      type: 'warning', buttons: ['等它做完', '仍然关闭'], defaultId: 0, cancelId: 0,
      message: '还有任务没做完', detail: '现在正在备份、恢复或导出。等它做完再关闭最安全。',
    });
    if (r === 1) { quitting = true; app.quit(); }
  });
}

// 开发自测（只在沙盒里生效）：按一个 JSON 脚本依次在界面里执行 JS、等待、截图，做完退出。
// 脚本格式：{ "out": "截图文件夹", "steps": [ { "js": "go('sync')", "wait": 800, "shot": "02-sync" } ] }
async function runShots(win, planFile) {
  const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  const out = path.resolve(path.dirname(planFile), plan.out || 'shots');
  fs.mkdirSync(out, { recursive: true });
  const report = [];
  win.webContents.on('console-message', e => { if (e.level === 'warning' || e.level === 'error' || e.level >= 2) report.push(`[console ${e.level}] ${e.message} (${e.sourceId || ''}:${e.lineNumber || ''})`); });
  try {
    for (const s of plan.steps) {
      if (s.js) {
        try { const v = await win.webContents.executeJavaScript(s.js); if (s.log) report.push(`${s.log}: ${JSON.stringify(v)}`); }
        catch (e) { report.push(`JS 出错 ${s.js}: ${e.message}`); }
      }
      if (s.wait) await new Promise(r => setTimeout(r, s.wait));
      if (s.shot) fs.writeFileSync(path.join(out, s.shot + '.png'), (await win.webContents.capturePage()).toPNG());
    }
  } finally {
    fs.writeFileSync(path.join(out, 'report.txt'), report.join('\n') + '\n');
    app.quit();
  }
}

function buildMenu() {
  const mac = process.platform === 'darwin';
  const tpl = [
    ...(mac ? [{ label: APP_NAME, submenu: [
      { role: 'about', label: `关于 ${APP_NAME}` }, { type: 'separator' },
      { role: 'hide', label: `隐藏 ${APP_NAME}` }, { role: 'hideOthers', label: '隐藏其他' }, { type: 'separator' },
      { role: 'quit', label: `退出 ${APP_NAME}` },
    ] }] : []),
    { label: '编辑', submenu: [{ role: 'copy', label: '拷贝' }, { role: 'paste', label: '粘贴' }, { role: 'selectAll', label: '全选' }] },
    { label: '显示', submenu: [{ role: 'togglefullscreen', label: '切换全屏幕' }, { role: 'reload', label: '重新载入' },
      ...(SANDBOX || !app.isPackaged ? [{ role: 'toggleDevTools', label: '开发者工具' }] : [])] },
    { label: '窗口', role: 'windowMenu', submenu: [{ role: 'minimize', label: '最小化' }, { role: 'zoom', label: '缩放' }, { role: 'close', label: '关闭窗口' }] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(tpl));
}

app.setAboutPanelOptions({ applicationName: APP_NAME, applicationVersion: app.getVersion(), copyright: '© 2026 会话方舟 · SESSION ARK' });

// 只允许开一个：两个窗口同时备份、恢复会互相打架
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { const w = BrowserWindow.getAllWindows()[0]; if (w) { if (w.isMinimized()) w.restore(); w.focus(); } });
}

// 有任务在写文件时不让直接退出：中途退出会留下做了一半的备份或恢复
let quitting = false;
app.on('before-quit', ev => {
  if (quitting || !(busy || exporting)) return;
  ev.preventDefault();
  const w = BrowserWindow.getAllWindows()[0];
  const r = dialog.showMessageBoxSync(w, {
    type: 'warning', buttons: ['等它做完', '仍然退出'], defaultId: 0, cancelId: 0,
    message: '还有任务没做完', detail: '现在正在备份、恢复或导出。等它做完再退出最安全。',
  });
  if (r === 1) { quitting = true; app.quit(); }
});

app.whenReady().then(() => {
  prefs = loadPrefs();
  buildMenu();
  createWindow();
  if (lanPrefs().enabled) lanStart().catch(e => console.error('局域网同步没能启动：', e.message));
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
});
app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => { if (lan) lan.stop().catch(() => {}); if (advisor) advisor.dispose(); });
