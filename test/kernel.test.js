'use strict';
// 备份内核的测试：在临时沙盒里模拟换账号、换电脑，不碰本机真实数据。
// 场景和 Python 版的 测试/test_backup.py 一一对应。
// 运行：npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const K = require('../src/kernel/core');

const slug = p => p.replace(/[^A-Za-z0-9]/g, '-');

function sandbox() {
  const root = fs.mkdtempSync(path.join(__dirname, '沙盒-'));
  let t = Date.now() / 1000; // 模拟时钟从现在往后走，和恢复时写入的真实时间先后一致
  const clock = () => (t += 60);
  return { root, clock, data: path.join(root, '数据'), cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

class Machine {
  constructor(root, clock) {
    this.root = root;
    this.support = path.join(root, 'Library/Application Support');
    this.logs = path.join(root, 'Library/Logs');
    this.home = path.join(root, '.claude');
    this.clock = clock;
    fs.mkdirSync(this.home, { recursive: true });
    fs.mkdirSync(path.join(root, 'proj'), { recursive: true });
  }
  touch(p, t) { t = t || this.clock(); fs.utimesSync(p, t, t); }
  login(app, acc, orgs = ['org1']) {
    this.app = app; this.acc = acc; this.org = orgs[0];
    const d = path.join(this.support, app);
    for (const org of orgs) fs.mkdirSync(path.join(d, 'claude-code-sessions', acc, org), { recursive: true });
    fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify({ lastKnownAccountUuid: acc }));
    const log = path.join(this.logs, app, 'main.log');
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.writeFileSync(log, 'running');
    this.touch(log);
  }
  get folder() { return path.join(this.support, this.app, 'claude-code-sessions', this.acc, this.org); }
  recordPath(sid) { return path.join(this.folder, `local_${sid}.json`); }
  transcript(sid) { return path.join(this.home, 'projects', slug(path.join(this.root, 'proj')), `cli-${sid}.jsonl`); }
  record(sid) { return JSON.parse(fs.readFileSync(this.recordPath(sid), 'utf8')); }
  writeRecord(sid, rec) { const p = this.recordPath(sid); fs.writeFileSync(p, JSON.stringify(rec)); this.touch(p); }
  newSession(sid, title, extra = {}) {
    const t = this.clock();
    this.writeRecord(sid, {
      sessionId: `local_${sid}`, cliSessionId: `cli-${sid}`, title, cwd: path.join(this.root, 'proj'),
      createdAt: Math.floor(t * 1000), lastActivityAt: Math.floor(t * 1000), isStarred: false, isArchived: false, ...extra,
    });
    this.chat(sid, `${title} 第一句`, null, false);
  }
  chat(sid, text, title = null, bump = true) {
    const tx = this.transcript(sid);
    fs.mkdirSync(path.dirname(tx), { recursive: true });
    fs.appendFileSync(tx, JSON.stringify({ text }) + '\n');
    this.touch(tx);
    if (bump) {
      const rec = this.record(sid);
      rec.lastActivityAt = Math.floor(this.clock() * 1000);
      if (title) rec.title = title;
      this.writeRecord(sid, rec);
    }
  }
  memory(name, text) {
    const p = path.join(this.home, 'projects', slug(path.join(this.root, 'proj')), 'memory', name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
    const t = this.clock();
    this.touch(p, t); this.touch(path.dirname(p), t);
    return p;
  }
  titles() {
    return fs.readdirSync(this.folder).filter(n => n.startsWith('local_'))
      .map(n => JSON.parse(fs.readFileSync(path.join(this.folder, n), 'utf8')).title).sort();
  }
  snapshot() {
    const out = {};
    const walk = d => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else { const s = fs.statSync(p); out[p] = `${s.size}:${s.mtimeMs}`; }
      }
    };
    walk(this.root);
    return out;
  }
  opts(data, extra = {}) {
    return { supportDir: this.support, claudeHome: this.home, dataDir: data, logsDir: this.logs, env: {}, ...extra };
  }
  backup(data, extra) { return K.backup(this.opts(data, extra)); }
  restore(data, extra) {
    const before = Object.keys(this.snapshot());
    const plan = K.planRestore(this.opts(data, extra));
    const res = K.applyRestore(this.opts(data, extra), plan, { checkRunning: false });
    const after = new Set(Object.keys(this.snapshot()));
    for (const p of before) assert.ok(after.has(p), `恢复不能让本机少文件：${p}`);
    return { plan: K.summarize(plan), res };
  }
}

