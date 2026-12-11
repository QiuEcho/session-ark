'use strict';
// 界面能调用的全部功能（界面本身碰不到文件系统，只能走这里）。
const { contextBridge, ipcRenderer } = require('electron');

const listeners = new Set();
ipcRenderer.on('ark:progress', (_e, p) => listeners.forEach(f => f(p)));
const lanListeners = new Set();
ipcRenderer.on('ark:lan', (_e, ev) => lanListeners.forEach(f => f(ev)));
ipcRenderer.on('ark:fullscreen', (_e, on) => document.documentElement.classList.toggle('fs', on));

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
  lanUnpair: id => ipcRenderer.invoke('ark:lanUnpair', id),
  lanPull: id => ipcRenderer.invoke('ark:lanPull', id),
  onLan: f => { lanListeners.add(f); return () => lanListeners.delete(f); },
  onProgress: f => { listeners.add(f); return () => listeners.delete(f); },
});

window.addEventListener('DOMContentLoaded', () => {
  document.documentElement.classList.add('native', process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux');
});
