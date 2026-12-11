'use strict';
// 网页导出（附加小工具）：把 ChatGPT、Claude 的「公开分享链接」里的对话下载到本地，存成 Markdown 和原始 JSON。
// 只下载，不能还原回网页。只在主进程里用。
//
// 做法：在一个隐藏的窗口里像普通浏览器一样打开分享页，等页面打开以后，读页面自己用的那份对话数据。
//   ChatGPT（2026-12 的新版分享页）：对话写在页面里的 <script id="__WEB_MOBILE_DATA__"> 里（conversation.messages）；
//     旧版分享页放在 window.__reactRouterContext 里，也兼容。
//   Claude：分享页打开时会请求 /api/chat_snapshots/<分享编号>，页面打开后在页面里再请求一次同一个地址，拿到对话。
// 遇到人机验证或要求登录时，把窗口显示出来让用户自己处理，本工具不绕过任何验证。

const { BrowserWindow } = require('electron');

const PARTITION = 'persist:web-export';

class ExportError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

/** 认出链接是哪一家的分享链接；不是就返回 null。 */
function detect(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase();
  if ((host === 'chatgpt.com' || host === 'chat.openai.com') && /^\/share\/[A-Za-z0-9-]{8,}\/?$/.test(u.pathname)) {
    return { site: 'chatgpt', url: `https://chatgpt.com${u.pathname.replace(/\/$/, '')}`, id: u.pathname.split('/')[2] };
  }
  if (host === 'claude.ai' && /^\/share\/[A-Za-z0-9-]{8,}\/?$/.test(u.pathname)) {
    return { site: 'claude', url: `https://claude.ai${u.pathname.replace(/\/$/, '')}`, id: u.pathname.split('/')[2] };
  }
  return null;
}

/** 和普通 Chrome 一样的 User-Agent（去掉 Electron 字样）。 */
function chromeUA() {
  const os = process.platform === 'win32' ? 'Windows NT 10.0; Win64; x64' : 'Macintosh; Intel Mac OS X 10_15_7';
  return `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome} Safari/537.36`;
}

// 在 ChatGPT 分享页里运行：找出对话数据，找不到返回 null
const CHATGPT_PROBE = `(() => {
  const el = document.getElementById('__WEB_MOBILE_DATA__');
  if (el) { try { const d = JSON.parse(el.textContent); if (d && d.conversation && Array.isArray(d.conversation.messages)) return JSON.stringify({ format: 'octane', ...d.conversation }); } catch (e) {} }
  const ctx = window.__reactRouterContext;
  const ld = ctx && ctx.state && ctx.state.loaderData;
  if (ld) for (const k of Object.keys(ld)) {
    const v = ld[k];
    const d = v && v.serverResponse && v.serverResponse.data;
    if (d && (d.linear_conversation || d.mapping)) return JSON.stringify(d);
  }
  return null;
})()`;

// 页面状态：打开完了没有、是不是卡在人机验证（只看标题和验证控件，不看对话内容）
const PAGE_STATE = `(() => ({
  ready: document.readyState === 'complete' && !!document.body && /^(chatgpt\\.com|claude\\.ai)$/.test(location.hostname),
  challenge: !!document.querySelector('#challenge-form, #cf-challenge-running, iframe[src*="challenges.cloudflare.com"], [name="cf-turnstile-response"]')
    || /just a moment|请稍候|verify you are human/i.test(document.title),
}))()`;

/**
 * 打开分享链接，拿到对话的原始数据。
 * onStatus(text)：进度提示；parent：遇到验证时把窗口挂在哪个窗口下面。
 * 返回 { site, url, id, raw }，raw 是网站返回的原始 JSON 对象。
 */
