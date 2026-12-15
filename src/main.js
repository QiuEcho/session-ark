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
const { Lan, API: LAN_API } = require('./lan');
const crypto = require('crypto');

const APP_NAME = '会话方舟';
app.setName(APP_NAME);
if (process.env.ARK_USERDATA) app.setPath('userData', path.resolve(process.env.ARK_USERDATA));
nativeTheme.themeSource = 'dark'; // 读到设置以后按设置改（applyTheme）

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
  if (!['dark', 'light', 'system'].includes(p.theme)) p.theme = 'dark';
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
ipcMain.handle('ark:codexVanish', wrap(exclusive(async (e, answer, upTo) => runKernel('codexVanish', { answer: String(answer), upTo: typeof upTo === 'string' && upTo.length <= 40 ? upTo : null }, e.sender))));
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
const lanErr = (code, message) => { const e = new Error(message); e.code = code; return e; };
// 别的电脑上显示的名字（沙盒里用假装的那台电脑的名字，免得两个沙盒同名）
const lanName = () => (kernelOpts().machine && kernelOpts().machine.name) || deviceInfo().name;
let kindCache = null;
/** 这台是笔记本还是台式机（局域网页上画哪种电脑）。判断不了返回空字符串。 */
function deviceKind() {
  if (SANDBOX && process.env.ARK_SANDBOX_KIND) return process.env.ARK_SANDBOX_KIND;
  if (kindCache !== null) return kindCache;
  kindCache = '';
  try {
    if (process.platform === 'darwin') {
      const model = execFileSync('sysctl', ['-n', 'hw.model'], { encoding: 'utf8' }).trim();
      kindCache = /MacBook/i.test(model) ? 'laptop'
        : /InternalBattery/i.test(execFileSync('pmset', ['-g', 'batt'], { encoding: 'utf8', timeout: 3000 })) ? 'laptop' : 'desktop';
    }
  } catch { /* 判断不了就用默认的图 */ }
  return kindCache;
}

// ----- 被同步的一方 -----
let lanServing = null; // {peer, files: {codex: Map(相对路径 → 本机文件), claude: Map}, tmp: 另做的文件放在哪}
function lanServeMap(part, list, gen = {}) {
  const root = part === 'codex' ? path.join(prefs.dataDir, 'Codex') : prefs.dataDir;
  return new Map(list.map(f => [f[0], gen[f[0]] || path.join(root, ...f[0].split('/'))]));
}
/** 去掉为对方另做的临时文件（系统临时文件夹里、名字带 .codexbak-part 的，本工具自己建的）。 */
function lanDropTmp() {
  const tmp = lanServing && lanServing.tmp;
  if (!tmp) return;
  lanServing.tmp = null;
  if (tmp.includes(CXK.PART) && path.resolve(tmp).startsWith(path.resolve(os.tmpdir()) + path.sep)) fs.rmSync(tmp, { recursive: true, force: true }); // 局域网：为对方另做的临时文件夹
}
function lanServeEnd() { try { lanDropTmp(); } catch { /* 临时文件夹删不掉也不影响什么 */ } lanServing = null; }

