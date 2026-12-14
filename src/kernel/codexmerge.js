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

// ---------- 局域网「挑着传」：只要一部分会话 ----------

/**
 * 一张表按什么归属，返回：
 *   {col, set:'t'}   按会话（threads.id、thread_spawn_edges.child_thread_id、thread_id 列；和 mergeDb 的规则一样，
 *                    另外 turn_metadata 库的 turns.rollout 也是会话编号）
 *   {col, set:'p'}   按项目（projects.id、project_id 列）
 *   null             普通表
 */
function keyOf(name, cols) {
  if (name === 'threads') return { col: 'id', set: 't' };
  if (name === 'thread_spawn_edges' && cols.has('child_thread_id')) return { col: 'child_thread_id', set: 't' };
  if (cols.has('thread_id')) return { col: 'thread_id', set: 't' };
  if (name === 'projects') return { col: 'id', set: 'p' };
  if (cols.has('project_id')) return { col: 'project_id', set: 'p' };
  if (name === 'turns' && cols.has('rollout') && cols.has('turn_id')) return { col: 'rollout', set: 't' };
  return null;
}
/**
 * 每张表怎么筛：按会话/项目（见 keyOf），或者跟着它引用的上级表（外键只有一列、上级表要筛的，比如 facts → turns），
 * 或者整张留着。返回 [{name, ddl, cols(可写的列), key, fk:{col, parent, pcol}}]，上级表排在前面。
 */
function plan(db, schema) {
  const list = tables(db, schema).map(t => {
    const info = db.prepare(`pragma ${schema}.table_xinfo(${q(t.name)})`).all();
    const cols = info.filter(c => !c.hidden).map(c => c.name); // 生成列不能写
    return { name: t.name, ddl: t.sql, cols, key: keyOf(t.name, new Set(info.map(c => c.name))), fk: null };
  });
  const byName = new Map(list.map(t => [t.name, t]));
  const filtered = new Set(list.filter(t => t.key).map(t => t.name));
  for (let pass = 0; pass < 4; pass++) {
    for (const t of list) {
      if (t.key || t.fk) continue;
      const fks = db.prepare(`pragma ${schema}.foreign_key_list(${q(t.name)})`).all();
      const groups = new Map();
      for (const f of fks) { if (!groups.has(f.id)) groups.set(f.id, []); groups.get(f.id).push(f); }
      for (const g of groups.values()) {
        if (g.length !== 1 || !filtered.has(g[0].table) || !byName.has(g[0].table)) continue;
        const parentCols = byName.get(g[0].table).cols;
        const pcol = g[0].to || (byName.get(g[0].table).ddl && /integer\s+primary\s+key/i.test(byName.get(g[0].table).ddl) ? 'rowid' : null);
        if (!pcol || (pcol !== 'rowid' && !parentCols.includes(pcol))) continue;
        t.fk = { col: g[0].from, parent: g[0].table, pcol };
        filtered.add(t.name);
        break;
      }
    }
  }
  const order = [...list.filter(t => t.key), ...list.filter(t => !t.key && !t.fk), ...list.filter(t => t.fk)];
  return order;
}
function keepTables(db, keep) {
  db.exec('create temp table ark_kt(id text primary key); create temp table ark_kp(id text primary key);');
  const it = db.prepare('insert or ignore into temp.ark_kt values (?)'), ip = db.prepare('insert or ignore into temp.ark_kp values (?)');
  for (const id of keep.threads || []) it.run(String(id));
  for (const id of keep.projects || []) ip.run(String(id));
}
/** 「这一行留下」的条件（用在 schema 这个库的表上；归属列是空的行也留下）。 */
function keepWhere(t, schema) {
  if (t.key) return `${q(t.key.col)} is null or lower(${q(t.key.col)}) in (select id from temp.ark_k${t.key.set})`;
  if (t.fk) return `${q(t.fk.col)} is null or ${q(t.fk.col)} in (select ${t.fk.pcol === 'rowid' ? 'rowid' : q(t.fk.pcol)} from ${schema}.${q(t.fk.parent)})`;
  return null;
}

