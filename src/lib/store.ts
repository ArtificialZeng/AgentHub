// Unified timeline: every agent's messages / reasoning / tool calls in one SQLite DB (WAL + FTS5).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { DATA_DIR } from './config.ts';
import type { AgentId, AgentStatus, Item, Thread } from './types.ts';

/** In-process event bus. Events: 'item' (Item), 'delta' ({agent,threadId,key,text}), 'thread' (Thread), 'status' ({agent,status,detail}), 'turnDone' (TurnDone). */
export const bus = new EventEmitter();
bus.setMaxListeners(100);

fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 }); // first start on this computer
const db = new DatabaseSync(path.join(DATA_DIR, 'hub.sqlite'));
db.exec(`
  pragma journal_mode = wal;
  create table if not exists items (
    id integer primary key autoincrement,
    agent text not null, thread_id text not null, role text not null, text text not null,
    ts integer not null, origin text, final integer default 0, native_id text
  );
  create unique index if not exists items_native on items(agent, native_id) where native_id is not null;
  create index if not exists items_thread on items(agent, thread_id, id);
  create virtual table if not exists items_fts using fts5(text, content='items', content_rowid='id');
  create trigger if not exists items_ai after insert on items begin
    insert into items_fts(rowid, text) values (new.id, new.text);
  end;
  create table if not exists threads (
    agent text not null, id text not null, title text, owner text not null, status text,
    updated_at integer not null, cwd text, primary key (agent, id)
  );
  create table if not exists kv (k text primary key, v text);
`);
// Migration: user-chosen display name for a conversation (set from the phone app / web UI); the agent's own title is kept.
if (!(db.prepare('pragma table_info(threads)').all() as any[]).some((c) => c.name === 'alias')) db.exec('alter table threads add column alias text');
// Migration: pinned conversations stay on top of the list on every device (value = when it was pinned).
if (!(db.prepare('pragma table_info(threads)').all() as any[]).some((c) => c.name === 'pinned')) db.exec('alter table threads add column pinned integer');
// Migration: sub-conversations (an agent's sub-agents) point at the conversation that started them; `sub` is their role name.
if (!(db.prepare('pragma table_info(threads)').all() as any[]).some((c) => c.name === 'parent')) db.exec('alter table threads add column parent text; alter table threads add column sub text');
// Migration: a conversation that is gone from the agent's own app (deleted there, or a duplicate of a renamed one) is
// kept but no longer listed.
if (!(db.prepare('pragma table_info(threads)').all() as any[]).some((c) => c.name === 'hidden')) db.exec('alter table threads add column hidden integer');
db.exec(`
  -- A conversation is shown in the order things happened (ts), not the order the hub learned about them (id):
  -- history is loaded in pieces, often long after newer messages were recorded live.
  create index if not exists items_thread_ts on items(agent, thread_id, ts, id);
  -- Per conversation: newest message (any of user/agent), newest agent message, highest item id, number of items.
  create table if not exists tails (
    agent text not null, thread_id text not null, last_id integer, last_ts integer, la_id integer, la_ts integer,
    hi integer not null default 0, n integer not null default 0, primary key (agent, thread_id)
  );
  -- Where each adapter stands in mirroring a conversation from the agent's own storage (JSON, adapter-specific).
  create table if not exists marks (agent text not null, id text not null, v text, primary key (agent, id));
`);
// Migration: `rt` = when stored messages of a conversation were last corrected (their time or text). A phone holding
// an older value drops its copy of that conversation and fetches it again.
if (!(db.prepare('pragma table_info(tails)').all() as any[]).some((c) => c.name === 'rt')) db.exec('alter table tails add column rt integer');
if (!(db.prepare('select 1 from tails limit 1').get()) && db.prepare('select 1 from items limit 1').get()) {
  // first run with this table: build it from what is already stored
  db.exec(`
    insert into tails (agent, thread_id, hi, n) select agent, thread_id, max(id), count(*) from items group by agent, thread_id;
    update tails set (last_id, last_ts) = (select id, ts from items i where i.agent = tails.agent and i.thread_id = tails.thread_id and i.role in ('user','agent') order by ts desc, id desc limit 1);
    update tails set (la_id, la_ts) = (select id, ts from items i where i.agent = tails.agent and i.thread_id = tails.thread_id and i.role = 'agent' order by ts desc, id desc limit 1);
  `);
}

