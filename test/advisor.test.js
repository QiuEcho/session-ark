'use strict';
// 数字资产顾问的测试。
// 先用 tools/make-fixture.js 生成一份假备份库（全是编的内容），然后在上面测：
//   只读资料库（列表、读取、搜索、笔记）、范围过滤、遮密钥、参数校验、对话循环（查阅上限、中途停止）、
//   两种模型接口（用真的官方 SDK 连本机假服务）、Key 加密保存、换服务商接着聊、回答的安全显示。
// 最后一项核对铁律：跑完以上所有，假备份库里一个文件不多、一个不少、一个字节都没变。

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const L = require('../src/advisor/library');
const { TOOLS, validate } = require('../src/advisor/tools');
const { redact } = require('../src/advisor/redact');
const { runTurn } = require('../src/advisor/agent');
const { AnthropicProvider, afterFallback } = require('../src/advisor/providers/anthropic');
const { OpenAIProvider } = require('../src/advisor/providers/openai');
const { createStore } = require('../src/advisor/store');
const { createAdvisor, normSettings } = require('../src/advisor/index');
const { startMock, demoBrain, KEY } = require('../tools/mock-llm');

const TMP = fs.mkdtempSync(path.join(__dirname, '沙盒-顾问-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const FX = path.join(TMP, 'fixture');
execFileSync(process.execPath, [path.join(ROOT, 'tools', 'make-fixture.js'), FX, '--backed-up'], { stdio: 'pipe' });
const DATA = path.join(FX, '备份库');

/** 每个文件的大小、修改时间、内容指纹；每个文件夹的修改时间（文件夹里建过又删掉文件，它的修改时间也会变）。 */
function snapshot(dir) {
  const out = {};
  (function walk(d) {
    for (const name of fs.readdirSync(d).sort()) {
      const p = path.join(d, name), rel = path.relative(dir, p);
      const st = fs.lstatSync(p);
      if (st.isDirectory()) { out[rel + '/'] = `dir ${st.mtimeMs}`; walk(p); }
      else out[rel] = `${st.size} ${st.mtimeMs} ${crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')}`;
    }
  })(dir);
  return out;
}
const BEFORE = snapshot(FX);

const idsOf = text => [...String(text).matchAll(/id=(\S+)/g)].map(m => m[1]);
const sleep = ms => new Promise(r => setTimeout(r, ms));
// 测试里的假密钥在运行时拼出来，源码里不出现像真密钥的字符串
const fakeSecret = (prefix, n) => prefix + Array.from({ length: n }, (_, i) => 'Zq7Rk2Wm9Xv4Tb6N'[i % 16]).join('');

/** 在 createAdvisor 外面包一层：收集推给界面的事件，能等某个对话回答完。 */
function harness(opts = {}) {
  const events = [];
  const waiters = [];
  const adv = createAdvisor({
    dir: path.join(TMP, opts.name || 'advisor'), getDataDir: () => DATA, sandbox: true, fetch: opts.fetch || fetch,
    send: ev => { events.push(ev); for (const w of waiters.slice()) if (w.test(ev)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(ev); } },
  });
  const until = (pred, ms = 15000) => new Promise((resolve, reject) => {
    const hit = events.find(pred);
    if (hit) return resolve(hit);
    const w = { test: pred, resolve };
    waiters.push(w);
    setTimeout(() => reject(new Error('等太久了：' + JSON.stringify(events.slice(-3)))), ms).unref();
  });
  const idle = chatId => until(e => e.chatId === chatId && e.type === 'idle' && !e.seen && (e.seen = true));
  return { adv, events, until, idle };
}

// ───────────────────────── 只读资料库 ─────────────────────────

test('资料库：概况、会话列表、读三种会话、搜索、笔记', () => {
  const ov = L.overview(DATA, {});
  assert.ok(ov.stats.claude > 0, '有 Claude Code 会话');
  assert.ok(ov.stats.codex > 0, '有 Codex 会话');
  assert.equal(ov.stats.web, 2, '两条编的网页导出');
  assert.ok(ov.stats.notes > 0, '有笔记');
  assert.equal(ov.stats.total, ov.stats.claude + ov.stats.codex + ov.stats.web);

  const ls = L.listSessions(DATA, {}, { limit: 100 });
  const ids = idsOf(ls.text);
  assert.equal(ids.length, ov.stats.total);
  assert.equal(new Set(ids).size, ids.length, 'id 不重复');

  const cc = L.readSession(DATA, {}, { id: ids.find(i => i.startsWith('cc-') && /正文/.test(ls.text.split('\n').find(l => l.includes(`id=${i} `)))) });
  assert.match(cc.text, /^【会话】/);
  assert.match(cc.text, /\[[^\]]*用户\] /);
  assert.match(cc.text, /\[AI\] /);

  const cxLines = ls.text.split('\n').filter(l => /id=cx-/.test(l) && /正文/.test(l));
  assert.ok(cxLines.length > 0, '有带正文的 Codex 会话');
  const cx = L.readSession(DATA, {}, { id: idsOf(cxLines[0])[0] });
  assert.match(cx.text, /\[AI\] /);
  assert.doesNotMatch(cx.text, /environment_context/, 'Codex 自己塞进来的环境说明要跳过');

  const web = ids.filter(i => i.startsWith('web-')).map(id => L.readSession(DATA, {}, { id }).text).join('\n');
  assert.match(web, /独立开发者怎么定价/);
  assert.match(web, /SQLite/);

  const s = L.search(DATA, {}, { query: '429' });
  assert.ok(s.info.sessions > 0 && s.info.places >= s.info.sessions, s.text);
  assert.equal(L.search(DATA, {}, { query: '这句话肯定没有出现过 qwxz' }).info.sessions, 0);
  assert.throws(() => L.search(DATA, {}, { query: '   ' }), L.ToolError);

  const notes = L.readNotes(DATA, {}, {});
  const name = /name=(\S+)/.exec(notes.text)[1];
  assert.match(L.readNotes(DATA, {}, { name }).text, /^【笔记】/);
  assert.ok(L.listProjects(DATA, {}).info.count > 1);
});

test('资料库：范围过滤，范围外的会话按 id 也读不到', () => {
  const ls = L.listSessions(DATA, {}, { limit: 100 });
  const cc = idsOf(ls.text).find(i => i.startsWith('cc-'));
  const noClaude = { claude: false };
  assert.equal(L.listSessions(DATA, noClaude, { source: 'claude_code' }).info.count, 0);
  assert.throws(() => L.readSession(DATA, noClaude, { id: cc }), /不在顾问能看的范围里/);
  assert.equal(L.overview(DATA, noClaude).stats.claude, 0);

  // 排除一个项目：列表、搜索、读取都拿不到它
  const cat = L.catalog(DATA);
  const p = cat.projects.find(x => x.count >= 2);
  const scope = { excludeProjects: [p.key] };
  const after = idsOf(L.listSessions(DATA, scope, { limit: 100 }).text);
  assert.equal(after.length, idsOf(ls.text).length - p.count);
  const inP = idsOf(L.listSessions(DATA, {}, { project: p.label, limit: 100 }).text);
  assert.ok(inP.length > 0);
  for (const id of inP) {
    assert.ok(!after.includes(id));
    assert.throws(() => L.readSession(DATA, scope, { id }), /不在顾问能看的范围里/);
  }
  const hits = idsOf(L.search(DATA, scope, { query: 'a' }).text);
  for (const id of inP) assert.ok(!hits.includes(id), '搜索结果里也没有被排除的项目');

  assert.throws(() => L.readNotes(DATA, { notes: false }, {}), /不让顾问看笔记/);
  // 乱填的 id、路径，都只会报「找不到」
  for (const id of ['../../../etc/passwd', '/etc/hosts', 'cc-../../x', 'web-chatgpt-0000000000', '']) {
    assert.throws(() => L.readSession(DATA, {}, { id }), L.ToolError);
  }
  assert.throws(() => L.readNotes(DATA, {}, { name: '../../../../etc/hosts' }), L.ToolError);
});

// ───────────────────────── 遮密钥、参数校验、安全显示 ─────────────────────────

test('遮密钥：常见密钥、网址里的密码、「密码：xxx」都遮住，普通文字不动', () => {
  const secrets = {
    'API Key': [fakeSecret('sk-ant-api03-', 40), fakeSecret('sk-proj-', 40), fakeSecret('sk-', 32)],
    'GitHub Token': [fakeSecret('ghp_', 36), fakeSecret('github_pat_', 60)],
    'AWS Key': ['AKIA' + 'Q'.repeat(4) + '7'.repeat(12)],
    'Slack Token': [fakeSecret('xoxb-', 30)],
    'Hugging Face Token': [fakeSecret('hf_', 34)],
    JWT: [`eyJ${fakeSecret('', 20)}.eyJ${fakeSecret('', 24)}.${fakeSecret('', 30)}`],
  };
  for (const [kind, list] of Object.entries(secrets)) {
    for (const s of list) {
      const out = redact(`配置里写的是 ${s} ，别外传`);
      assert.ok(!out.includes(s), `${kind} 应该被遮住：${out}`);
      assert.match(out, /［已遮住：/);
    }
  }
  const pem = `-----BEGIN RSA PRIVATE KEY-----\n${fakeSecret('', 64)}\n-----END RSA PRIVATE KEY-----`;
  assert.doesNotMatch(redact(`私钥如下\n${pem}\n用完删掉`), /BEGIN RSA/);
  const url = redact('连 postgres://admin:' + fakeSecret('p', 12) + '@db.example.com:5432/app');
  assert.match(url, /postgres:\/\/admin:［已遮住：密码］@db\.example\.com/);
  assert.doesNotMatch(redact('数据库密码：' + fakeSecret('Pw', 10)), /PwZq7/);
  assert.doesNotMatch(redact('api_key = "' + fakeSecret('k', 24) + '"'), /kZq7R/);
  const mine = fakeSecret('my-own-key-', 12);
  assert.match(redact(`我的 key 是 ${mine}`, [mine]), /［已遮住：你的 API Key］/);

  const normal = '这次 token 计数是 1200；用 sk-learn 做分类；password 字段要加密；Bearer 认证的说明见文档。';
  assert.equal(redact(normal), normal);
});

test('参数校验：数字字符串转成整数、超上限压到上限、缺参数和乱参数返回错误', () => {
  assert.deepEqual(validate('list_sessions', { limit: '20', source: 'codex' }).args, { limit: 20, source: 'codex' });
  assert.equal(validate('list_sessions', { limit: 9999 }).args.limit, 100);
  assert.match(validate('list_sessions', { source: 'wechat' }).error, /只能是/);
  assert.match(validate('list_sessions', { limit: 'abc' }).error, /整数/);
  assert.match(validate('read_session', {}).error, /缺少参数 id/);
  assert.match(validate('read_session', '{"id": 3').error, /JSON/);
  assert.deepEqual(validate('read_session', '{"id":"cc-1","part":"2"}').args, { id: 'cc-1', part: 2 });
  assert.match(validate('write_file', { path: '/x' }).error, /没有叫「write_file」的工具/);
  assert.equal(validate('search', { query: 'x'.repeat(1000) }).args.query.length, 300);
  // 工具清单里只有只读的 5 个
  assert.deepEqual(TOOLS.map(t => t.name).sort(), ['list_projects', 'list_sessions', 'read_notes', 'read_session', 'search']);
});

test('回答的显示：先转义，链接只显示文字，图片不加载', () => {
  const app = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'app.js'), 'utf8');
  const esc = /^const esc=.*$/m.exec(app)[0];
  const a = app.indexOf('function mdSafe('), b = app.indexOf('\nfunction adAppend(');
  assert.ok(a > 0 && b > a, '找到 mdSafe');
  const mdSafe = new Function(`${esc}\n${app.slice(a, b)}\nreturn mdSafe;`)();
  const html = mdSafe([
    '### 标题 <script>alert(1)</script>',
    '看 [官网](https://evil.example/?d=secret) 和 ![图](https://evil.example/p.png)',
    '<img src=x onerror=alert(1)>',
    '| 项目 | 进展 |', '|---|---|', '| A | **好** |',
    '- 一', '  - 二',
    '```', '<b>代码里不解析</b>', '```',
  ].join('\n'));
  assert.doesNotMatch(html, /<(?:script|img|a|iframe)\b/i, html);
  assert.doesNotMatch(html, /<[a-z][^<>]*\s(?:href|src|on[a-z]+)\s*=/i, '真的标签上没有链接、图片地址、事件');
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /<span class="ad-link"[^>]*>官网<\/span>/);
  assert.match(html, /［图片：图］/);
  assert.match(html, /<table>.*<th>项目<\/th>.*<td><b>好<\/b><\/td>/s);
  assert.match(html, /<ul><li>一<ul><li>二<\/li><\/ul><\/li><\/ul>/);
  assert.match(html, /<pre><code>&lt;b&gt;代码里不解析&lt;\/b&gt;<\/code><\/pre>/);
});

