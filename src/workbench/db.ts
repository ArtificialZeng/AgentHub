// Storage of the workbench: small JSON documents in the hub's SQLite database, one collection per kind.
// Everything that changes is announced on the bus ('wb', topic), which is how the web UI and the phones stay live.
import crypto from 'node:crypto';
import { bus, rawDb } from '../lib/store.ts';

rawDb.exec(`
  create table if not exists wb (kind text not null, id text not null, v text not null, at integer not null, primary key (kind, id));
  create table if not exists wb_usage (
    day text not null, agent text not null, model text not null, inp integer not null default 0, outp integer not null default 0,
    cr integer not null default 0, cw integer not null default 0, n integer not null default 0, primary key (day, agent, model)
  );
`);

export const newId = (n = 5) => crypto.randomBytes(n).toString('hex');
export const changed = (topic: string) => bus.emit('wb', topic);

export class Collection<T extends { id: string }> {
  private kind: string; private topic: string;
  private cache = new Map<string, T>();
  constructor(kind: string, topic: string) {
    this.kind = kind; this.topic = topic;
    for (const r of rawDb.prepare('select id, v from wb where kind = ? order by at').all(kind) as any[]) { try { this.cache.set(r.id, JSON.parse(r.v)); } catch {} }
  }
  all(): T[] { return [...this.cache.values()]; }
  get(id: string): T | undefined { return this.cache.get(id); }
  /** The document, or an error a person can read. */
  must(id: any, what: string): T { const v = this.cache.get(String(id ?? '')); if (!v) throw new Error(`${what}不存在（可能已经删除）`); return v; }
  put(v: T): T {
    this.cache.set(v.id, v);
    rawDb.prepare('insert into wb (kind, id, v, at) values (?, ?, ?, ?) on conflict(kind, id) do update set v = excluded.v').run(this.kind, v.id, JSON.stringify(v), Date.now());
    changed(this.topic);
    return v;
  }
  patch(id: string, p: Partial<T>): T | undefined { const v = this.cache.get(id); return v ? this.put(Object.assign(v, p)) : undefined; }
  del(id: string) { if (this.cache.delete(id)) { rawDb.prepare('delete from wb where kind = ? and id = ?').run(this.kind, id); changed(this.topic); } }
}
