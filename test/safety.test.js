'use strict';
// 数据安全检查：App 里不允许出现会删除备份内容的代码。
// 所有删除操作都必须在下面的白名单里（只删本工具自己建的临时文件、标记文件，或跨磁盘移动时删掉已复制好的原件）。
// 以后改代码时如果加了新的删除，这个测试会失败，提醒改代码的人先想清楚：备份库里的东西只能挪进「旧版本」，不能删。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src');
const DELETE = /\b(rmSync|unlinkSync|rmdirSync|rm|unlink|rmdir|trashItem)\s*\(/;

// 文件 → 允许出现删除的那几行要包含的文字（每一处都写了为什么安全）
const ALLOWED = {
  'kernel/fsutil.js': [
    "if (fs.existsSync(tmp)) fs.unlinkSync(tmp); // 只会是上面这个本工具自己建的临时文件", // copyFile 的临时文件
    'if (fs.existsSync(tmp)) fs.unlinkSync(tmp);', // writeJson 的临时文件
  ],
  'kernel/core.js': [
    'fs.unlinkSync(p);', // 撤销时跨磁盘移动：上一行已经把文件完整复制到「撤销移出」，再挪走原件
  ],
  'main.js': [
    // 局域网收到的临时文件夹（名字里一定有 .codexbak-part，在备份库里，内容已经合进备份库）
    'if (staging.includes(CXK.PART) && fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true });',
  ],
  'kernel/codex.js': [
    'if (exists(tmp)) fs.unlinkSync(tmp); // 只会是上面这个本工具自己建的临时文件',
    'if (exists(tmp)) fs.rmSync(tmp, { recursive: true, force: true }); // 只会是本工具自己建的临时文件夹',
    'fs.rmSync(scratch, { recursive: true, force: true }); // 只会是本工具自己建的临时文件夹',
    'function dropTempDb(tmp) { for (const s of SIDECARS) if (exists(tmp + s)) fs.unlinkSync(tmp + s); }',
    'if (exists(tmp)) fs.unlinkSync(tmp);', // 快照失败时删掉拷到一半的临时库
    'fs.unlinkSync(marker);', // 备份完成后去掉「.备份中」标记
  ],
};

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (/\.(js|html)$/.test(e.name)) out.push(p);
  }
  return out;
}

test('代码里的每一处删除都在白名单里（备份内容永远不会被删除）', () => {
  const bad = [];
  for (const f of walk(SRC)) {
    const rel = path.relative(SRC, f).split(path.sep).join('/');
    const allow = ALLOWED[rel] || [];
    fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      if (!DELETE.test(line)) return;
      if (!allow.some(a => line.trim().startsWith(a) || line.includes(a))) bad.push(`${rel}:${i + 1}  ${line.trim()}`);
    });
  }
  assert.deepEqual(bad, [], '出现了不在白名单里的删除操作：\n' + bad.join('\n'));
});

test('界面上没有删除备份的按钮或接口', () => {
  const preload = fs.readFileSync(path.join(SRC, 'preload.js'), 'utf8');
  const main = fs.readFileSync(path.join(SRC, 'main.js'), 'utf8');
  for (const word of ['delete', 'remove', 'trash', 'purge', 'clean']) {
    assert.ok(!new RegExp(`ark:${word}|${word}\\w*\\s*:`, 'i').test(preload), `preload 里不应该有 ${word} 接口`);
    assert.ok(!new RegExp(`ipcMain\\.handle\\('ark:\\w*${word}`, 'i').test(main), `main 里不应该有 ${word} 接口`);
  }
});
