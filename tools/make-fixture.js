'use strict';
// 开发用：造一台假的「电脑」，用来在沙盒里试 App，不碰本机真实数据。
//   node tools/make-fixture.js [目标文件夹，默认 .sandbox] [--backed-up]
// 生成：
//   Library/Application Support/Claude      旧账号 α（28 条会话）→ 现在登录的是新账号（3 条会话）
//   Library/Application Support/Claude-3p   第三方模式账号（9 条会话）
//   .claude/projects/…                      聊天正文、项目记忆；.claude/CLAUDE.md；file-history
//   项目/…                                  一部分会话的项目文件夹（另一部分故意不存在，用来测「找不到项目文件夹」提醒）
// 还有一份假的 ~/.codex（Codex）：12 条会话。加 --backed-up 时，另有一台「MacBook Air」做过一次 Codex 备份（16 条），
// 这样 Codex 页会显示「待还原」。
// 加 --backed-up：先做一次备份，并补几条更早的备份记录，让「备份记录」页的图表有内容。

const fs = require('fs');
const path = require('path');
const K = require('../src/kernel/core');
const CX = require('../src/kernel/codex');

const root = path.resolve(process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : path.join(__dirname, '..', '.sandbox'));
const backedUp = process.argv.includes('--backed-up');
if (fs.existsSync(root)) {
  if (!fs.existsSync(path.join(root, '.ark-fixture'))) { console.error('目标文件夹已存在且不是假数据，停止：' + root); process.exit(1); }
  fs.rmSync(root, { recursive: true, force: true });
}
fs.mkdirSync(root, { recursive: true });
fs.writeFileSync(path.join(root, '.ark-fixture'), '这个文件夹是 tools/make-fixture.js 生成的假数据，可以随便删。\n');

const support = path.join(root, 'Library', 'Application Support');
const logs = path.join(root, 'Library', 'Logs');
const home = path.join(root, '.claude');
const slug = p => p.replace(/[^A-Za-z0-9]/g, '-');
const DAY = 864e5;
const NOW = Date.now();
let seed = 7;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const uuid = () => 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => ((rnd() * 16) | (c === 'y' ? 8 : 0)).toString(16).slice(-1));
const touch = (p, ms) => fs.utimesSync(p, ms / 1000, ms / 1000);
const write = (p, s, ms) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); if (ms) touch(p, ms); };

const PROJECTS = ['网店发货工具', '问卷调查网站', '星座运势网站', '游戏模组', '会话方舟', '数据看板', '小程序后台', '个人博客'];
const MISSING = ['旧电脑上的项目', '客户官网改版'];   // 这两个文件夹在这台电脑上不存在
const projDir = name => path.join(root, '项目', name);
for (const p of PROJECTS) fs.mkdirSync(projDir(p), { recursive: true });

const TOPICS = [
  ['发货脚本 Cookie 失效排查', '登录状态过一阵就掉了，帮我看看是哪里的问题', '看了日志，Cookie 在凌晨 4 点被服务端轮换，脚本没有重新读取。我加了一个过期检测，失效时自动重新登录。'],
  ['首页首屏加载优化', '首页打开要 4 秒，能不能快一点', '主要慢在三张没压缩的大图和一个同步加载的统计脚本。图片改成 WebP + 懒加载，脚本改成 defer，本地测下来首屏 1.1 秒。'],
  ['卡片布局调整', '九宫格卡片在手机上会重叠', '手机宽度下把卡片缩到 62%，第 5、6 张改成上下排列，已经在 375 宽度下检查过不再重叠。'],
  ['模组配置项整理', '把配置项按类别分一下组', '分成了「外观」「战斗」「对话」三组，旧配置名保留兼容，存档不会丢。'],
  ['备份内核测试补齐', 'Python 版的测试都移植过来了吗', '13 个场景全部移植，包括换账号、换电脑、删除不恢复、正文分叉，全部通过。'],
  ['周报数据导出', '导出成 Excel，按周汇总', '按自然周汇总，加了环比列，导出文件名带日期。'],
  ['订单接口限流', '高峰期接口 429 了', '加了令牌桶限流和指数退避重试，压测 200 并发没有再出现 429。'],
  ['文章目录自动生成', '长文章想要一个侧边目录', '按 h2/h3 生成目录，滚动时高亮当前章节。'],
  ['支付回调签名校验', '回调偶尔验签失败', '原因是金额字段被转成了浮点数，改成按原始字符串验签。'],
  ['暗色模式适配', '加一个暗色模式', '用 CSS 变量做了两套配色，跟随系统设置，也能手动切换。'],
  ['日志轮转', '日志文件太大了', '按天切分，保留 14 天，单个文件超过 50MB 也会切。'],
  ['图片上传压缩', '用户上传的图太大', '上传前在浏览器里压到长边 1920，质量 0.82，平均体积降到原来的 18%。'],
  ['数据库索引优化', '订单列表查询很慢', '给 (user_id, created_at) 加了联合索引，查询从 2.3 秒降到 40 毫秒。'],
  ['部署脚本整理', '每次部署要敲好多命令', '合成了一个 deploy.sh，带回滚和健康检查。'],
  ['错误监控接入', '线上报错我都不知道', '前端加了全局错误捕获，按天汇总发到后台。'],
];

