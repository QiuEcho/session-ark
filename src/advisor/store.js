'use strict';
// 数字资产顾问 · 存设置、API Key、顾问自己的对话
//
// 整个顾问里只有这个文件写盘，而且只写 App 自己的数据文件夹里的 advisor/（root），绝不碰备份库。
//   settings.json   设置（服务商、地址、模型、范围……，不含 Key）
//   keys.json       API Key：用系统钥匙串加密（Electron safeStorage：Mac 钥匙串 / Windows DPAPI）后存放，只存密文和末四位
//   chats/<id>.json 顾问的对话
// 先写临时文件再改名，写到一半断电也不会留下坏文件。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CHAT_ID = /^c-[0-9a-z]{6,20}-[0-9a-f]{6}$/;

function createStore({ root, crypt }) {
  const chatsDir = path.join(root, 'chats');
  const memKeys = new Map(); // 没法加密保存时，Key 只放在内存里（关掉 App 就没了）

  function ensure(dir) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); }
  function writeAtomic(file, text) {
    ensure(path.dirname(file));
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  function readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
  }

  // ---------- 设置 ----------
  const settingsFile = path.join(root, 'settings.json');
  const readSettings = () => readJson(settingsFile, {}) || {};
  const writeSettings = s => writeAtomic(settingsFile, JSON.stringify(s, null, 2));

  // ---------- API Key ----------
  const keysFile = path.join(root, 'keys.json');
  const readKeys = () => { const j = readJson(keysFile, null); return j && typeof j.keys === 'object' && j.keys ? j.keys : {}; };
  function getKey(id) {
    if (memKeys.has(id)) return memKeys.get(id);
    const k = readKeys()[id];
    if (!k || !k.enc) return '';
    try {
      const buf = Buffer.from(k.enc, 'base64');
      return k.kind === 'plain' ? buf.toString('utf8') : crypt.decrypt(buf);
    } catch { return ''; }
  }
  function keyTail(id) {
    if (memKeys.has(id)) return { tail: memKeys.get(id).slice(-4), memoryOnly: true };
    const k = readKeys()[id];
    return k && k.enc ? { tail: k.tail || '', memoryOnly: false } : null;
  }
  /** key 为空字符串：不再保存这个 Key。返回 { memoryOnly }。 */
  function setKey(id, key) {
    const keys = readKeys();
    memKeys.delete(id);
    if (!key) {
      if (keys[id]) { const { [id]: _, ...rest } = keys; writeAtomic(keysFile, JSON.stringify({ version: 1, keys: rest }, null, 2)); } // eslint-disable-line no-unused-vars
      return { memoryOnly: false };
    }
    let rec;
    if (crypt.plain) rec = { kind: 'plain', enc: Buffer.from(key, 'utf8').toString('base64') }; // 沙盒（开发用假数据）：不碰系统钥匙串
    else if (crypt.available()) rec = { kind: 'safe', enc: crypt.encrypt(key).toString('base64') };
    else { memKeys.set(id, key); return { memoryOnly: true }; }
    keys[id] = { ...rec, tail: key.slice(-4), saved: Date.now() };
    writeAtomic(keysFile, JSON.stringify({ version: 1, keys }, null, 2));
    return { memoryOnly: false };
  }
  /** 所有保存过的 Key（发给模型前要从内容里遮掉）。 */
  function allKeys() {
    const out = [...memKeys.values()];
    for (const id of Object.keys(readKeys())) { const k = getKey(id); if (k) out.push(k); }
    return out;
  }

  // ---------- 对话 ----------
  const chatFile = id => { if (!CHAT_ID.test(String(id))) throw new Error('对话编号不对。'); return path.join(chatsDir, `${id}.json`); };
  function newChatId(now = Date.now()) { return `c-${now.toString(36)}-${crypto.randomBytes(3).toString('hex')}`; }
  function readChat(id) { return readJson(chatFile(id), null); }
  function writeChat(chat) { writeAtomic(chatFile(chat.id), JSON.stringify(chat)); }
  function listChats() {
    let names = [];
    try { names = fs.readdirSync(chatsDir); } catch { return []; }
    const out = [];
    for (const n of names) {
      const id = n.replace(/\.json$/, '');
      if (!n.endsWith('.json') || !CHAT_ID.test(id)) continue;
      const c = readJson(path.join(chatsDir, n), null);
      if (!c) continue;
      out.push({ id, title: c.title || '对话', created: c.created || 0, updated: c.updated || c.created || 0,
        turns: (c.view || []).filter(v => v.role === 'user').length, model: c.model || '' });
    }
    return out.sort((a, b) => b.updated - a.updated);
  }

  return { root, readSettings, writeSettings, getKey, keyTail, setKey, allKeys, newChatId, readChat, writeChat, listChats, CHAT_ID };
}

module.exports = { createStore, CHAT_ID };