/**
 * 做一份只含 keep 里的会话、项目的新库 dst（src 只读打开，不改）。表结构、索引、触发器和原库一样；
 * 按会话、项目归属的表只拷选中的行，跟着它们的子表只拷对得上的行，其他表整张拷。
 * keep：{ threads: [会话 id], projects: [项目 id] }（小写）。
 * 有看不懂的结构（虚拟表等）或出错时返回 false：调用方改发整份库（收的一方会再按 keep 过滤一遍）。
 */
function subsetDb(DatabaseSync, src, dst, keep) {
  let db;
  try {
    db = new DatabaseSync(dst, { timeout: 30000, enableForeignKeyConstraints: false });
    db.exec('pragma foreign_keys = off');
    db.prepare('attach database ? as s').run(require('url').pathToFileURL(src).href + '?mode=ro'); // 只读：原库一个字节都不会改
    const objs = db.prepare("select type, name, tbl_name, sql from s.sqlite_master where sql is not null order by rowid").all();
    if (objs.some(o => /^\s*create\s+virtual\s+table/i.test(o.sql))) return false;
    const order = plan(db, 's');
    db.exec('begin');
    try {
      keepTables(db, keep);
      for (const o of objs) if (o.type === 'table' && !/^sqlite_/i.test(o.name)) db.exec(o.sql);
      for (const t of order) {
        if (!t.cols.length) continue;
        const cols = t.cols.map(q).join(', ');
        const where = keepWhere(t, 'main');
        // 跟着上级表筛的：上级表已经拷好了，按 main 里的上级行对
        const cond = t.key ? keepWhere(t, 's') : where;
        db.exec(`insert into main.${q(t.name)} (${cols}) select ${cols} from s.${q(t.name)}${cond ? ` where ${cond}` : ''}`);
      }
      // 自增编号的记录照原库的来，免得以后新加的行编号和原来的撞上
      const hasSeq = n => db.prepare(`select count(*) as n from ${n}.sqlite_master where name = 'sqlite_sequence'`).get().n > 0;
      if (hasSeq('s') && hasSeq('main')) {
        db.exec('delete from main.sqlite_sequence');
        db.exec('insert into main.sqlite_sequence (name, seq) select name, seq from s.sqlite_sequence where name in (select name from main.sqlite_master where type = \'table\')');
      }
      // 索引、视图、触发器最后建：拷数据时触发器不会被触发
      for (const type of ['index', 'view', 'trigger']) for (const o of objs) if (o.type === type) db.exec(o.sql);
      for (const pr of ['user_version', 'application_id']) {
        const v = Number(Object.values(db.prepare(`pragma s.${pr}`).get() || {})[0]) || 0;
        if (v) db.exec(`pragma main.${pr} = ${Math.trunc(v)}`);
      }
      db.exec('drop table temp.ark_kt; drop table temp.ark_kp;');
      db.exec('commit');
    } catch (e) { try { db.exec('rollback'); } catch { /* 已经回滚了 */ } throw e; }
    db.exec('detach database s');
    return db.prepare('pragma quick_check').get().quick_check === 'ok';
  } catch {
    return false;
  } finally {
    if (db) db.close();
  }
}

/**
 * 收到的库（临时拷贝）只留 keep 里的会话、项目和跟着它们的子表行，别的行去掉（只改这份拷贝）。
 * 去掉之前先把触发器拿掉、做完再装回去，免得删行时触发器去改别的行。对方已经只发了挑中的部分时，这一步什么也不改。
 * 返回去掉了多少行。
 */
function keepOnly(DatabaseSync, p, keep) {
  const db = new DatabaseSync(p, { timeout: 30000, enableForeignKeyConstraints: false });
  try {
    db.exec('pragma foreign_keys = off');
    const order = plan(db, 'main');
    db.exec('begin immediate');
    try {
      keepTables(db, keep);
      const trig = db.prepare("select name, sql from main.sqlite_master where type = 'trigger' and sql is not null").all();
      for (const t of trig) db.exec(`drop trigger main.${q(t.name)}`);
      let n = 0;
      for (const t of order) {
        const where = keepWhere(t, 'main');
        if (where) n += db.prepare(`delete from main.${q(t.name)} where not (${where})`).run().changes;
      }
      for (const t of trig) db.exec(t.sql);
      db.exec('drop table temp.ark_kt; drop table temp.ark_kp;');
      db.exec('commit');
      return n;
    } catch (e) { try { db.exec('rollback'); } catch { /* 已经回滚了 */ } throw e; }
  } finally { db.close(); }
}

