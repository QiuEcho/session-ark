'use strict';
// 数字资产顾问 · 模型服务商报错翻成中文提示

class AdvisorError extends Error {
  constructor(message, code = 'ERROR', status = 0) { super(message); this.code = code; this.status = status; }
}

function detailOf(text) {
  let s = String(text || '').trim();
  try { const j = JSON.parse(s); s = (j.error && (j.error.message || j.error.type || j.error)) || j.message || j.msg || s; } catch { /* 不是 JSON */ }
  s = String(typeof s === 'string' ? s : JSON.stringify(s)).replace(/\s+/g, ' ').trim();
  return s.length > 300 ? s.slice(0, 300) + '…' : s;
}

/** 按 HTTP 状态码给出中文提示。detail：服务商返回的原话（附在后面，方便排查）。 */
function byStatus(status, detail = '') {
  const tail = detail ? `\n服务商的原话：${detailOf(detail)}` : '';
  const E = (msg, code) => new AdvisorError(msg + tail, code, status);
  if (status === 401) return E('API Key 不对，或者已经失效（401）。请到「模型设置」里检查。', 'AUTH');
  if (status === 402) return E('账户余额不足，或者这个模型要付费才能用（402）。', 'PAYMENT');
  if (status === 403) return E('这个 Key 没有权限（403）：可能没开通这个模型，或者所在地区不支持。', 'FORBIDDEN');
  if (status === 404) return E('找不到这个模型或接口地址（404）。检查模型名和接口地址写对没有。', 'NOT_FOUND');
  if (status === 408 || status === 504) return E(`服务商响应超时（${status}），稍后再试。`, 'TIMEOUT');
  if (status === 413) return E('这次发送的内容太长了（413）。可以新开一个对话再试。', 'TOO_LARGE');
  if (status === 429) return E('请求太频繁，或者额度用完了（429）。过一会儿再试。', 'RATE_LIMIT');
  if (status === 529) return E('服务商现在太忙了（529），稍后再试。', 'OVERLOADED');
  if (status >= 500) return E(`服务商那边出错了（${status}），稍后再试。`, 'SERVER');
  if (status === 400) return E('请求被服务商拒绝了（400）。', 'BAD_REQUEST');
  return E(`服务商返回了错误（${status}）。`, 'HTTP');
}

const isAbort = e => !!e && (e.name === 'AbortError' || e.code === 'ABORT' || /UserAbort/.test(e.constructor && e.constructor.name));

/** 任何报错（SDK 的、fetch 的、自己的）→ AdvisorError。 */
function describe(e) {
  if (e instanceof AdvisorError) return e;
  if (isAbort(e)) return new AdvisorError('已停止。', 'ABORT');
  const name = (e && e.constructor && e.constructor.name) || '';
  if (/ConnectionTimeout/.test(name) || (e && /timed? ?out/i.test(e.message || '') && !e.status)) {
    return new AdvisorError('连接超时：服务商很久没有回应。检查网络或代理，稍后再试。', 'TIMEOUT');
  }
  if (e && typeof e.status === 'number' && e.status > 0) return byStatus(e.status, (e.error && JSON.stringify(e.error)) || e.message);
  if (/Connection/.test(name) || (e && /fetch failed|ECONNREFUSED|ENOTFOUND|ECONNRESET|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION|ERR_PROXY|ERR_INTERNET|network/i.test(`${e.message} ${e.cause && e.cause.code}`))) {
    return new AdvisorError('连不上模型服务商。检查网络、代理设置，或者接口地址写对没有。', 'CONNECTION');
  }
  return new AdvisorError((e && e.message) || String(e), 'ERROR');
}

module.exports = { AdvisorError, byStatus, describe, isAbort, detailOf };