async function fetchShare(link, { onStatus = () => {}, parent = null, timeoutMs = 60000, showOnChallenge = true } = {}) {
  const d = detect(link);
  if (!d) throw new ExportError('这不是 ChatGPT 或 Claude 的公开分享链接。链接应该像 https://chatgpt.com/share/… 或 https://claude.ai/share/…', 'BAD_LINK');
  const win = new BrowserWindow({
    show: false, width: 1100, height: 820, parent: parent || undefined, title: '打开分享页…',
    webPreferences: { partition: PARTITION, contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false },
  });
  win.webContents.setUserAgent(chromeUA());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' })); // 分享页里的链接不弹新窗口
  let shown = false, raw = null;
  const show = () => { if (!shown && showOnChallenge) { shown = true; win.show(); onStatus('需要你在弹出的窗口里完成验证…'); } };

  // 主页面的 HTTP 状态码：404 说明分享已删除
  let status = 0;
  win.webContents.on('did-navigate', (_e, _u, code) => { status = code; });
  const ses = win.webContents.session;

  /** Claude：分享页打开以后，用同一个浏览器会话（同样的 Cookie）请求页面自己请求的那个地址。 */
  async function claudeSnapshot() {
    const r = await ses.fetch(`https://claude.ai/api/chat_snapshots/${d.id}?rendering_mode=messages&render_all_tools=true`,
      { headers: { accept: 'application/json', referer: d.url } });
    if (r.status === 404) return 'NOT_FOUND';
    if (!r.ok) return null;
    const j = await r.json().catch(() => null);
    return j && Array.isArray(j.chat_messages) ? j : null;
  }

  try {
    onStatus('打开分享页…');
    const t0 = Date.now();
    // 页面打开时自己跳转一次会让第一次加载报 ERR_FAILED/ERR_ABORTED，这不算失败；只有真正的网络错误才算
    let loadErr = null;
    const loading = win.loadURL(d.url).catch(e => { loadErr = e; });
    await Promise.race([loading, new Promise(r => setTimeout(r, 8000))]);
    const NET = /ERR_(NAME_NOT_RESOLVED|INTERNET_DISCONNECTED|CONNECTION_(REFUSED|RESET|CLOSED|TIMED_OUT|FAILED)|ADDRESS_UNREACHABLE|NETWORK_CHANGED|PROXY_CONNECTION_FAILED|TIMED_OUT|SSL|CERT)/;
    if (loadErr && NET.test(loadErr.message)) throw new ExportError(`打不开这个链接，请检查网络：${loadErr.message}`, 'LOAD_FAILED');
    onStatus('读取对话…');
    while (!raw) {
      if (win.isDestroyed()) throw new ExportError('窗口被关掉了，没有导出。', 'CANCELLED');
      if (Date.now() - t0 > timeoutMs + (shown ? 240000 : 0)) {
        throw new ExportError(shown ? '等了很久还没完成验证，没有导出。' : '读取超时：页面没有给出对话内容。可能链接已失效，或网络不通。', 'TIMEOUT');
      }
      if (status === 404) throw new ExportError('这个分享链接打不开（可能已被删除或设为不公开）。', 'NOT_FOUND');
      // 页面里只跑很短的同步检查，不在页面里等任何东西
      const st = win.webContents.isLoading() ? null : await win.webContents.executeJavaScript(PAGE_STATE).catch(() => null);
      if (st && st.challenge) show();
      else if (st && st.ready) {
        if (d.site === 'chatgpt') {
          const s = await win.webContents.executeJavaScript(CHATGPT_PROBE).catch(() => null);
          if (s) raw = JSON.parse(s);
        } else {
          const j = await claudeSnapshot().catch(() => null);
          if (j === 'NOT_FOUND') throw new ExportError('这个分享链接打不开（可能已被删除或设为不公开）。', 'NOT_FOUND');
          if (j) raw = j;
        }
      }
      if (!raw) await new Promise(r => setTimeout(r, 800));
    }
    return { ...d, raw };
  } finally {
    // 先停下页面再关窗口，避免页面还在跑的时候被销毁
    if (!win.isDestroyed()) {
      win.webContents.stop();
      await new Promise(r => setTimeout(r, 100));
      if (!win.isDestroyed()) win.close();
      setTimeout(() => { if (!win.isDestroyed()) win.destroy(); }, 3000);
    }
  }
}

// ---------- 整理成统一的格式 ----------

const ROLE_NAME = { user: '我', assistant: 'AI', human: '我', system: '系统', tool: '工具' };