function lanInstance() {
  if (lan) return lan;
  const lp = lanPrefs();
  lan = new Lan({
    id: lp.id, name: lanName(), version: app.getVersion(), kind: deviceKind(),
    // 开发自测（只在沙盒里生效）：只监听本机、固定配对码、换一个发现端口
    discPort: SANDBOX && process.env.ARK_LAN_DISC_PORT ? +process.env.ARK_LAN_DISC_PORT : undefined,
    bindHost: SANDBOX ? process.env.ARK_LAN_BIND : undefined,
    fixedCode: SANDBOX ? process.env.ARK_LAN_TEST_CODE : undefined,
    extraTargets: SANDBOX && process.env.ARK_LAN_BIND ? ['127.0.0.1'] : undefined,
    peers: () => lanPrefs().peers,
    savePeer: (id, info) => { const ps = lanPrefs().peers; ps[id] = { ...(ps[id] || {}), ...info }; savePrefs(); lanSend('ark:lan', { type: 'peers' }); },
    prepare: async (peer, info = {}) => {
      // 这台点了「发到对方」、对方来拿了：刚备份过、清单也做好了，直接用（busy 从那时起就一直占着）。
      // 只认对方说明了是被请来拿的（pushed）：对方平常点「从这台同步过来」不会抢走这边正在挑的那份
      const off = info.pushed && lanOffer && lanOffer.peerId === peer.id && lanOffer.invited ? lanOffer : null;
      if (busy && !off) throw lanErr('BUSY', '那台电脑正在做别的任务（备份、恢复或同步），请稍后再试。');
      if (off) { clearTimeout(off.timer); off.taken = true; lanOffer = null; }
      busy = true; // 一直占着，直到对方拿完（finish）
      try {
        lanServeEnd();
        let pack = off && off.pack;
        if (!pack) { lanSend('ark:lan', { type: 'serving', peer, phase: 'backup' }); pack = await lanPack(); }
        const { list, codex, claude } = pack;
        lanServing = { peer, files: { codex: lanServeMap('codex', list.files.codex), claude: lanServeMap('claude', list.files.claude) }, tmp: null };
        lanSend('ark:lan', { type: 'serving', peer, phase: 'choose', pushed: !!off });
        return { files: list.files, catalog: list.catalog, from: { name: lanName(), kind: deviceKind() },
          codex: codex ? { visible: codex.visible } : null, claude: claude && !claude.error ? { sessions: claude.sessions } : null };
      } catch (e) { busy = false; lanServeEnd(); setTimeout(lanTempOff, 2000); throw e; }
    },
    select: async (peer, sel) => {
      if (!lanServing || lanServing.peer.id !== peer.id) throw lanErr('BAD_REQ', '请先开始同步。');
      lanDropTmp();
      const tmp = path.join(os.tmpdir(), `会话方舟-局域网-${process.pid}-${Date.now()}${CXK.PART}`);
      lanServing.tmp = tmp;
      lanSend('ark:lan', { type: 'serving', peer, phase: 'select' });
      const r = await runKernel('lanSelect', { sel, tmp }, null);
      if (!lanServing || lanServing.peer.id !== peer.id) throw lanErr('BAD_REQ', '对方已经结束了这次同步。');
      lanServing.files = { codex: lanServeMap('codex', r.files.codex, r.gen.codex), claude: lanServeMap('claude', r.files.claude, r.gen.claude) };
      lanSend('ark:lan', { type: 'serving', peer, phase: 'send', files: r.files.codex.length + r.files.claude.length });
      return { files: r.files, keep: r.keep, full: r.full };
    },
    fileOf: (part, rel) => {
      const m = lanServing && lanServing.files[part];
      const f = m && m.get(rel);
      if (!f) return null;
      try { if (!fs.lstatSync(f).isFile()) return null; } catch { return null; }
      // 告诉界面发了几个（最多每 0.25 秒一次，免得几千个文件刷屏）
      lanServing.sent = (lanServing.sent || 0) + 1;
      const now = Date.now();
      if (!lanServing.sentAt || now - lanServing.sentAt > 250) { lanServing.sentAt = now; lanSend('ark:lan', { type: 'file', n: lanServing.sent, rel }); }
      return f;
    },
    finish: async (peer, ok) => {
      if (!lanServing) return;
      const n = lanServing.sent || 0;
      lanServeEnd(); busy = false;
      // 对方拿完了：这台也记一笔「上次同步」
      if (ok && peerOf(peer.id)) { peerOf(peer.id).lastSync = Date.now(); savePrefs(); }
      lanSend('ark:lan', { type: 'served', peer, ok: !!ok, n });
      setTimeout(lanTempOff, 2000); // 为「发到对方」临时打开的监听：等这次回话发完再关
    },
    invite: (peer, req) => lanReceive(peer, req),
    onEvent: ev => lanSend('ark:lan', ev),
  });
  return lan;
}
/** 先给这台备份一次（Codex、Claude），再整理要发的清单和给对方挑的目录。 */
async function lanPack() {
  let codex = null, claude = null;
  try { codex = await runKernel('codexBackup', {}, null); } catch (e) { if (e.code !== 'NO_CODEX') throw e; }
  try { claude = await runKernel('backup', {}, null); } catch (e) { claude = { error: e.message }; }
  const list = await runKernel('lanList', {}, null);
  return { list, codex, claude };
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
// 已配对电脑在界面上叫什么：用户起的备注优先，没有就用它自己的电脑名
const peerLabel = p => (p && (p.note || p.name)) || '另一台电脑';
/** 按编号找已配对的电脑（只认真正存着的，'__proto__' 这类名字不算）。 */
function peerOf(id) {
  const ps = lanPrefs().peers, k = String(id);
  return Object.prototype.hasOwnProperty.call(ps, k) ? ps[k] : null;
}
function lanState() {
  const lp = lanPrefs();
  const p = lan && lan.activePairing();
  return {
    enabled: !!lp.enabled, running: !!(lan && lan.running), port: lan ? lan.port : 0, id: lp.id, name: lanName(), kind: deviceKind(),
    addresses: require('./lan').addresses().map(a => a.address),
    pairing: p ? { code: p.code, expires: p.expires } : null,
    serving: lanServing ? lanServing.peer : null,
    choosing: lanSess ? { id: lanSess.id } : null,
    peers: Object.entries(lp.peers).map(([id, x]) => ({ id, name: x.name, note: x.note || '', host: x.host || null, port: x.port || null, pairedAt: x.pairedAt || null,
      lastSync: x.lastSync || null, kind: x.kind || '', lastApps: x.lastApps || null })),
  };
}
ipcMain.handle('ark:lanState', wrap(async () => lanState()));
ipcMain.handle('ark:lanEnable', wrap(async (e, on) => {
  lanPrefs().enabled = !!on; savePrefs();
  lanTempOn = false;
  if (on) await lanStart(); else await lanStop();
  return lanState();
}));
ipcMain.handle('ark:lanPairBegin', wrap(async () => { if (!lan || !lan.running) await lanStart(); return lan.beginPairing(); }));
ipcMain.handle('ark:lanPairCancel', wrap(async () => { if (lan) lan.cancelPairing(); return true; }));
ipcMain.handle('ark:lanDiscover', wrap(async () => {
  const found = await lanInstance().discover(1500);
  const ps = lanPrefs().peers;
  let changed = false;
  for (const f of found) {
    const p = ps[f.id];
    if (!p) continue;
    if (p.host !== f.host || p.port !== f.port || (f.kind && p.kind !== f.kind)) {
      p.host = f.host; p.port = f.port; p.name = f.name || p.name; if (f.kind) p.kind = f.kind; changed = true;
    }
  }
  if (changed) savePrefs();
  return found.map(f => ({ ...f, paired: !!ps[f.id] }));
}));
ipcMain.handle('ark:lanPair', wrap(async (e, host, port, code) => {
  const r = await lanInstance().pair(String(host), +port, String(code));
  return r;
}));
// 给已配对的电脑起个备注（只存在这台，对方不知道）。留空 = 用它自己的电脑名
ipcMain.handle('ark:lanRename', wrap(async (e, id, note) => {
  const p = peerOf(id);
  if (!p) throw lanErr('NOT_PAIRED', '还没有和这台电脑配对。');
  p.note = require('./lan').peerNote(note);
  savePrefs();
  return lanState();
}));
ipcMain.handle('ark:lanUnpair', wrap(async (e, id) => { if (peerOf(id)) { delete lanPrefs().peers[String(id)]; savePrefs(); } return lanState(); }));

// ----- 发起同步的一方：先连上对方、拿到目录（lanPrepare），用户挑好以后再传（lanPull），或者放弃（lanCancel） -----
let lanSess = null; // {id, peer, list, v, keep: 定时告诉对方「还在挑」, expire: 太久不挑自动放弃}
function lanSessEnd(ok) {
  const s = lanSess;
  if (!s) return Promise.resolve();
  lanSess = null;
  clearInterval(s.keep); clearTimeout(s.expire);
  return lanInstance().call(s.peer, 'finish', { ok: !!ok }, 5000).catch(() => {});
}
/** 进度发给界面：点按钮的那个窗口；对方请这台去拿（e 为空）时发给所有窗口。 */
const lanProgress = e => d => {
  if (!e) return lanSend('ark:progress', { op: 'lan', ...d });
  if (!e.sender.isDestroyed()) e.sender.send('ark:progress', { op: 'lan', ...d });
};
const lanAllSender = { isDestroyed: () => false, send: (ch, d) => lanSend(ch, d) }; // 合并时的进度也发给所有窗口
const selKind = v => (v === 'all' || v === 'none' ? v : 'some');
/** 连上对方，请它先备份自己，拿回要发的清单和目录（给用户挑）。 */
async function lanConnect(id, send, { addr = null, pushed = false } = {}) {
  await lanSessEnd(false);
  const saved = peerOf(id);
  if (!saved) throw lanErr('NOT_PAIRED', '还没有和这台电脑配对。');
  // 对方请这台去拿（发到这台）：用它连过来的地址。先只用这一次，对方答话、认得出确实是它以后再记下来
  const peer = addr ? { ...saved, host: addr.host, port: addr.port } : saved;
  if (!peer.host || !peer.port) throw lanErr('NO_ADDR', '找不到这台电脑的地址。请确认它开着会话方舟、打开了「允许其他电脑来同步」，然后点「搜索」。');
  const l = lanInstance();
  send({ phase: 'connect', peer: peerLabel(peer) });
  const hello = await l.call(peer, 'hello', {}, 10000);
  let dirty = false;
  if (addr && (saved.host !== addr.host || saved.port !== addr.port)) { saved.host = addr.host; saved.port = addr.port; dirty = true; }
  if (hello && (hello.kind === 'laptop' || hello.kind === 'desktop') && saved.kind !== hello.kind) { saved.kind = peer.kind = hello.kind; dirty = true; }
  if (dirty) savePrefs();
  send({ phase: 'prepare', peer: peerLabel(peer) });
  // pushed：告诉对方这是它点「发到…」请这台来拿的（对方用刚做好的那份）；平常的「从…同步过来」不带
  const list = await l.call(peer, 'prepare', pushed ? { pushed: true } : {}, 30 * 60 * 1000);
  const files = list.files || {};
  lanSess = {
    id, peer, list, v: Number(hello && hello.v) || 1,
    keep: setInterval(() => { l.call(peer, 'keep', {}, 10000).catch(() => {}); }, 60000), // 告诉对方：还在挑，别结束
    expire: setTimeout(() => { lanSessEnd(false); lanSend('ark:lan', { type: 'expired' }); }, 30 * 60 * 1000),
  };
  const size = part => (files[part] || []).reduce((n, f) => n + (f[1] || 0), 0);
  const catalog = lanSess.v >= 2 && list.catalog && typeof list.catalog === 'object' ? list.catalog : null;
  return {
    id, from: peerLabel(peer), v: lanSess.v, kind: peer.kind || '', catalog, lastApps: peer.lastApps || null,
    apps: { claude: { files: (files.claude || []).length, bytes: size('claude') }, codex: { files: (files.codex || []).length, bytes: size('codex') } },
  };
}
ipcMain.handle('ark:lanPrepare', wrap(exclusive(async (e, id) => lanConnect(id, lanProgress(e)))));
ipcMain.handle('ark:lanCancel', wrap(async () => { await lanSessEnd(false); return true; }));

/** 界面发来的挑选：每个 App 是 'all'、'none'，或者 {projects, sessions/threads, global}。 */
function lanSel(x) {
  const ids = a => (Array.isArray(a) ? a.filter(s => typeof s === 'string').slice(0, 100000) : []);
  const one = (v, items) => {
    if (v === 'all' || v === 'none') return v;
    if (!v || typeof v !== 'object') return 'none';
    const o = { projects: ids(v.projects), [items]: ids(v[items]), global: v.global === true };
    return o.projects.length || o[items].length || o.global ? o : 'none';
  };
  return { claude: one(x && x.claude, 'sessions'), codex: one(x && x.codex, 'threads') };
}
/** 按挑好的内容从对方那里下载，合进这台的备份库。sender：合并进度发给谁。 */
async function lanFetch(rawSel, send, sender) {
  const s = lanSess;
  if (!s) throw lanErr('NO_SESSION', '和另一台电脑的连接已经结束了（太久没开始，或者那台关掉了）。请重新点「从…同步过来」。');
  clearInterval(s.keep); clearTimeout(s.expire);
  lanSess = null; // 之后由这里负责告诉对方结束
  const { id, peer, list } = s;
  const sel = lanSel(rawSel);
  const l = lanInstance();
  const staging = path.join(prefs.dataDir, `.局域网接收-${Date.now()}${CXK.PART}`);
  let finished = false;
  try {
    if (sel.claude === 'none' && sel.codex === 'none') throw lanErr('NOTHING', '没有选要同步的内容。');
    const plain = v => v === 'all' || v === 'none';
    let files, keep = null;
    if (plain(sel.claude) && plain(sel.codex)) {
      files = { claude: sel.claude === 'all' ? (list.files && list.files.claude) || [] : [], codex: sel.codex === 'all' ? (list.files && list.files.codex) || [] : [] };
    } else {
      if (s.v < 2) throw lanErr('OLD_VERSION', `「${peerLabel(peer)}」上的会话方舟是旧版本，只能整个 App 一起同步。把它更新到最新版以后，就能挑项目、挑对话了。`);
      send({ phase: 'select', peer: peerLabel(peer) });
      const wire = v => (v === 'all' ? { all: true } : v === 'none' ? null : v);
      const r = await l.call(peer, 'select', { sel: { claude: wire(sel.claude), codex: wire(sel.codex) } }, 30 * 60 * 1000);
      files = { claude: (r.files && r.files.claude) || [], codex: (r.files && r.files.codex) || [] };
      if (!plain(sel.codex)) {
        keep = r.keep && Array.isArray(r.keep.threads) && Array.isArray(r.keep.projects) ? r.keep : null;
        if (!keep && files.codex.length) throw lanErr('BAD_REPLY', '对方没说清楚挑中了哪些 Codex 会话。没有同步。');
      }
    }
    if (peerOf(id)) { peerOf(id).lastApps = { claude: sel.claude !== 'none', codex: sel.codex !== 'none' }; savePrefs(); }
    const jobs = require('./lan').planJobs(files, { staging, dataDir: prefs.dataDir, codexDirs: CXK.DIRS });
    // 本机备份库里对应的文件：所在文件夹是链接的不算（可能指到备份库外面）
    const localFile = j => { if (CXK.linkInPath(j.base, j.local)) return null; try { const st = fs.lstatSync(j.local); return st.isFile() ? st : null; } catch { return null; } };
    // 没变的文件（大小、修改时间都一样）直接从本机备份库克隆，不用传
    const same = j => { if (j.link != null || j.rel === 'manifest.json') return false; const st = localFile(j); return !!st && st.size === j.size && Math.trunc(st.mtimeMs) === j.mtime; };
    // Claude 那部分：这台备份库里的已经一样新或更新（大小一样、时间不早于对方），合并时本来就会跳过，干脆不拿
    const skip = j => { if (j.part !== 'claude' || j.link != null) return false; const st = localFile(j); return !!st && st.size === j.size && Math.trunc(st.mtimeMs) >= j.mtime; };
    const skipped = jobs.filter(skip).length;
    for (let i = jobs.length - 1; i >= 0; i--) if (skip(jobs[i])) jobs.splice(i, 1);
    const need = jobs.filter(j => !same(j));
    const total = need.reduce((n, j) => n + (j.size || 0), 0);
    const parts = { claude: { total: 0, got: 0, files: 0, done: 0 }, codex: { total: 0, got: 0, files: 0, done: 0 } };
    for (const j of need) { parts[j.part].total += j.size || 0; parts[j.part].files++; }
    let got = 0, cloned = 0;
    send({ phase: 'transfer', total, got: 0, files: need.length, all: jobs.length, parts });
    // 放进临时文件夹：只写在临时文件夹里面，链接最后建（见 lan.js 的 planJobs、stageJobs）
    await require('./lan').stageJobs(jobs, staging, async j => {
      if (same(j)) { fs.copyFileSync(j.local, j.stage, fs.constants.COPYFILE_FICLONE); cloned++; return; }
      await l.download(peer, j.part, j.rel, j.stage, j.size, n => { got += n; parts[j.part].got += n; send({ phase: 'transfer', total, got, file: j.rel, part: j.part, parts }); });
      parts[j.part].done++;
    });
    await l.call(peer, 'finish', { ok: true }, 10000).catch(() => {});
    finished = true;
    send({ phase: 'merge', parts });
    const r = await runKernel('lanAbsorb', { staging, from: peer.name, keep }, sender);
    if (peerOf(id)) { peerOf(id).lastSync = Date.now(); savePrefs(); }
    return { ...r, from: peerLabel(peer), downloaded: need.length, bytes: got, cloned: cloned + skipped, sel: { claude: selKind(sel.claude), codex: selKind(sel.codex) } };
  } finally {
    if (!finished) await l.call(peer, 'finish', { ok: false }, 5000).catch(() => {});
    if (staging.includes(CXK.PART) && fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true }); // 只会是本工具自己建的临时文件夹（收到的数据已经合进备份库）
  }
}
ipcMain.handle('ark:lanPull', wrap(exclusive(async (e, rawSel) => lanFetch(rawSel, lanProgress(e), e.sender))));

