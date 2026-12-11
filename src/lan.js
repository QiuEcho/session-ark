'use strict';
// 局域网同步：同一个 Wi-Fi 里的两台电脑，配对一次以后，在要接着用的那台上点「从另一台同步」，
// 就把另一台的最新备份拿过来，合进这台的备份库（之后再同步到这台的 Claude、Codex）。
//
// 安全约定：
//   - 只有打开「允许其他电脑来同步」时才监听网络；关掉立即停止。
//   - 第一次要配对：对方屏幕上显示 8 位配对码，在这台输入。配对码只用来交换一把随机的长期钥匙；
//     输错 5 次这个配对码就作废。配对码本身不在网络上传。
//   - 之后每个请求、每块数据都用这把钥匙加密（AES-256-GCM），带时间和一次性编号，防止被重放。
//   - 只读对方的备份库；对方电脑上除了先给自己做一次备份，不改任何东西。
//   - 这个文件不依赖 Electron（主进程把需要的功能传进来），可以单独测试。

const http = require('http');
const dgram = require('dgram');
const crypto = require('crypto');
const os = require('os');
const fs = require('fs');
const path = require('path');

const DISC_PORT = 47816;
const PROTO = 1;
const CHUNK = 1 << 20;
const CODE_CHARS = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; // 去掉了容易看错的 0 O 1 I L
const PAIR_TTL = 10 * 60 * 1000;
const PAIR_TRIES = 5;
const CLOCK_SKEW = 10 * 60 * 1000;

class LanError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

// ---------- 加密 ----------

const hkdf = (key, salt, label) => Buffer.from(crypto.hkdfSync('sha256', key, salt, label, 32));
function seal(key, plain, aad) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([iv, ct, c.getAuthTag()]);
}
function unseal(key, box, aad) {
  if (box.length < 28) throw new LanError('数据不完整', 'BAD_DATA');
  const d = crypto.createDecipheriv('aes-256-gcm', key, box.subarray(0, 12));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(box.subarray(box.length - 16));
  try { return Buffer.concat([d.update(box.subarray(12, box.length - 16)), d.final()]); }
  catch { throw new LanError('数据校验失败（钥匙不对或者被改过）', 'BAD_DATA'); }
}
const frame = (key, i, last, chunk) => {
  const box = seal(key, chunk, `${i}|${last ? 1 : 0}`);
  const head = Buffer.alloc(4); head.writeUInt32BE(box.length);
  return Buffer.concat([head, box]);
};
/** 从一个流里按顺序读出加密块，交给 onChunk；最后一块必须带「结束」标记，不然算传输中断。 */
function readFrames(stream, key, onChunk) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0), i = 0, ended = false;
    stream.on('data', d => {
      if (ended) return;
      buf = Buffer.concat([buf, d]);
      try {
        while (buf.length >= 4) {
          const n = buf.readUInt32BE(0);
          if (n > CHUNK + 64) throw new LanError('数据块太大', 'BAD_DATA');
          if (buf.length < 4 + n) break;
          const box = buf.subarray(4, 4 + n);
          buf = buf.subarray(4 + n);
          let plain, last = false;
          try { plain = unseal(key, box, `${i}|0`); } catch { plain = unseal(key, box, `${i}|1`); last = true; }
          i++;
          if (plain.length) onChunk(plain);
          if (last) { ended = true; resolve(); return; }
        }
      } catch (e) { ended = true; stream.destroy(); reject(e); }
    });
    stream.on('end', () => { if (!ended) reject(new LanError('传输中断了', 'CUT')); });
    stream.on('error', e => { if (!ended) reject(e); });
  });
}

function newCode() {
  let s = '';
  for (const b of crypto.randomBytes(8)) s += CODE_CHARS[b % CODE_CHARS.length];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}