// ───────────────────────── 对话循环 ─────────────────────────

/** 假的 Claude：step 按剧本返回（不联网），其余沿用真的消息格式。 */
class ScriptProvider extends AnthropicProvider {
  constructor(script) { super({ apiKey: 'unused-key-000', baseURL: 'http://127.0.0.1:9', model: 'claude-opus-5-5' }); this.script = script; this.calls = 0; this.seen = []; }
  async step(req) {
    this.seen.push(JSON.parse(JSON.stringify(req.messages)));
    const r = await this.script(this.calls++, req);
    for (const b of r.message.content) {
      if (b.type === 'thinking' && req.on.thinking) req.on.thinking(b.thinking);
      if (b.type === 'text' && req.on.text) req.on.text(b.text);
    }
    return r;
  }
}
const toolStep = (i, name = 'list_projects', input = {}) => ({
  message: { role: 'assistant', content: [{ type: 'thinking', thinking: '想一想', signature: `s${i}` }, { type: 'tool_use', id: `t${i}`, name, input }] },
  text: '', calls: [{ id: `t${i}`, name, input }], stop: 'tool_use', usage: { input: 100, output: 10, cached: 50 }, model: 'claude-opus-5-5',
});
const endStep = text => ({ message: { role: 'assistant', content: [{ type: 'text', text }] }, text, calls: [], stop: 'end', usage: { input: 100, output: 20, cached: 0 } });

