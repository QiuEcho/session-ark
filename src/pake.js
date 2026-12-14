'use strict';
// 配对用的 SPAKE2：让 4 位数字的配对码也安全。
//   - 旁边的人就算录下了配对时的全部网络数据，也没法拿去离线一个个试配对码。
//   - 冒充的一方每连一次只能猜一个配对码；显示配对码的那台在一次配对里最多让人试 5 次，然后配对码作废。
// 做法照 RFC 9382（SPAKE2）；群用 RFC 3526 的 2048 位有限域群（第 14 组），只用 Node 自带的 crypto 和 BigInt。
// 角色：A = 输入配对码、发起配对的那台；B = 显示配对码的那台。

const crypto = require('crypto');

// RFC 3526 第 14 组的素数 p（安全素数，p = 2q + 1）；g = 2 生成 q 阶子群（p ≡ 7 mod 8，2 是二次剩余）
const P = BigInt('0x' + [
  'FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74',
  '020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F1437',
  '4FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED',
  'EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF05',
  '98DA48361C55D39A69163FA8FD24CF5F83655D23DCA3AD961C62F356208552BB',
  '9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B',
  'E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF695581718',
  '3995497CEA956AE515D2261898FA051015728E5A8AACAA68FFFFFFFFFFFFFFFF',
].join(''));
const Q = (P - 1n) >> 1n;
const G = 2n;
const BYTES = 256;

function modPow(b, e) {
  let r = 1n;
  b %= P;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % P;
    e >>= 1n;
    b = (b * b) % P;
  }
  return r;
}
const sha512 = (...parts) => { const h = crypto.createHash('sha512'); for (const p of parts) h.update(p); return h.digest(); };
const toInt = b => BigInt('0x' + (Buffer.from(b).toString('hex') || '0'));
const toBuf = n => Buffer.from(n.toString(16).padStart(BYTES * 2, '0'), 'hex');

/** 从一段固定文字算出群里的一个元素（平方后落在 q 阶子群里）。谁也不知道它的离散对数。 */
function element(label) {
  let x = 0n;
  for (let i = 0; i < 5; i++) x = (x << 512n) | toInt(sha512(`${label}|${i}`)); // 2560 位，取模后几乎均匀
  const e = modPow(x % P, 2n);
  if (e <= 1n) throw new Error('bad element');
  return e;
}
const M = element('session-ark/spake2/M');
const N = element('session-ark/spake2/N');

/** 配对码 + 这次配对的随机盐 → 指数 w（两边各自算，配对码本身不上网）。 */
function secret(code, salt) {
  return toInt(sha512('session-ark/spake2/w|', String(salt), '|', String(code))) % Q;
}
/** [1, q-1] 里均匀的随机数（多取 64 位再取模，偏差可以忽略）。 */
function scalar() {
  for (;;) {
    const x = toInt(crypto.randomBytes(BYTES + 8)) % Q;
    if (x > 0n) return x;
  }
}
/** 收到的元素必须在 q 阶子群里（防止小子群攻击）。 */
function valid(e) {
  return typeof e === 'bigint' && e > 1n && e < P - 1n && modPow(e, Q) === 1n;
}

/** 开始一次交换：返回自己这一方的状态和要发给对方的 msg（十六进制）。 */
function start(role, code, salt) {
  if (role !== 'A' && role !== 'B') throw new Error('role');
  const w = secret(code, salt);
  const x = scalar();
  const msg = (modPow(G, x) * modPow(role === 'A' ? M : N, w)) % P;
  return { role, w, x, msg, hex: toBuf(msg).toString('hex') };
}

/** 收到对方的 msg（十六进制），算出两边共同的 K。对方的 msg 不合法时抛错。 */
function finish(me, peerHex) {
  if (typeof peerHex !== 'string' || !/^[0-9a-f]{512}$/.test(peerHex)) throw new Error('bad message');
  const peer = toInt(Buffer.from(peerHex, 'hex'));
  if (!valid(peer)) throw new Error('bad message');
  const mask = modPow(me.role === 'A' ? N : M, me.w);
  const unmasked = (peer * modPow(mask, P - 2n)) % P; // 除以对方掩码：乘逆元（费马小定理）
  const K = modPow(unmasked, me.x);
  if (K <= 1n) throw new Error('bad message');
  return K;
}

/**
 * 两边的钥匙和确认码：从整段交换的内容（双方编号、这次的盐和编号、双方的 msg、K、w）算出来。
 * Ke：用来加密长期钥匙；cA：A 证明自己知道配对码；cB：B 证明自己知道配对码。
 */
function keys({ idA, idB, salt, nonce, msgA, msgB, K, w }) {
  const parts = ['session-ark-pair-v2', idA, idB, salt, nonce, msgA, msgB, toBuf(K).toString('hex'), w.toString(16)];
  const tt = Buffer.concat(parts.map(p => {
    const b = Buffer.from(String(p), 'utf8');
    const len = Buffer.alloc(8); len.writeBigUInt64LE(BigInt(b.length));
    return Buffer.concat([len, b]);
  }));
  const h = sha512(tt);
  const Ke = h.subarray(0, 32), Ka = h.subarray(32);
  const kc = Buffer.from(crypto.hkdfSync('sha256', Ka, Buffer.alloc(0), 'ConfirmationKeys', 64));
  const mac = k => crypto.createHmac('sha256', k).update(tt).digest('hex');
  return { Ke: Buffer.from(Ke), cA: mac(kc.subarray(0, 32)), cB: mac(kc.subarray(32)) };
}

module.exports = { start, finish, keys, _test: { P, Q, G, M, N, modPow, valid, secret } };