function chatLines(cli, cwd, [title, q, a], extraTurns, t0) {
  const lines = [];
  let t = t0;
  const push = (type, role, text) => { t += 40e3 + rnd() * 90e3; lines.push(JSON.stringify({ type, sessionId: cli, cwd, timestamp: new Date(t).toISOString(), message: { role, content: role === 'user' ? text : [{ type: 'text', text }] } })); };
  push('user', 'user', q);
  push('assistant', 'assistant', a);
  for (let i = 0; i < extraTurns; i++) {
    push('user', 'user', ['好的，再帮我检查一下边界情况', '这个改动会影响到别的地方吗', '可以，顺便把注释补上', '测试一下看看'][i % 4]);
    lines.push(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } }));
    push('assistant', 'assistant', ['检查过了，空值和超长输入都处理了。', '只影响这一个模块，其他地方没有引用。', '注释已补上。', '测试全部通过。'][i % 4]);
  }
  return { text: lines.join('\n') + '\n', end: t };
}

function login(app, acc, org) {
  const d = path.join(support, app);
  fs.mkdirSync(path.join(d, 'claude-code-sessions', acc, org), { recursive: true });
  write(path.join(d, 'config.json'), JSON.stringify({ lastKnownAccountUuid: acc }));
}
function sessions(app, acc, org, n, fromDaysAgo, toDaysAgo, opts = {}) {
  const folder = path.join(support, app, 'claude-code-sessions', acc, org);
  fs.mkdirSync(folder, { recursive: true });
  const out = [];
  for (let i = 0; i < n; i++) {
    const topic = TOPICS[(i + (opts.offset || 0)) % TOPICS.length];
    const missing = opts.missing && i % 5 === 3;
    const proj = missing ? MISSING[i % 2] : PROJECTS[(i * 3 + (opts.offset || 0)) % PROJECTS.length];
    const cwd = missing ? path.join(root, '其他电脑', proj) : projDir(proj);
    const created = NOW - (fromDaysAgo - (fromDaysAgo - toDaysAgo) * (i / Math.max(1, n - 1))) * DAY;
    const sid = uuid(), cli = uuid();
    const { text, end } = chatLines(cli, cwd, topic, 1 + Math.floor(rnd() * 5), created);
    const noTx = opts.noTx && i % 9 === 4;   // 正文已被清理的
    if (!noTx) write(path.join(home, 'projects', slug(cwd), `${cli}.jsonl`), text, end);
    const rec = {
      sessionId: `local_${sid}`, cliSessionId: cli, title: topic[0] + (i >= TOPICS.length ? `（${Math.floor(i / TOPICS.length) + 1}）` : ''),
      cwd, createdAt: Math.floor(created), lastActivityAt: Math.floor(end), lastFocusedAt: Math.floor(end),
      model: rnd() < .6 ? 'claude-opus-5-5' : 'claude-sonnet-5-5', isStarred: i % 7 === 0, isArchived: i % 6 === 5,
      bridgeSessionIds: [uuid()],
    };
    write(path.join(folder, `local_${sid}.json`), JSON.stringify(rec, null, 2), end);
    out.push(rec);
  }
  return out;
}
function appLog(app, ms) { write(path.join(logs, app, 'main.log'), 'running\n', ms); }