/** 发给模型的历史必须一问一答交替；每个工具调用后面紧跟着它的结果。 */
function assertWellFormed(native) {
  for (let i = 0; i < native.length; i++) {
    assert.equal(native[i].role, i % 2 === 0 ? 'user' : 'assistant', `第 ${i} 条的角色不对`);
    const uses = (native[i].content || []).filter(b => b.type === 'tool_use').map(b => b.id);
    if (uses.length) {
      const next = native[i + 1];
      assert.ok(next, '工具调用后面要有结果');
      assert.deepEqual(next.content.filter(b => b.type === 'tool_result').map(b => b.tool_use_id), uses);
    }
  }
}

test('对话循环：查阅次数到上限后，最后一步不许再查，要求直接回答', async () => {
  const p = new ScriptProvider((i, req) => (req.toolChoice === 'none' ? endStep('根据已经查到的内容，总结如下。') : toolStep(i)));
  const chat = { system: '系统提示', native: [], view: [] };
  const looked = [];
  const reply = await runTurn({ chat, provider: p, text: '帮我盘点项目', maxSteps: 3, lookup: async (n, a) => { looked.push(n); return { text: '项目清单', info: { count: 2 } }; } });
  assert.equal(looked.length, 3, '最多查 3 轮');
  assert.equal(p.calls, 4, '第 4 步是不许查、直接回答');
  assert.ok(reply.done && !reply.error);
  assert.equal(reply.parts.filter(x => x.type === 'tool').length, 3);
  assert.equal(reply.parts.at(-1).text, '根据已经查到的内容，总结如下。');
  assertWellFormed(chat.native);
  // 第 3 轮的结果后面附了「到上限」的提示
  const last = chat.native.at(-2).content;
  assert.match(last.at(-1).text, /上限/);
  // 思考块原样带回
  assert.deepEqual(p.seen[1][1].content[0], { type: 'thinking', thinking: '想一想', signature: 's0' });
  assert.deepEqual(chat.usage, { input: 400, output: 50, cached: 150 });
});