const normCode = c => String(c || '').toUpperCase().replace(/[^0-9A-Z]/g, '');
const codeKey = (code, salt) => crypto.scryptSync(normCode(code), Buffer.from(salt, 'hex'), 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
const hmac = (key, ...parts) => crypto.createHmac('sha256', key).update(parts.join('|')).digest('hex');
const sameHex = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** 本机的局域网地址（IPv4，不含回环）。 */
function addresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a);
  }
  return out;
}
function broadcastOf(a) {
  const ip = a.address.split('.').map(Number), m = a.netmask.split('.').map(Number);
  return ip.map((x, i) => (x | (~m[i] & 255)) >>> 0).join('.');
}
/** 相对路径是否安全（不能跳出去、不能是绝对路径）。 */
function safeRel(rel) {
  const r = String(rel || '');
  if (!r || path.isAbsolute(r) || r.includes('\0') || r.includes('\\')) return false;
  return r.split('/').every(seg => seg && seg !== '.' && seg !== '..');
}

class Lan {
  /**
   * opts:
   *   id, name            本机的编号和名字
   *   peers()             已配对的电脑 {id: {name, key(base64), host, port}}
   *   savePeer(id, info)  记住配对结果
   *   prepare(peer)       对方请求同步：先给自己做一次备份，返回要发的文件清单 {parts: {codex: [[rel,size,mtimeMs]], claude: [...]}, info}
   *   fileOf(part, rel)   清单里某个文件在本机的位置（不在清单里就返回 null）
   *   finish(peer)        对方拿完了（或放弃了）
   *   onEvent(ev)         告诉界面发生了什么（有电脑来配对、来同步等）
   */
  constructor(opts) {
    this.o = opts;
    this.server = null; this.udp = null; this.port = 0;
    this.pairing = null; // {code, salt, expires, tries}
    this.nonces = new Map();
    this.serving = null; // {peer, files: Map}
  }

  // ---------- 被同步的一方 ----------