test('A → B(3p) → C → 回到 A：合并、改名、置顶、云端字段', (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const m = new Machine(path.join(s.root, '笔记本'), s.clock);
  m.login('Claude', 'accA');
  m.newSession('s1', 'A 的项目一', { bridgeSessionIds: ['cloud-1'], scheduledTaskId: 'task-1' });
  m.newSession('s2', 'A 的项目二');
  m.newSession('s3', 'A 的项目三');
  m.newSession('s4', 'A 的项目四');
  const aS1Before = fs.readFileSync(m.recordPath('s1'), 'utf8');
  m.backup(s.data);

  m.login('Claude-3p', 'accB', ['00000000']);
  m.newSession('b0', 'B 开的第一条');
  let r = m.restore(s.data);
  assert.equal(r.plan.app, 'Claude-3p');
  assert.equal(r.plan.scope, 'accB/00000000');
  assert.equal(r.plan.latestTitle, 'B 开的第一条');
  assert.deepEqual(m.titles(), ['A 的项目一', 'A 的项目三', 'A 的项目二', 'A 的项目四', 'B 开的第一条']);
  const bS1 = m.record('s1');
  assert.deepEqual(bS1.bridgeSessionIds, []);
  assert.ok(!('scheduledTaskId' in bS1));

  m.chat('s1', 'B 里接着聊项目一', '项目一（B 里改了名）');
  m.newSession('b1', 'B 的新项目');
  let rec = m.record('s3'); rec.isStarred = true; m.writeRecord('s3', rec);
  rec = m.record('s4'); rec.lastFocusedAt = 123; m.writeRecord('s4', rec);
  const b = m.backup(s.data);
  assert.equal(b.current, 'Claude-3p/accB/00000000');
  assert.equal(b.currentCount, 6);
  assert.equal(b.currentInBackup, 6);
  assert.ok(fs.existsSync(path.join(s.data, 'sessions-Claude-3p/accB/00000000/local_b1.json')));

  m.login('Claude', 'accC', ['orgC']);
  m.newSession('c0', 'C 开的第一条');
  r = m.restore(s.data);
  assert.equal(r.plan.scope, 'accC/orgC');
  assert.equal(r.plan.newRecords, 6);
  assert.deepEqual(m.titles(), ['A 的项目三', 'A 的项目二', 'A 的项目四', 'B 开的第一条', 'B 的新项目', 'C 开的第一条', '项目一（B 里改了名）']);
  assert.match(fs.readFileSync(m.transcript('s1'), 'utf8'), /B 里接着聊项目一/);
  m.chat('s2', 'C 里接着聊项目二');
  m.backup(s.data);

  m.login('Claude', 'accA');
  r = m.restore(s.data);
  assert.equal(r.plan.scope, 'accA/org1');
  assert.deepEqual([r.plan.newRecords, r.plan.updatedRecords, r.plan.upToDate], [3, 3, 1]);
  assert.equal(m.record('s3').isStarred, true);
  assert.ok(!('lastFocusedAt' in m.record('s4')));
  assert.deepEqual(m.titles(), ['A 的项目三', 'A 的项目二', 'A 的项目四', 'B 开的第一条', 'B 的新项目', 'C 开的第一条', '项目一（B 里改了名）']);
  const aS1 = m.record('s1');
  assert.deepEqual(aS1.bridgeSessionIds, ['cloud-1']);
  assert.equal(aS1.scheduledTaskId, 'task-1');
  const log = fs.readFileSync(r.res.record, 'utf8');
  assert.ok(log.includes(`替换 ${m.recordPath('s1')}`));
  const saved = path.join(r.res.undoDir, m.recordPath('s1').slice(1));
  assert.equal(fs.readFileSync(saved, 'utf8'), aS1Before);

  r = m.restore(s.data);
  assert.equal(r.plan.nothingToDo, true);
  assert.equal(r.res.added, 0);
});