test('对话循环：查阅途中停止，历史仍然完整，下一轮可以接着聊', async () => {
  const ac = new AbortController();
  const p = new ScriptProvider(i => (i === 0
    ? { ...toolStep(0), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 'search', input: { query: 'x' } }, { type: 'tool_use', id: 'b', name: 'list_projects', input: {} }] },
      calls: [{ id: 'a', name: 'search', input: { query: 'x' } }, { id: 'b', name: 'list_projects', input: {} }] }
    : endStep('好的，接着说。')));
  const chat = { system: '系统提示', native: [], view: [] };
  const reply = await runTurn({ chat, provider: p, text: '搜一下', signal: ac.signal,
    lookup: async () => { ac.abort(); return { text: '查到了', info: { sessions: 1, places: 1 } }; } });
  assert.ok(reply.done);
  assert.equal(reply.parts.at(-1).text, '已停止。');
  assertWellFormed(chat.native);
  const results = chat.native[2].content.filter(b => b.type === 'tool_result');
  assert.equal(results.length, 2, '没来得及查的那个也补上了结果');
  assert.match(results[1].content, /用户停止了/);

  const again = await runTurn({ chat, provider: p, text: '继续', lookup: async () => ({ text: '', info: {} }) });
  assert.equal(again.parts.at(-1).text, '好的，接着说。');
  assertWellFormed(chat.native);
});

test('对话循环：模型拒绝回答、服务出错时，给出提示且历史完整', async () => {
  const chat = { system: '系统提示', native: [], view: [] };
  const refuse = new ScriptProvider(() => ({ message: { role: 'assistant', content: [] }, text: '', calls: [], stop: 'refusal', usage: { input: 10, output: 0, cached: 0 } }));
  const r1 = await runTurn({ chat, provider: refuse, text: '你好', lookup: async () => ({}) });
  assert.match(r1.parts.at(-1).text, /拒绝/);
  const broken = new ScriptProvider(() => { throw Object.assign(new Error('API Key 不对，或者已经失效（401）'), { code: 'AUTH' }); });
  const r2 = await runTurn({ chat, provider: broken, text: '在吗', lookup: async () => ({}) });
  assert.ok(r2.error);
  assert.match(r2.parts.at(-1).text, /401/);
  assertWellFormed(chat.native);
});

