'use strict';
// 数字资产顾问 · 接 OpenAI 兼容接口（DeepSeek、通义千问、Kimi、智谱、豆包、硅基流动、OpenAI、OpenRouter、本机 Ollama……）
// 自己发请求、自己解析流式返回（SSE）：文字、思考内容（reasoning_content / reasoning）、分段到达的 tool_calls、用量。

const { AdvisorError, byStatus, describe } = require('./errors');

function normBase(u) {
  return String(u || '').trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '').replace(/\/models$/, '');
}

function toolDefs(tools) {
  return tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } }));
}

/** 发出去的历史：只有本轮（最后一句用户的话之后）带工具调用的回答保留思考内容（DeepSeek、Kimi 的思考模式要求），更早的去掉。 */
function outgoing(messages, keepReasoning) {
  let lastUser = -1;
  messages.forEach((m, i) => { if (m.role === 'user') lastUser = i; });
  return messages.map((m, i) => {
    if (m.role !== 'assistant' || m.reasoning_content === undefined) return m;
    if (keepReasoning && i > lastUser && m.tool_calls) return m;
    const { reasoning_content, ...rest } = m; // eslint-disable-line no-unused-vars
    return rest;
  });
}

function parseArgs(s) {
  if (s && typeof s === 'object') return s;
  const t = String(s || '').trim();
  if (!t) return {};
  try { return JSON.parse(t); } catch { return t; } // 解析不了就原样交给参数校验，它会告诉模型参数不对
}

class OpenAIProvider {
  constructor({ apiKey, baseURL, model, fetch }) {
    this.kind = 'openai';
    this.base = normBase(baseURL);
    this.model = String(model || '').trim();
    this.key = apiKey || '';
    this.fetch = fetch;
  }

  userMessage(text) { return { role: 'user', content: text }; }
  assistantNote(text) { return { role: 'assistant', content: text }; }
  toolResults(results, note = '') {
    return results.map((r, i) => ({
      role: 'tool', tool_call_id: r.id,
      content: (r.error ? '【出错】' : '') + r.text + (note && i === results.length - 1 ? `\n\n${note}` : ''),
    }));
  }

  headers() {
    const h = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
    if (this.key) h.Authorization = `Bearer ${this.key}`;
    return h;
  }

  async request(pathname, init) {
    if (!this.base) throw new AdvisorError('还没有填接口地址。', 'CONFIG');
    try { return await this.fetch(this.base + pathname, { ...init, headers: this.headers() }); } catch (e) { throw describe(e); }
  }

  async step({ system, messages, tools, toolChoice, signal, on = {} }) {
    if (!this.model) throw new AdvisorError('还没有填模型名。请到「模型设置」里填，或者点「获取模型列表」选一个。', 'CONFIG');
    const body = {
      model: this.model, stream: true, stream_options: { include_usage: true },
      messages: [{ role: 'system', content: system }, ...outgoing(messages, true)],
      tools: toolDefs(tools), tool_choice: toolChoice === 'none' ? 'none' : 'auto',
    };
    // 有的服务商不认识某个参数会报 400：去掉那个参数再试（最多试 3 次）
    let res;
    for (let tries = 0; ; tries++) {
      res = await this.request('/chat/completions', { method: 'POST', body: JSON.stringify(body), signal });
      if (res.ok) break;
      const text = await res.text().catch(() => '');
      if (res.status === 400 && tries < 3) {
        if (body.stream_options && /stream_options|include_usage/i.test(text)) { delete body.stream_options; continue; }
        if (/reasoning_content/i.test(text) && body.messages.some(m => m.reasoning_content !== undefined)) {
          body.messages = [body.messages[0], ...outgoing(messages, false)]; continue;
        }
        if (body.tool_choice && /tool_choice/i.test(text)) { delete body.tool_choice; continue; }
      }
      throw byStatus(res.status, text);
    }
    try { return await this.read(res, on); } catch (e) { throw describe(e); }
  }

