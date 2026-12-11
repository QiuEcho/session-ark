'use strict';
// 开发、测试用：本机的假模型服务，只监听 127.0.0.1，不联网、不花钱。
//   node tools/mock-llm.js [端口，默认随机] [每段文字间隔毫秒，默认 15]   开起来以后按 Ctrl+C 关掉
// 同时假装两种接口：
//   Claude（Anthropic）：POST /v1/messages（流式 SSE）、GET /v1/models
//   OpenAI 兼容：        POST /v1/chat/completions（流式 SSE）、GET /v1/models
// 回答按「剧本」走（brain）：默认剧本先列会话、读一条、搜一下，再给一份带标题、列表、表格的建议。测试里可以换剧本。

const http = require('http');

const KEY = 'mock-key-0000';
const FINAL = `## 结论先说
你最近三个月主要在做 **网店发货工具** 和 **问卷调查网站**，节奏稳定，但同一类问题（接口限流、登录状态失效）在不同项目里反复出现。

## 做得好的
- 改完就跑测试，返工少（出处：《订单接口限流》2026-11-23）
- 需求描述越来越具体，常带上复现步骤

## 可以改进的
1. 把「限流 + 重试」做成自己的小工具库，下个项目直接复用
2. 每个项目留一份记忆文件，记下部署和测试命令

| 项目 | 进展 | 建议 |
| --- | --- | --- |
| 网店发货工具 | 稳定运行 | 补自动化测试 |
| 问卷调查网站 | 改版中 | 先做手机端 |

参考链接 [官网](https://example.com) 只显示文字，不能点；图片 ![图](https://example.com/a.png) 也不会加载。

\`\`\`bash
npm test
\`\`\``;

/** 默认剧本：ctx = { user: 最后一句用户的话, results: 这一轮已有的工具结果（文字）, tools: 请求里的工具名, forced: 是否不许再调工具 } */
function demoBrain(ctx) {
  const n = ctx.results.length;
  if (ctx.forced || !ctx.tools.length) return { thinking: '不能再查了，直接总结。', text: FINAL };
  if (n === 0) return { thinking: '先看看最近有哪些会话，挑几条重点读。', text: '我先看看你最近的会话。', tool: { name: 'list_sessions', input: { limit: 5 } } };
  if (n === 1) {
    const id = (/id=(\S+)/.exec(ctx.results[0]) || [])[1] || 'cc-unknown';
    return { thinking: '这条看起来有代表性，读一下正文。', tool: { name: 'read_session', input: { id } } };
  }
  if (n === 2) return { thinking: '再搜一下同类问题出现过几次。', tool: { name: 'search', input: { query: '429' } } };
  return { thinking: '信息够了，整理成建议。', text: FINAL };
}

const textOf = c => (typeof c === 'string' ? c : Array.isArray(c) ? c.map(b => (b && (b.text || (typeof b.content === 'string' ? b.content : '') || '')) || '').join('\n') : '');

/** Claude 格式的请求 → 剧本的输入 */
function ctxFromAnthropic(body) {
  const msgs = body.messages || [];
  let lastUser = -1;
  msgs.forEach((m, i) => { if (m.role === 'user' && Array.isArray(m.content) ? m.content.some(b => b.type === 'text') && !m.content.some(b => b.type === 'tool_result') : m.role === 'user') lastUser = i; });
  const results = [];
  for (const m of msgs.slice(lastUser + 1)) for (const b of Array.isArray(m.content) ? m.content : []) if (b.type === 'tool_result') results.push(textOf(b.content));
  return { user: lastUser >= 0 ? textOf(msgs[lastUser].content) : '', results, tools: (body.tools || []).map(t => t.name), forced: !!(body.tool_choice && body.tool_choice.type === 'none') };
}
function ctxFromOpenAI(body) {
  const msgs = body.messages || [];
  let lastUser = -1;
  msgs.forEach((m, i) => { if (m.role === 'user') lastUser = i; });
  const results = msgs.slice(lastUser + 1).filter(m => m.role === 'tool').map(m => textOf(m.content));
  return { user: lastUser >= 0 ? textOf(msgs[lastUser].content) : '', results, tools: (body.tools || []).map(t => t.function && t.function.name), forced: body.tool_choice === 'none' };
}

function chunks(s, n = 12) { const out = []; for (let i = 0; i < s.length; i += n) out.push(s.slice(i, i + n)); return out; }
const sleep = ms => new Promise(r => setTimeout(r, ms));