// ----- 发到对方：在这台挑好要发哪些，请对方来这台拿（对方走的还是上面「拿过来」那条路，只是不用在那台挑） -----
let lanOffer = null; // {peerId, pack: 刚做的备份和清单, timer}；这期间 busy 一直占着，直到对方来拿（由 serve 接手）或者放弃
let lanTempOn = false; // 开关是关着的：为了让对方能回过头来这台拿，临时打开了监听
let lanOffering = false; // 正在准备「发到对方」（备份、做清单）：这时还没有 lanOffer，但监听不能关
/** 临时打开的监听：用完了、开关还是关着，就关掉。 */
function lanTempOff() {
  if (!lanTempOn || lanOffer || lanOffering || lanServing || lanPrefs().enabled) return;
  lanTempOn = false;
  lanStop().catch(() => {});
}
function lanOfferEnd() {
  const o = lanOffer;
  if (!o) return;
  lanOffer = null; clearTimeout(o.timer); busy = false;
  lanTempOff();
}
ipcMain.handle('ark:lanOffer', wrap(async (e, id) => {
  if (lanOffer) lanOfferEnd();
  const peer = peerOf(id);
  if (!peer) throw lanErr('NOT_PAIRED', '还没有和这台电脑配对。');
  const name = peerLabel(peer);
  if (!peer.host || !peer.port) throw lanErr('NO_ADDR', `找不到「${name}」的地址。请确认它开着会话方舟、打开了「允许其他电脑来同步」，然后点「搜索」。`);
  if (busy) throw lanErr('BUSY', '上一个任务还没做完，请稍等。');
  busy = true; lanOffering = true;
  try {
    const l = lanInstance();
    const send = lanProgress(e);
    send({ phase: 'connect', peer: name });
    const hello = await l.call(peer, 'hello', {}, 10000);
    if (!(Number(hello && hello.v) >= 3)) {
      throw lanErr('OLD_VERSION', `「${name}」上的会话方舟是旧版本，还不能从这台发过去。可以到「${name}」上点「从「${lanName()}」同步过来」，或者先把它更新到最新版。`);
    }
    if (hello && (hello.kind === 'laptop' || hello.kind === 'desktop') && peer.kind !== hello.kind) { peer.kind = hello.kind; savePrefs(); }
    if (!l.running) { await lanStart(); lanTempOn = true; } // 对方要回过头来这台拿：这台得能被连上
    send({ phase: 'offer', peer: name });
    const pack = await lanPack();
    lanOffer = { peerId: String(id), pack, timer: setTimeout(lanOfferEnd, 30 * 60 * 1000) };
    const files = pack.list.files || {};
    const size = part => (files[part] || []).reduce((n, f) => n + (f[1] || 0), 0);
    return {
      id, to: name, from: lanName(), v: LAN_API, kind: peer.kind || '', lastApps: peer.lastPush || null,
      catalog: pack.list.catalog && typeof pack.list.catalog === 'object' ? pack.list.catalog : null,
      apps: { claude: { files: (files.claude || []).length, bytes: size('claude') }, codex: { files: (files.codex || []).length, bytes: size('codex') } },
    };
  } catch (err) {
    lanOffering = false;
    if (!lanOffer) { busy = false; lanTempOff(); }
    throw err;
  } finally { lanOffering = false; }
}));
ipcMain.handle('ark:lanOfferCancel', wrap(async () => { lanOfferEnd(); return true; }));
ipcMain.handle('ark:lanPush', wrap(async (e, rawSel) => {
  const o = lanOffer;
  if (!o) throw lanErr('NO_SESSION', '这次发送已经结束了（太久没开始）。请重新点「发到…」。');
  try {
    const peer = peerOf(o.peerId);
    if (!peer) throw lanErr('NOT_PAIRED', '还没有和这台电脑配对。');
    const sel = lanSel(rawSel);
    if (sel.claude === 'none' && sel.codex === 'none') throw lanErr('NOTHING', '没有选要发的内容。');
    peer.lastPush = { claude: sel.claude !== 'none', codex: sel.codex !== 'none' }; savePrefs();
    clearTimeout(o.timer); o.timer = setTimeout(lanOfferEnd, 10 * 60 * 1000); // 对方 10 分钟内没来拿就算了
    o.invited = true;
    // 请对方来拿：对方拿完、合进它的备份库以后才回话（东西多的话要好一会儿）
    let r;
    try { r = await lanInstance().call(peer, 'invite', { sel, port: lanInstance().port }, 12 * 3600 * 1000); }
    catch (err) {
      // 对方已经来拿了、之后连接断了：对方可能照样收完了，不能说「没发完」
      if (o.taken && ['CUT', 'TIMEOUT', 'CONNECT'].includes(err.code)) {
        throw lanErr('UNSURE', `和「${peerLabel(peer)}」的连接断了，不知道它收完没有（它可能还在合并）。请到「${peerLabel(peer)}」上看一眼：那边会提示「传输完成」或者「没有收完」。没收完的话，再发一次就行。`);
      }
      throw err;
    }
    return { ...r, to: peerLabel(peer), sel: { claude: selKind(sel.claude), codex: selKind(sel.codex) } };
  } finally {
    if (lanOffer === o) lanOfferEnd(); // 对方没来拿（出错了）：放开
    lanTempOff();
  }
}));
/** 对方点了「发到这台」：这台去对方那里拿它挑好的内容，合进这台的备份库（不动这台的 Claude、Codex）。 */
async function lanReceive(who, req) {
  if (busy || lanSess || lanOffer) throw lanErr('BUSY', `「${lanName()}」正在做别的任务（备份、恢复或同步），请等它做完再发。`);
  const p = peerOf(who.id);
  if (!p) throw lanErr('NOT_PAIRED', '还没有和这台电脑配对。');
  const addr = req.host && req.port ? { host: req.host, port: req.port } : null;
  const sel = lanSel(req.sel);
  if (sel.claude === 'none' && sel.codex === 'none') throw lanErr('NOTHING', '没有选要发的内容。');
  const send = lanProgress(null);
  return exclusive(async () => {
    lanSend('ark:lan', { type: 'incoming', peer: who, sel: { claude: selKind(sel.claude), codex: selKind(sel.codex) } });
    try {
      await lanConnect(who.id, send, { addr, pushed: true });
      const r = await lanFetch(sel, send, lanAllSender);
      lanSend('ark:lan', { type: 'received', ok: true, peer: who, result: r });
      return {
        ok: true, to: lanName(), downloaded: r.downloaded, bytes: r.bytes, cloned: r.cloned,
        codex: r.codex ? { added: r.codex.added || 0, updated: r.codex.updated || 0 } : null,
        claude: r.claude ? { files: r.claude.files || 0 } : null,
      };
    } catch (e) {
      lanSend('ark:lan', { type: 'received', ok: false, peer: who, message: e.message });
      throw e;
    }
  })();
}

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
  if (['sfx', 'particles', 'bootAnim'].includes(k)) prefs[k] = !!v;
  else if (k === 'theme' && ['dark', 'light', 'system'].includes(v)) { prefs.theme = v; applyTheme(); }
  else throw new Error('不能改这个设置');
  savePrefs(); return prefs;
}));

