'use strict';
// 文件小工具：遍历、比较、安全复制（先写临时文件再改名，中途出错不留半截文件）。

const fs = require('fs');
const path = require('path');

const SKIP_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);
const SKIP_DIRS = new Set(['waiting-input']);

function statOrNull(p) {
  try { return fs.statSync(p); } catch { return null; }
}

function isFile(p) { const s = statOrNull(p); return !!s && s.isFile(); }
function isDir(p) { const s = statOrNull(p); return !!s && s.isDirectory(); }

/** root（文件或文件夹）下的所有普通文件，跳过系统杂项、复制到一半的 .part、符号链接和临时目录。 */
function walkFiles(root) {
  const out = [];
  const st = statOrNull(root);
  if (!st) return out;
  if (st.isFile()) return [root];
  if (!st.isDirectory()) return out;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) stack.push(p);
      } else if (e.isFile()) {
        if (SKIP_NAMES.has(e.name) || e.name.endsWith('.part')) continue;
        out.push(p);
      }
    }
  }
  return out.sort();
}

function dirSize(root) {
  let n = 0;
  for (const p of walkFiles(root)) { const s = statOrNull(p); if (s) n += s.size; }
  return n;
}

function listDir(dir) {
  try { return fs.readdirSync(dir).sort(); } catch { return []; }
}

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function isRecord(p) {
  const b = path.basename(p);
  return b.startsWith('local_') && b.endsWith('.json');
}

/** 文件 a 的内容是不是文件 b 开头的那一段。 */
function isPrefix(a, b) {
  const sa = statOrNull(a), sb = statOrNull(b);
  if (!sa || !sb || sa.size > sb.size) return false;
  let n = sa.size;
  const fa = fs.openSync(a, 'r'), fb = fs.openSync(b, 'r');
  try {
    const CH = 1 << 20;
    const ba = Buffer.allocUnsafe(CH), bb = Buffer.allocUnsafe(CH);
    let pos = 0;
    while (n > 0) {
      const want = Math.min(n, CH);
      const ra = fs.readSync(fa, ba, 0, want, pos);
      const rb = fs.readSync(fb, bb, 0, want, pos);
      if (ra === 0 || ra !== rb || ba.compare(bb, 0, rb, 0, ra) !== 0) return false;
      n -= ra; pos += ra;
    }
    return true;
  } finally {
    fs.closeSync(fa); fs.closeSync(fb);
  }
}

function tmpName(dst) {
  return path.join(path.dirname(dst), `.${path.basename(dst)}.cbak-${process.pid}.part`);
}

/** 复制文件。keepTimes 为真时沿用原文件的修改时间，否则设为现在。 */
function copyFile(src, dst, keepTimes = true) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = tmpName(dst);
  try {
    fs.copyFileSync(src, tmp);
    if (keepTimes) {
      const s = fs.statSync(src);
      fs.utimesSync(tmp, s.atime, s.mtime);
    } else {
      const now = new Date();
      fs.utimesSync(tmp, now, now);
    }
    fs.renameSync(tmp, dst);
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp); // 只会是上面这个本工具自己建的临时文件
  }
}

function writeJson(obj, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = tmpName(dst);
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
    fs.renameSync(tmp, dst);
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
}

/** 绝对路径去掉开头的根（/ 或 C:\），用来在另一个文件夹里按原路径存一份。 */
function stripRoot(p) {
  const root = path.parse(p).root;
  let rel = p.slice(root.length);
  if (/^[A-Za-z]:\\$/.test(root)) rel = path.join(root[0], rel); // Windows 盘符留成一层文件夹
  return rel;
}

module.exports = {
  SKIP_NAMES, SKIP_DIRS, statOrNull, isFile, isDir, walkFiles, dirSize, listDir,
  readJson, isRecord, isPrefix, copyFile, writeJson, stripRoot,
};
