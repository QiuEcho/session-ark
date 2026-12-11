'use strict';
// Codex 数据库合并：把另一份 Codex 数据（other）合进这一份（base），两边的会话都留下。
//
// 规则（和 Claude 一样「共存、以最新为准」）：
//   - 一条会话是一个整体：它在各个库、各张表里的行，要么整条用 base 的，要么整条用 other 的，不拼半截。
//   - 只在一边有的会话：加进来。两边都有：用「最后更新时间」较新的那份；一样新就用 base 的。
//   - 项目（projects 及其子表）同样按项目整体、取较新的。
//   - 其他普通表：按主键取并集（base 已有的行不动）。
//   - 机器自己的状态（迁移记录、后台任务、云端聊天缓存、同步水位等）：只用 base 的，不合并。
// base 库原地修改，整个合并在一个事务里，出错自动回滚。调用方负责事先把 base 的原样另存一份。

const SKIP = new Set([
  '_sqlx_migrations', 'codex_schema_migrations', 'sqlite_sequence', 'sqlite_stat1', 'sqlite_stat4',
  'backfill_state', 'rollout_migration_state', 'rollout_migration_skipped_rollouts', 'remote_control_enrollments',
  'external_agent_config_imports', 'jobs', 'consolidation_progress', 'queued_thread_revisions',
  'local_thread_catalog_sync_state', 'local_thread_catalog_metadata', 'local_thread_catalog_hosts',
  'local_thread_catalog_scan_checkpoints', 'local_thread_catalog_scan_entries', 'local_thread_catalog_history_coverage',
  'active_chat_turns', 'local_app_server_feature_enablement',
]);
// 这些表里有别的「主机」（云端聊天、远程电脑）的行，只合并本机（host_id = 'local'）的
const LOCAL_HOST_ONLY = new Set(['local_thread_catalog', 'thread_timeline_ledger', 'live_visualization_suggestions']);

const q = s => `"${String(s).replace(/"/g, '""')}"`;

function tableInfo(db, schema, name) {
  return db.prepare(`pragma ${schema}.table_info(${q(name)})`).all();
}
function tables(db, schema) {
  return db.prepare(`select name, sql from ${schema}.sqlite_master where type='table' and name not like 'sqlite_%'`).all();
}

/** 会话的「最后更新时间」：Map(id → 毫秒)。没有 threads 表返回 null。 */
function threadClock(db, schema) {
  const names = new Set(tables(db, schema).map(t => t.name));
  if (!names.has('threads')) return null;
  const cols = new Set(tableInfo(db, schema, 'threads').map(c => c.name));
  let upd = cols.has('updated_at_ms') ? 'coalesce(updated_at_ms, updated_at * 1000)' : cols.has('updated_at') ? 'updated_at * 1000' : '0';
  // 归档不会改 updated_at，只记 archived_at（秒）：也算一次更新
  if (cols.has('archived_at')) upd = `max(${upd}, coalesce(archived_at, 0) * 1000)`;
  const out = new Map();
  for (const r of db.prepare(`select id, ${upd} as ms from ${schema}.threads`).all()) out.set(String(r.id), Number(r.ms) || 0);
  return out;
}

/** 两边会话的去留：{ update: other 较新、要整条换成 other 的, add: 只在 other 有, keep: 两边都有、用 base 的,
 *  skip: 用户删掉过的、不要加回来的 }。 */
function decide(baseClock, otherClock, skip = new Set()) {
  const update = [], add = [], keep = [];
  for (const [id, ms] of otherClock) {
    if (!baseClock.has(id)) { if (!skip.has(id)) add.push(id); }
    else if (ms > baseClock.get(id)) update.push(id);
    else keep.push(id);
  }
  return { update, add, keep, skip: [...skip].filter(id => !baseClock.has(id)) };
}

/**
 * 把 otherPath 合进 basePath（原地改 base）。
 * decisions：会话的去留（通常由 state 库算出来，所有库共用）；不给就用本库的 threads 表现算。
 * rewritePath：threads.rollout_path 换成本机路径的函数（不给就原样）。
 * 返回统计：{ added, updated, kept, rows: {表: 新增行数}, dropped: {表: 因冲突没放进来的行数} }
 */