  async start(port = 0) {
    if (this.server) return this.port;
    this.server = http.createServer((req, res) => this.handle(req, res).catch(e => {
      if (!res.headersSent) { res.writeHead(e.code === 'AUTH' ? 403 : 400, { 'content-type': 'application/json' }); }
      try { res.end(JSON.stringify({ error: { code: e.code || 'ERROR', message: e.message } })); } catch { /* 连接已断 */ }
    }));
    this.server.requestTimeout = 0;
    await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(port, this.o.bindHost || '0.0.0.0', resolve); });
    this.port = this.server.address().port;
    // 发现：别的电脑广播「谁在？」，回一句「我在，端口是多少」
    this.udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.udp.on('message', (msg, r) => {
      let q; try { q = JSON.parse(String(msg)); } catch { return; }
      if (!q || q.t !== 'ark?' || q.id === this.o.id) return;
      const reply = Buffer.from(JSON.stringify({ t: 'ark!', v: PROTO, id: this.o.id, name: this.o.name, port: this.port, pairing: !!this.activePairing() }));
      this.udp.send(reply, r.port, r.address);
    });
    this.udp.on('error', () => { /* 端口被占用之类：发现不了，但手动输入地址还能用 */ });
    await new Promise(resolve => { try { this.udp.bind(this.o.discPort || DISC_PORT, this.o.bindHost, resolve); } catch { resolve(); } });
    return this.port;
  }
  async stop() {
    this.pairing = null;
    if (this.serving) { const p = this.serving.peer; this.serving = null; try { await this.o.finish(p); } catch { /* */ } }
    if (this.udp) { try { this.udp.close(); } catch { /* */ } this.udp = null; }
    if (this.server) { const s = this.server; this.server = null; s.closeAllConnections && s.closeAllConnections(); await new Promise(r => s.close(() => r())); }
    this.port = 0;
  }
  get running() { return !!this.server; }

  /** 开始一次配对：返回要显示给用户的配对码（10 分钟内有效）。 */
  beginPairing() {
    this.pairing = { code: this.o.fixedCode || newCode(), // fixedCode 只给开发自测用（沙盒）
      salt: crypto.randomBytes(16).toString('hex'), expires: Date.now() + PAIR_TTL, tries: 0 };
    return { code: this.pairing.code, expires: this.pairing.expires };
  }
  cancelPairing() { this.pairing = null; }
  activePairing() {
    if (this.pairing && Date.now() > this.pairing.expires) this.pairing = null;
    return this.pairing;
  }

  async handle(req, res) {
    if (req.method !== 'POST') throw new LanError('不支持', 'BAD_REQ');
    const url = req.url;
    if (url === '/ping') {
      await body(req, 4096);
      const p = this.activePairing();
      return json(res, { t: 'ark!', v: PROTO, id: this.o.id, name: this.o.name, pairSalt: p ? p.salt : null });
    }
    if (url === '/pair') return this.handlePair(req, res);
    if (url !== '/api' && url !== '/file') throw new LanError('不支持', 'BAD_REQ');
    // 已配对的电脑：先认人
    const from = String(req.headers['x-ark-from'] || '');
    const peer = (this.o.peers() || {})[from];
    if (!peer) throw new LanError('这台电脑还没有和你配对。', 'AUTH');
    const time = Number(req.headers['x-ark-time']), nonce = String(req.headers['x-ark-nonce'] || '');
    if (!/^[0-9a-f]{32}$/.test(nonce) || !Number.isFinite(time) || Math.abs(Date.now() - time) > CLOCK_SKEW) {
      throw new LanError('两台电脑的时间差太多，或者请求不对。请检查电脑的日期时间。', 'AUTH');
    }
    for (const [k, t] of this.nonces) if (Date.now() - t > 2 * CLOCK_SKEW) this.nonces.delete(k);
    if (this.nonces.has(nonce)) throw new LanError('重复的请求', 'AUTH');
    this.nonces.set(nonce, Date.now());
    const longKey = Buffer.from(peer.key, 'base64');
    const kReq = hkdf(longKey, Buffer.from(nonce, 'hex'), 'req'), kRes = hkdf(longKey, Buffer.from(nonce, 'hex'), 'res');
    let msg;
    try { msg = JSON.parse(String(unseal(kReq, await body(req, 1 << 20), `${url}|${time}|${from}`))); }
    catch { throw new LanError('认不出这台电脑（可能要重新配对）。', 'AUTH'); }
    const who = { id: from, name: peer.name };
    if (url === '/api') {
      let out;
      if (msg.op === 'hello') out = { id: this.o.id, name: this.o.name, v: PROTO, app: this.o.version || '' };
      else if (msg.op === 'prepare') {
        if (this.o.onEvent) this.o.onEvent({ type: 'serving', peer: who });
        const list = await this.o.prepare(who);
        this.serving = { peer: who, at: Date.now() };
        out = list;
      } else if (msg.op === 'finish') {
        if (this.serving && this.serving.peer.id === from) { this.serving = null; await this.o.finish(who); }
        if (this.o.onEvent) this.o.onEvent({ type: 'served', peer: who, ok: !!msg.ok });
        out = { ok: true };
      } else throw new LanError('不支持', 'BAD_REQ');
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(frame(kRes, 0, true, Buffer.from(JSON.stringify(out))));
      return;
    }
    // /file：把清单里的一个文件加密发过去
    if (!this.serving || this.serving.peer.id !== from) throw new LanError('请先开始同步。', 'BAD_REQ');
    this.serving.at = Date.now();
    if (!safeRel(msg.rel)) throw new LanError('路径不对', 'BAD_REQ');
    const file = this.o.fileOf(msg.part, msg.rel);
    if (!file) throw new LanError('没有这个文件', 'BAD_REQ');
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    let i = 0;
    await new Promise((resolve, reject) => {
      const rs = fs.createReadStream(file, { highWaterMark: CHUNK });
      rs.on('data', chunk => { if (!res.write(frame(kRes, i++, false, chunk))) { rs.pause(); res.once('drain', () => rs.resume()); } });
      rs.on('end', () => { res.end(frame(kRes, i++, true, Buffer.alloc(0))); resolve(); });
      rs.on('error', e => { res.destroy(); reject(e); });
      res.on('close', () => rs.destroy());
    });
  }

  async handlePair(req, res) {
    const q = JSON.parse(String(await body(req, 4096)));
    const p = this.activePairing();
    if (!p) throw new LanError('对方现在没有在配对。请在那台电脑上点「配对新电脑」，再输入它显示的配对码。', 'NO_PAIRING');
    if (!q || typeof q.id !== 'string' || !/^[0-9a-f]{32}$/.test(String(q.nonce || ''))) throw new LanError('请求不对', 'BAD_REQ');
    p.tries++;
    const k = codeKey(p.code, p.salt);
    if (!sameHex(q.proof, hmac(k, 'B', q.id, q.nonce))) {
      if (p.tries >= PAIR_TRIES) this.pairing = null;
      throw new LanError(p.tries >= PAIR_TRIES ? '配对码输错太多次，这个配对码已经作废。请在那台电脑上重新点「配对新电脑」。' : '配对码不对。', 'BAD_CODE');
    }
    this.pairing = null; // 一个配对码只能用一次
    const longKey = crypto.randomBytes(32);
    const name = String(q.name || '另一台电脑').slice(0, 80);
    await this.o.savePeer(q.id, { name, key: longKey.toString('base64'), pairedAt: Date.now() });
    if (this.o.onEvent) this.o.onEvent({ type: 'paired', peer: { id: q.id, name } });
    json(res, { id: this.o.id, name: this.o.name, box: seal(k, longKey, `pair|${q.id}|${q.nonce}`).toString('base64'), proof: hmac(k, 'A', this.o.id, q.nonce) });
  }

  /** 对方拿到一半不来了：过一会儿自动结束，免得这台一直被占着。 */
  sweep(idleMs = 5 * 60 * 1000) {
    if (this.serving && Date.now() - this.serving.at > idleMs) {
      const p = this.serving.peer; this.serving = null;
      return this.o.finish(p).catch(() => {});
    }
    return null;
  }

  // ---------- 发起同步的一方 ----------

  /** 广播找同一网络里打开了会话方舟的电脑。 */
  discover(ms = 1500) {
    return new Promise(resolve => {
      const found = new Map();
      const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      const done = () => { try { s.close(); } catch { /* */ } resolve([...found.values()]); };
      s.on('message', (msg, r) => {
        let a; try { a = JSON.parse(String(msg)); } catch { return; }
        if (a && a.t === 'ark!' && a.id && a.id !== this.o.id) found.set(a.id, { id: a.id, name: String(a.name || ''), host: r.address, port: a.port, pairing: !!a.pairing, v: a.v });
      });
      s.on('error', done);
      s.bind(0, () => {
        try { s.setBroadcast(true); } catch { /* */ }
        const q = Buffer.from(JSON.stringify({ t: 'ark?', v: PROTO, id: this.o.id }));
        const targets = new Set(['255.255.255.255', ...addresses().map(broadcastOf), ...(this.o.extraTargets || [])]);
        for (const t of targets) s.send(q, this.o.discPort || DISC_PORT, t, () => {});
        setTimeout(done, ms);
      });
    });
  }

  /** 手动输入地址时：问一下那边是不是会话方舟。 */
  ping(host, port) { return request(host, port, '/ping', '{}', {}, 5000).then(r => JSON.parse(String(r))); }

  /** 输入对方显示的配对码，完成配对。 */
  async pair(host, port, code) {
    const info = await this.ping(host, port);
    if (!info.pairSalt) throw new LanError('对方现在没有在配对。请在那台电脑上点「配对新电脑」。', 'NO_PAIRING');
    const k = codeKey(code, info.pairSalt);
    const nonce = crypto.randomBytes(16).toString('hex');
    let r;
    try { r = JSON.parse(String(await request(host, port, '/pair', JSON.stringify({ id: this.o.id, name: this.o.name, nonce, proof: hmac(k, 'B', this.o.id, nonce) }), {}, 15000))); }
    catch (e) { throw e; }
    if (!sameHex(r.proof, hmac(k, 'A', r.id, nonce))) throw new LanError('对方的回应对不上，可能不是你的电脑。没有配对。', 'BAD_PEER');
    const longKey = unseal(k, Buffer.from(r.box, 'base64'), `pair|${this.o.id}|${nonce}`);
    const name = String(r.name || '另一台电脑').slice(0, 80);
    await this.o.savePeer(r.id, { name, key: longKey.toString('base64'), host, port, pairedAt: Date.now() });
    return { id: r.id, name };
  }

  /** 给已配对的电脑发一个请求，拿回 JSON。 */
  async call(peer, op, extra = {}, timeout = 30000) {
    const { headers, payload, kRes } = this.signed(peer, '/api', { op, ...extra });
    const raw = await request(peer.host, peer.port, '/api', payload, headers, timeout, true);
    let out = Buffer.alloc(0);
    await readFrames(raw, kRes, c => { out = Buffer.concat([out, c]); });
    return JSON.parse(String(out));
  }

  /** 下载一个文件到 dst（先写临时名，大小核对无误再改名）。 */
  async download(peer, part, rel, dst, size, onBytes) {
    const { headers, payload, kRes } = this.signed(peer, '/file', { part, rel });
    const raw = await request(peer.host, peer.port, '/file', payload, headers, 60000, true);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const tmp = `${dst}.dl`;
    const fd = fs.openSync(tmp, 'w');
    let got = 0;
    try {
      await readFrames(raw, kRes, c => { fs.writeSync(fd, c); got += c.length; if (onBytes) onBytes(c.length); });
    } finally { fs.closeSync(fd); }
    if (size != null && got !== size) throw new LanError(`文件大小对不上：${rel}（对方的文件可能正在变化，再同步一次）`, 'SIZE');
    fs.renameSync(tmp, dst);
    return got;
  }

  signed(peer, url, msg) {
    const key = Buffer.from(peer.key, 'base64');
    const nonce = crypto.randomBytes(16);
    const time = Date.now();
    const headers = { 'x-ark-from': this.o.id, 'x-ark-time': String(time), 'x-ark-nonce': nonce.toString('hex') };
    const payload = seal(hkdf(key, nonce, 'req'), Buffer.from(JSON.stringify(msg)), `${url}|${time}|${this.o.id}`);
    return { headers, payload, kRes: hkdf(key, nonce, 'res') };
  }
}