test('被安全规则拒绝后换了备用模型：fallback 块之前的思考和工具调用不再发回去', () => {
  const content = [
    { type: 'thinking', thinking: 'a', signature: 's' }, { type: 'text', text: '前半段' }, { type: 'tool_use', id: 't', name: 'search', input: {} },
    { type: 'fallback', model: 'claude-opus-5' }, { type: 'thinking', thinking: 'b', signature: 's2' }, { type: 'text', text: '后半段' },
  ];
  assert.deepEqual(afterFallback(content).map(b => b.type), ['text', 'fallback', 'thinking', 'text']);
  assert.equal(afterFallback(content.slice(0, 3)).length, 3, '没有 fallback 块就原样不动');
});

// ───────────────────────── 两种模型接口（连本机假服务） ─────────────────────────

test('Claude（官方 SDK）连假服务：流式、工具调用、思考块原样带回、401 提示', async t => {
  const reqs = [];
  const mock = await startMock({ delay: 0, onRequest: r => reqs.push(r) });
  t.after(() => mock.close());
  const { adv, events, idle } = harness({ name: 'adv-claude' });
  t.after(() => adv.dispose());

  await assert.rejects(adv.chat({ text: '你好' }), e => e.code === 'CONSENT');
  adv.save({ consent: true, provider: 'anthropic', anthropic: { base: mock.url } });
  await assert.rejects(adv.chat({ text: '你好' }), e => e.code === 'NO_KEY');
  const st = adv.save({ anthropicKey: KEY });
  assert.deepEqual(st.anthropic.key, { tail: KEY.slice(-4), memoryOnly: false });
  assert.ok(!JSON.stringify(st).includes(KEY), '界面拿到的状态里没有完整的 Key');

  const tested = await adv.test({});
  assert.ok(tested.ok && tested.count === 3);

  const { chatId } = await adv.chat({ text: '分析一下我的成长' });
  await idle(chatId);
  const c = adv.open(chatId);
  const reply = c.view.at(-1);
  assert.ok(reply.done && !reply.error, JSON.stringify(reply.parts.at(-1)));
  assert.deepEqual(reply.parts.filter(p => p.type === 'tool').map(p => [p.name, p.ok]), [['list_sessions', true], ['read_session', true], ['search', true]]);
  assert.match(reply.parts.at(-1).text, /结论先说/);
  assert.ok(reply.usage.input > 0 && reply.usage.output > 0 && reply.usage.cached > 0);
  assert.ok(events.some(e => e.chatId === chatId && e.type === 'deltas'), '文字是一段段推给界面的');

  const msgs = reqs.filter(r => r.url.endsWith('/v1/messages'));
  assert.equal(msgs.length, 4);
  const first = msgs[0];
  assert.equal(first.headers['x-api-key'], KEY, '中转地址也带上 X-Api-Key');
  assert.equal(first.headers['anthropic-beta'], undefined, '不是官方地址就不发 beta');
  assert.deepEqual(first.body.thinking, { type: 'adaptive', display: 'summarized' });
  assert.equal(first.body.output_config.effort, 'high');
  assert.deepEqual(first.body.system[0].cache_control, { type: 'ephemeral' });
  assert.equal(first.body.cache_control, undefined);
  // 后面的请求只在末尾追加：前一次的历史原样是后一次的开头，思考块（含签名）原样带回
  for (let i = 1; i < msgs.length; i++) {
    assert.deepEqual(msgs[i].body.messages.slice(0, msgs[i - 1].body.messages.length), msgs[i - 1].body.messages);
    assert.deepEqual(msgs[i].body.system, first.body.system, '系统提示不变，缓存才命中得上');
  }
  const echoed = msgs[1].body.messages[1].content[0];
  assert.equal(echoed.type, 'thinking');
  assert.match(echoed.signature, /^sig-1-/);

  // Key 不对：中文提示，并且提示里不带出 Key
  adv.save({ anthropicKey: 'wrong-key-12345678' });
  const bad = await adv.chat({ chatId, text: '再说说' });
  await idle(bad.chatId);
  const r2 = adv.open(chatId).view.at(-1);
  assert.ok(r2.error);
  assert.match(r2.parts.at(-1).text, /API Key 不对/);
  assert.ok(!r2.parts.at(-1).text.includes('wrong-key-12345678'));
});

