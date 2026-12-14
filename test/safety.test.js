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
    // 局域网被同步时，为对方另做的精简版文件（系统临时文件夹里、名字带 .codexbak-part，本工具自己建的）
    'fs.rmSync(tmp, { recursive: true, force: true }); // 局域网：为对方另做的临时文件夹',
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

// ───────── 数字资产顾问：只读铁律 ─────────
// 顾问读备份库的代码（src/advisor/ 下除 store.js 外的所有文件，和它用的 webnormalize.js）里，
// 不许出现任何写盘、删除、改名、改权限、开数据库、运行命令的写法。
// 能写盘的只有 store.js，而且它只写 App 自己数据文件夹里的 advisor/，碰不到备份库。

const ADVISOR = path.join(SRC, 'advisor');
const WRITE = new RegExp('\\b(?:' + [
  'writeFile', 'writeFileSync', 'appendFile', 'appendFileSync', 'rename', 'renameSync', 'unlink', 'unlinkSync', 'rm', 'rmSync',
  'rmdir', 'rmdirSync', 'mkdir', 'mkdirSync', 'mkdtemp', 'mkdtempSync', 'copyFile', 'copyFileSync', 'cp', 'cpSync',
  'createWriteStream', 'truncate', 'truncateSync', 'ftruncate', 'ftruncateSync', 'chmod', 'chmodSync', 'chown', 'chownSync',
  'utimes', 'utimesSync', 'lutimes', 'symlink', 'symlinkSync', 'link', 'linkSync', 'writeSync', 'writev', 'writevSync',
  'trashItem', 'DatabaseSync',
].join('|') + ')\\s*\\(');
const OPEN_FOR_WRITE = /\bopen(?:Sync)?\s*\([^)]*,\s*['"`](?:[wa]|r\+)/;
const RUN = /require\(\s*['"](?:node:)?(?:child_process|electron|cluster|sqlite)['"]\s*\)|node:sqlite/;

test('数字资产顾问：读备份的代码里没有任何写盘、删除、运行命令的写法', () => {
  const files = [...walk(ADVISOR).filter(f => path.basename(f) !== 'store.js'), path.join(SRC, 'webnormalize.js')];
  assert.ok(files.length >= 9, '顾问的文件都扫到了');
  const bad = [];
  for (const f of files) {
    const rel = path.relative(SRC, f).split(path.sep).join('/');
    fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      if (WRITE.test(line) || OPEN_FOR_WRITE.test(line) || RUN.test(line)) bad.push(`${rel}:${i + 1}  ${line.trim()}`);
    });
  }
  assert.deepEqual(bad, [], '顾问读备份的代码里出现了会改动文件的写法：\n' + bad.join('\n'));
});

test('数字资产顾问：只用内核里只读的那几个函数', () => {
  const lib = fs.readFileSync(path.join(ADVISOR, 'library.js'), 'utf8');
  assert.deepEqual([...lib.matchAll(/^.*require\([^)]*kernel[^)]*\).*$/gm)].map(m => m[0].trim()),
    ["const K = require('../kernel/core');", "const CX = require('../kernel/codex');"]);
  assert.doesNotMatch(lib, /\b(?:K|CX)\s*\[/, '不许用 K[...] 这种写法绕过检查');
  // 每一个都看过：只读文件、不写盘（CX.threads 用只读方式打开数据库）
  const READ_ONLY = ['K.activity', 'K.backupFolders', 'K.collect', 'K.deletedTimes', 'K.transcriptFiles', 'CX.threads'];
  const used = [...new Set([...lib.matchAll(/\b(?:K|CX)\.(\w+)/g)].map(m => m[0]))].sort();
  for (const u of used) assert.ok(READ_ONLY.includes(u), `library.js 用了 ${u}：先确认它只读，再加进白名单`);
  for (const f of walk(ADVISOR)) {
    if (path.basename(f) === 'library.js') continue;
    assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /require\([^)]*kernel/, `${path.basename(f)} 不应该直接用内核`);
  }
});

test('数字资产顾问：能写盘的 store.js 只写 App 数据文件夹里的 advisor/', () => {
  const store = fs.readFileSync(path.join(ADVISOR, 'store.js'), 'utf8');
  assert.doesNotMatch(store, /dataDir|getDataDir|kernel|require\(['"]\.\.?\/(?!store)/, 'store.js 不知道备份库在哪');
  const index = fs.readFileSync(path.join(ADVISOR, 'index.js'), 'utf8');
  assert.match(index, /createStore\(\{ root: dir,/);
  const main = fs.readFileSync(path.join(SRC, 'main.js'), 'utf8');
  assert.match(main, /dir: path\.join\(app\.getPath\('userData'\), 'advisor'\)/);
});
