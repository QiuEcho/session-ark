'use strict';
// 网页导出的测试：认链接、整理两家的数据格式、存文件（不覆盖、不重复）。用的是编造的数据，不联网。
// 真正打开分享页的部分要联网，用 tools/try-share.js 手动试。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const W = require('../src/webexport');

test('认出两家的分享链接，别的链接不认', () => {
  assert.equal(W.detect('https://chatgpt.com/share/00000000-0000-4000-8000-0000000000a1').site, 'chatgpt');
  assert.equal(W.detect(' https://chat.openai.com/share/00000000-0000-4000-8000-0000000000a1/ ').url, 'https://chatgpt.com/share/00000000-0000-4000-8000-0000000000a1');
  assert.equal(W.detect('https://claude.ai/share/00000000-0000-4000-8000-0000000000b2').id, '00000000-0000-4000-8000-0000000000b2');
  for (const bad of ['', 'hello', 'http://claude.ai/share/00000000-0000-4000', 'https://claude.ai/chat/00000000-0000-4000-8000',
    'https://evil.com/share/00000000-0000-4000', 'https://claude.ai.evil.com/share/00000000-0000', 'https://chatgpt.com/c/00000000-0000'])
    assert.equal(W.detect(bad), null, bad);
});

test('ChatGPT 新版分享页的数据：上传的文件标出来，空消息去掉', () => {
  const c = W.normalize('chatgpt', { format: 'octane', title: '测试对话', sharedContent: { originalCreatedAt: 1700000000000.9 },
    messages: [{ role: 'user', content: '你好' }, { role: 'assistant', content: '**你好**，有什么可以帮你？' },
      { role: 'user', content: '', maskedUploads: ['file'] }, { role: 'assistant', content: '' }, { role: 'user', content: '谢谢' }] });
  assert.equal(c.title, '测试对话');
  assert.equal(c.created, 1700000000001);
  assert.deepEqual(c.messages.map(m => m.role), ['user', 'assistant', 'user', 'user']);
  assert.match(c.messages[2].text, /上传了 1 个文件/);
});

test('ChatGPT 旧版分享页的数据（mapping）：只取当前分支，跳过系统和工具消息', () => {
  const msg = (id, role, text, parent, t) => ({ id, parent, children: [], message: { author: { role }, content: { content_type: 'text', parts: [text] }, create_time: t } });
  const mapping = { a: msg('a', 'system', 'sys', null, 1), b: msg('b', 'user', '问', 'a', 2), c: msg('c', 'tool', '搜索结果', 'b', 3), d: msg('d', 'assistant', '答', 'c', 4), x: msg('x', 'assistant', '另一个分支', 'b', 5) };
  const c = W.normalize('chatgpt', { title: '旧版', mapping, current_node: 'd', create_time: 10 });
  assert.deepEqual(c.messages.map(m => m.text), ['问', '答']);
  assert.equal(c.created, 10000);
});