function body(req, max) {
  return new Promise((resolve, reject) => {
    const parts = []; let n = 0;
    req.on('data', d => { n += d.length; if (n > max) { reject(new LanError('请求太大', 'BAD_REQ')); req.destroy(); } else parts.push(d); });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}
function json(res, obj) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); }

/** 发 POST。stream=true：返回响应流（状态 200 时）；否则返回整个响应体。出错时把对方给的错误原样抛出。 */
function request(host, port, url, payload, headers, timeout, stream = false) {
  return new Promise((resolve, reject) => {
    const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    const req = http.request({ host, port, path: url, method: 'POST', headers: { ...headers, 'content-length': data.length }, timeout }, res => {
      if (res.statusCode !== 200 || !stream) {
        const parts = [];
        res.on('data', d => parts.push(d));
        res.on('end', () => {
          const txt = String(Buffer.concat(parts));
          if (res.statusCode === 200) return resolve(Buffer.from(txt));
          let e; try { e = JSON.parse(txt).error; } catch { /* */ }
          reject(new LanError((e && e.message) || `对方返回了错误（${res.statusCode}）`, (e && e.code) || 'REMOTE'));
        });
        return;
      }
      resolve(res);
    });
    req.on('timeout', () => req.destroy(new LanError('连不上对方（超时）。请确认两台电脑在同一个网络，并且对方打开了「允许其他电脑来同步」。', 'TIMEOUT')));
    req.on('error', e => reject(e instanceof LanError ? e : new LanError(`连不上对方：${e.code === 'ECONNREFUSED' ? '对方没有打开「允许其他电脑来同步」' : e.message}`, 'CONNECT')));
    req.end(data);
  });
}

module.exports = { Lan, LanError, addresses, safeRel, normCode, newCode, DISC_PORT, PROTO, _test: { seal, unseal, frame, readFrames } };