test('删掉的会话：删了以后没再聊过就不恢复；在别的账号接着聊过就恢复成最新的；App 的删除标记不碰', (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const m = new Machine(path.join(s.root, '笔记本'), s.clock);
  m.login('Claude', 'accA');
  m.newSession('s1', '留着的');
  m.newSession('s2', '后来删掉的');
  m.backup(s.data);
  m.login('Claude-3p', 'accB', ['00000000']);
  m.newSession('b0', 'B 的');
  m.restore(s.data);
  // 在 B 里删掉 s2：App 删掉记录，留下 deleted_s2，里面是删除时间（毫秒）
  fs.unlinkSync(m.recordPath('s2'));
  const marker = path.join(m.folder, 'deleted_s2');
  const delMs = String(Math.floor(s.clock() * 1000));
  fs.writeFileSync(marker, delMs);
  m.backup(s.data);
  // 新账号 C：s2 删了以后没人聊过 → 不恢复
  m.login('Claude', 'accC');
  m.newSession('c0', 'C 的');
  let r = m.restore(s.data);
  assert.equal(r.plan.skippedDeleted, 1);
  assert.deepEqual(m.titles(), ['B 的', 'C 的', '留着的']);
  // 回到 B 再同步：也不恢复
  m.login('Claude-3p', 'accB', ['00000000']);
  r = m.restore(s.data);
  assert.ok(!m.titles().includes('后来删掉的'), '删掉它的账号里，没人聊过就不回来');
  // A 里 s2 还在（同步从来不删），在 A 里接着聊
  m.login('Claude', 'accA');
  assert.ok(m.titles().includes('后来删掉的'));
  m.chat('s2', '在 A 里接着聊');
  const newer = m.record('s2').lastActivityAt;
  m.backup(s.data);
  // 再到 B 同步：删了以后有人聊过 → 恢复过来，是最新的那版；App 的删除标记原样不动
  m.login('Claude-3p', 'accB', ['00000000']);
  r = m.restore(s.data);
  assert.equal(r.plan.skippedDeleted, 0);
  assert.ok(m.titles().includes('后来删掉的'));
  assert.equal(m.record('s2').lastActivityAt, newer);
  assert.equal(fs.readFileSync(marker, 'utf8'), delMs, 'App 留的删除标记原样不动');
});

test('本机删掉的记忆不会被恢复回来', (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const m = new Machine(path.join(s.root, '笔记本'), s.clock);
  m.login('Claude', 'accA');
  m.newSession('s1', '项目');
  const keep = m.memory('keep.md', '留着');
  const gone = m.memory('gone.md', '要删的');
  m.backup(s.data);
  fs.unlinkSync(gone);
  m.touch(path.dirname(gone));
  m.login('Claude-3p', 'accB');
  m.newSession('b0', 'B 的');
  m.restore(s.data);
  assert.ok(fs.existsSync(keep));
  assert.ok(!fs.existsSync(gone));
});

function twoApps(s) {
  const m = new Machine(path.join(s.root, '笔记本'), s.clock);
  m.login('Claude', 'accA');
  m.newSession('s1', 'A 的');
  m.login('Claude-3p', 'accB', ['00000000']);
  m.newSession('b0', 'B 的');
  m.backup(s.data);
  return m;
}