test('Claude 官方地址：打开被拒绝时自动换备用模型、自动缓存、工具参数边生成边传', async t => {
  const reqs = [];
  const mock = await startMock({ delay: 0, onRequest: r => reqs.push(r) });
  t.after(() => mock.close());
  const toMock = (url, init) => fetch(String(url).replace('https://api.anthropic.com', mock.url), init);

  const p = new AnthropicProvider({ apiKey: KEY, baseURL: 'https://api.anthropic.com/v1', model: 'claude-opus-5-5', depth: 'standard', fetch: toMock });
  assert.ok(p.official && p.usesFallbacks);
  const res = await p.step({ system: '系统提示', messages: [p.userMessage('你好')], tools: TOOLS, toolChoice: 'auto' });
  assert.equal(res.stop, 'tool_use');
  const r = reqs.at(-1);
  assert.match(r.headers['anthropic-beta'], /server-side-fallback-2026-07-01/);
  assert.equal(r.body.fallbacks, 'default');
  assert.deepEqual(r.body.cache_control, { type: 'ephemeral' });
  assert.equal(r.body.system[0].cache_control, undefined);
  assert.ok(r.body.tools.every(x => x.eager_input_streaming === true));
  assert.equal(r.body.output_config.effort, 'medium');
  assert.equal(r.headers['x-api-key'], undefined, '官方地址只用 SDK 默认的认证方式');

  // Haiku 5.5 没有服务端备用模型，不能发 fallbacks
  const h = new AnthropicProvider({ apiKey: KEY, baseURL: 'https://api.anthropic.com', model: 'claude-haiku-5-5', fetch: toMock });
  assert.ok(!h.usesFallbacks);
  await h.step({ system: '系统提示', messages: [h.userMessage('你好')], tools: TOOLS, toolChoice: 'none' });
  assert.equal(reqs.at(-1).body.fallbacks, undefined);
  assert.equal(reqs.at(-1).headers['anthropic-beta'], undefined);
  assert.deepEqual(reqs.at(-1).body.tool_choice, { type: 'none' });

  // 不认识的模型名（中转站自己起的名字）：不发思考和 effort
  const o = new AnthropicProvider({ apiKey: KEY, baseURL: mock.url, model: 'mock-chat', fetch });
  await o.step({ system: '系统提示', messages: [o.userMessage('你好')], tools: TOOLS, toolChoice: 'auto' });
  assert.equal(reqs.at(-1).body.thinking, undefined);
  assert.equal(reqs.at(-1).body.output_config, undefined);
});

test('OpenAI 兼容接口：流式、分段到达的工具调用、思考内容、用量、参数不认识时重试', async t => {
  const reqs = [];
  let reject = true;
  const brain = (ctx, rec) => {
    if (reject && rec.body.stream_options) { reject = false; return { status: 400, body: { error: { message: 'Unrecognized request argument supplied: stream_options' } } }; }
    return demoBrain(ctx);
  };
  const mock = await startMock({ delay: 0, brain, onRequest: r => reqs.push(r) });
  t.after(() => mock.close());

  const p = new OpenAIProvider({ apiKey: KEY, baseURL: mock.url + '/v1/chat/completions', model: 'mock-chat', fetch });
  assert.equal(p.base, mock.url + '/v1');
  const seen = { text: '', thinking: '' };
  const res = await p.step({ system: '系统提示', messages: [p.userMessage('你好')], tools: TOOLS, toolChoice: 'auto', on: { text: d => { seen.text += d; }, thinking: d => { seen.thinking += d; } } });
  assert.equal(reqs.length, 2, '第一次被拒（400），去掉 stream_options 重试');
  assert.equal(reqs[1].body.stream_options, undefined);
  assert.equal(res.stop, 'tool_use');
  assert.deepEqual(res.calls.map(c => [c.name, c.input]), [['list_sessions', { limit: 5 }]]);
  assert.equal(seen.text, '我先看看你最近的会话。');
  assert.ok(seen.thinking.length > 0);
  assert.equal(res.message.reasoning_content, seen.thinking);

  // 本轮带工具调用的回答保留思考内容（DeepSeek、Kimi 要求）；上一轮的去掉
  const hist = [p.userMessage('上一轮'), { role: 'assistant', content: '旧回答', reasoning_content: '旧思考' }, p.userMessage('你好'), res.message, ...p.toolResults([{ id: res.calls[0].id, text: '列表' }])];
  await p.step({ system: '系统提示', messages: hist, tools: TOOLS, toolChoice: 'auto' });
  const sent = reqs.at(-1).body.messages;
  assert.equal(sent[0].role, 'system');
  assert.equal(sent[2].reasoning_content, undefined);
  assert.equal(sent[4].reasoning_content, seen.thinking);
  assert.equal(sent[5].role, 'tool');
  assert.ok(reqs.at(-1).body.stream_options, '没被拒的服务商照常要用量');

  const models = await p.listModels();
  assert.deepEqual(models.map(m => m.id), ['claude-opus-5-5', 'claude-sonnet-5-5', 'mock-chat']);
  const wrong = new OpenAIProvider({ apiKey: 'wrong-key-0000', baseURL: mock.url + '/v1', model: 'mock-chat', fetch });
  await assert.rejects(wrong.step({ system: 's', messages: [wrong.userMessage('x')], tools: TOOLS }), e => e.code === 'AUTH');
});