function startMock({ port = 0, key = KEY, brain = demoBrain, delay = 15, onRequest = () => {}, models = ['claude-opus-5-5', 'claude-sonnet-5-5', 'mock-chat'] } = {}) {
  let seq = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', async () => {
      const url = req.url.split('?')[0];
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { /* 不是 JSON */ }
      const rec = { method: req.method, url, headers: req.headers, body };
      onRequest(rec);
      const auth = req.headers['x-api-key'] === key || req.headers.authorization === `Bearer ${key}`;
      const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (!auth) return json(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
      if (req.method === 'GET' && /\/models$/.test(url)) {
        return json(200, { data: models.map(id => ({ type: 'model', id, display_name: id, created_at: '2026-01-01T00:00:00Z', object: 'model' })), has_more: false, first_id: models[0], last_id: models[models.length - 1] });
      }
      const anthropic = req.method === 'POST' && /\/v1\/messages$/.test(url);
      const openai = req.method === 'POST' && /\/chat\/completions$/.test(url);
      if (!anthropic && !openai) return json(404, { error: { message: 'not found' } });
      let plan;
      try { plan = await brain(anthropic ? ctxFromAnthropic(body) : ctxFromOpenAI(body), rec); } catch (e) { return json(500, { error: { message: String(e.message) } }); }
      if (plan && plan.status) return json(plan.status, plan.body || { error: { message: 'mock error' } });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      let closed = false;
      res.on('close', () => { closed = true; });
      const wait = () => sleep(plan.delay !== undefined ? plan.delay : delay);
      const id = ++seq;
      if (anthropic) {
        const ev = (type, data) => { if (!closed) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`); };
        ev('message_start', { message: { id: `msg_mock_${id}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null,
          usage: { input_tokens: 1200, output_tokens: 1, cache_read_input_tokens: id > 1 ? 900 : 0, cache_creation_input_tokens: 0 } } });
        let i = 0;
        if (plan.thinking) {
          ev('content_block_start', { index: i, content_block: { type: 'thinking', thinking: '', signature: '' } });
          for (const c of chunks(plan.thinking)) { ev('content_block_delta', { index: i, delta: { type: 'thinking_delta', thinking: c } }); await wait(); }
          ev('content_block_delta', { index: i, delta: { type: 'signature_delta', signature: `sig-${id}-${plan.thinking.length}` } });
          ev('content_block_stop', { index: i }); i++;
        }
        if (plan.text) {
          ev('content_block_start', { index: i, content_block: { type: 'text', text: '' } });
          for (const c of chunks(plan.text)) { ev('content_block_delta', { index: i, delta: { type: 'text_delta', text: c } }); await wait(); if (closed) return; }
          ev('content_block_stop', { index: i }); i++;
        }
        if (plan.tool) {
          ev('content_block_start', { index: i, content_block: { type: 'tool_use', id: `toolu_mock_${id}`, name: plan.tool.name, input: {} } });
          for (const c of chunks(JSON.stringify(plan.tool.input), 8)) { ev('content_block_delta', { index: i, delta: { type: 'input_json_delta', partial_json: c } }); await wait(); }
          ev('content_block_stop', { index: i }); i++;
        }
        ev('message_delta', { delta: { stop_reason: plan.stop || (plan.tool ? 'tool_use' : 'end_turn'), stop_sequence: null }, usage: { output_tokens: 80 + (plan.text || '').length } });
        ev('message_stop', {});
      } else {
        const send = obj => { if (!closed) res.write(`data: ${JSON.stringify({ id: `chatcmpl-${id}`, object: 'chat.completion.chunk', model: body.model, ...obj })}\n\n`); };
        send({ choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });
        if (plan.thinking) for (const c of chunks(plan.thinking)) { send({ choices: [{ index: 0, delta: { reasoning_content: c } }] }); await wait(); }
        if (plan.text) for (const c of chunks(plan.text)) { send({ choices: [{ index: 0, delta: { content: c } }] }); await wait(); if (closed) return; }
        if (plan.tool) {
          send({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: `call_${id}`, type: 'function', function: { name: plan.tool.name, arguments: '' } }] } }] });
          for (const c of chunks(JSON.stringify(plan.tool.input), 8)) { send({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: c } }] } }] }); await wait(); }
        }
        send({ choices: [{ index: 0, delta: {}, finish_reason: plan.stop || (plan.tool ? 'tool_calls' : 'stop') }] });
        if (body.stream_options && body.stream_options.include_usage) send({ choices: [], usage: { prompt_tokens: 1500, completion_tokens: 90, total_tokens: 1590, prompt_tokens_details: { cached_tokens: id > 1 ? 1000 : 0 } } });
        if (!closed) res.write('data: [DONE]\n\n');
      }
      if (!closed) res.end();
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const p = server.address().port;
      resolve({ server, port: p, url: `http://127.0.0.1:${p}`, key, close: () => new Promise(r => { server.closeAllConnections && server.closeAllConnections(); server.close(() => r()); }) });
    });
  });
}

module.exports = { startMock, demoBrain, KEY, FINAL };

if (require.main === module) {
  startMock({ port: Number(process.argv[2]) || 0, delay: Number(process.argv[3]) || 15 }).then(m => {
    console.log(`假模型服务已开：${m.url}（Key：${m.key}）`);
    console.log(`  Claude 接口地址填 ${m.url}，OpenAI 兼容接口地址填 ${m.url}/v1。按 Ctrl+C 关掉。`);
    const quit = () => m.close().then(() => process.exit(0));
    process.on('SIGINT', quit); process.on('SIGTERM', quit);
  });
}