  async read(res, on) {
    let text = '', reasoning = '', reasoningField = '', finish = null, usage = null, model = '';
    const calls = [];
    const handle = j => {
      if (!j || typeof j !== 'object') return;
      if (j.error) throw new AdvisorError(`服务商报错：${(j.error && j.error.message) || JSON.stringify(j.error)}`, 'STREAM');
      if (j.model) model = j.model;
      if (j.usage) usage = j.usage;
      const ch = Array.isArray(j.choices) ? j.choices[0] : null;
      if (!ch) return;
      const d = ch.delta || ch.message || {};
      if (typeof d.content === 'string' && d.content) { text += d.content; if (on.text) on.text(d.content); }
      for (const f of ['reasoning_content', 'reasoning']) {
        if (typeof d[f] === 'string' && d[f]) { reasoning += d[f]; reasoningField = reasoningField || f; if (on.thinking) on.thinking(d[f]); break; }
      }
      for (const tc of Array.isArray(d.tool_calls) ? d.tool_calls : []) {
        let c = Number.isInteger(tc.index) ? calls[tc.index] : tc.id ? calls.find(x => x.id === tc.id) : calls[calls.length - 1];
        if (!c) {
          c = { id: '', name: '', args: '' };
          if (Number.isInteger(tc.index)) calls[tc.index] = c; else calls.push(c);
        }
        if (tc.id) c.id = tc.id;
        const fn = tc.function || {};
        if (fn.name) { if (!c.name && on.toolStart) on.toolStart(fn.name); c.name = fn.name; }
        if (fn.arguments !== undefined && fn.arguments !== null) c.args += typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments);
      }
      if (ch.finish_reason) finish = ch.finish_reason;
    };

    const type = String(res.headers.get('content-type') || '');
    if (/application\/json/i.test(type)) {
      handle(await res.json()); // 服务商没按流式返回
    } else {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      const line = l => {
        l = l.replace(/\r$/, '');
        if (!l.startsWith('data:')) return;
        const data = l.slice(5).trim();
        if (!data || data === '[DONE]') return;
        let j;
        try { j = JSON.parse(data); } catch { return; }
        handle(j);
      };
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) { line(buf.slice(0, i)); buf = buf.slice(i + 1); }
      }
      buf += dec.decode();
      if (buf) line(buf);
    }

    const list = calls.filter(c => c && c.name).map((c, i) => ({ ...c, id: c.id || `call_${Date.now().toString(36)}_${i}` }));
    const message = { role: 'assistant', content: text };
    if (list.length) message.tool_calls = list.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.args || '{}' } }));
    if (reasoningField === 'reasoning_content' && reasoning) message.reasoning_content = reasoning;
    const u = usage || {};
    const cached = (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || u.prompt_cache_hit_tokens || 0;
    return {
      message, text,
      calls: list.map(c => ({ id: c.id, name: c.name, input: parseArgs(c.args) })),
      stop: finish === 'content_filter' ? 'refusal' : finish === 'length' ? 'max_tokens' : list.length ? 'tool_use' : 'end',
      usage: { input: u.prompt_tokens || u.input_tokens || 0, output: u.completion_tokens || u.output_tokens || 0, cached },
      model: model || this.model,
    };
  }

  async listModels() {
    const res = await this.request('/models', { method: 'GET' });
    if (!res.ok) throw byStatus(res.status, await res.text().catch(() => ''));
    let j;
    try { j = await res.json(); } catch { throw new AdvisorError('模型列表的格式看不懂。', 'BAD_RESPONSE'); }
    const arr = Array.isArray(j) ? j : Array.isArray(j.data) ? j.data : Array.isArray(j.models) ? j.models : [];
    return arr.map(m => (typeof m === 'string' ? { id: m, name: m } : { id: m.id || m.name || m.model, name: m.name || m.id || m.model }))
      .filter(m => m.id).sort((a, b) => String(a.id).localeCompare(String(b.id)));
  }
}

module.exports = { OpenAIProvider, normBase };