test('换服务商接着聊：之前的对话文字带过去，查阅过程不带', async t => {
  const mock = await startMock({ delay: 0 });
  t.after(() => mock.close());
  const { adv, idle } = harness({ name: 'adv-switch' });
  t.after(() => adv.dispose());
  adv.save({ consent: true, provider: 'anthropic', anthropic: { base: mock.url }, anthropicKey: KEY });
  const { chatId } = await adv.chat({ text: '第一问' });
  await idle(chatId);
  adv.save({ provider: 'openai', openai: { preset: 'custom', base: mock.url + '/v1', model: 'mock-chat' }, openaiKey: KEY });
  await adv.chat({ chatId, text: '第二问' });
  await idle(chatId);
  const c = adv.open(chatId);
  assert.equal(c.kind, 'openai');
  assert.equal(c.view.length, 4);
  assert.ok(c.view.every(v => v.role === 'user' || (v.done && !v.error)), JSON.stringify(c.view.at(-1).parts.at(-1)));
  const saved = JSON.parse(fs.readFileSync(path.join(TMP, 'adv-switch', 'chats', `${chatId}.json`), 'utf8'));
  assert.equal(saved.native[0].content.replace(/\s+/g, ''), '第一问');
  assert.equal(typeof saved.native[1].content, 'string', '上一轮的回答只带文字');
});

// ───────────────────────── 存储 ─────────────────────────

test('Key 加密保存：文件里没有明文，界面只看得到末四位；不能加密时只记在内存里', () => {
  const dir = path.join(TMP, 'store-a');
  const crypt = { available: () => true, encrypt: s => Buffer.from(`enc:${Buffer.from(s).toString('hex')}`), decrypt: b => Buffer.from(String(b).slice(4), 'hex').toString() };
  const key = fakeSecret('sk-ant-api03-', 40);
  const s1 = createStore({ root: dir, crypt });
  s1.setKey('anthropic|https://api.anthropic.com', key);
  const raw = fs.readFileSync(path.join(dir, 'keys.json'), 'utf8');
  assert.ok(!raw.includes(key) && !raw.includes(key.slice(-12)), '文件里没有 Key 的明文');
  assert.equal(createStore({ root: dir, crypt }).getKey('anthropic|https://api.anthropic.com'), key, '重开以后能解出来');
  assert.deepEqual(s1.keyTail('anthropic|https://api.anthropic.com'), { tail: key.slice(-4), memoryOnly: false });
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(dir, 'keys.json')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  }
  s1.setKey('anthropic|https://api.anthropic.com', '');
  assert.equal(s1.getKey('anthropic|https://api.anthropic.com'), '');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'keys.json'), 'utf8')).keys, {}, '「不再保存」以后文件里也没了');

  const dirB = path.join(TMP, 'store-b');
  const s2 = createStore({ root: dirB, crypt: { available: () => false } });
  const r = s2.setKey('openai|https://api.deepseek.com/v1', key);
  assert.ok(r.memoryOnly);
  assert.equal(s2.getKey('openai|https://api.deepseek.com/v1'), key);
  assert.ok(!fs.existsSync(path.join(dirB, 'keys.json')) || !fs.readFileSync(path.join(dirB, 'keys.json'), 'utf8').includes(key));
  assert.equal(createStore({ root: dirB, crypt: { available: () => false } }).getKey('openai|https://api.deepseek.com/v1'), '');

  // 对话文件名只认自己的格式，读不到别处的文件
  assert.throws(() => s1.readChat('../keys'), /对话编号不对/);
  assert.throws(() => s1.readChat('../../备份库/manifest'), /对话编号不对/);
  assert.equal(s1.readChat('c-abcdef-123456'), null, '格式对但不存在：读不到');
});

