'use strict';
// 开发用：诊断分享页。打开链接，等一会儿，记下页面标题、正文开头、截图和所有请求的地址。
//   npx electron tools/probe-share.js <分享链接>
// 结果写到 .cache/try-share/probe/。

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const base = path.join(__dirname, '..', '.cache', 'try-share');
app.setPath('userData', path.join(base, 'userdata'));

app.whenReady().then(async () => {
  const link = process.argv.find(a => a.startsWith('http'));
  const out = path.join(base, 'probe');
  fs.mkdirSync(out, { recursive: true });
  const tag = new URL(link).hostname.split('.')[0];
  const win = new BrowserWindow({ show: false, width: 1100, height: 820, webPreferences: { partition: 'persist:web-export', sandbox: true, contextIsolation: true } });
  const os = process.platform === 'win32' ? 'Windows NT 10.0; Win64; x64' : 'Macintosh; Intel Mac OS X 10_15_7';
  win.webContents.setUserAgent(`Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome} Safari/537.36`);
  const reqs = [];
  win.webContents.session.webRequest.onCompleted(d => reqs.push(`${d.statusCode} ${d.method} ${d.resourceType} ${d.url.slice(0, 200)}`));
  win.webContents.on('did-navigate', (_e, u, code) => reqs.push(`NAV ${code} ${u}`));
  win.webContents.on('did-fail-load', (_e, code, desc, u) => reqs.push(`FAIL ${code} ${desc} ${u}`));
  win.webContents.on('render-process-gone', (_e, d) => reqs.push(`GONE ${JSON.stringify(d)}`));
  win.loadURL(link).catch(e => reqs.push('LOADERR ' + e.message));
  await new Promise(r => setTimeout(r, 20000));
  let info = null;
  try {
    info = await win.webContents.executeJavaScript(`(() => {
      const c = window.__reactRouterContext;
      const ld = c && c.state && c.state.loaderData;
      return { title: document.title, href: location.href, text: (document.body ? document.body.innerText : '').slice(0, 800),
        rrc: c ? Object.keys(c) : null, ld: ld ? Object.fromEntries(Object.entries(ld).map(([k, v]) => [k, v ? Object.keys(v) : v])) : null,
        stateKeys: c && c.state ? Object.keys(c.state) : null,
        json: [...document.scripts].filter(s => !s.src && /^\s*[\[{]/.test(s.textContent)).map(s => ({ type: s.type, id: s.id, attrs: [...s.attributes].map(a => a.name + '=' + a.value.slice(0, 60)), len: s.textContent.length, text: s.textContent })),
        scripts: [...document.scripts].map(s => (s.src || ('inline:' + s.textContent.slice(0, 120))).slice(0, 160)).slice(0, 40) };
    })()`);
  } catch (e) { info = { error: e.message }; }
  fs.writeFileSync(path.join(out, `${tag}-info.json`), JSON.stringify(info, null, 2));
  fs.writeFileSync(path.join(out, `${tag}-requests.txt`), reqs.join('\n'));
  try { fs.writeFileSync(path.join(out, `${tag}.png`), (await win.webContents.capturePage()).toPNG()); } catch { /* 截不了就算了 */ }
  console.log(`${tag}: ${info && info.title} | 请求 ${reqs.length} 个`);
  app.exit(0);
});
