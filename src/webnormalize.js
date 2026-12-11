'use strict';
// 网页导出的原始数据（ChatGPT、Claude 分享页）整理成统一格式：{ title, created, updated, model, messages:[{role, text, time}] }。
// 纯函数，不碰文件、不用 Electron：网页导出（webexport.js）和数字资产顾问（advisor/library.js，在后台线程里）都用它。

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

module.exports = { normalize, normalizeChatGPT, normalizeClaude };
