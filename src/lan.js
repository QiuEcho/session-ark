'use strict';
// 局域网同步：同一个 Wi-Fi 里的两台电脑，配对一次以后，在要接着用的那台上点「从另一台同步」，
// 就把另一台的最新备份拿过来，合进这台的备份库（之后再同步到这台的 Claude、Codex）。
// 可以只拿一部分：只要 Claude 或只要 Codex，或者只要某几个项目、某几条对话（2 版起）。
//
// 安全约定：
//   - 只有打开「允许其他电脑来同步」时才监听网络；关掉立即停止。
//   - 第一次要配对：对方屏幕上显示 4 位数字的配对码，在这台输入。配对码只用来交换一把随机的长期钥匙；
//     配对过程用 SPAKE2（见 pake.js）：配对码本身不在网络上传，旁人录下网络数据也试不出配对码；
//     一个配对码最多让人试 5 次，然后作废。
//   - 之后每个请求、每块数据都用这把钥匙加密（AES-256-GCM），带时间和一次性编号，防止被重放。
//   - 只读对方的备份库；对方电脑上除了先给自己做一次备份，不改任何东西。
//   - 这个文件不依赖 Electron（主进程把需要的功能传进来），可以单独测试。

const http = require('http');
const dgram = require('dgram');
const crypto = require('crypto');
const os = require('os');
const fs = require('fs');
const path = require('path');
const pake = require('./pake');