function mergeDb(DatabaseSync, basePath, otherPath, { decisions = null, rewritePath = null } = {}) {
  const db = new DatabaseSync(basePath, { timeout: 30000, enableForeignKeyConstraints: false });
  const stats = { added: 0, updated: 0, kept: 0, projects: 0, rows: {}, replaced: {}, dropped: {}, changed: false };
  const run = sqlText => db.prepare(sqlText).run().changes;
  try {
    db.exec('pragma foreign_keys = off');
    db.exec(`attach database '${otherPath.replace(/'/g, "''")}' as o`);
    if (rewritePath) db.function('ark_path', { deterministic: true }, p => (p == null ? p : rewritePath(String(p))));
    let dec = decisions;
    if (!dec) {
      const b = threadClock(db, 'main'), x = threadClock(db, 'o');
      dec = b && x ? decide(b, x) : { update: [], add: [], keep: [], skip: [] };
    }
    stats.added = dec.add.length; stats.updated = dec.update.length; stats.kept = dec.keep.length;

    db.exec('begin immediate');
    try {
      db.exec('create temp table ark_w(id text primary key); create temp table ark_k(id text primary key); create temp table ark_s(id text primary key);');
      const insW = db.prepare('insert or ignore into temp.ark_w values (?)');
      const insK = db.prepare('insert or ignore into temp.ark_k values (?)');
      const insS = db.prepare('insert or ignore into temp.ark_s values (?)');
      for (const id of dec.update) insW.run(id);
      for (const id of dec.keep) insK.run(id);
      for (const id of dec.skip || []) insS.run(id);

      // 项目：按 updated_at_ms 比，整体取较新的
      const otherNames = new Set(tables(db, 'o').map(t => t.name));
      const baseTables = tables(db, 'main');
      const has = (schema, t, c) => tableInfo(db, schema, t).some(x => x.name === c);
      let projW = [], projK = [];
      if (otherNames.has('projects') && baseTables.some(t => t.name === 'projects') && has('main', 'projects', 'updated_at_ms') && has('o', 'projects', 'updated_at_ms')) {
        const b = new Map(db.prepare('select id, updated_at_ms as ms from main.projects').all().map(r => [String(r.id), Number(r.ms) || 0]));
        for (const r of db.prepare('select id, updated_at_ms as ms from o.projects').all()) {
          const id = String(r.id);
          if (!b.has(id)) continue;
          if ((Number(r.ms) || 0) > b.get(id)) projW.push(id); else projK.push(id);
        }
        stats.projects = db.prepare('select count(*) as n from o.projects where id not in (select id from main.projects)').get().n;
      }
      db.exec('create temp table ark_pw(id text primary key); create temp table ark_pk(id text primary key);');
      for (const id of projW) db.prepare('insert or ignore into temp.ark_pw values (?)').run(id);
      for (const id of projK) db.prepare('insert or ignore into temp.ark_pk values (?)').run(id);

      for (const { name, sql: ddl } of baseTables) {
        if (SKIP.has(name) || !otherNames.has(name)) continue;
        const bc = tableInfo(db, 'main', name), oc = new Set(tableInfo(db, 'o', name).map(c => c.name));
        const cols = bc.map(c => c.name).filter(c => oc.has(c));
        if (!cols.length) continue;
        const colList = cols.map(q).join(', ');
        const selList = cols.map(c => (name === 'threads' && c === 'rollout_path' && rewritePath ? `ark_path(${q(c)})` : q(c))).join(', ');
        const pk = bc.filter(c => c.pk > 0);
        const hostFilter = LOCAL_HOST_ONLY.has(name) && oc.has('host_id') ? " and host_id = 'local'" : '';
        const T = `main.${q(name)}`, O = `o.${q(name)}`;
        const colsSet = new Set(cols);

        // 这张表按什么归属：会话、项目，还是普通表
        let key = null, W = null, K = null, S = '';
        const TS = ' and %K not in (select id from temp.ark_s)';
        if (name === 'threads') { key = 'id'; W = 'temp.ark_w'; K = 'temp.ark_k'; S = TS; }
        else if (name === 'thread_spawn_edges' && colsSet.has('child_thread_id')) { key = 'child_thread_id'; W = 'temp.ark_w'; K = 'temp.ark_k'; S = TS; }
        else if (colsSet.has('thread_id')) { key = 'thread_id'; W = 'temp.ark_w'; K = 'temp.ark_k'; S = TS; }
        else if (name === 'projects') { key = 'id'; W = 'temp.ark_pw'; K = 'temp.ark_pk'; }
        else if (colsSet.has('project_id')) { key = 'project_id'; W = 'temp.ark_pw'; K = 'temp.ark_pk'; }

        const before = db.prepare(`select count(*) as n from ${T}`).get().n;
        let expected = 0, touched = 0;
        if (key) {
          const k = q(key);
          // 1. 另一边较新的：本表里 other 有这条的行，就整条换成 other 的
          const replaceFrom = `select distinct ${k} from ${O} where ${k} in (select id from ${W})${hostFilter}`;
          const removed = db.prepare(`select count(*) as n from ${T} where ${k} in (${replaceFrom})${hostFilter}`).get().n;
          if (run(`delete from ${T} where ${k} in (${replaceFrom})${hostFilter}`)) stats.replaced[name] = removed;
          expected += db.prepare(`select count(*) as n from ${O} where ${k} in (select id from ${W})${hostFilter}`).get().n;
          touched += run(`insert or ignore into ${T} (${colList}) select ${selList} from ${O} where ${k} in (select id from ${W})${hostFilter}`);
          // 2. 只在 other 有的（或者两边会话表里都没有、本表 base 也没有的）：加进来；用 base 的那些不碰
          const addWhere = `${k} not in (select id from ${W}) and ${k} not in (select id from ${K}) and ${k} not in (select ${k} from ${T} where ${k} is not null${hostFilter})${hostFilter}${S.replace('%K', k)}`;
          expected += db.prepare(`select count(*) as n from ${O} where ${addWhere}`).get().n;
          touched += run(`insert or ignore into ${T} (${colList}) select ${selList} from ${O} where ${addWhere}`);
          expected -= removed; // 下面用「现在行数 - 原来行数」核对：换掉的行先减掉
        } else if (pk.length || /without\s+rowid/i.test(ddl || '')) {
          expected = db.prepare(`select count(*) as n from (select ${colList} from ${O} except select ${colList} from ${T})`).get().n;
          touched += run(`insert or ignore into ${T} (${colList}) select ${colList} from ${O}`);
        } else {
          // 没有主键的表：只加 base 里没有的、完全一样的行不重复加
          expected = db.prepare(`select count(*) as n from (select ${colList} from ${O} except select ${colList} from ${T})`).get().n;
          touched += run(`insert into ${T} (${colList}) select ${colList} from ${O} except select ${colList} from ${T}`);
        }
        const after = db.prepare(`select count(*) as n from ${T}`).get().n;
        const got = after - before;
        if (got) stats.rows[name] = got;
        if (touched || stats.replaced[name]) stats.changed = true;
        if (key ? got < expected : false) stats.dropped[name] = expected - got;
      }
      // 侧栏缓存换了内容：让 ChatGPT 知道要刷新
      if (baseTables.some(t => t.name === 'local_thread_catalog_metadata') && stats.changed) {
        db.exec('update main.local_thread_catalog_metadata set catalog_revision = catalog_revision + 1');
      }
      db.exec('drop table temp.ark_w; drop table temp.ark_k; drop table temp.ark_s; drop table temp.ark_pw; drop table temp.ark_pk;');
      db.exec('commit');
    } catch (e) {
      try { db.exec('rollback'); } catch { /* 已经回滚了 */ }
      throw e;
    }
    db.exec('detach database o');
    return stats;
  } finally {
    db.close();
  }
}