/** 给对方挑选用的会话清单（只读打开）：会话（含子任务的上下级）、项目和项目所在的文件夹。看不懂返回 null。 */
function catalogOf(DatabaseSync, p) {
  const db = new DatabaseSync(p, { readOnly: true, timeout: 30000 });
  try {
    const names = new Set(tables(db, 'main').map(t => t.name));
    if (!names.has('threads')) return null;
    const cols = new Set(tableInfo(db, 'main', 'threads').map(c => c.name));
    if (!cols.has('id')) return null;
    const has = c => cols.has(c);
    const opt = (c, as) => (has(c) ? `${q(c)} as ${as}` : `null as ${as}`);
    const upd = has('updated_at_ms') ? 'coalesce(updated_at_ms, updated_at * 1000)' : has('updated_at') ? 'updated_at * 1000' : '0';
    const labels = ['name', 'title', 'preview', 'first_user_message'].filter(has).map(n => `nullif(${q(n)}, '')`);
    const label = labels.length ? `coalesce(${labels.join(', ')}, '')` : "''";
    const vis = has('preview') ? "coalesce(preview, '') <> ''" : '1';
    const threads = db.prepare(`select id, ${upd} as ms, ${label} as label, (${vis}) as vis, ${opt('source', 'source')},
      ${opt('archived', 'archived')}, ${opt('cwd', 'cwd')}, ${opt('rollout_path', 'rollout')}, ${opt('project_id', 'project')} from threads`).all()
      .map(r => {
        let parent = null, sub = false;
        const src = String(r.source || '');
        if (src.startsWith('{')) {
          sub = true;
          try { const j = JSON.parse(src); parent = (j && j.subagent && j.subagent.thread_spawn && j.subagent.thread_spawn.parent_thread_id) || null; } catch { /* 看不懂就当没有上级 */ }
        }
        return { id: String(r.id), ms: Number(r.ms) || 0, title: String(r.label || '').split(/\s+/).filter(Boolean).join(' ').slice(0, 80),
          shown: !!r.vis && !sub, archived: !!r.archived, cwd: String(r.cwd || ''), sub,
          parent: parent ? String(parent) : null, rollout: r.rollout ? String(r.rollout) : '', project: r.project ? String(r.project) : null };
      });
    if (names.has('thread_spawn_edges')) {
      const ec = new Set(tableInfo(db, 'main', 'thread_spawn_edges').map(c => c.name));
      if (ec.has('parent_thread_id') && ec.has('child_thread_id')) {
        const byId = new Map(threads.map(t => [t.id, t]));
        for (const e of db.prepare('select parent_thread_id as p, child_thread_id as c from thread_spawn_edges').all()) {
          const t = byId.get(String(e.c));
          if (t && e.p) t.parent = String(e.p);
        }
      }
    }
    const projects = [];
    if (names.has('projects')) {
      const roots = new Map();
      if (names.has('project_roots')) {
        for (const r of db.prepare('select project_id as p, path from project_roots order by position').all()) {
          if (!roots.has(String(r.p))) roots.set(String(r.p), []);
          if (r.path) roots.get(String(r.p)).push(String(r.path));
        }
      }
      const pc = new Set(tableInfo(db, 'main', 'projects').map(c => c.name));
      for (const r of db.prepare(`select id${pc.has('name') ? ', name' : ''} from projects`).all()) {
        projects.push({ id: String(r.id), name: String(r.name || ''), roots: roots.get(String(r.id)) || [] });
      }
    }
    return { threads, projects };
  } finally { db.close(); }
}

module.exports = { mergeDb, decide, clockOf, schemaVersion, dropThreads, rewritePaths, subsetDb, keepOnly, catalogOf, keyOf, SKIP, LOCAL_HOST_ONLY };