test('自动判断：选最近用过的 App 数据文件夹', (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const m = twoApps(s);
  assert.equal(K.planRestore(m.opts(s.data)).scope, 'accB/00000000');
  m.touch(path.join(m.logs, 'Claude', 'main.log'));
  const p = K.planRestore(m.opts(s.data));
  assert.equal(p.app, 'Claude');
  assert.equal(p.scope, 'accA/org1');
});

test('在 Claude 会话里运行时以环境变量为准', (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const m = twoApps(s);
  m.touch(path.join(m.logs, 'Claude', 'main.log'));
  let env = { CLAUDE_CODE_EXECPATH: `${m.support}/Claude-3p/claude-code/2.1/claude.app/Contents/MacOS/claude` };
  let p = K.planRestore(m.opts(s.data, { env }));
  assert.equal(p.scope, 'accB/00000000');
  assert.equal(p.how, '当前 Claude 会话');
  env = { CLAUDE_CODE_EXECPATH: `${m.support}/Claude/claude-code/2.1/claude.app/Contents/MacOS/claude`, CLAUDE_CODE_ACCOUNT_UUID: 'accA', CLAUDE_CODE_ORGANIZATION_UUID: 'orgX' };
  p = K.planRestore(m.opts(s.data, { env }));
  assert.equal(p.scope, 'accA/orgX');
});

test('新账号还没有会话时拒绝，并且什么都不写', (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const m = twoApps(s);
  m.login('Claude', 'accC', ['o1', 'o2']);
  const before = m.snapshot();
  assert.throws(() => K.planRestore(m.opts(s.data)), e => e.code === 'EMPTY_ACCOUNT' && /随便开一个会话/.test(e.message));
  assert.deepEqual(m.snapshot(), before);
});

test('只预览不写入', (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const m = twoApps(s);
  m.login('Claude', 'accC');
  m.newSession('c0', 'C 的');
  const before = m.snapshot();
  const plan = K.summarize(K.planRestore(m.opts(s.data)));
  assert.equal(plan.newRecords, 2);
  assert.deepEqual(m.snapshot(), before);
});

test('备份：旧的文件夹格式照样能读、写到一半的记录跳过、只增不减', (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const m = new Machine(path.join(s.root, '笔记本'), s.clock);
  m.login('Claude', 'accA');
  m.newSession('s1', 'A 的');
  fs.writeFileSync(path.join(m.folder, 'local_bad.json'), '{"title": "写到一半');
  m.backup(s.data);
  assert.ok(fs.existsSync(path.join(s.data, 'sessions/accA/org1/local_s1.json')));
  assert.ok(!fs.existsSync(path.join(s.data, 'sessions/accA/org1/local_bad.json')));
  const st = K.status(m.opts(s.data));
  assert.deepEqual(st.folders, [{ app: 'Claude', scope: 'accA/org1', sessions: 1 }]);
  assert.equal(st.history[0].kind, 'backup');
  fs.unlinkSync(m.transcript('s1')); // 本机被自动清理了
  m.backup(s.data);
  assert.ok(fs.existsSync(path.join(s.data, 'projects', slug(path.join(m.root, 'proj')), 'cli-s1.jsonl')));
});

