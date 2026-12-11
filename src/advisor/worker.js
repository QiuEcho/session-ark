'use strict';
// 数字资产顾问 · 后台线程：读备份库、搜索都在这里跑，不卡界面。
// 常驻：抽出来的聊天正文缓存在这个线程的内存里，第二次搜索就快了。空闲一阵由主进程结束掉。
// 这里只调用 library.js 的只读功能。

const { parentPort } = require('worker_threads');
const L = require('./library');

const OPS = {
  overview: (d, s) => L.overview(d, s),
  catalog: d => L.catalog(d),
  list_projects: (d, s) => L.listProjects(d, s),
  list_sessions: (d, s, a) => L.listSessions(d, s, a),
  read_session: (d, s, a) => L.readSession(d, s, a),
  search: (d, s, a) => L.search(d, s, a),
  read_notes: (d, s, a) => L.readNotes(d, s, a),
  reset: () => { L.reset(); return {}; },
};

parentPort.on('message', ({ id, op, dataDir, scope, args }) => {
  try {
    if (!Object.prototype.hasOwnProperty.call(OPS, op)) throw new Error('不认识的操作：' + op);
    if (op !== 'reset' && (typeof dataDir !== 'string' || !dataDir)) throw new L.ToolError('还没有设置备份库的位置。');
    parentPort.postMessage({ id, ok: true, data: OPS[op](dataDir, scope || {}, args || {}) });
  } catch (e) {
    parentPort.postMessage({ id, ok: false, error: String((e && e.message) || e), tool: e instanceof L.ToolError });
  }
});