// 第三方模式账号（最早用的）
const accB = uuid(), orgB = uuid();
login('Claude-3p', accB, orgB);
sessions('Claude-3p', accB, orgB, 9, 120, 70, { offset: 4 });
appLog('Claude-3p', NOW - 65 * DAY);

// Claude：旧账号 α，后来换成新账号
const accA = uuid(), orgA = uuid();
sessions('Claude', accA, orgA, 28, 68, 4, { missing: true, noTx: true });
const accC = uuid(), orgC = uuid();
login('Claude', accC, orgC);
sessions('Claude', accC, orgC, 3, 2, 0.05, { offset: 9 });
appLog('Claude', NOW - 0.02 * DAY);

// 项目记忆、全局规则、文件快照
for (const p of PROJECTS.slice(0, 5)) write(path.join(home, 'projects', slug(projDir(p)), 'memory', 'MEMORY.md'), `# ${p}\n- 测试命令：npm test\n`, NOW - 3 * DAY);
write(path.join(home, 'CLAUDE.md'), '# 全局规则\n用中文沟通。\n', NOW - 20 * DAY);
for (let i = 0; i < 40; i++) write(path.join(home, 'file-history', uuid(), `${uuid().slice(0, 8)}@v${1 + (i % 3)}`), 'snapshot ' + i, NOW - i * DAY / 2);
write(path.join(home, 'settings.json'), JSON.stringify({ cleanupPeriodDays: 30 }), NOW - 30 * DAY);

// ---------- Codex ----------
const CODEX_TOPICS = ['重构订单状态机', '给博客加 RSS', '修复图片懒加载闪烁', '接口文档生成', '小程序登录改造', '单元测试补齐',
  '把配置迁到 TOML', 'CI 缓存加速', '数据看板筛选器', '清理废弃依赖', '错误码统一', '日志脱敏', '国际化文案抽取', '定时任务改造', '搜索结果高亮', '性能火焰图分析'];
