'use strict';
// 界面能调用的全部功能（界面本身碰不到文件系统，只能走这里）。
const { contextBridge, ipcRenderer } = require('electron');

const listeners = new Set();
ipcRenderer.on('ark:progress', (_e, p) => listeners.forEach(f => f(p)));
const lanListeners = new Set();
ipcRenderer.on('ark:lan', (_e, ev) => lanListeners.forEach(f => f(ev)));
const advisorListeners = new Set();
ipcRenderer.on('ark:advisor', (_e, ev) => advisorListeners.forEach(f => f(ev)));
ipcRenderer.on('ark:fullscreen', (_e, on) => document.documentElement.classList.toggle('fs', on));
const themeListeners = new Set();
ipcRenderer.on('ark:theme', (_e, t, pref) => themeListeners.forEach(f => f(t === 'light' ? 'light' : 'dark', ['dark', 'light', 'system'].includes(pref) ? pref : null)));

contextBridge.exposeInMainWorld('ark', {
  platform: process.platform,
  state: () => ipcRenderer.invoke('ark:state'),
  backup: () => ipcRenderer.invoke('ark:backup'),
  syncModel: () => ipcRenderer.invoke('ark:syncModel'),
  restore: () => ipcRenderer.invoke('ark:restore'),
  undo: record => ipcRenderer.invoke('ark:undo', record),
  claudeRunning: () => ipcRenderer.invoke('ark:claudeRunning'),
  preview: cliSessionId => ipcRenderer.invoke('ark:preview', cliSessionId),
  exportMarkdown: (cliSessionId, title) => ipcRenderer.invoke('ark:exportMarkdown', cliSessionId, title),
  codexState: () => ipcRenderer.invoke('ark:codexState'),
  codexBackup: () => ipcRenderer.invoke('ark:codexBackup'),
  codexPlan: () => ipcRenderer.invoke('ark:codexPlan'),
  codexRestore: () => ipcRenderer.invoke('ark:codexRestore'),
  codexVanish: (answer, upTo) => ipcRenderer.invoke('ark:codexVanish', answer, upTo),
  codexUndo: run => ipcRenderer.invoke('ark:codexUndo', run),
  codexRunning: () => ipcRenderer.invoke('ark:codexRunning'),
  webExport: (link, format) => ipcRenderer.invoke('ark:webExport', link, format),
  webExports: () => ipcRenderer.invoke('ark:webExports'),
  webDetect: link => ipcRenderer.invoke('ark:webDetect', link),
  openExport: file => ipcRenderer.invoke('ark:openExport', file),
  reveal: p => ipcRenderer.invoke('ark:reveal', p),
  chooseDataDir: () => ipcRenderer.invoke('ark:chooseDataDir'),
  setPref: (k, v) => ipcRenderer.invoke('ark:setPref', k, v),
  lanState: () => ipcRenderer.invoke('ark:lanState'),
  lanEnable: on => ipcRenderer.invoke('ark:lanEnable', !!on),
  lanPairBegin: () => ipcRenderer.invoke('ark:lanPairBegin'),
  lanPairCancel: () => ipcRenderer.invoke('ark:lanPairCancel'),
  lanDiscover: () => ipcRenderer.invoke('ark:lanDiscover'),
  lanPair: (host, port, code) => ipcRenderer.invoke('ark:lanPair', host, port, code),
  lanRename: (id, note) => ipcRenderer.invoke('ark:lanRename', id, note),
  lanUnpair: id => ipcRenderer.invoke('ark:lanUnpair', id),
  // 局域网同步：先连上对方拿到目录（lanPrepare），挑好以后传（lanPull），或者放弃（lanCancel）
  lanPrepare: id => ipcRenderer.invoke('ark:lanPrepare', id),
  lanPull: sel => ipcRenderer.invoke('ark:lanPull', sel),
  lanCancel: () => ipcRenderer.invoke('ark:lanCancel'),
  // 发到对方：这台先备份、给出目录（lanOffer），挑好以后请对方来拿（lanPush），或者放弃（lanOfferCancel）
  lanOffer: id => ipcRenderer.invoke('ark:lanOffer', id),
  lanPush: sel => ipcRenderer.invoke('ark:lanPush', sel),
  lanOfferCancel: () => ipcRenderer.invoke('ark:lanOfferCancel'),
  onLan: f => { lanListeners.add(f); return () => lanListeners.delete(f); },
  // 数字资产顾问（只读备份库；API Key 只进不出，界面拿不到 Key 本身）
  advisorState: () => ipcRenderer.invoke('ark:advisorState'),
  advisorSave: patch => ipcRenderer.invoke('ark:advisorSave', patch),
  advisorTest: o => ipcRenderer.invoke('ark:advisorTest', o),
  advisorModels: o => ipcRenderer.invoke('ark:advisorModels', o),
  advisorOpen: id => ipcRenderer.invoke('ark:advisorOpen', id),
  advisorSend: m => ipcRenderer.invoke('ark:advisorSend', m),
  advisorStop: id => ipcRenderer.invoke('ark:advisorStop', id),
  advisorProjects: () => ipcRenderer.invoke('ark:advisorProjects'),
  onAdvisor: f => { advisorListeners.add(f); return () => advisorListeners.delete(f); },
  onProgress: f => { listeners.add(f); return () => listeners.delete(f); },
  onTheme: f => { themeListeners.add(f); return () => themeListeners.delete(f); },
});

window.addEventListener('DOMContentLoaded', () => {
  document.documentElement.classList.add('native', process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux');
});