test('换电脑：笔记本 → Mac mini → 回到笔记本', (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const R = path.join(s.root, '电脑');
  const lapData = path.join(s.root, '笔记本的数据'), miniData = path.join(s.root, 'mini的数据');
  const lap = new Machine(R, s.clock);
  lap.login('Claude', 'accA');
  lap.newSession('s1', '项目一');
  lap.newSession('s2', '项目二');
  lap.memory('MEMORY.md', '- 笔记 1\n');
  lap.backup(lapData);

  fs.renameSync(R, path.join(s.root, '笔记本放一边'));
  const mini = new Machine(R, s.clock);
  fs.cpSync(lapData, miniData, { recursive: true, preserveTimestamps: true });
  mini.login('Claude', 'accA');
  mini.newSession('m0', 'mini 开的第一条');
  let r = mini.restore(miniData);
  assert.equal(r.plan.newRecords, 2);
  assert.deepEqual(mini.titles(), ['mini 开的第一条', '项目一', '项目二']);
  assert.match(fs.readFileSync(mini.transcript('s1'), 'utf8'), /项目一 第一句/);
  assert.ok(Math.abs(fs.statSync(mini.transcript('s1')).mtimeMs / 1000 - Date.now() / 1000) < 600, '恢复出来的修改时间要是现在');

  mini.chat('s1', 'mini 上接着聊', '项目一（mini 改名）');
  mini.memory('新记忆.md', '在 mini 上记的');
  mini.memory('MEMORY.md', '- 笔记 1\n- 新记忆\n');
  mini.backup(miniData);

  fs.renameSync(R, path.join(s.root, 'mini放一边'));
  fs.renameSync(path.join(s.root, '笔记本放一边'), R);
  fs.rmSync(lapData, { recursive: true });
  fs.cpSync(miniData, lapData, { recursive: true, preserveTimestamps: true });
  const backupTx = path.join(lapData, 'projects', slug(path.join(R, 'proj')), 'cli-s1.jsonl');
  const backupRec = path.join(lapData, 'sessions/accA/org1/local_s1.json');
  const longTx = fs.readFileSync(backupTx, 'utf8'), newRec = fs.readFileSync(backupRec, 'utf8');

  // 忘了先恢复就点了备份：笔记本上的旧版本不能盖掉备份里 mini 的新版本
  const b = lap.backup(lapData);
  assert.ok(b.ahead > 0);
  assert.equal(fs.readFileSync(backupTx, 'utf8'), longTx);
  assert.equal(fs.readFileSync(backupRec, 'utf8'), newRec);

  lap.login('Claude', 'accA');
  r = lap.restore(lapData);
  assert.deepEqual([r.plan.newRecords, r.plan.updatedRecords], [1, 1]);
  assert.match(fs.readFileSync(lap.transcript('s1'), 'utf8'), /mini 上接着聊/);
  const mem = path.join(lap.home, 'projects', slug(path.join(R, 'proj')), 'memory');
  assert.equal(fs.readFileSync(path.join(mem, '新记忆.md'), 'utf8'), '在 mini 上记的');
  assert.equal(fs.readFileSync(path.join(mem, 'MEMORY.md'), 'utf8'), '- 笔记 1\n- 新记忆\n');
  assert.deepEqual(lap.titles(), ['mini 开的第一条', '项目一（mini 改名）', '项目二']);
  const undo = r.res.undoDir;
  assert.equal(fs.readFileSync(path.join(undo, lap.transcript('s1').slice(1)), 'utf8').split('\n').length - 1, 1);
  assert.equal(fs.readFileSync(path.join(undo, path.join(mem, 'MEMORY.md').slice(1)), 'utf8'), '- 笔记 1\n');
});

test('同一会话在两处分别聊过：两份都保住', (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const lap = new Machine(path.join(s.root, '笔记本'), s.clock);
  lap.login('Claude', 'accA');
  lap.newSession('s1', '项目一');
  lap.backup(s.data);
  const backupTx = path.join(s.data, 'projects', slug(path.join(lap.root, 'proj')), 'cli-s1.jsonl');
  fs.appendFileSync(backupTx, '{"text": "另一台上聊的"}\n');
  lap.touch(backupTx);
  lap.chat('s1', '这台上聊的', null, false);
  const r = lap.restore(s.data);
  assert.equal(r.plan.split, 1);
  const tx = fs.readFileSync(lap.transcript('s1'), 'utf8');
  assert.match(tx, /这台上聊的/);
  assert.doesNotMatch(tx, /另一台上聊的/);
  const b = lap.backup(s.data);
  assert.equal(b.split, 1);
  const oldDir = path.join(s.data, '旧版本', 'projects');
  const found = [];
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.startsWith('cli-s1.jsonl.')) found.push(p); } };
  walk(oldDir);
  assert.equal(found.length, 1);
  assert.match(fs.readFileSync(found[0], 'utf8'), /另一台上聊的/);
  assert.match(fs.readFileSync(backupTx, 'utf8'), /这台上聊的/);
});

