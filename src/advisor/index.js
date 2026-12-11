'use strict';
// 数字资产顾问 · 组装：设置、Key、读备份库的后台线程、对话循环。main.js 只用这里导出的 createAdvisor。
//
// 铁律：顾问只读备份库。读备份库的事全在后台线程（worker.js → library.js）里做；这里只写 App 自己的 advisor/ 文件夹（store.js）。

const path = require('path');
const { Worker } = require('worker_threads');
const { createStore } = require('./store');
const { runTurn, systemPrompt, QUICK } = require('./agent');
const { redact } = require('./redact');
const { AnthropicProvider, DEFAULT_MODEL, OFFICIAL, normBase: claudeBase } = require('./providers/anthropic');
const { OpenAIProvider, normBase: openaiBase } = require('./providers/openai');
const { AdvisorError, describe } = require('./providers/errors');

const PRESETS = [
  { id: 'deepseek', name: 'DeepSeek', base: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { id: 'qwen', name: '通义千问', base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  { id: 'kimi', name: 'Kimi（月之暗面）', base: 'https://api.moonshot.cn/v1', model: '' },
  { id: 'zhipu', name: '智谱 GLM', base: 'https://open.bigmodel.cn/api/paas/v4', model: '' },
  { id: 'doubao', name: '豆包（火山方舟）', base: 'https://ark.cn-beijing.volces.com/api/v3', model: '' },
  { id: 'siliconflow', name: '硅基流动', base: 'https://api.siliconflow.cn/v1', model: '' },
  { id: 'openai', name: 'OpenAI', base: 'https://api.openai.com/v1', model: '' },
  { id: 'openrouter', name: 'OpenRouter', base: 'https://openrouter.ai/api/v1', model: '' },
  { id: 'ollama', name: '本机 Ollama', base: 'http://127.0.0.1:11434/v1', model: '', noKey: true },
  { id: 'custom', name: '自定义（OpenAI 兼容）', base: '', model: '' },
];
const IDLE_MS = 10 * 60e3;

// ---------- 读备份库的后台线程 ----------

class Library {
  constructor(file) { this.file = file; this.w = null; this.seq = 0; this.wait = new Map(); this.timer = null; }
  call(op, dataDir, scope, args) {
    clearTimeout(this.timer);
    if (!this.w) {
      const w = new Worker(this.file);
      w.on('message', m => {
        const p = this.wait.get(m.id);
        if (!p) return;
        this.wait.delete(m.id);
        if (m.ok) p.resolve(m.data); else p.reject(Object.assign(new Error(m.error), { tool: !!m.tool }));
        this.idle();
      });
      const fail = e => {
        if (this.w === w) this.w = null;
        for (const p of this.wait.values()) p.reject(new Error(`读备份库的后台线程出错了：${(e && e.message) || '意外退出'}`));
        this.wait.clear();
      };
      w.on('error', fail);
      w.on('exit', () => fail(null));
      this.w = w;
    }
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.wait.set(id, { resolve, reject });
      this.w.postMessage({ id, op, dataDir, scope, args });
    });
  }
  idle() {
    clearTimeout(this.timer);
    if (!this.wait.size) { this.timer = setTimeout(() => this.close(), IDLE_MS); if (this.timer.unref) this.timer.unref(); }
  }
  close() { clearTimeout(this.timer); const w = this.w; this.w = null; if (w) w.terminate(); }
}

// ---------- 设置 ----------

const pick = (v, allowed, dflt) => (allowed.includes(v) ? v : dflt);
const str = (v, n = 500) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
/** 只认 http(s) 网址；javascript:、file: 之类或者乱填的，一律当没填。 */
const webUrl = u => { try { const x = new URL(u); return (x.protocol === 'https:' || x.protocol === 'http:') && x.hostname ? u : ''; } catch { return ''; } };
const BAD_URL = '接口地址要是 http:// 或 https:// 开头的网址，例如 https://api.deepseek.com/v1。';
/** 用户填的地址：没填 → dflt；填了但不是网址 → 报错；否则规范化后的地址。 */
function userBase(raw, norm, dflt) {
  const t = String(raw == null ? '' : raw).trim();
  if (!t) return dflt;
  const b = webUrl(norm(t));
  if (!b) throw new AdvisorError(BAD_URL, 'CONFIG');
  return b;
}

function normSettings(s = {}) {
  const a = s.anthropic || {}, o = s.openai || {}, sc = s.scope || {};
  const preset = PRESETS.find(p => p.id === o.preset) ? o.preset : 'deepseek';
  return {
    consent: !!s.consent,
    provider: pick(s.provider, ['anthropic', 'openai'], 'anthropic'),
    anthropic: { base: webUrl(claudeBase(a.base)) || OFFICIAL, model: str(a.model, 120) || DEFAULT_MODEL, depth: pick(a.depth, ['standard', 'deep'], 'deep') },
    openai: { preset, base: webUrl(openaiBase(o.base)) || (PRESETS.find(p => p.id === preset) || {}).base || '', model: str(o.model, 120) || (o.model === undefined ? (PRESETS.find(p => p.id === preset) || {}).model || '' : '') },
    scope: {
      claude: sc.claude !== false, codex: sc.codex !== false, web: sc.web !== false, notes: sc.notes !== false,
      includeDeleted: !!sc.includeDeleted,
      excludeProjects: Array.isArray(sc.excludeProjects) ? [...new Set(sc.excludeProjects.map(String))].slice(0, 500) : [],
    },
  };
}
const keyId = (kind, base) => `${kind}|${base}`;