/** 迁移版本号（_sqlx_migrations 的最大版本；ChatGPT 自己的库用迁移条数）。 */
function schemaVersion(DatabaseSync, p) {
  const db = new DatabaseSync(p, { readOnly: true, timeout: 30000 });
  try {
    const names = new Set(tables(db, 'main').map(t => t.name));
    if (names.has('_sqlx_migrations')) return Number(db.prepare('select max(version) as v from _sqlx_migrations').get().v) || 0;
    if (names.has('codex_schema_migrations')) return Number(db.prepare('select count(*) as v from codex_schema_migrations').get().v) || 0;
    return null;
  } finally { db.close(); }
}

/** 一个库里的会话时间表（只读打开）。 */
function clockOf(DatabaseSync, p) {
  const db = new DatabaseSync(p, { readOnly: true, timeout: 30000 });
  try { return threadClock(db, 'main'); } finally { db.close(); }
}

/** 新电脑上直接用备份库的拷贝时：去掉用户删掉过的会话（只改这份拷贝）。 */
function dropThreads(DatabaseSync, p, ids) {
  const db = new DatabaseSync(p, { timeout: 30000, enableForeignKeyConstraints: false });
  try {
    db.exec('begin immediate');
    db.exec('create temp table ark_d(id text primary key)');
    const ins = db.prepare('insert or ignore into temp.ark_d values (?)');
    for (const id of ids) ins.run(id);
    for (const { name } of tables(db, 'main')) {
      if (SKIP.has(name)) continue;
      const cols = new Set(tableInfo(db, 'main', name).map(c => c.name));
      const key = name === 'threads' ? 'id' : name === 'thread_spawn_edges' && cols.has('child_thread_id') ? 'child_thread_id' : cols.has('thread_id') ? 'thread_id' : null;
      if (key) db.exec(`delete from main.${q(name)} where ${q(key)} in (select id from temp.ark_d)`);
    }
    db.exec('drop table temp.ark_d');
    db.exec('commit');
  } catch (e) { try { db.exec('rollback'); } catch { /* */ } throw e; } finally { db.close(); }
}

/** threads.rollout_path 换成这台电脑上的路径。 */
function rewritePaths(DatabaseSync, p, rewritePath) {
  const db = new DatabaseSync(p, { timeout: 30000, enableForeignKeyConstraints: false });
  try {
    if (!tables(db, 'main').some(t => t.name === 'threads')) return;
    if (!tableInfo(db, 'main', 'threads').some(c => c.name === 'rollout_path')) return;
    db.function('ark_path', { deterministic: true }, x => (x == null ? x : rewritePath(String(x))));
    db.exec('update threads set rollout_path = ark_path(rollout_path) where rollout_path is not null and rollout_path <> ark_path(rollout_path)');
  } finally { db.close(); }
}

module.exports = { mergeDb, decide, clockOf, schemaVersion, dropThreads, rewritePaths, SKIP, LOCAL_HOST_ONLY };