/** ChatGPT 的原始数据 → { title, created, updated, model, messages:[{role, text, time}] } */
function normalizeChatGPT(raw) {
  if (raw.format === 'octane') {
    const sc = raw.sharedContent || {};
    const messages = (raw.messages || []).map(m => {
      let text = String(m.content || '').trim();
      const up = (m.maskedUploads || []).length;
      if (up) text = `［上传了 ${up} 个文件，分享链接里不包含文件内容］` + (text ? '\n\n' + text : '');
      return { role: m.role === 'user' ? 'user' : 'assistant', text, time: 0, model: '' };
    })
      .filter(m => m.text && ['user', 'assistant'].includes(m.role));
    return { title: raw.title || sc.title || 'ChatGPT 对话', created: Math.round(sc.originalCreatedAt || 0), updated: 0, model: '', messages };
  }
  let nodes = raw.linear_conversation;
  if (!nodes && raw.mapping) {
    // 从最后一个节点沿 parent 往回走，得到当前分支
    const map = raw.mapping;
    let id = raw.current_node || Object.keys(map).find(k => !(map[k].children || []).length);
    nodes = [];
    while (id && map[id]) { nodes.unshift(map[id]); id = map[id].parent; }
  }
  const messages = [];
  for (const n of nodes || []) {
    const m = n.message;
    if (!m || !m.author) continue;
    const role = m.author.role;
    if (role === 'system' || (m.metadata && m.metadata.is_visually_hidden_from_conversation)) continue;
    if (role === 'tool') continue; // 搜索、代码执行等中间过程不导出
    const c = m.content || {};
    let text = '';
    if (Array.isArray(c.parts)) text = c.parts.map(p => (typeof p === 'string' ? p : p && p.text ? p.text : p && p.content_type === 'image_asset_pointer' ? '［图片］' : '')).filter(Boolean).join('\n\n');
    else if (typeof c.text === 'string') text = c.text;
    if (c.content_type === 'code' && text) text = '```\n' + text + '\n```';
    if (c.content_type === 'thoughts' || c.content_type === 'reasoning_recap') continue; // 思考过程不导出
    text = text.trim();
    if (!text) continue;
    messages.push({ role: role === 'user' ? 'user' : 'assistant', text, time: m.create_time ? Math.round(m.create_time * 1000) : 0,
      model: (m.metadata && (m.metadata.model_slug || m.metadata.default_model_slug)) || '' });
  }
  return {
    title: raw.title || 'ChatGPT 对话', created: raw.create_time ? Math.round(raw.create_time * 1000) : 0,
    updated: raw.update_time ? Math.round(raw.update_time * 1000) : 0,
    model: raw.model ? (raw.model.slug || raw.model.title || '') : (messages.find(m => m.model) || {}).model || '', messages,
  };
}

/** Claude 的原始数据 → 同上 */
function normalizeClaude(raw) {
  const messages = [];
  for (const m of raw.chat_messages || []) {
    let text = '';
    if (Array.isArray(m.content) && m.content.length) {
      text = m.content.map(b => {
        if (b.type === 'text') return b.text || '';
        if (b.type === 'tool_use' && b.name === 'artifacts' && b.input) {
          const a = b.input;
          return a.content ? `**［${a.title || '作品'}］**\n\n` + (a.language ? '```' + a.language + '\n' + a.content + '\n```' : a.content) : '';
        }
        return ''; // 思考过程、工具调用的中间结果不导出
      }).filter(Boolean).join('\n\n');
    } else text = m.text || '';
    const files = [...(m.attachments || []), ...(m.files || []), ...(m.files_v2 || [])].map(f => f.file_name).filter(Boolean);
    if (files.length) text = `（附件：${files.join('、')}）\n\n` + text;
    text = text.trim();
    if (!text) continue;
    messages.push({ role: m.sender === 'human' ? 'user' : 'assistant', text, time: m.created_at ? Date.parse(m.created_at) : 0, model: '' });
  }
  return {
    title: raw.snapshot_name || raw.name || 'Claude 对话', created: raw.created_at ? Date.parse(raw.created_at) : 0,
    updated: raw.updated_at ? Date.parse(raw.updated_at) : 0, model: raw.model || '', messages,
  };
}