// ---------- 外观：深色 / 浅色 / 跟随系统 ----------

const THEME = {
  dark: { bg: '#03060c', bar: { color: '#050b16', symbolColor: '#d9f4ff', height: 52 } },
  light: { bg: '#eef3f9', bar: { color: '#f6f9fc', symbolColor: '#1c2b3d', height: 52 } },
};
const effectiveTheme = () => (nativeTheme.shouldUseDarkColors ? 'dark' : 'light');
function applyTheme() {
  nativeTheme.themeSource = prefs.theme === 'system' ? 'system' : prefs.theme;
  const t = effectiveTheme();
  for (const w of BrowserWindow.getAllWindows()) {
    if (w.isDestroyed()) continue;
    w.setBackgroundColor(THEME[t].bg);
    if (process.platform !== 'darwin') { try { w.setTitleBarOverlay(THEME[t].bar); } catch { /* 没有标题栏覆盖层 */ } }
    w.webContents.send('ark:theme', t, prefs.theme);
  }
}
nativeTheme.on('updated', () => { if (prefs && prefs.theme === 'system') applyTheme(); });

// ---------- 窗口 ----------

function createWindow() {
  const mac = process.platform === 'darwin';
  const theme = effectiveTheme();
  const win = new BrowserWindow({
    width: 1600, height: 900, minWidth: 1180, minHeight: 680, show: false,
    title: APP_NAME, backgroundColor: THEME[theme].bg,
    titleBarStyle: mac ? 'hiddenInset' : 'hidden',
    trafficLightPosition: mac ? { x: 20, y: 19 } : undefined,
    titleBarOverlay: mac ? undefined : THEME[theme].bar,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.loadFile(path.join(__dirname, 'ui', 'index.html'), { query: { theme } }); // 页面一打开就用对的颜色，不闪
  win.once('ready-to-show', () => win.show());
  if (SANDBOX && process.env.ARK_SHOTS) win.webContents.once('did-finish-load', () => runShots(win, process.env.ARK_SHOTS));
  win.on('enter-full-screen', () => win.webContents.send('ark:fullscreen', true));
  win.on('leave-full-screen', () => win.webContents.send('ark:fullscreen', false));
  // 界面里的链接一律不在 App 里打开
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', ev => ev.preventDefault());
  // 界面重新加载、崩了：正在挑要发什么的「发到对方」没人管了，放开（对方已经来拿的不受影响）
  const dropOffer = () => { if (lanOffer && !lanOffer.invited) lanOfferEnd(); };
  win.webContents.on('did-start-loading', dropOffer);
  win.webContents.on('render-process-gone', dropOffer);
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
  nativeTheme.themeSource = prefs.theme === 'system' ? 'system' : prefs.theme;
  buildMenu();
  createWindow();
  if (lanPrefs().enabled) lanStart().catch(e => console.error('局域网同步没能启动：', e.message));
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
});
app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => { lanSessEnd(false); if (lan) lan.stop().catch(() => {}); if (advisor) advisor.dispose(); });
