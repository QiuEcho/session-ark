'use strict';
// 在后台线程里跑备份内核，免得复制大文件时窗口卡住。每个任务一个线程，做完就退出。
const { parentPort, workerData } = require('worker_threads');
const K = require('./kernel/core');
const CX = require('./kernel/codex');
const fs = require('fs');
const path = require('path');

const { op, opts, args = {} } = workerData;
const progress = p => parentPort.postMessage({ type: 'progress', data: p });

async function run() {
  switch (op) {
    case 'state': {
      const live = K.liveAccounts(opts);
      const status = K.status(opts);
      const vault = K.vaultStats(opts);
      let sync = null, syncError = null;
      try { sync = K.summarize(K.planRestore(opts)); } catch (e) { syncError = { code: e.code || 'ERROR', message: e.message }; }
      let codex = null;
      try { codex = await CX.status(opts); } catch (e) { codex = { error: { code: e.code || 'ERROR', message: e.message } }; }
      return { live, status, vault, sync, syncError, retention: K.retentionDays(opts.claudeHome), codex };
    }
    case 'backup':
      return K.backup(opts, progress);
    case 'syncModel':
      return K.syncModel(opts);
    case 'restore': {
      const plan = K.planRestore(opts);
      const res = K.applyRestore(opts, plan, { onProgress: progress, checkRunning: opts.checkRunning !== false });
      return { summary: K.summarize(plan), ...res };
    }
    case 'undo':
      return K.undoRestore(opts, args.record, { checkRunning: opts.checkRunning !== false });
    case 'preview':
      return K.preview(opts, args.cliSessionId, args.limit || 6);
    case 'markdown':
      return K.toMarkdown(opts, args.cliSessionId, args.title);
    // ---- Codex ----
    case 'codexState':
      return CX.status(opts);
    case 'codexBackup':
      return CX.backup(opts, { onProgress: progress });
    case 'codexPlan':
      return CX.planRestore(opts);
    case 'codexRestore':
      return CX.applyRestore(opts, { onProgress: progress });
    case 'codexUndo':
      return CX.undo(opts, args.run);
    case 'codexRunning':
      return CX.codexProcesses(opts);
    // ---- 局域网：收到的另一台电脑的备份（临时文件夹）合进这台的备份库 ----
    case 'lanAbsorb': {
      const out = {};
      const cxv = path.join(args.staging, 'Codex');
      if (fs.existsSync(path.join(cxv, 'manifest.json'))) out.codex = CX.absorb(opts, cxv, { from: args.from, onProgress: progress });
      out.claude = K.absorb(opts, args.staging, progress);
      // 备份库的 Claude 清单按合并后的内容重新生成（顺便备份一下这台的 Claude）
      try { const b = K.backup(opts, progress); out.claudeSessions = b.sessions; } catch (e) { out.claudeBackupError = e.message; }
      return out;
    }
    default:
      throw new Error('未知操作：' + op);
  }
}

run().then(
  data => parentPort.postMessage({ type: 'done', data }),
  e => parentPort.postMessage({ type: 'error', data: { code: e.code || 'ERROR', message: e.message, from: e.from, time: e.time, running: e.running } }),
);