function normalize(site, raw) { return site === 'chatgpt' ? normalizeChatGPT(raw) : normalizeClaude(raw); }

const pad = n => String(n).padStart(2, '0');
const fmt = ms => { if (!ms) return ''; const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };

function toMarkdown(site, url, conv, exportedAt = Date.now()) {
  const name = site === 'chatgpt' ? 'ChatGPT' : 'Claude';
  const head = [`# ${conv.title}`, '', `- 来源：${name} 分享链接 ${url}`];
  if (conv.created) head.push(`- 创建：${fmt(conv.created)}`);
  if (conv.model) head.push(`- 模型：${conv.model}`);
  head.push(`- 导出：${fmt(exportedAt)}（会话方舟）`, `- 共 ${conv.messages.length} 条消息`, '');
  const body = conv.messages.map(m => `## ${m.role === 'user' ? '我' : name}${m.time ? ' · ' + fmt(m.time) : ''}\n\n${m.text}\n`);
  return head.join('\n') + '\n' + body.join('\n');
}

/** 纯文本：没有任何标记，记事本、手机都能直接看。 */
function toText(site, url, conv, exportedAt = Date.now()) {
  const name = site === 'chatgpt' ? 'ChatGPT' : 'Claude';
  const head = [conv.title, '='.repeat(Math.min(40, Math.max(8, conv.title.length * 2))), `来源：${name} 分享链接 ${url}`];
  if (conv.created) head.push(`创建：${fmt(conv.created)}`);
  if (conv.model) head.push(`模型：${conv.model}`);
  head.push(`导出：${fmt(exportedAt)}（会话方舟）`, `共 ${conv.messages.length} 条消息`, '');
  const body = conv.messages.map(m => `【${m.role === 'user' ? '我' : name}】${m.time ? ' ' + fmt(m.time) : ''}\n${m.text}\n`);
  return head.join('\n') + '\n' + body.join('\n' + '-'.repeat(24) + '\n\n');
}