test('设置：默认值和乱填的值', () => {
  const d = normSettings({});
  assert.equal(d.provider, 'anthropic');
  assert.equal(d.anthropic.model, 'claude-opus-5-5');
  assert.equal(d.anthropic.depth, 'deep');
  assert.equal(d.openai.preset, 'deepseek');
  assert.equal(d.openai.model, 'deepseek-chat');
  assert.deepEqual(d.scope, { claude: true, codex: true, web: true, notes: true, includeDeleted: false, excludeProjects: [] });
  const x = normSettings({ provider: 'evil', anthropic: { depth: 'max', base: 'javascript:alert(1)' }, openai: { preset: 'nope', model: '' }, scope: { excludeProjects: 'x' } });
  assert.equal(x.provider, 'anthropic');
  assert.equal(x.anthropic.depth, 'deep');
  assert.equal(x.anthropic.base, 'https://api.anthropic.com');
  assert.equal(x.openai.preset, 'deepseek');
  assert.equal(x.openai.model, '', '用户清空了模型名就保持空');
  assert.deepEqual(x.scope.excludeProjects, []);
  assert.equal(normSettings({ openai: { base: 'file:///etc/passwd' } }).openai.base, 'https://api.deepseek.com/v1');

  // 在设置里填了不是网址的地址：保存、测试连接都直接报错，不会发请求
  const adv = createAdvisor({ dir: path.join(TMP, 'adv-url'), getDataDir: () => DATA, sandbox: true, fetch: () => { throw new Error('不该发请求'); } });
  try {
    assert.throws(() => adv.save({ openai: { base: 'javascript:alert(1)' } }), /http:\/\/ 或 https:\/\//);
    assert.throws(() => adv.save({ anthropic: { base: 'ftp://x.example' } }), /http:\/\/ 或 https:\/\//);
    return assert.rejects(adv.test({ provider: 'openai', base: 'file:///etc', key: 'k-12345678' }), e => e.code === 'CONFIG');
  } finally { adv.dispose(); }
});

// ───────────────────────── 铁律 ─────────────────────────

test('顾问的数据文件夹万一在备份库里面：什么都不写，直接停用', async () => {
  const inside = path.join(DATA, 'advisor');
  const adv = createAdvisor({ dir: inside, getDataDir: () => DATA, sandbox: true, fetch });
  try {
    assert.throws(() => adv.save({ consent: true, anthropicKey: KEY }), e => e.code === 'GUARD');
    await assert.rejects(adv.chat({ text: '你好' }), e => e.code === 'GUARD' || e.code === 'CONSENT');
    assert.ok(!fs.existsSync(inside), '备份库里没有多出文件夹');
  } finally { adv.dispose(); }
});

test('铁律：各种刁钻参数、完整对话、中途停止都跑过以后，备份库一个字节都没变', async t => {
  // 1. 直接调所有工具，带上各种刁钻参数
  const nasty = [
    ['list_projects', {}], ['list_sessions', { project: '../..', limit: 100, offset: 5 }], ['list_sessions', { since: '2020-01-01', until: '2099-12-31', title_contains: '"; DROP TABLE threads; --' }],
    ['read_session', { id: '../../../manifest.json' }], ['read_session', { id: 'cc-' + 'a'.repeat(300) }], ['read_session', { id: '/etc/passwd', part: 99 }],
    ['search', { query: '.* \\ ${} %00 ../../ 429' }], ['search', { query: 'SQLite', source: 'web' }], ['read_notes', {}], ['read_notes', { name: '../../../../../../etc/hosts' }],
  ];
  const ids = idsOf(L.listSessions(DATA, { includeDeleted: true }, { limit: 100 }).text);
  for (const id of ids) nasty.push(['read_session', { id }], ['read_session', { id, part: 2 }]);
  const run = { list_projects: L.listProjects, list_sessions: L.listSessions, read_session: L.readSession, search: L.search, read_notes: L.readNotes };
  for (const [name, args] of nasty) {
    try { run[name](DATA, { includeDeleted: true }, validate(name, args).args || {}); } catch (e) { assert.ok(e instanceof L.ToolError, `${name} 出了意料之外的错：${e.stack}`); }
  }
  L.catalog(DATA);

  // 2. 通过后台线程跑一整轮对话，再跑一轮中途停止
  const mock = await startMock({ delay: 2 });
  t.after(() => mock.close());
  const { adv, idle } = harness({ name: 'adv-final' });
  t.after(() => adv.dispose());
  adv.save({ consent: true, provider: 'anthropic', anthropic: { base: mock.url }, anthropicKey: KEY, scope: { includeDeleted: true } });
  const first = await adv.chat({ text: '全面盘点一下' });
  await idle(first.chatId);
  assert.ok(adv.open(first.chatId).view.at(-1).done);
  const second = await adv.chat({ chatId: first.chatId, text: '再详细点' });
  await sleep(30);
  adv.stop(second.chatId);
  await idle(second.chatId);
  await adv.projects();

  // 3. 核对
  const now = snapshot(FX);
  const added = Object.keys(now).filter(k => !(k in BEFORE));
  const removed = Object.keys(BEFORE).filter(k => !(k in now));
  const changed = Object.keys(BEFORE).filter(k => k in now && now[k] !== BEFORE[k]);
  assert.deepEqual({ added, removed, changed }, { added: [], removed: [], changed: [] }, '备份库被改动了');
  assert.ok(Object.keys(BEFORE).length > 50, '假备份库里文件够多，核对才有意义');
});
