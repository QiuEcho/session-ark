'use strict';
// 数字资产顾问 · 发给模型之前先遮住看起来像密钥的内容
// 聊天记录里常有人顺手贴了 API Key、Token、密码。顾问读到的内容要发给用户选的模型服务商，发之前先遮住。
// 宁可多遮（偶尔遮掉一段普通文字），也不要漏。

const MASK = kind => `［已遮住：${kind}］`;

// [类型, 正则]。只匹配有明显特征的写法，避免把普通文字遮掉。
const PATTERNS = [
  ['私钥', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g],
  ['JWT', /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g],
  ['API Key', /\bsk-(?:ant-|proj-|svcacct-|admin-|or-v1-)?[A-Za-z0-9_-]{20,}/g],
  ['GitHub Token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g],
  ['GitLab Token', /\bglpat-[A-Za-z0-9_-]{20,}/g],
  ['AWS Key', /\b(?:AKIA|ASIA|AGPA|AIDA|AROA)[0-9A-Z]{16}\b/g],
  ['Google Key', /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ['Slack Token', /\bxox[abposr]-[A-Za-z0-9-]{10,}/g],
  ['Stripe Key', /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g],
  ['Hugging Face Token', /\bhf_[A-Za-z0-9]{30,}/g],
  ['npm Token', /\bnpm_[A-Za-z0-9]{36}\b/g],
  ['Token', /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{20,}/g],
];

// 网址里带的账号密码：scheme://用户:密码@主机
const URL_CRED = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/:@'"]+):([^\s/@'"]+)@/gi;
// 「密码：xxx」「api_key = xxx」这类写法：留下名字，遮住值
const ASSIGN = /((?:password|passwd|pwd|passphrase|secret|client[_-]?secret|token|access[_-]?token|refresh[_-]?token|api[_-]?key|apikey|access[_-]?key|secret[_-]?key|private[_-]?key|auth|cookie|密码|口令|密钥|秘钥|私钥|令牌)["']?\s*(?:[:=：]|\bis\b|是)\s*["'`]?)([^\s"'`，。,;；)）\]}]{6,})/gi;

/** 把 text 里像密钥的内容遮住。extra：一定要遮的字符串（比如用户自己填的 API Key）。 */
function redact(text, extra = []) {
  let s = String(text == null ? '' : text);
  for (const k of extra) {
    if (typeof k === 'string' && k.length >= 8) s = s.split(k).join(MASK('你的 API Key'));
  }
  for (const [kind, re] of PATTERNS) s = s.replace(re, MASK(kind));
  s = s.replace(URL_CRED, (m, scheme, user) => `${scheme}${user}:${MASK('密码')}@`);
  s = s.replace(ASSIGN, (m, name, value) => (value.startsWith('［已遮住') ? m : name + MASK('密码或密钥')));
  return s;
}

module.exports = { redact };