const escHtml = t => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** 一条消息的正文 → HTML：代码块、行内代码、粗体、标题、列表、链接；其余原样分段（全部先转义，不会执行任何脚本）。 */
function mdToHtml(text) {
  const out = [];
  const parts = String(text).split(/^```([^\n`]*)\n([\s\S]*?)^```[ \t]*$/m);
  for (let i = 0; i < parts.length; i += 3) {
    const prose = parts[i];
    if (prose && prose.trim()) {
      for (const block of prose.split(/\n{2,}/)) {
        const b = block.replace(/^\n+|\n+$/g, '');
        if (!b) continue;
        const inline = t => escHtml(t)
          .replace(/`([^`\n]+)`/g, '<code>$1</code>')
          .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
          .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>');
        const h = /^(#{1,6})\s+(.*)$/.exec(b);
        if (h && !b.includes('\n')) { const n = Math.min(6, h[1].length + 2); out.push(`<h${n}>${inline(h[2])}</h${n}>`); continue; }
        const lines = b.split('\n');
        if (lines.every(l => /^\s*([-*+]|\d+[.)])\s+/.test(l))) {
          const tag = /^\s*\d/.test(lines[0]) ? 'ol' : 'ul';
          out.push(`<${tag}>${lines.map(l => `<li>${inline(l.replace(/^\s*([-*+]|\d+[.)])\s+/, ''))}</li>`).join('')}</${tag}>`);
          continue;
        }
        if (lines.every(l => /^>\s?/.test(l))) { out.push(`<blockquote>${lines.map(l => inline(l.replace(/^>\s?/, ''))).join('<br>')}</blockquote>`); continue; }
        out.push(`<p>${lines.map(inline).join('<br>')}</p>`);
      }
    }
    if (i + 2 < parts.length) {
      const lang = parts[i + 1].trim();
      out.push(`<pre${lang ? ` data-lang="${escHtml(lang)}"` : ''}><code>${escHtml(parts[i + 2].replace(/\n$/, ''))}</code></pre>`);
    }
  }
  return out.join('\n');
}
/** 网页（.html）：一个文件，双击用浏览器打开，排版好看，可以直接「打印 → 存储为 PDF」。不联网、不带脚本。 */
function toHtml(site, url, conv, exportedAt = Date.now()) {
  const name = site === 'chatgpt' ? 'ChatGPT' : 'Claude';
  const meta = [`来源：${name} 分享链接 <a href="${escHtml(url)}">${escHtml(url)}</a>`];
  if (conv.created) meta.push(`创建：${fmt(conv.created)}`);
  if (conv.model) meta.push(`模型：${escHtml(conv.model)}`);
  meta.push(`导出：${fmt(exportedAt)}（会话方舟）`, `共 ${conv.messages.length} 条消息`);
  const msgs = conv.messages.map(m => `<section class="msg ${m.role === 'user' ? 'me' : 'ai'}">
<div class="who">${m.role === 'user' ? '我' : name}${m.time ? `<span>${fmt(m.time)}</span>` : ''}</div>
<div class="txt">${mdToHtml(m.text)}</div>
</section>`).join('\n');
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${escHtml(conv.title)}</title>
<style>
body{margin:0;background:#f6f7f9;color:#1d2430;font:15px/1.75 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}
main{max-width:820px;margin:0 auto;padding:40px 24px 80px}
h1{font-size:26px;line-height:1.35;margin:0 0 10px}
.meta{color:#6b7480;font-size:13px;margin-bottom:28px;line-height:1.8}
.meta a{color:inherit}
.msg{margin:0 0 18px;padding:14px 18px;border-radius:10px;background:#fff;border:1px solid #e3e6eb}
.msg.me{background:#eef5ff;border-color:#cfe0fb}
.who{font-weight:600;font-size:13px;margin-bottom:6px;color:#33507a}
.msg.ai .who{color:#6a4bb0}
.who span{font-weight:400;color:#8a929c;margin-left:10px}
.txt p{margin:0 0 .8em}.txt p:last-child{margin-bottom:0}
.txt h3,.txt h4,.txt h5,.txt h6{margin:1em 0 .4em;line-height:1.4}
.txt ul,.txt ol{margin:0 0 .8em;padding-left:1.6em}
.txt blockquote{margin:0 0 .8em;padding:2px 12px;border-left:3px solid #c9ced6;color:#545c66}
pre{background:#1e2430;color:#e6e9ef;padding:12px 14px;border-radius:8px;overflow:auto;font:13px/1.55 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;word-break:break-word}
code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.92em;background:rgba(27,31,36,.07);padding:1px 5px;border-radius:4px}
pre code{background:none;padding:0;font-size:inherit}
@media print{body{background:#fff}main{padding:0}.msg{break-inside:avoid-page;border-color:#ccc}pre{white-space:pre-wrap}}
</style></head>
<body><main>
<h1>${escHtml(conv.title)}</h1>
<div class="meta">${meta.join('<br>')}</div>
${msgs}
</main></body></html>
`;
}

/** 可选的导出格式：md = Markdown，html = 网页，txt = 纯文本。原始数据（.json）每次都会另存一份。 */
const FORMATS = { md: { ext: '.md', make: toMarkdown, label: 'Markdown' }, html: { ext: '.html', make: toHtml, label: '网页' }, txt: { ext: '.txt', make: toText, label: '纯文本' } };

module.exports = { detect, fetchShare, normalize, normalizeChatGPT, normalizeClaude, toMarkdown, toText, toHtml, mdToHtml, FORMATS, ExportError, ROLE_NAME, PARTITION };

// ---------- 存到本地 ----------
// 位置：<备份库>/网页导出/ChatGPT|Claude/<日期> <标题>.md（和同名 .json 原始数据），记录在 网页导出/导出记录.json。
// 从不覆盖、从不删除：同一个链接再导出，内容没变就跳过；变了就另存一份新文件。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const exportDir = dataDir => path.join(dataDir, '网页导出');
const SITE_DIR = { chatgpt: 'ChatGPT', claude: 'Claude' };

function readRecords(dataDir) {
  const f = path.join(exportDir(dataDir), '导出记录.json');
  if (!fs.existsSync(f)) return [];
  try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); if (Array.isArray(j)) return j; } catch { /* 坏了 */ }
  // 记录文件坏了：改名留着（不删），重新开始记；导出的 md、json 文件本身不受影响
  try { fs.renameSync(f, freeName(path.dirname(f), `导出记录.损坏-${Date.now()}`, '.json')); } catch { /* 改不了名就算了，下面写新的会失败并报错 */ }
  return [];
}
function writeAtomic(file, text, { replace = false } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!replace && fs.existsSync(file)) throw new ExportError(`文件已经存在，不覆盖：${file}`, 'EXISTS');
  const tmp = `${file}.${process.pid}.part`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}
/** 不和已有文件重名的路径（重名就在后面加 (2)、(3)…），保证不覆盖。also 里的扩展名也要都没被占用。 */
function freeName(dir, base, ext, also = []) {
  let n = 1, b = base;
  while ([ext, ...also].some(x => fs.existsSync(path.join(dir, `${b}${x}`)))) b = `${base} (${++n})`;
  return path.join(dir, `${b}${ext}`);
}
const safeTitle = t => String(t || '对话').replace(/[\\/:*?"<>|\r\n\t]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 60) || '对话';

/** 把抓到的对话存下来，返回这条记录（skipped=true 表示和上次导出的内容一样、格式也一样，没有另存）。
 *  format：md / html / txt。记录里的 md 字段是「能直接看的那个文件」（不管什么格式，沿用老名字，老记录也能用）。 */
function save(dataDir, got, now = Date.now(), { format = 'md' } = {}) {
  const F = FORMATS[format];
  if (!F) throw new ExportError('不支持这个导出格式：' + format, 'BAD_FORMAT');
  const conv = normalize(got.site, got.raw);
  if (!conv.messages.length) throw new ExportError('这个分享里没有可导出的消息。', 'EMPTY');
  const hash = crypto.createHash('sha256').update(JSON.stringify(conv.messages)).digest('hex').slice(0, 16);
  const records = readRecords(dataDir);
  const fmtOf = r => r.format || 'md';
  const same = records.find(r => r.id === got.id && r.hash === hash && fmtOf(r) === format && fs.existsSync(r.md));
  if (same) return { ...same, skipped: true };
  const dir = path.join(exportDir(dataDir), SITE_DIR[got.site]);
  fs.mkdirSync(dir, { recursive: true });
  // 同样的内容以前用别的格式导出过：原始数据已经有了，只在旁边加一个新格式的文件
  const sib = records.find(r => r.id === got.id && r.hash === hash && r.json && fs.existsSync(r.json));
  let file, json;
  if (sib && !fs.existsSync(sib.json.replace(/\.json$/, F.ext))) {
    json = sib.json; file = json.replace(/\.json$/, F.ext);
  } else {
    const d = new Date(now);
    const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    file = freeName(dir, `${date} ${safeTitle(conv.title)}`, F.ext, ['.json', ...Object.values(FORMATS).map(x => x.ext)]);
    json = file.slice(0, -F.ext.length) + '.json';
    writeAtomic(json, JSON.stringify({ source: got.url, site: got.site, exportedAt: now, raw: got.raw }, null, 2));
  }
  writeAtomic(file, F.make(got.site, got.url, conv, now));
  const rec = {
    id: got.id, site: got.site, url: got.url, title: conv.title, messages: conv.messages.length,
    rounds: conv.messages.filter(m => m.role === 'user').length, created: conv.created, exportedAt: now, hash, md: file, json, format,
    bytes: fs.statSync(file).size + fs.statSync(json).size,
    preview: conv.messages.slice(0, 6).map(m => ({ role: m.role, text: m.text.slice(0, 280) })),
    again: records.some(r => r.id === got.id && r.hash !== hash),
  };
  records.unshift(rec);
  writeAtomic(path.join(exportDir(dataDir), '导出记录.json'), JSON.stringify(records, null, 2), { replace: true }); // 只有记录清单会更新
  return rec;
}

/** 导出记录（文件被用户挪走或删掉的标出来）。 */
function list(dataDir) {
  return readRecords(dataDir).map(r => ({ ...r, missing: !fs.existsSync(r.md) }));
}

module.exports.save = save;
module.exports.list = list;
module.exports.exportDir = exportDir;