/**
 * createAdvisor：
 *   dir         App 数据文件夹里的 advisor/（只写这里）
 *   getDataDir  () → 备份库位置（只读）
 *   sandbox     开发用假数据：Key 不进系统钥匙串
 *   crypt       { available(), encrypt(str)→Buffer, decrypt(Buffer)→str }（Electron safeStorage）
 *   fetch       发网络请求用（App 里是 Electron 的 net.fetch，跟系统代理走）
 *   send(ev)    推给界面
 */
function createAdvisor({ dir, getDataDir, sandbox = false, crypt, fetch, send = () => {}, workerFile = path.join(__dirname, 'worker.js') }) {
  const store = createStore({ root: dir, crypt: sandbox ? { plain: true } : crypt });
  const lib = new Library(workerFile);
  const running = new Map(); // chatId → AbortController
  let starting = false;      // 正在准备一轮新的回答（读概况那一小会儿），防止连点两次同时开两轮

  const settings = () => normSettings(store.readSettings());
  /** 铁律的最后一道保险：顾问自己的文件夹万一在备份库里面（比如把备份库设到了 App 数据文件夹），就什么都不写。 */
  function guardRoot() {
    const data = getDataDir();
    if (!data) return;
    const rel = path.relative(path.resolve(data), path.resolve(dir));
    if (!rel || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      throw new AdvisorError('顾问的数据文件夹在备份库里面，为了不改动备份，顾问停用了。请把备份库换到别的位置。', 'GUARD');
    }
  }

  function providerFor(s, override = {}) {
    const kind = pick(override.provider, ['anthropic', 'openai'], s.provider);
    if (kind === 'anthropic') {
      const base = override.base !== undefined ? userBase(override.base, claudeBase, OFFICIAL) : s.anthropic.base;
      const key = override.key || store.getKey(keyId('anthropic', base));
      if (!key) throw new AdvisorError('还没有填 Claude 的 API Key。请点右上角「模型设置」填上。', 'NO_KEY');
      return new AnthropicProvider({ apiKey: key, baseURL: base, model: override.model !== undefined ? override.model : s.anthropic.model, depth: s.anthropic.depth, fetch });
    }
    const preset = PRESETS.find(p => p.id === (override.preset || s.openai.preset)) || {};
    const base = override.base !== undefined ? userBase(override.base, openaiBase, '') : s.openai.base;
    if (!base) throw new AdvisorError('还没有填接口地址。请点右上角「模型设置」填上。', 'CONFIG');
    const key = override.key || store.getKey(keyId('openai', base));
    if (!key && !preset.noKey && !/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(base)) throw new AdvisorError('还没有填 API Key。请点右上角「模型设置」填上。', 'NO_KEY');
    return new OpenAIProvider({ apiKey: key, baseURL: base, model: override.model !== undefined ? override.model : s.openai.model, fetch });
  }

  function state() {
    const s = settings();
    const tail = (kind, base) => store.keyTail(keyId(kind, base));
    return {
      ...s,
      anthropic: { ...s.anthropic, key: tail('anthropic', s.anthropic.base) },
      openai: { ...s.openai, key: tail('openai', s.openai.base) },
      presets: PRESETS, quick: QUICK,
      officialBase: OFFICIAL, defaultModel: DEFAULT_MODEL,
      chats: store.listChats(), running: [...running.keys()],
      dataDir: getDataDir() || '', sandbox,
    };
  }

  /** 保存设置。patch 里可以带 anthropicKey / openaiKey（空字符串 = 不再保存这个 Key）。不会返回 Key 本身。 */
  function save(patch = {}) {
    guardRoot();
    if (patch.anthropic && patch.anthropic.base !== undefined) userBase(patch.anthropic.base, claudeBase, OFFICIAL);
    if (patch.openai && patch.openai.base !== undefined) userBase(patch.openai.base, openaiBase, '');
    const cur = store.readSettings();
    const next = normSettings({
      ...cur, ...patch,
      anthropic: { ...(cur.anthropic || {}), ...(patch.anthropic || {}) },
      openai: { ...(cur.openai || {}), ...(patch.openai || {}) },
      scope: { ...(cur.scope || {}), ...(patch.scope || {}) },
    });
    store.writeSettings(next);
    const notes = [];
    if (typeof patch.anthropicKey === 'string') {
      const r = store.setKey(keyId('anthropic', next.anthropic.base), patch.anthropicKey.trim());
      if (r.memoryOnly) notes.push('这台电脑上没法加密保存 Key，这次只记在内存里，关掉 App 后要重新填。');
    }
    if (typeof patch.openaiKey === 'string') {
      const r = store.setKey(keyId('openai', next.openai.base), patch.openaiKey.trim());
      if (r.memoryOnly) notes.push('这台电脑上没法加密保存 Key，这次只记在内存里，关掉 App 后要重新填。');
    }
    return { ...state(), notes };
  }

  const scrub = (text, extra = []) => redact(text, [...store.allKeys(), ...extra]);

  async function models(override = {}) {
    const p = providerFor(settings(), override);
    try { return await p.listModels(); } catch (e) { const d = describe(e); d.message = scrub(d.message, [override.key || '']); throw d; }
  }
  /** 测试连接：只查一下模型列表，不花 token。 */
  async function test(override = {}) {
    let list;
    try { list = await models(override); } catch (e) {
      if (e.code === 'NOT_FOUND') return { ok: true, warn: true, note: '连上了服务器，但它没有提供模型列表（404）：可能这个服务商不支持查模型列表，也可能接口地址不对。可以直接开始对话试试。' };
      throw e;
    }
    return { ok: true, count: list.length, sample: list.slice(0, 8).map(m => m.id) };
  }

  async function lookup(name, args) {
    const s = settings();
    const r = await lib.call(name, getDataDir(), s.scope, args);
    return { text: scrub(r.text), info: r.info };
  }

  function open(id) {
    const c = store.readChat(id);
    if (!c) throw new AdvisorError('找不到这个对话。', 'NOT_FOUND');
    return { id: c.id, title: c.title, created: c.created, updated: c.updated, kind: c.kind, model: c.model, view: c.view || [], usage: c.usage, running: running.has(c.id) };
  }

  /** 发一句话（chatId 为空就新开一个对话）。马上返回 chatId，回答通过 send() 一点点推给界面。 */
  async function chat({ chatId, text }) {
    text = str(text, 20000);
    if (!text) throw new AdvisorError('说点什么吧。', 'EMPTY');
    const s = settings();
    if (!s.consent) throw new AdvisorError('请先阅读并确认顾问的说明。', 'CONSENT');
    if (!getDataDir()) throw new AdvisorError('还没有设置备份库的位置。', 'NO_DATA');
    guardRoot();
    if (running.size || starting) throw new AdvisorError('顾问正在回答，等它说完或者点「停止」再发。', 'BUSY');
    const provider = providerFor(s);
    let c = chatId ? store.readChat(chatId) : null;
    if (chatId && !c) throw new AdvisorError('找不到这个对话。', 'NOT_FOUND');
    if (!c) {
      starting = true;
      let ov;
      try { ov = await lib.call('overview', getDataDir(), s.scope, {}); } finally { starting = false; }
      if (running.size) throw new AdvisorError('顾问正在回答，等它说完或者点「停止」再发。', 'BUSY');
      const now = Date.now();
      c = { id: store.newChatId(now), title: text.replace(/\s+/g, ' ').slice(0, 30), created: now, updated: now,
        kind: provider.kind, model: provider.model, system: systemPrompt(scrub(ov.text)), native: [], view: [], usage: { input: 0, output: 0, cached: 0 } };
    } else if (c.kind !== provider.kind) {
      // 换了服务商：之前的查阅过程带不过去，只把对话文字带过去
      c.native = [];
      for (const v of c.view || []) {
        if (v.role === 'user') c.native.push(provider.userMessage(v.text));
        else c.native.push(provider.assistantNote(v.parts.filter(p => p.type === 'text').map(p => p.text).join('\n\n') || '（没有回答）'));
      }
      c.kind = provider.kind;
    }
    c.model = provider.model;
    const ac = new AbortController();
    running.set(c.id, ac);
    const id = c.id;
    const persist = () => { try { store.writeChat(c); } catch (e) { send({ chatId: id, type: 'warn', text: `对话没存上：${e.message}` }); } };
    persist();
    // 文字一小段一小段地来：攒 50 毫秒再推给界面
    let buf = [], timer = null;
    const flush = () => { timer = null; if (buf.length) { send({ chatId: id, type: 'deltas', items: buf }); buf = []; } };
    const emit = ev => {
      if (ev.type === 'delta') { buf.push({ kind: ev.kind, text: ev.text }); if (!timer) timer = setTimeout(flush, 50); return; }
      flush();
      send({ chatId: id, ...ev });
    };
    runTurn({ chat: c, provider, text, lookup, emit, save: persist, signal: ac.signal })
      .catch(e => send({ chatId: id, type: 'warn', text: e.message }))
      .finally(() => { running.delete(id); flush(); send({ chatId: id, type: 'idle' }); });
    return { chatId: id, title: c.title };
  }

  function stop(id) {
    const ac = id ? running.get(id) : [...running.values()][0];
    if (ac) ac.abort();
    return { stopped: !!ac };
  }

  async function projects() {
    if (!getDataDir()) return { projects: [], counts: {}, warnings: [] };
    return lib.call('catalog', getDataDir(), {}, {});
  }

  function dispose() { for (const ac of running.values()) ac.abort(); lib.close(); }

  return { state, save, test, models, open, chat, stop, projects, dispose, _lib: lib, _store: store };
}

module.exports = { createAdvisor, PRESETS, normSettings };