const DISC_PORT = 47816;
// 2：配对改用 4 位数字 + SPAKE2；能挑着传（select、keep）；回应按块切开发（1 版的清单太大时会报「数据块太大」）
const PROTO = 2;
// 能做的事（hello 里告诉对方，配对方式不变，所以和 2 版的照样能配对、能互相拿）：3 = 能「发到对方」（invite：请对方来这台拿）
const API = 3;
const CHUNK = 1 << 20;
const API_FRAME_MAX = 64 << 20; // 收 /api 回应时一块最多多大（1 版的对方会把整个清单放进一块）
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
/** 一段数据切成不超过 CHUNK 的加密块（最后一块带「结束」标记）。 */
function frames(key, data) {
  const out = [];
  let off = 0, i = 0;
  for (;;) {
    const piece = data.subarray(off, off + CHUNK);
    off += piece.length;
    const last = off >= data.length;
    out.push(frame(key, i++, last, piece));
    if (last) return out;
  }
}
/** 从一个流里按顺序读出加密块，交给 onChunk；最后一块必须带「结束」标记，不然算传输中断。 */
function readFrames(stream, key, onChunk, maxFrame = CHUNK + 64) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0), i = 0, ended = false;
    stream.on('data', d => {
      if (ended) return;
      buf = Buffer.concat([buf, d]);
      try {
        while (buf.length >= 4) {
          const n = buf.readUInt32BE(0);
          if (n > maxFrame) throw new LanError('数据块太大', 'BAD_DATA');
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

/** 4 位数字的配对码。 */
const newCode = () => String(crypto.randomInt(0, 10000)).padStart(4, '0');
/** 只留数字（全角数字也认，输入法打出来的也行）。 */
const normCode = c => String(c || '').replace(/[０-９]/g, d => String.fromCharCode(d.charCodeAt(0) - 0xFEE0)).replace(/[^0-9]/g, '');
const sameHex = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** 本机的局域网地址（IPv4，不含回环）。
 *  不要 198.18.x.x / 198.19.x.x（代理软件开「增强模式」时的虚拟网卡）和 169.254.x.x（没拿到地址时系统自己给的）：
 *  别的电脑连不上这些地址，列出来只会让人填错。 */
const skipAddr = ip => /^198\.1[89]\./.test(ip) || /^169\.254\./.test(ip);
function addresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal && !skipAddr(a.address)) out.push(a);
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
   *   id, name, kind      本机的编号、名字、是笔记本还是台式机（laptop / desktop，界面画图用）
   *   peers()             已配对的电脑 {id: {name, key(base64), host, port}}
   *   savePeer(id, info)  记住配对结果
   *   prepare(peer)       对方请求同步：先给自己做一次备份，返回要发的文件清单 {files: {codex: [[rel,size,mtimeMs]], claude: [...]}, catalog, …}
   *   select(peer, sel)   对方挑好了要哪些（2 版起）：返回只含这些的清单 {files, keep}
   *   fileOf(part, rel)   清单里某个文件在本机的位置（不在清单里就返回 null）
   *   finish(peer)        对方拿完了（或放弃了）
   *   invite(peer, {sel, host, port})  对方请这台去它那里拿它挑好的内容（3 版起）：拿完、合进备份库以后返回结果
   *   onEvent(ev)         告诉界面发生了什么（有电脑来配对、来同步等）
   */
  constructor(opts) {
    this.o = opts;
    this.server = null; this.udp = null; this.port = 0;
    this.pairing = null; // {code, salt, expires, tries, pending: Map(nonce → 等第二步确认的配对)}
    this.nonces = new Map();
    this.serving = null; // {peer, files: Map}
  }

  // ---------- 被同步的一方 ----------

  async start(port = 0) {
    if (this.server) return this.port;
    if (this.starting) return this.starting; // 两处同时要打开：等同一次
    this.starting = this.open(port);
    try { return await this.starting; } finally { this.starting = null; }
  }
  async open(port) {
    const server = http.createServer((req, res) => this.handle(req, res).catch(e => {
      if (!res.headersSent) { res.writeHead(e.code === 'AUTH' ? 403 : 400, { 'content-type': 'application/json' }); }
      try { res.end(JSON.stringify({ error: { code: e.code || 'ERROR', message: e.message } })); } catch { /* 连接已断 */ }
    }));
    server.requestTimeout = 0;
    // 先监听成功再算「开着」：端口被占用之类失败时，下次还能重新打开
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, this.o.bindHost || '0.0.0.0', resolve); });
    this.server = server;
    this.port = this.server.address().port;
    // 发现：别的电脑广播「谁在？」，回一句「我在，端口是多少」
    this.udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.udp.on('message', (msg, r) => {
      let q; try { q = JSON.parse(String(msg)); } catch { return; }
      if (!q || q.t !== 'ark?' || q.id === this.o.id) return;
      const reply = Buffer.from(JSON.stringify({ t: 'ark!', v: PROTO, id: this.o.id, name: this.o.name, port: this.port, pairing: !!this.activePairing(), kind: this.o.kind || '' }));
      this.udp.send(reply, r.port, r.address);
    });
    this.udp.on('error', () => { /* 端口被占用之类：发现不了，但手动输入地址还能用 */ });
    const udp = this.udp; // 绑不上（端口被别的程序独占）也要往下走，不能一直等
    await new Promise(resolve => { udp.once('error', () => resolve()); try { udp.bind(this.o.discPort || DISC_PORT, this.o.bindHost, resolve); } catch { resolve(); } });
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
    this.pairing = { code: normCode(this.o.fixedCode) || newCode(), // fixedCode 只给开发自测用（沙盒）
      salt: crypto.randomBytes(16).toString('hex'), expires: Date.now() + PAIR_TTL, tries: 0, pending: new Map() };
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
      return json(res, { t: 'ark!', v: PROTO, id: this.o.id, name: this.o.name, kind: this.o.kind || '', pairSalt: p ? p.salt : null });
    }
    if (url === '/pair') return this.handlePair(req, res);
    if (url === '/pair2') return this.handlePair2(req, res);
    if (url !== '/api' && url !== '/file') throw new LanError('不支持', 'BAD_REQ');
    // 已配对的电脑：先认人
    const from = String(req.headers['x-ark-from'] || '');
    const ps = this.o.peers() || {};
    const peer = Object.prototype.hasOwnProperty.call(ps, from) ? ps[from] : null;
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
    try { msg = JSON.parse(String(unseal(kReq, await body(req, 16 << 20), `${url}|${time}|${from}`))); }
    catch { throw new LanError('认不出这台电脑（可能要重新配对）。', 'AUTH'); }
    const who = { id: from, name: peer.note || peer.name }; // 用户给它起过备注就显示备注
    if (url === '/api') {
      let out;
      if (msg.op === 'hello') out = { id: this.o.id, name: this.o.name, v: API, app: this.o.version || '', kind: this.o.kind || '' };
      else if (msg.op === 'prepare') {
        if (this.o.onEvent) this.o.onEvent({ type: 'serving', peer: who });
        const list = await this.o.prepare(who, { pushed: msg.pushed === true }); // pushed：对方是被这台请来拿的（发到对方）
        this.serving = { peer: who, at: Date.now() };
        out = list;
      } else if (msg.op === 'keep') {
        // 对方还在挑要哪些：告诉这台别急着结束
        const mine = !!(this.serving && this.serving.peer.id === from);
        if (mine) this.serving.at = Date.now();
        out = { ok: mine };
      } else if (msg.op === 'select') {
        if (!this.serving || this.serving.peer.id !== from) throw new LanError('请先开始同步。', 'BAD_REQ');
        this.serving.at = Date.now();
        out = await this.o.select(who, msg.sel && typeof msg.sel === 'object' ? msg.sel : {});
        if (this.serving) this.serving.at = Date.now();
      } else if (msg.op === 'invite') {
        // 对方点了「发到这台」：这台自己去对方那里拿（对方已经挑好了要发哪些）。对方现在的地址就是它连过来用的地址
        if (!this.o.invite) throw new LanError('不支持', 'BAD_REQ');
        const port = Number(msg.port);
        out = await this.o.invite(who, {
          sel: msg.sel && typeof msg.sel === 'object' ? msg.sel : {},
          host: String(req.socket.remoteAddress || '').replace(/^::ffff:/, ''),
          port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 0,
        });
      } else if (msg.op === 'finish') {
        // 「发送完成 / 对方取消了」由 finish 告诉界面（只说一次）
        if (this.serving && this.serving.peer.id === from) { this.serving = null; await this.o.finish(who, !!msg.ok); }
        out = { ok: true };
      } else throw new LanError('不支持', 'BAD_REQ');
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      // 清单可能有好几 MB：切成一块块发（1 版整个放进一块，超过 1MB 对方就收不了）
      const parts = frames(kRes, Buffer.from(JSON.stringify(out)));
      for (const p of parts.slice(0, -1)) res.write(p);
      res.end(parts[parts.length - 1]);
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

  /** 配对第一步（显示配对码的这台）：用配对码做 SPAKE2，回自己的那一半和「我知道配对码」的证明。 */
  async handlePair(req, res) {
    let q;
    try { q = JSON.parse(String(await body(req, 8192))); } catch { throw new LanError('请求不对', 'BAD_REQ'); }
    const p = this.activePairing();
    if (!p) throw new LanError('对方现在没有在配对。请在那台电脑上点「配对新电脑」，再输入它显示的配对码。', 'NO_PAIRING');
    if (!q || q.v !== PROTO || typeof q.msg !== 'string') throw new LanError('两台电脑上的会话方舟版本不一样（配对方式改过）。请把两台都更新到最新版再配对。', 'OLD_VERSION');
    if (typeof q.id !== 'string' || !/^[0-9a-f]{32}$/.test(q.id) || !/^[0-9a-f]{32}$/.test(String(q.nonce || ''))) throw new LanError('请求不对', 'BAD_REQ');
    // 每来一次都算一次尝试（这台不知道对方输得对不对，所以不管对错都算）；试满 5 次作废
    if (p.tries >= PAIR_TRIES) {
      this.pairing = null;
      throw new LanError('配对码输错太多次，这个配对码已经作废。请在那台电脑上重新点「配对新电脑」。', 'NO_PAIRING');
    }
    p.tries++;
    const me = pake.start('B', p.code, p.salt);
    let K;
    try { K = pake.finish(me, q.msg); } catch { throw new LanError('请求不对', 'BAD_REQ'); }
    const k = pake.keys({ idA: q.id, idB: this.o.id, salt: p.salt, nonce: q.nonce, msgA: q.msg, msgB: me.hex, K, w: me.w });
    const name = String(q.name || '另一台电脑').slice(0, 80);
    for (const [n, x] of p.pending) if (Date.now() - x.at > 60000) p.pending.delete(n);
    p.pending.set(q.nonce, { id: q.id, name, k, at: Date.now() });
    json(res, { v: PROTO, id: this.o.id, name: this.o.name, msg: me.hex, confirm: k.cB });
  }

  /** 配对第二步：对方证明它也知道配对码，这台才生成长期钥匙、记住对方，用这次的钥匙加密发过去。 */
  async handlePair2(req, res) {
    let q;
    try { q = JSON.parse(String(await body(req, 4096))); } catch { throw new LanError('请求不对', 'BAD_REQ'); }
    const p = this.activePairing();
    const pend = p && q && p.pending.get(String(q.nonce || ''));
    if (!pend || pend.id !== q.id || Date.now() - pend.at > 60000) throw new LanError('对方现在没有在配对。请在那台电脑上点「配对新电脑」，再输入它显示的配对码。', 'NO_PAIRING');
    p.pending.delete(q.nonce);
    if (!sameHex(q.confirm, pend.k.cA)) throw new LanError('配对码不对。', 'BAD_CODE');
    this.pairing = null; // 一个配对码只能用一次
    const longKey = crypto.randomBytes(32);
    await this.o.savePeer(pend.id, { name: pend.name, key: longKey.toString('base64'), pairedAt: Date.now() });
    if (this.o.onEvent) this.o.onEvent({ type: 'paired', peer: { id: pend.id, name: pend.name } });
    json(res, { id: this.o.id, name: this.o.name, box: seal(pend.k.Ke, longKey, `pair|${pend.id}|${q.nonce}`).toString('base64') });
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
        if (a && a.t === 'ark!' && a.id && a.id !== this.o.id) found.set(a.id, { id: a.id, name: String(a.name || ''), host: r.address, port: a.port, pairing: !!a.pairing, v: a.v, kind: a.kind === 'laptop' || a.kind === 'desktop' ? a.kind : '' });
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
    const c = normCode(code);
    if (!/^\d{4}$/.test(c)) throw new LanError('配对码是 4 位数字。', 'BAD_CODE');
    const info = await this.ping(host, port);
    if (!(Number(info.v) >= PROTO)) throw new LanError('那台电脑上的会话方舟版本太旧，请先把它也更新到最新版再配对。', 'OLD_VERSION');
    if (!info.pairSalt) throw new LanError('对方现在没有在配对。请在那台电脑上点「配对新电脑」。', 'NO_PAIRING');
    const nonce = crypto.randomBytes(16).toString('hex');
    const me = pake.start('A', c, info.pairSalt);
    const r1 = JSON.parse(String(await request(host, port, '/pair', JSON.stringify({ v: PROTO, id: this.o.id, name: this.o.name, nonce, msg: me.hex }), {}, 15000)));
    if (!r1 || typeof r1.id !== 'string' || r1.id !== info.id) throw new LanError('对方的回应对不上，可能不是你的电脑。没有配对。', 'BAD_PEER');
    let K;
    try { K = pake.finish(me, r1.msg); } catch { throw new LanError('对方的回应对不上，可能不是你的电脑。没有配对。', 'BAD_PEER'); }
    const k = pake.keys({ idA: this.o.id, idB: r1.id, salt: info.pairSalt, nonce, msgA: me.hex, msgB: r1.msg, K, w: me.w });
    // 对方证明不了它知道同一个配对码：多半是输错了（也可能是冒充的电脑）
    if (!sameHex(r1.confirm, k.cB)) throw new LanError('配对码不对。', 'BAD_CODE');
    const r2 = JSON.parse(String(await request(host, port, '/pair2', JSON.stringify({ id: this.o.id, nonce, confirm: k.cA }), {}, 15000)));
    if (!r2 || r2.id !== r1.id) throw new LanError('对方的回应对不上，可能不是你的电脑。没有配对。', 'BAD_PEER');
    const longKey = unseal(k.Ke, Buffer.from(String(r2.box || ''), 'base64'), `pair|${this.o.id}|${nonce}`);
    const name = String(r1.name || '另一台电脑').slice(0, 80);
    await this.o.savePeer(r1.id, { name, key: longKey.toString('base64'), host, port, pairedAt: Date.now() });
    return { id: r1.id, name };
  }

  /** 给已配对的电脑发一个请求，拿回 JSON。 */
  async call(peer, op, extra = {}, timeout = 30000) {
    const { headers, payload, kRes } = this.signed(peer, '/api', { op, ...extra });
    const raw = await request(peer.host, peer.port, '/api', payload, headers, timeout, true);
    const parts = [];
    await readFrames(raw, kRes, c => parts.push(c), API_FRAME_MAX);
    return JSON.parse(String(Buffer.concat(parts)));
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

/** 用户给已配对电脑起的备注：去掉控制字符和看不见的方向字符，连续空白并成一个，最多 24 个字。 */
function peerNote(v) {
  const s = String(v == null ? '' : v)
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/\s+/g, ' ').trim();
  return Array.from(s).slice(0, 24).join('');
}

/**
 * 对方发来的文件清单 → 这台要做的事（收文件的一方用）。对方说什么都不能让这台往临时文件夹外面写：
 * - 路径只能是普通的相对路径（safeRel），同一个路径只要第一个；
 * - 链接（对方那里就是链接的东西）只收 Codex 那几个文件夹（codexDirs）里面的；Claude 部分合并时本来就不要链接；
 *   下面还有别的文件的链接不要（不往链接里写东西）；
 * - 先放文件、最后才建链接；放的时候还会确认真实位置在临时文件夹里（见 stageJobs）。
 * files：{codex: [[rel, size, mtime, link?]…], claude: […]}；codex 的 rel 相对备份库的 Codex/，claude 的相对备份库。
 */
function planJobs(files, { staging, dataDir, codexDirs = [] }) {
  const all = [];
  for (const [part, flist] of Object.entries(files || {})) {
    if (part !== 'codex' && part !== 'claude') continue;
    const seen = new Set();
    for (const f of Array.isArray(flist) ? flist : []) {
      const [rel, size, mtime, link] = Array.isArray(f) ? f : [];
      if (!safeRel(rel)) throw new LanError('对方发来的文件路径不对：' + rel, 'BAD_REPLY');
      if (seen.has(rel)) continue;
      seen.add(rel);
      const base = part === 'codex' ? path.join(dataDir, 'Codex') : dataDir;
      const sbase = part === 'codex' ? path.join(staging, 'Codex') : staging;
      all.push({ part, rel, size: Number(size) || 0, mtime: Number(mtime) || 0, link: link == null ? null : link, base,
        local: path.join(base, ...rel.split('/')), stage: path.join(sbase, ...rel.split('/')) });
    }
  }
  const parents = new Set(); // 有文件放在它下面的路径
  for (const j of all) { const segs = j.rel.split('/'); for (let i = 1; i < segs.length; i++) parents.add(`${j.part}:${segs.slice(0, i).join('/')}`); }
  const okLink = j => {
    if (j.part !== 'codex' || typeof j.link !== 'string' || !j.link || j.link.length > 4096 || j.link.includes('\0')) return false;
    const segs = j.rel.split('/'); // codex/<Codex 的文件夹>/…/名字
    if (segs.length < 3 || segs[0] !== 'codex' || !codexDirs.includes(segs[1])) return false;
    return !parents.has(`${j.part}:${j.rel}`);
  };
  return [...all.filter(j => j.link == null), ...all.filter(j => j.link != null && okLink(j))];
}

/**
 * 按 planJobs 的结果把东西放进临时文件夹 staging：每个文件写之前先确认它所在的真实位置在 staging 里面。
 * put(j)：把文件 j 写到 j.stage（下载，或者从本机备份库克隆）。写完沿用对方的修改时间（合并时按它判断新旧）。
 */
async function stageJobs(jobs, staging, put) {
  fs.mkdirSync(staging, { recursive: true });
  const real = fs.realpathSync(staging);
  for (const j of jobs) {
    if (!String(j.stage).startsWith(staging + path.sep)) throw new LanError('对方发来的文件路径不对：' + j.rel, 'BAD_REPLY');
    fs.mkdirSync(path.dirname(j.stage), { recursive: true });
    const d = fs.realpathSync(path.dirname(j.stage));
    if (!(d === real || d.startsWith(real + path.sep))) throw new LanError('对方发来的文件路径不对：' + j.rel, 'BAD_REPLY');
    if (j.link != null) { fs.symlinkSync(j.link, j.stage); continue; }
    await put(j);
    const t = new Date(j.mtime); fs.utimesSync(j.stage, t, t);
  }
}

module.exports = { Lan, LanError, addresses, safeRel, normCode, newCode, peerNote, planJobs, stageJobs, DISC_PORT, PROTO, API, _test: { seal, unseal, frame, frames, readFrames, CHUNK, skipAddr } };