// 只在明确给出路径时才跑：ARK_TEST_PY_DATA=<Python 版的备份文件夹> npm test（只读：确认 status 能解析，不写任何东西）
const PY_DATA = process.env.ARK_TEST_PY_DATA;
test('和 Python 版共用备份文件夹：读得懂 Python 写的备份', { skip: !PY_DATA && '没有设置 ARK_TEST_PY_DATA' }, (t) => {
  const real = path.resolve(PY_DATA);
  const before = fs.statSync(path.join(real, '备份记录.txt')).mtimeMs;
  const st = K.status({ supportDir: path.join(os.tmpdir(), '不存在'), claudeHome: path.join(os.tmpdir(), '不存在'), dataDir: real, env: {} });
  assert.ok(st.sessions.length > 0);
  assert.ok(st.history.some(e => e.kind === 'backup'));
  assert.equal(fs.statSync(path.join(real, '备份记录.txt')).mtimeMs, before);
});

test('撤销恢复：新建的挪走、替换的放回，之后改过的不动', (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const m = new Machine(path.join(s.root, '笔记本'), s.clock);
  m.login('Claude', 'accA');
  m.newSession('s1', '项目一');
  m.newSession('s2', '项目二');
  m.backup(s.data);
  m.login('Claude', 'accB');
  m.newSession('b0', 'B 的');
  m.chat('s1', 'B 不存在这条', null, false); // 让 B 机器上有 s1 的正文（同一台电脑正文共用）
  m.backup(s.data);
  // 在 A 里把项目二改名（之后要被替换回来）
  m.login('Claude', 'accA');
  let rec = m.record('s2'); rec.title = '项目二（A 改名）'; rec.lastActivityAt += 1; m.writeRecord('s2', rec);
  m.backup(s.data);
  m.login('Claude', 'accB');
  const before = m.titles();
  const r = m.restore(s.data);
  assert.ok(r.res.added >= 2);
  assert.deepEqual(m.titles(), ['B 的', '项目一', '项目二（A 改名）']);
  // 恢复后又接着用了项目一：撤销时它要保留
  const later = s.clock() + 3600;
  fs.utimesSync(m.recordPath('s1'), later, later);
  const u = K.undoRestore(m.opts(s.data), path.basename(r.res.record), { checkRunning: false });
  assert.deepEqual(u.kept, [m.recordPath('s1')]);
  assert.deepEqual(m.titles(), ['B 的', '项目一']);
  assert.ok(fs.existsSync(path.join(u.asideDir, m.recordPath('s2').slice(1))), '移出的文件还在');
  assert.throws(() => K.undoRestore(m.opts(s.data), path.basename(r.res.record), { checkRunning: false }), e => e.code === 'ALREADY_UNDONE');
  assert.equal(K.history(K.resolve(m.opts(s.data))).find(e => e.kind === 'restore').undone, true);
  void before;
});

