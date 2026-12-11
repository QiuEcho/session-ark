'use strict';
// 数字资产顾问 · 接 Claude（官方 @anthropic-ai/sdk）
//
// 做法：client.messages.stream() 一边生成一边推给界面，finalMessage() 拿完整回答（含思考块），原样追加进历史。
// 只发已知新模型认识的参数：adaptive 思考 + 思考摘要、effort；老模型、不认识的模型名（中转站）只发最基本的。
// 只在官方地址上用：顶层自动缓存、工具参数边生成边传（eager_input_streaming）、被安全规则拒绝时自动换备用模型（fallbacks）。
// 中转地址：缓存标记放在 system 上；Key 同时放在 X-Api-Key 里（新版 SDK 默认只发 Authorization: Bearer，有些中转只认 X-Api-Key）。

const SDK = require('@anthropic-ai/sdk');
const { describe } = require('./errors');

const OFFICIAL = 'https://api.anthropic.com';
const DEFAULT_MODEL = 'claude-opus-5-5';
// 支持 adaptive 思考和 effort 的模型：Opus / Sonnet 4.6 以后、Haiku 5 以后、Fable、Mythos
const NEW_MODEL = /^claude-(?:opus-(?:4-[6-9]|[5-9])|sonnet-(?:4-[6-9]|[5-9])|haiku-[5-9]|fable|mythos)/;
// 支持服务端「被拒绝时换备用模型」的模型（Haiku 5.5 没有，不能发）
const FALLBACK_MODEL = /^claude-(?:opus-5(?:-5)?|sonnet-5-5|fable-5-[12]|mythos-5-[12])$/;
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

function normBase(u) {
  let s = String(u || '').trim().replace(/\/+$/, '');
  if (!s) s = OFFICIAL;
  return s.replace(/\/v1(?:\/messages)?$/, '');
}
function isOfficial(base) { try { return new URL(base).hostname === 'api.anthropic.com'; } catch { return false; } }
function maxTokens(m) { return NEW_MODEL.test(m) ? 64000 : /^claude-(?:opus|sonnet|haiku)-4/.test(m) ? 32000 : 8192; }

/** 换模型后（中途被拒绝换了备用模型）：最后一个 fallback 块之前的思考块、工具调用不能再发回去，只留文字和 fallback 块。 */
function afterFallback(content) {
  let last = -1;
  content.forEach((b, i) => { if (b && b.type === 'fallback') last = i; });
  if (last < 0) return content;
  return content.filter((b, i) => i >= last || (b && (b.type === 'text' || b.type === 'fallback')));
}

function sumUsage(u) {
  const its = Array.isArray(u && u.iterations) && u.iterations.length ? u.iterations : [u || {}];
  const out = { input: 0, output: 0, cached: 0 };
  for (const x of its) {
    out.input += (x.input_tokens || 0) + (x.cache_read_input_tokens || 0) + (x.cache_creation_input_tokens || 0);
    out.cached += x.cache_read_input_tokens || 0;
    out.output += x.output_tokens || 0;
  }
  return out;
}

class AnthropicProvider {
  constructor({ apiKey, baseURL, model, depth, fetch }) {
    this.kind = 'anthropic';
    this.base = normBase(baseURL);
    this.official = isOfficial(this.base);
    this.model = String(model || '').trim() || DEFAULT_MODEL;
    this.depth = depth === 'standard' ? 'standard' : 'deep';
    this.client = new SDK.Anthropic({
      apiKey, baseURL: this.base, fetch, maxRetries: 2, logLevel: 'off', openTelemetry: false,
      ...(this.official ? {} : { defaultHeaders: { 'x-api-key': apiKey } }),
    });
  }

  get usesFallbacks() { return this.official && FALLBACK_MODEL.test(this.model); }

  userMessage(text) { return { role: 'user', content: [{ type: 'text', text }] }; }
  assistantNote(text) { return { role: 'assistant', content: [{ type: 'text', text }] }; }
  /** results: [{ id, text, error }]；note：附在后面的一句提示（比如查阅次数到上限）。 */
  toolResults(results, note = '') {
    const content = results.map(r => ({ type: 'tool_result', tool_use_id: r.id, content: r.text, ...(r.error ? { is_error: true } : {}) }));
    if (note) content.push({ type: 'text', text: note });
    return [{ role: 'user', content }];
  }

  params({ system, messages, tools, toolChoice }) {
    const m = this.model;
    // 历史里的 fallback 块只有带 beta 的请求认识；换成别的模型/地址继续聊时去掉（只影响这次发出去的内容，历史不改）
    const msgs = this.usesFallbacks ? messages
      : messages.map(x => (Array.isArray(x.content) && x.content.some(b => b && b.type === 'fallback') ? { ...x, content: x.content.filter(b => b.type !== 'fallback') } : x));
    const p = {
      model: m, max_tokens: maxTokens(m), system: [{ type: 'text', text: system }], messages: msgs,
      tools: tools.map(t => (this.official ? { ...t, eager_input_streaming: true } : t)),
    };
    if (this.official) p.cache_control = { type: 'ephemeral' };
    else p.system[0].cache_control = { type: 'ephemeral' };
    if (NEW_MODEL.test(m)) {
      p.thinking = { type: 'adaptive', display: 'summarized' };
      p.output_config = { effort: this.depth === 'standard' ? 'medium' : 'high' };
    }
    if (toolChoice === 'none') p.tool_choice = { type: 'none' };
    return p;
  }

  /** 跑一步。on：{ text(d), thinking(d), toolStart(name) }。返回 { message, text, calls, stop, usage, model }。 */
  async step({ system, messages, tools, toolChoice, signal, on = {} }) {
    const p = this.params({ system, messages, tools, toolChoice });
    let msg;
    try {
      const stream = this.usesFallbacks
        ? this.client.beta.messages.stream({ ...p, betas: [FALLBACK_BETA], fallbacks: 'default' }, { signal })
        : this.client.messages.stream(p, { signal });
      if (on.text) stream.on('text', d => on.text(d));
      if (on.thinking) stream.on('thinking', d => on.thinking(d));
      stream.on('streamEvent', ev => {
        const b = ev && ev.type === 'content_block_start' ? ev.content_block : null;
        if (b && b.type === 'tool_use' && on.toolStart) on.toolStart(b.name);
        if (b && b.type === 'fallback' && on.fallback) on.fallback(b);
      });
      msg = await stream.finalMessage();
    } catch (e) { throw describe(e); }
    const stop = msg.stop_reason;
    const content = afterFallback(Array.isArray(msg.content) ? msg.content : []);
    const calls = content.filter(b => b.type === 'tool_use').map(b => ({ id: b.id, name: b.name, input: b.input }));
    return {
      message: { role: 'assistant', content },
      text: content.filter(b => b.type === 'text').map(b => b.text).join(''),
      calls: stop === 'refusal' ? [] : calls,
      stop: stop === 'refusal' ? 'refusal' : stop === 'max_tokens' ? 'max_tokens' : calls.length ? 'tool_use' : 'end',
      usage: sumUsage(msg.usage),
      model: msg.model || this.model,
    };
  }

  async listModels() {
    const out = [];
    try {
      for await (const m of this.client.models.list({ limit: 100 })) out.push({ id: m.id, name: m.display_name || m.id });
    } catch (e) { throw describe(e); }
    return out;
  }
}

module.exports = { AnthropicProvider, DEFAULT_MODEL, OFFICIAL, normBase, isOfficial, afterFallback, NEW_MODEL };