test('Claude 分享的数据：文字、作品、附件名；思考过程不导出', () => {
  const c = W.normalize('claude', { snapshot_name: 'Claude 测试', created_at: '2025-01-01T00:00:00Z', chat_messages: [
    { sender: 'human', created_at: '2025-01-01T00:00:00Z', content: [{ type: 'text', text: '写个诗' }], files: [{ file_name: '草稿.txt' }] },
    { sender: 'assistant', created_at: '2025-01-01T00:01:00Z', content: [{ type: 'thinking', thinking: '想一想' }, { type: 'text', text: '好的' },
      { type: 'tool_use', name: 'artifacts', input: { title: '小诗', content: '春眠不觉晓' } }] },
    { sender: 'assistant', content: [], text: '' }] });
  assert.equal(c.title, 'Claude 测试');
  assert.equal(c.messages.length, 2);
  assert.match(c.messages[0].text, /附件：草稿\.txt/);
  assert.doesNotMatch(c.messages[1].text, /想一想/);
  assert.match(c.messages[1].text, /小诗[\s\S]*春眠不觉晓/);
  const md = W.toMarkdown('claude', 'https://claude.ai/share/x', c, Date.parse('2026-12-09T02:00:00Z'));
  assert.match(md, /^# Claude 测试/);
  assert.match(md, /## 我 · /);
  assert.match(md, /## Claude · /);
});

test('存文件：不覆盖、内容没变不重复存、变了另存一份', () => {
  const dir = fs.mkdtempSync(path.join(__dirname, '沙盒-web-'));
  try {
    const got = { site: 'claude', id: 'abc12345', url: 'https://claude.ai/share/abc12345',
      raw: { snapshot_name: '同/名:标题', chat_messages: [{ sender: 'human', content: [{ type: 'text', text: '一' }] }] } };
    const a = W.save(dir, got, Date.parse('2026-12-09T02:00:00'));
    assert.ok(fs.existsSync(a.md) && fs.existsSync(a.json));
    assert.equal(path.basename(a.md), '2026-12-09 同_名_标题.md');
    assert.equal(path.basename(path.dirname(a.md)), 'Claude');
    const before = fs.readFileSync(a.md, 'utf8');
    const b = W.save(dir, got, Date.parse('2026-12-09T03:00:00'));
    assert.equal(b.skipped, true);
    assert.equal(fs.readdirSync(path.dirname(a.md)).length, 2, '内容没变，不多存文件');
    got.raw.chat_messages.push({ sender: 'assistant', content: [{ type: 'text', text: '二' }] });
    const c = W.save(dir, got, Date.parse('2026-12-09T04:00:00'));
    assert.equal(path.basename(c.md), '2026-12-09 同_名_标题 (2).md');
    assert.equal(c.again, true);
    assert.equal(fs.readFileSync(a.md, 'utf8'), before, '旧文件一个字都不变');
    const L = W.list(dir);
    assert.equal(L.length, 2);
    assert.equal(L[0].md, c.md);
    assert.equal(L[0].messages, 2);
    assert.throws(() => W.save(dir, { ...got, id: 'empty123', raw: { chat_messages: [] } }), e => e.code === 'EMPTY');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('存文件：同名的 .json 还在（.md 被挪走了）也不覆盖；记录文件坏了改名留着', () => {
  const dir = fs.mkdtempSync(path.join(__dirname, '沙盒-web-'));
  try {
    const got = { site: 'chatgpt', id: 'gpt12345', url: 'https://chatgpt.com/share/gpt12345',
      raw: { format: 'octane', title: '标题', messages: [{ role: 'user', content: '一' }] } };
    const a = W.save(dir, got, Date.parse('2026-12-09T02:00:00'));
    fs.renameSync(a.md, path.join(dir, '挪走.md'));
    const json = fs.readFileSync(a.json, 'utf8');
    fs.writeFileSync(path.join(W.exportDir(dir), '导出记录.json'), '{坏了');
    const b = W.save(dir, got, Date.parse('2026-12-09T03:00:00'));
    assert.notEqual(b.json, a.json);
    assert.equal(fs.readFileSync(a.json, 'utf8'), json, '旧的 json 一个字都不变');
    assert.ok(fs.readdirSync(W.exportDir(dir)).some(n => n.startsWith('导出记录.损坏-')), '坏的记录文件留着');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('导出格式：Markdown / 网页 / 纯文本；同样内容换个格式只加一个文件，不重复存原始数据', () => {
  const dir = fs.mkdtempSync(path.join(__dirname, '沙盒-web-'));
  try {
    const got = { site: 'chatgpt', id: 'fmt12345', url: 'https://chatgpt.com/share/fmt12345',
      raw: { format: 'octane', title: '格式<测试>', messages: [{ role: 'user', content: '写个脚本 <script>alert(1)</script>' },
        { role: 'assistant', content: '## 步骤\n\n- **第一步**：装好\n- 第二步\n\n```js\nif (a < b) console.log("x")\n```\n\n用 `node` 运行。' }] } };
    const h = W.save(dir, got, Date.parse('2026-12-09T02:00:00'), { format: 'html' });
    assert.equal(path.extname(h.md), '.html');
    assert.equal(h.format, 'html');
    const html = fs.readFileSync(h.md, 'utf8');
    assert.match(html, /^<!DOCTYPE html>/);
    assert.match(html, /<title>格式&lt;测试&gt;<\/title>/);
    assert.ok(!html.includes('<script>'), '消息里的标签都被转义，不会执行');
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(html, /<li><strong>第一步<\/strong>：装好<\/li>/);
    assert.match(html, /<pre data-lang="js"><code>if \(a &lt; b\) console\.log\(&quot;x&quot;\)<\/code><\/pre>/);
    assert.match(html, /<code>node<\/code>/);
    assert.match(html, /Content-Security-Policy/);
    // 同样内容再导出成纯文本：放在同一个原始数据旁边
    const t = W.save(dir, got, Date.parse('2026-12-09T03:00:00'), { format: 'txt' });
    assert.equal(t.skipped, undefined);
    assert.equal(t.json, h.json);
    assert.equal(t.again, false, '内容没变，不算「有更新」');
    assert.equal(path.basename(t.md), path.basename(h.md).replace(/\.html$/, '.txt'));
    const txt = fs.readFileSync(t.md, 'utf8');
    assert.match(txt, /^格式<测试>\n=+/);
    assert.match(txt, /【我】\n写个脚本/);
    assert.match(txt, /【ChatGPT】\n## 步骤/);
    // 同格式再来：跳过
    assert.equal(W.save(dir, got, Date.parse('2026-12-09T04:00:00'), { format: 'txt' }).skipped, true);
    // Markdown
    const m = W.save(dir, got, Date.parse('2026-12-09T05:00:00'), { format: 'md' });
    assert.equal(path.extname(m.md), '.md');
    assert.equal(fs.readdirSync(path.dirname(h.md)).length, 4, '一个 json + 三种格式');
    assert.throws(() => W.save(dir, got, Date.now(), { format: 'pdf' }), e => e.code === 'BAD_FORMAT');
    assert.deepEqual(W.list(dir).map(r => r.format), ['md', 'txt', 'html']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