const insItem = db.prepare(`insert or ignore into items (agent, thread_id, role, text, ts, origin, final, native_id)
  values (?, ?, ?, ?, ?, ?, ?, ?)`);
export function addItem(it: Item): Item | null {
  const text = (it.text ?? '').toString();
  if (!text.trim()) return null;
  const r = insItem.run(it.agent, it.threadId, it.role, text, it.ts ?? Date.now(), it.origin ?? null, it.final ? 1 : 0, it.nativeId ?? null);
  if (!r.changes) return null; // duplicate native id
  const saved = { ...it, text, id: Number(r.lastInsertRowid) };
  const ts = saved.ts ?? Date.now();
  const chat = it.role === 'user' || it.role === 'agent';
  upTail.run(it.agent, it.threadId, chat ? saved.id : null, chat ? ts : null, it.role === 'agent' ? saved.id : null, it.role === 'agent' ? ts : null, saved.id);
  bus.emit('item', saved);
  return saved;
}
const upTail = db.prepare(`insert into tails (agent, thread_id, last_id, last_ts, la_id, la_ts, hi, n) values (?, ?, ?, ?, ?, ?, ?, 1)
  on conflict(agent, thread_id) do update set
    last_id = case when excluded.last_ts is not null and (last_ts is null or excluded.last_ts >= last_ts) then excluded.last_id else last_id end,
    last_ts = case when excluded.last_ts is not null and (last_ts is null or excluded.last_ts >= last_ts) then excluded.last_ts else last_ts end,
    la_id = case when excluded.la_ts is not null and (la_ts is null or excluded.la_ts >= la_ts) then excluded.la_id else la_id end,
    la_ts = case when excluded.la_ts is not null and (la_ts is null or excluded.la_ts >= la_ts) then excluded.la_ts else la_ts end,
    hi = max(hi, excluded.hi), n = n + 1`);

/**
 * A message the hub itself put into a conversation turns up again when that conversation's own record is read.
 * Give the earlier copy the record's id (and time) instead of storing the message twice. True = nothing more to add.
 */
export function adoptUserItem(agent: string, threadId: string, text: string, nativeId: string, ts: number): boolean {
  if (db.prepare('select 1 from items where agent = ? and native_id = ?').get(agent, nativeId)) return true;
  const row: any = db.prepare(`select id from items where agent = ? and thread_id = ? and role = 'user' and native_id is null
    and trim(text) = ? and ts between ? and ? order by id limit 1`).get(agent, threadId, text.trim(), ts - 15 * 60000, ts + 15 * 60000);
  if (!row) return false;
  db.prepare('update items set native_id = ?, ts = ? where id = ?').run(nativeId, ts, row.id);
  return true;
}

/** Does this conversation already have an item with this native id? */
export function hasItem(agent: string, nativeId: string): boolean {
  return !!db.prepare('select 1 from items where agent = ? and native_id = ?').get(agent, nativeId);
}

const fixTime = db.prepare('update items set ts = ? where agent = ? and native_id = ? and (ts < ? or ts > ?)');
/**
 * An item read again from the agent's own history: when its stored time lies outside [lo, hi] (it was stamped with the
 * moment it was read instead of the moment it happened), set it to `ts`. True = changed; call retail() for the
 * conversation once the batch is through.
 */
export function fixItemTime(agent: string, nativeId: string, ts: number, lo: number, hi: number): boolean {
  return Number(fixTime.run(ts, agent, nativeId, lo, hi).changes) > 0;
}