test('同步动画的分组 + 读聊天内容', (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const m = new Machine(path.join(s.root, '笔记本'), s.clock);
  m.login('Claude', 'accA');
  m.newSession('s1', '项目一');
  m.newSession('s2', '项目二');
  m.backup(s.data);
  m.login('Claude-3p', 'accB', ['00000000']);
  m.newSession('b0', 'B 的');
  m.backup(s.data);
  const sm = K.syncModel(m.opts(s.data));
  assert.equal(sm.target.scope, 'accB/00000000');
  assert.deepEqual(sm.sources.map(x => x.scope), ['accA/org1']);
  assert.deepEqual(sm.newNames.sort(), ['local_s1.json', 'local_s2.json']);
  // 一份像 Claude Code 那样的正文
  const tx = m.transcript('s1');
  fs.writeFileSync(tx, [
    { type: 'user', message: { role: 'user', content: '帮我看看这个项目' }, timestamp: '2026-12-08T10:00:00Z' },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '好的，我先读目录。' }, { type: 'tool_use', name: 'Bash' }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ls 输出' }] } },
    { type: 'user', isMeta: true, message: { role: 'user', content: '<system-reminder>x</system-reminder>' } },
    { type: 'user', message: { role: 'user', content: '继续' } },
  ].map(x => JSON.stringify(x)).join('\n') + '\n');
  m.backup(s.data);
  const p = K.preview(m.opts(s.data), 'cli-s1');
  assert.equal(p.turns, 2);
  assert.deepEqual(p.messages.map(x => x.text), ['帮我看看这个项目', '好的，我先读目录。', '继续']);
  const md = K.toMarkdown(m.opts(s.data), 'cli-s1', '项目一');
  assert.match(md, /^# 项目一/);
  assert.match(md, /## Claude/);
  const st = K.status(m.opts(s.data));
  assert.ok(st.sessions.find(r => r.cliSessionId === 'cli-s1').transcriptBytes > 0);
  const v = K.vaultStats(m.opts(s.data));
  assert.equal(v.transcripts, 3);
});

// ---------- 数据安全（2026-12-09 构建前检查后加的） ----------

function filesUnder(root) {
  const out = [];
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else out.push(p); } };
  if (fs.existsSync(root)) walk(root);
  return out;
}

test('备份：记忆文件改过（不是接着写）时，备份里的旧版本留在「旧版本」里', (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const m = new Machine(path.join(s.root, '笔记本'), s.clock);
  m.login('Claude', 'accA');
  m.newSession('s1', '项目一');
  m.memory('偏好.md', '第一版：喜欢简洁\n');
  m.backup(s.data);
  m.memory('偏好.md', '第二版：完全改写了，而且更长更长更长\n');
  m.backup(s.data);
  const kept = filesUnder(path.join(s.data, '旧版本')).filter(p => path.basename(p).startsWith('偏好.md.'));
  assert.equal(kept.length, 1);
  assert.equal(fs.readFileSync(kept[0], 'utf8'), '第一版：喜欢简洁\n');
  m.chat('s1', '接着聊'); // 聊天正文只是往后接着写：不进旧版本
  m.backup(s.data);
  assert.ok(!filesUnder(path.join(s.data, '旧版本')).some(p => p.includes('cli-s1.jsonl')));
});

test('恢复到一半出错：已经写进去的都有记录，可以撤销', (t) => {
  const s = sandbox(); t.after(s.cleanup);
  const a = new Machine(path.join(s.root, '笔记本'), s.clock);
  a.login('Claude', 'accA');
  a.newSession('s1', '项目一');
  a.newSession('s2', '项目二');
  a.backup(s.data);
  const b = new Machine(path.join(s.root, 'mini'), s.clock);
  b.login('Claude', 'accB');
  b.newSession('b0', 'B 的');
  const projects = path.join(b.home, 'projects');
  fs.chmodSync(projects, 0o555); // 让复制聊天正文时出错（模拟磁盘满、没权限）
  t.after(() => { try { fs.chmodSync(projects, 0o755); } catch { /* 沙盒已经清掉了 */ } });
  const o = b.opts(s.data);
  const plan = K.planRestore(o);
  assert.throws(() => K.applyRestore(o, plan, { checkRunning: false }), e => e.code === 'RESTORE_PARTIAL');
  fs.chmodSync(projects, 0o755);
  assert.deepEqual(b.titles(), ['B 的', '项目一', '项目二'], '出错前已经加进去的列表记录');
  const ev = K.history(K.resolve(o)).find(e => e.kind === 'restore');
  assert.equal(ev.partial, true);
  assert.ok(ev.added >= 2, '清单是先记后写的：出错的那个也记着（文件没建成，撤销时会跳过）');
  K.undoRestore(o, ev.record, { checkRunning: false });
  assert.deepEqual(b.titles(), ['B 的'], '撤销后回到恢复前');
});