// Codex 的聊天正文（和现在的 Codex 一样的格式）：开头是会话信息和 Codex 自己塞进来的环境说明，然后是你和 AI 的对话、工具调用
function codexRollout(id, cwd, topic, t0) {
  let t = t0;
  const at = () => new Date((t += 30e3 + rnd() * 60e3)).toISOString();
  const item = payload => JSON.stringify({ timestamp: at(), type: 'response_item', payload });
  const msg = (role, text) => item({ type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] });
  return [
    JSON.stringify({ timestamp: at(), type: 'session_meta', payload: { id, cwd, originator: 'codex_vscode', cli_version: '0.80.0' } }),
    msg('user', `<environment_context>\n  <cwd>${cwd}</cwd>\n</environment_context>`),
    msg('user', `${topic}，先看看现在的代码`),
    item({ type: 'function_call', name: 'shell', arguments: '{"command":["rg","--files"]}', call_id: 'c1' }),
    item({ type: 'function_call_output', call_id: 'c1', output: 'src/index.js' }),
    msg('assistant', `看过了。「${topic}」主要改两处：入口的配置读取和对应的测试。我先改配置读取。`),
    msg('user', '可以，改完跑一下测试'),
    item({ type: 'function_call', name: 'shell', arguments: '{"command":["npm","test"]}', call_id: 'c2' }),
    msg('assistant', '改好了，测试全部通过。'),
  ].join('\n') + '\n';
}
function fakeCodex(home, ids, ageShift) {
  const warn = process.emitWarning; process.emitWarning = () => {};
  const { DatabaseSync } = require('node:sqlite');
  process.emitWarning = warn;
  fs.mkdirSync(path.join(home, 'sqlite'), { recursive: true });
  let db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
  db.exec(`create table _sqlx_migrations(version integer primary key, description text);
    create table threads(id text primary key, rollout_path text, created_at integer, created_at_ms integer, updated_at integer, updated_at_ms integer,
      source text, cwd text, title text, name text, preview text, archived integer, is_pinned integer, model text, first_user_message text, tokens_used integer)`);
  for (let v = 1; v <= 62; v++) db.prepare('insert into _sqlx_migrations values(?, ?)').run(v, 'm');
  const ins = db.prepare('insert into threads values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  const h = new DatabaseSync(path.join(home, 'thread_history_1.sqlite'));
  h.exec('create table _sqlx_migrations(version integer primary key, description text); create table thread_items(thread_id text, n integer, item_json text)');
  for (const i of ids) {
    const t = CODEX_TOPICS[i % CODEX_TOPICS.length], id = `0199${String(i).padStart(4, '0')}-codex-fixture`;
    const ms = NOW - (i * 1.7 + ageShift) * DAY, cms = ms - 2 * DAY;
    const ro = path.join(home, 'sessions', '2026', '12', `rollout-${id}.jsonl`);
    write(ro, codexRollout(id, projDir(PROJECTS[i % PROJECTS.length]), t, cms), ms);
    ins.run(id, ro, Math.floor(cms / 1000), cms, Math.floor(ms / 1000), ms, 'vscode', projDir(PROJECTS[i % PROJECTS.length]), t, null, t, 0, i === 1 ? 1 : 0,
      ['gpt-5.5-codex', 'gpt-5.5', 'gpt-5.5-codex-mini'][i % 3], t, 20000 + i * 7311);
    h.prepare('insert into thread_items values(?, ?, ?)').run(id, 0, JSON.stringify({ text: t }));
  }
  // 子任务（左侧栏不显示）
  ins.run('sub-0001', '', 0, NOW - DAY, 0, NOW - DAY, '{"subagent":true}', projDir(PROJECTS[0]), '子任务', null, 'x', 0, 0, 'gpt-5.5-codex-mini', 'x', 100);
  db.close(); h.close();
  db = new DatabaseSync(path.join(home, 'sqlite', 'codex.db')); db.exec("create table kv(k, v); insert into kv values('a', 'b')"); db.close();
  db = new DatabaseSync(path.join(home, 'logs_2.sqlite')); db.exec('create table logs(x)'); db.close();
  write(path.join(home, '.codex-global-state.json'), JSON.stringify({ 'project-order': PROJECTS.slice(0, 4).map(projDir) }), NOW - DAY);
  write(path.join(home, 'config.toml'), 'model = "gpt-5.5-codex"\n', NOW - 9 * DAY);
  write(path.join(home, 'AGENTS.md'), '# 规则\n用中文沟通。\n', NOW - 20 * DAY);
  write(path.join(home, 'auth.json'), '{"note":"假的登录信息，不会被备份"}', NOW - DAY);
  write(path.join(home, 'memories', 'MEMORY.md'), '- 测试命令 npm test\n', NOW - 4 * DAY);
  write(path.join(home, 'skills', 'deploy', 'SKILL.md'), '部署技能', NOW - 12 * DAY);
  for (let i = 0; i < 6; i++) write(path.join(home, 'generated_images', `img-${i}.png`), 'png'.repeat(4000 + i * 900), NOW - i * DAY);
  write(path.join(home, 'plugins', 'cache', 'big.bin'), 'x'.repeat(5000), NOW - DAY);
}
const range = (a, b) => Array.from({ length: b - a }, (_, i) => a + i);
fakeCodex(path.join(root, '.codex'), [...range(3, 12), 20, 21, 22], 0.6);   // 这台：12 条（3 条只有这台有）

const data = path.join(root, '备份库');
function webExports(dataDir) {
  const dir = path.join(dataDir, '网页导出');
  const day = ms => { const d = new Date(ms), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };
  const items = [
    { site: 'chatgpt', id: 'fixture-share-0001', title: '独立开发者怎么定价', at: NOW - 9 * DAY, raw: { format: 'octane', title: '独立开发者怎么定价', sharedContent: { title: '独立开发者怎么定价', originalCreatedAt: NOW - 10 * DAY }, messages: [
      { role: 'user', content: '我做了一个桌面小工具，不知道该一次性买断还是订阅' },
      { role: 'assistant', content: '看用户多久用一次、你多久更新一次。偶尔用、更新少，买断更容易卖；天天用、持续更新，订阅更合适。可以先买断，大版本升级再收费。' },
      { role: 'user', content: '那价格定多少合适' },
      { role: 'assistant', content: '先看同类工具的价格区间，定在中间偏下，留出早鸟折扣的空间。上线后看转化率再调。' },
    ] } },
    { site: 'claude', id: 'fixture-share-0002', title: '用 SQLite 做本地缓存', at: NOW - 3 * DAY, raw: { snapshot_name: '用 SQLite 做本地缓存', created_at: new Date(NOW - 4 * DAY).toISOString(), chat_messages: [
      { sender: 'human', created_at: new Date(NOW - 4 * DAY).toISOString(), content: [{ type: 'text', text: '桌面应用想缓存接口数据，用 SQLite 还是 JSON 文件' }] },
      { sender: 'assistant', created_at: new Date(NOW - 4 * DAY + 6e4).toISOString(), content: [{ type: 'text', text: '数据多、要按条件查，用 SQLite；只是几份配置，用 JSON 文件就够了。SQLite 记得开 WAL，写入更稳。' }] },
    ] } },
  ];
  const records = [];
  for (const it of items) {
    const SITE = { chatgpt: 'ChatGPT', claude: 'Claude' }[it.site];
    const base = path.join(dir, SITE, `${day(it.at)} ${it.title}`);
    const url = `https://${it.site === 'chatgpt' ? 'chatgpt.com' : 'claude.ai'}/share/${it.id}`;
    write(base + '.json', JSON.stringify({ source: url, site: it.site, exportedAt: it.at, raw: it.raw }, null, 2), it.at);
    write(base + '.md', `# ${it.title}\n\n（假数据）\n`, it.at);
    const n = it.raw.messages ? it.raw.messages.length : it.raw.chat_messages.length;
    records.unshift({ id: it.id, site: it.site, url, title: it.title, messages: n, rounds: Math.ceil(n / 2), created: it.at - DAY, exportedAt: it.at,
      hash: it.id.slice(-8), md: base + '.md', json: base + '.json', format: 'md', bytes: 1000, preview: [], again: false });
  }
  write(path.join(dir, '导出记录.json'), JSON.stringify(records, null, 2), NOW - 3 * DAY);
}
(async () => {
if (backedUp) {
  // 另一台电脑「MacBook Air」上的 Codex：16 条，比这台的新，做过一次备份
  const air = path.join(root, '其他电脑', 'MacBook Air', '.codex');
  fakeCodex(air, range(0, 16), 0.1);
  await CX.backup({ codexHome: air, dataDir: data, machine: { id: 'fixture-macbook-air', name: 'MacBook Air' }, checkRunning: false });

  const opts = { supportDir: support, logsDir: logs, claudeHome: home, dataDir: data, env: {}, platform: process.platform };
  // 先只备份旧账号的时代：把新账号文件夹挪开，备份，再挪回来
  const cDir = path.join(support, 'Claude', 'claude-code-sessions', accC);
  const hold = path.join(root, '.hold-account');
  fs.renameSync(cDir, hold);
  fs.writeFileSync(path.join(support, 'Claude', 'config.json'), JSON.stringify({ lastKnownAccountUuid: accA }));
  K.backup(opts);
  fs.renameSync(hold, cDir);
  fs.writeFileSync(path.join(support, 'Claude', 'config.json'), JSON.stringify({ lastKnownAccountUuid: accC }));
  // 网页导出：两条编的分享对话（ChatGPT、Claude 各一条），和「网页导出」页存下来的格式一样
  webExports(data);
  // 补几条更早的备份记录（图表用）
  const log = path.join(data, '备份记录.txt');
  const cur = fs.readFileSync(log, 'utf8');
  const fmt = ms => { const d = new Date(ms), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; };
  const old = [];
  for (const [d, files, mb, n] of [[26, 412, 38.2, 21], [19, 37, 4.1, 24], [12, 22, 2.7, 30], [8, 18, 1.9, 33], [5, 9, 0.8, 35]]) old.push(`${fmt(NOW - d * DAY)}  新增/更新 ${files} 个文件（${mb} MB），备份里共 ${n} 条会话`);
  fs.writeFileSync(log, old.join('\n') + '\n' + cur);
}
console.log('假数据已生成：' + root);
console.log(`  Codex：这台 12 条${backedUp ? ' · 备份里是「MacBook Air」的 16 条（待还原）' : ''}`);
console.log(`  旧账号 Claude/${accA.slice(0, 8)} 28 条 · 第三方 Claude-3p/${accB.slice(0, 8)} 9 条 · 当前 Claude/${accC.slice(0, 8)} 3 条${backedUp ? ' · 已备份过一次' : ''}`);
})().catch(e => { console.error(e); process.exit(1); });