/** Replace the role and text of a stored item (keeps the search index in step). Call retail() for its conversation after. */
export function rewriteItem(id: number, role: string, text: string) {
  const old: any = db.prepare('select text from items where id = ?').get(id);
  if (!old) return;
  db.prepare("insert into items_fts(items_fts, rowid, text) values ('delete', ?, ?)").run(id, old.text);
  db.prepare('update items set role = ?, text = ? where id = ?').run(role, text, id);
  db.prepare('insert into items_fts(rowid, text) values (?, ?)').run(id, text);
}

/** Stored items of a conversation were corrected: rebuild its summary row and tell the phones (they fetch it again). */
export function retail(agent: string, threadId: string) {
  const pick = (roles: string) => db.prepare(`select id, ts from items where agent = ? and thread_id = ? and role in (${roles}) order by ts desc, id desc limit 1`).get(agent, threadId) as any;
  const last = pick("'user','agent'"), la = pick("'agent'");
  db.prepare('update tails set last_id = ?, last_ts = ?, la_id = ?, la_ts = ?, rt = ? where agent = ? and thread_id = ?')
    .run(last?.id ?? null, last?.ts ?? null, la?.id ?? null, la?.ts ?? null, Date.now(), agent, threadId);
  const t = getThread(agent, threadId);
  if (t) bus.emit('thread', t);
}

const upThread = db.prepare(`insert into threads (agent, id, title, owner, status, updated_at, cwd, parent, sub) values (?, ?, ?, ?, ?, ?, ?, ?, ?)
  on conflict(agent, id) do update set title = coalesce(excluded.title, title), owner = excluded.owner,
  status = coalesce(excluded.status, status), updated_at = max(updated_at, excluded.updated_at), cwd = coalesce(excluded.cwd, cwd),
  parent = coalesce(excluded.parent, parent), sub = coalesce(excluded.sub, sub)`);
export function upsertThread(t: Thread) {
  upThread.run(t.agent, t.id, t.title || null, t.owner, t.status ?? null, t.updatedAt ?? Date.now(), t.cwd ?? null, t.parent || null, t.sub || null);
  bus.emit('thread', t);
}

const rowToItem = (r: any): Item => ({
  id: r.id, agent: r.agent, threadId: r.thread_id, role: r.role, text: r.text, ts: r.ts,
  origin: r.origin ?? undefined, final: !!r.final, nativeId: r.native_id ?? undefined,
});

export function listItems(q: { agent?: string; threadId?: string; after?: number; before?: number; ids?: number[]; roles?: string[]; limit?: number }): Item[] {
  const where: string[] = []; const args: any[] = [];
  if (q.agent) { where.push('agent = ?'); args.push(q.agent); }
  if (q.threadId) { where.push('thread_id = ?'); args.push(q.threadId); }
  if (q.after) { where.push('id > ?'); args.push(q.after); }
  if (q.before) { where.push('id < ?'); args.push(q.before); }
  if (q.ids?.length) { where.push(`id in (${q.ids.map(() => '?').join(',')})`); args.push(...q.ids.map(Number)); }
  if (q.roles?.length) { where.push(`role in (${q.roles.map(() => '?').join(',')})`); args.push(...q.roles); }
  const limit = Math.min(q.limit ?? 200, 20000);
  if (q.agent && q.threadId && !q.ids?.length) return listThreadItems(q as any, limit);
  const sql = `select * from (select * from items ${where.length ? 'where ' + where.join(' and ') : ''} order by id desc limit ?) order by id`;
  return db.prepare(sql).all(...args, limit).map(rowToItem);
}

/**
 * One conversation, in the order things happened (ts, then id). `before` = an item id: the page that ends just above
 * that item. `after` = an item id: what the hub learned since then (by id — this is a catch-up cursor, not a position),
 * oldest arrival first. Neither: the newest page.
 */
