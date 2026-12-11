'use strict';
// 数字资产顾问 · 查阅工具
// 顾问只有这 5 个工具，全部只读：列项目、列会话、读会话、搜索、读笔记。没有任何能写、能删、能执行命令的工具。
// 参数自己校验（模型给的参数不一定对）：不对就把错误当作工具结果还给模型，让它改了再查，不会崩。

const SOURCE = {
  type: 'string', enum: ['claude_code', 'codex', 'web'],
  description: '只看某一类：claude_code（Claude Code 会话）、codex（Codex 会话）、web（从网页分享链接导出的 ChatGPT / Claude 对话）',
};
const date = d => ({ type: 'string', description: `${d}，格式 YYYY-MM-DD（也可以只写 YYYY-MM）` });
const PROJECT = { type: 'string', description: '项目名（list_projects 列出的名字，也可以只写一部分）' };

const TOOLS = [
  {
    name: 'list_projects',
    description: '列出备份库里的所有项目：每个项目有多少条会话、时间范围、用的是哪类 AI 工具。想先了解全貌、或者不确定项目名怎么写时用。',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'list_sessions',
    description: '按条件列出会话（从新到旧）：标题、id、项目、时间、正文大小。用来挑出值得细读的会话；拿到 id 以后用 read_session 读正文。',
    input_schema: {
      type: 'object',
      properties: {
        project: PROJECT, source: SOURCE,
        since: date('只看这一天及以后还有活动的会话'), until: date('只看这一天及以前开始的会话'),
        title_contains: { type: 'string', description: '标题里包含这段文字' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '最多列多少条，默认 30' },
        offset: { type: 'integer', minimum: 0, description: '跳过前面多少条，用来翻页' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'read_session',
    description: '读一条会话的正文：用户和 AI 各说了什么（工具调用只留名字，特别长的消息只留开头和结尾）。长会话分成几部分，用 part 往后读。',
    input_schema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '会话 id（list_sessions 或 search 结果里 id= 后面那一段）' },
        part: { type: 'integer', minimum: 1, description: '读第几部分，默认 1' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'search',
    description: '在所有会话的正文里搜关键词（不区分大小写；多个词用空格隔开，表示同一条消息里都要出现）。返回命中的会话和片段，从新到旧。找具体的问题、技术、报错、做过的决定时用。中英文说法不同时可以各搜一次。',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '关键词' },
        project: PROJECT, source: SOURCE,
        since: date('只看这一天及以后还有活动的会话'), until: date('只看这一天及以前开始的会话'),
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '最多列多少条会话，默认 20' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_notes',
    description: '读用户留给 AI 的规则和记忆：全局规则（CLAUDE.md、AGENTS.md）和各个项目的记忆文件，能看出用户的工作方式和偏好。不带 name 先列出清单，再带 name 读某一份。',
    input_schema: {
      type: 'object',
      properties: { name: { type: 'string', description: '笔记的 name（先不带参数调用一次拿到清单）' } },
      additionalProperties: false,
    },
  },
];
const BY_NAME = new Map(TOOLS.map(t => [t.name, t]));

/** 校验模型给的参数。返回 { args } 或 { error }（中文，会原样还给模型）。 */
function validate(name, input) {
  const def = BY_NAME.get(name);
  if (!def) return { error: `没有叫「${name}」的工具。能用的只有：${TOOLS.map(t => t.name).join('、')}。` };
  if (input === undefined || input === null || input === '') input = {};
  if (typeof input === 'string') { try { input = JSON.parse(input); } catch { return { error: '参数不是合法的 JSON。' }; } }
  if (typeof input !== 'object' || Array.isArray(input)) return { error: '参数要是一个对象。' };
  const args = {};
  for (const [k, s] of Object.entries(def.input_schema.properties)) {
    let v = input[k];
    if (v === undefined || v === null || v === '') continue;
    if (s.type === 'integer') {
      if (typeof v === 'string' && /^\s*-?\d+\s*$/.test(v)) v = Number(v);
      if (!Number.isInteger(v)) return { error: `参数 ${k} 要是整数。` };
      if (s.minimum !== undefined && v < s.minimum) return { error: `参数 ${k} 不能小于 ${s.minimum}。` };
      if (s.maximum !== undefined && v > s.maximum) v = s.maximum;
    } else if (s.type === 'string') {
      if (typeof v === 'number' || typeof v === 'boolean') v = String(v);
      if (typeof v !== 'string') return { error: `参数 ${k} 要是文字。` };
      v = v.trim().slice(0, 300);
      if (!v) continue;
      if (s.enum && !s.enum.includes(v)) return { error: `参数 ${k} 只能是：${s.enum.join('、')}。` };
    }
    args[k] = v;
  }
  for (const r of def.input_schema.required || []) if (args[r] === undefined) return { error: `缺少参数 ${r}。` };
  return { args };
}

const SRC_NAME = { claude_code: 'Claude Code', codex: 'Codex', web: '网页对话' };
const short = (s, n = 24) => { s = String(s || ''); return s.length > n ? s.slice(0, n) + '…' : s; };
function filters(a) {
  const f = [];
  if (a.project) f.push(`项目：${short(a.project, 16)}`);
  if (a.source) f.push(SRC_NAME[a.source]);
  if (a.since && a.until) f.push(`${a.since} ~ ${a.until}`);
  else if (a.since) f.push(`${a.since} 起`);
  else if (a.until) f.push(`${a.until} 前`);
  if (a.title_contains) f.push(`标题含「${short(a.title_contains, 12)}」`);
  if (a.offset) f.push(`第 ${a.offset + 1} 条起`);
  return f.length ? `（${f.join('，')}）` : '';
}

/** 界面上这一步显示什么：查之前（info 为空）和查完以后。 */
function label(name, args = {}, info = null) {
  switch (name) {
    case 'list_projects': return info ? `列出所有项目，共 ${info.count} 个` : '列出所有项目';
    case 'list_sessions': return `列出会话${filters(args)}${info ? `，找到 ${info.count} 条` : ''}`;
    case 'read_session': {
      const t = info && info.title ? `《${short(info.title, 28)}》` : '一条会话';
      return `读${t}${info && info.parts > 1 ? `第 ${info.part}/${info.parts} 部分` : ''}`;
    }
    case 'search': {
      const q = `搜索「${short(args.query, 20)}」${filters(args)}`;
      if (!info) return q;
      return info.sessions ? `${q}，${info.sessions} 条会话里有 ${info.places} 处` : `${q}，没找到`;
    }
    case 'read_notes':
      if (!args.name) return info ? `看笔记清单，共 ${info.count} 份` : '看笔记清单';
      return info && info.label ? `读笔记《${short(info.label, 30)}》` : '读一份笔记';
    default: return name;
  }
}

module.exports = { TOOLS, validate, label };
