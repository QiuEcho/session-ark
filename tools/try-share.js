'use strict';
// 开发用：不开界面，直接试网页导出。
//   npx electron tools/try-share.js <分享链接> [更多链接…]
// 结果（原始 JSON 和 Markdown）写到 .cache/try-share/out/，App 自己的设置和网页缓存也放在 .cache/try-share/，不碰真正的 App 数据。

const { app } = require('electron');
const fs = require('fs');
const path = require('path');

const base = path.join(__dirname, '..', '.cache', 'try-share');
app.setPath('userData', path.join(base, 'userdata'));
const W = require('../src/webexport');

app.whenReady().then(async () => {
  const out = path.join(base, 'out');
  fs.mkdirSync(out, { recursive: true });
  let failed = 0;
  for (const link of process.argv.slice(2).filter(a => a.startsWith('http'))) {
    const t0 = Date.now();
    try {
      const r = await W.fetchShare(link, { onStatus: s => console.log(`  ${s}`) });
      const conv = W.normalize(r.site, r.raw);
      fs.writeFileSync(path.join(out, `${r.site}-${r.id}.raw.json`), JSON.stringify(r.raw, null, 2));
      fs.writeFileSync(path.join(out, `${r.site}-${r.id}.md`), W.toMarkdown(r.site, r.url, conv));
      console.log(`OK ${r.site} 「${conv.title}」 ${conv.messages.length} 条消息，${((Date.now() - t0) / 1000).toFixed(1)} 秒`);
    } catch (e) {
      failed++;
      console.log(`失败 ${link}: [${e.code || 'ERROR'}] ${e.message}`);
    }
  }
  app.exit(failed ? 1 : 0);
});