function listThreadItems(q: { agent: string; threadId: string; after?: number; before?: number; roles?: string[] }, limit: number): Item[] {
  const where = ['agent = ?', 'thread_id = ?']; const args: any[] = [q.agent, q.threadId];
  if (q.roles?.length) { where.push(`role in (${q.roles.map(() => '?').join(',')})`); args.push(...q.roles); }
  if (q.after) {
    return db.prepare(`select * from items where ${where.join(' and ')} and id > ? order by id limit ?`).all(...args, q.after, limit).map(rowToItem);
  }
  if (q.before) {
    const b: any = db.prepare('select ts from items where id = ?').get(q.before);
    if (b) { where.push('(ts < ? or (ts = ? and id < ?))'); args.push(b.ts, b.ts, q.before); }
  }
  return db.prepare(`select * from (select * from items where ${where.join(' and ')} order by ts desc, id desc limit ?) order by ts, id`).all(...args, limit).map(rowToItem);
}

export function searchItems(query: string, limit = 50): Item[] {
  // The FTS tokenizer keeps a whole run of Chinese characters as one token, so a CJK query would only match whole
  // sentences: match substrings instead.
  if (/[^\x00-\x7f]/.test(query)) {
    const like = `%${query.trim().replace(/[\\%_]/g, (c) => '\\' + c)}%`;
    return db.prepare("select * from items where text like ? escape '\\' order by id desc limit ?").all(like, limit).map(rowToItem);
  }
  return db.prepare(`select items.* from items_fts join items on items.id = items_fts.rowid
    where items_fts match ? order by items.id desc limit ?`).all(query, limit).map(rowToItem);
}

const rowToThread = (r: any): Thread => ({ hidden: r.hidden ? true : undefined, agent: r.agent, id: r.id, title: r.title ?? '', alias: r.alias ?? undefined, pinned: r.pinned ?? undefined, owner: r.owner, status: r.status ?? undefined, updatedAt: r.updated_at, cwd: r.cwd ?? undefined, parent: r.parent ?? undefined, sub: r.sub ?? undefined });

/** Every conversation the hub knows, most recently active first. (No cap: "all conversations" means all.) */
export function listThreads(agent?: string): Thread[] {
  const rows = agent
    ? db.prepare('select * from threads where agent = ? and hidden is null order by updated_at desc').all(agent)
    : db.prepare('select * from threads where hidden is null order by updated_at desc').all();
  return rows.map(rowToThread);
}

/** Stop listing a conversation (it is gone from the agent's own app). Its stored messages are kept. */
export function hideThread(agent: string, id: string) {
  const r = db.prepare('update threads set hidden = ? where agent = ? and id = ? and hidden is null').run(Date.now(), agent, id);
  if (r.changes) bus.emit('threadGone', { agent, id });
}

/** List a conversation again (it turned up again in the agent's own app). */
export function showThread(agent: string, id: string) { db.prepare('update threads set hidden = null where agent = ? and id = ?').run(agent, id); }

/** The first message of a conversation with this role (for recognising the same conversation under another name). */
export function firstItemText(agent: string, threadId: string, role: string): string | undefined {
  return (db.prepare('select text from items where agent = ? and thread_id = ? and role = ? order by ts, id limit 1').get(agent, threadId, role) as any)?.text;
}

export function getThread(agent: string, id: string): Thread | undefined {
  const r: any = db.prepare('select * from threads where agent = ? and id = ?').get(agent, id);
  return r ? rowToThread(r) : undefined;
}

/** Rename a conversation for display (empty alias = back to the agent's own title). Returns the updated thread. */
export function setAlias(agent: string, id: string, alias: string): Thread | undefined {
  db.prepare('update threads set alias = ? where agent = ? and id = ?').run(alias.trim().slice(0, 80) || null, agent, id);
  const t = getThread(agent, id);
  if (t) bus.emit('thread', t);
  return t;
}

/** Pin / unpin a conversation. Returns the updated thread. */
export function setPinned(agent: string, id: string, on: boolean): Thread | undefined {
  db.prepare('update threads set pinned = ? where agent = ? and id = ?').run(on ? Date.now() : null, agent, id);
  const t = getThread(agent, id);
  if (t) bus.emit('thread', t);
  return t;
}

export interface Preview { last?: { role: string; text: string; ts: number; id: number }; lastAgent?: { text: string; ts: number; id: number }; hi: number; n: number; rt: number }
const pvRow = (r: any): Preview => ({
  last: r.last_id ? { role: r.lrole, text: r.ltext ?? '', ts: r.last_ts, id: r.last_id } : undefined,
  lastAgent: r.la_id ? { text: r.atext ?? '', ts: r.la_ts, id: r.la_id } : undefined, hi: r.hi ?? 0, n: r.n ?? 0, rt: r.rt ?? 0,
});
const PV_SQL = `select t.agent, t.thread_id, t.last_id, t.last_ts, t.la_id, t.la_ts, t.hi, t.n, t.rt, l.role lrole, substr(l.text, 1, ?) ltext, substr(a.text, 1, ?) atext
  from tails t left join items l on l.id = t.last_id left join items a on a.id = t.la_id`;
/** Newest user/agent message and newest agent message of every thread (text cut to `n` chars), plus how much is stored. */
export function threadPreviews(n = 300): Map<string, Preview> {
  const out = new Map<string, Preview>();
  for (const r of db.prepare(PV_SQL).all(n, n) as any[]) out.set(`${r.agent}:${r.thread_id}`, pvRow(r));
  return out;
}
export function threadPreview(agent: string, id: string, n = 300): Preview {
  const r: any = db.prepare(`${PV_SQL} where t.agent = ? and t.thread_id = ?`).get(n, n, agent, id);
  return r ? pvRow(r) : { hi: 0, n: 0, rt: 0 };
}

/** Per agent: conversations known, how many have content mirrored, and how many items. */
export function mirrorCounts(): Record<string, { threads: number; withItems: number; items: number; subs: number }> {
  const out: Record<string, any> = {};
  for (const r of db.prepare(`select t.agent, count(*) threads, sum(case when x.n > 0 then 1 else 0 end) with_items, coalesce(sum(x.n), 0) items,
    sum(case when t.parent is not null then 1 else 0 end) subs
    from threads t left join tails x on x.agent = t.agent and x.thread_id = t.id where t.hidden is null group by t.agent`).all() as any[])
    out[r.agent] = { threads: r.threads, withItems: r.with_items ?? 0, items: r.items ?? 0, subs: r.subs ?? 0 };
  return out;
}

export function markGet(agent: string, id: string): any {
  const r: any = db.prepare('select v from marks where agent = ? and id = ?').get(agent, id);
  if (!r?.v) return undefined;
  try { return JSON.parse(r.v); } catch { return undefined; }
}
export function markSet(agent: string, id: string, v: any) {
  db.prepare('insert into marks (agent, id, v) values (?, ?, ?) on conflict(agent, id) do update set v = excluded.v').run(agent, id, JSON.stringify(v));
}

/** Maintenance: raw SQL for one-off cleanups (used by scripts only). */
export const rawDb = db;

export function kvGet(k: string): string | undefined {
  return (db.prepare('select v from kv where k = ?').get(k) as any)?.v;
}
export function kvSet(k: string, v: string) {
  db.prepare('insert into kv (k, v) values (?, ?) on conflict(k) do update set v = excluded.v').run(k, v);
}

/** The agent's "current" hub thread — where messages without an explicit thread go. */
export const currentThread = {
  get: (agent: AgentId) => kvGet(`current:${agent}`),
  set: (agent: AgentId, id: string) => kvSet(`current:${agent}`, id),
};

export function emitStatus(agent: AgentId, status: AgentStatus, detail?: string) {
  bus.emit('status', { agent, status, detail, ts: Date.now() });
}
