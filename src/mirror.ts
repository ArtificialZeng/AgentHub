// Keeps every conversation of every agent mirrored in the hub's store, in the background and without being asked:
// whenever an agent's own app reports a conversation as new or changed, its adapter is told to read it. A phone that
// opens a conversation therefore finds it already there. Adapters that have to show a conversation in their app's
// window to read it (Muse) are not driven from here — they do their own rounds when nobody is using the computer.
import { log } from './adapters/base.ts';
import { bus, getThread, listThreads, markGet, markSet, mirrorCounts } from './lib/store.ts';
import type { Router } from './router.ts';
import type { AgentId, Thread } from './lib/types.ts';

const key = (agent: string, id: string) => `${agent}:${id}`;

export class Mirror {
  private router: Router;
  private done = new Map<string, number>();   // conversation -> its "last changed" time when it was last read
  private queue = new Set<string>();
  private running = false;
  private errors = new Map<string, string>();
  private lastPass = 0;
  constructor(router: Router) { this.router = router; }

  start() {
    bus.on('thread', (t: Thread) => this.note(t.agent, t.id));
    setTimeout(() => this.sweep(), 5000).unref();
    setInterval(() => this.sweep(), 120000).unref();
  }

  private doneAt(k: string) {
    let v = this.done.get(k);
    if (v === undefined) { v = Number(markGet('mirror', k)?.u ?? -1); this.done.set(k, v); }
    return v;
  }

  /** A conversation was listed or changed: read it if what we have is older. */
  private note(agent: string, id: string) {
    const a = this.router.get(agent as AgentId);
    if (!a || a.intrusiveHydrate) return;
    const t = getThread(agent, id);
    if (!t || t.hidden) return;
    const k = key(agent, id);
    if (this.doneAt(k) === t.updatedAt) return;
    this.queue.add(k);
    this.run().catch((e) => log('mirror', 'failed', (e as Error).message));
  }

  /** Everything, now and then: catches whatever an event did not announce. */
  private sweep() { for (const t of listThreads()) this.note(t.agent, t.id); this.lastPass = Date.now(); }

  private async run() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.size) {
        // conversations first (newest first), their sub-conversations after
        const next = [...this.queue].map((k) => { const i = k.indexOf(':'); return { k, t: getThread(k.slice(0, i), k.slice(i + 1)) }; })
          .sort((x, y) => Number(!!x.t?.parent) - Number(!!y.t?.parent) || (y.t?.updatedAt ?? 0) - (x.t?.updatedAt ?? 0))[0];
        this.queue.delete(next.k);
        if (!next.t) continue;
        await this.read(next.t);
        await new Promise((r) => setTimeout(r, 25));
      }
    } finally { this.running = false; }
  }

  private async read(t: Thread) {
    const k = key(t.agent, t.id);
    const a = this.router.get(t.agent);
    if (!a) return;
    try {
      await Promise.race([a.hydrate(t.id), new Promise((_, rej) => setTimeout(() => rej(new Error('读取超时')), 15 * 60000).unref())]);
      this.done.set(k, t.updatedAt);
      markSet('mirror', k, { u: t.updatedAt });
      this.errors.delete(k);
    } catch (e) {
      this.errors.set(k, (e as Error).message);
      log('mirror', `${t.agent} ${t.id.slice(0, 8)} not read:`, (e as Error).message);
    }
  }

  /** A phone is opening this conversation: read it right now, ahead of the queue. */
  async touch(agent: AgentId, id: string) {
    const t = getThread(agent, id);
    const a = this.router.get(agent);
    if (!t || !a) return;
    this.queue.delete(key(agent, id));
    if (a.intrusiveHydrate) { await a.hydrate(id); return; }
    await this.read(t);
  }

  /** Is this conversation still waiting for its first full read? */
  pending(agent: string, id: string) { return this.queue.has(key(agent, id)); }

  /** For the phone's "同步情况": per agent, what there is on the computer and how much of it is mirrored. */
  report() {
    const counts = mirrorCounts();
    const out: any[] = [];
    for (const id of this.router.enabled()) {
      const a: any = this.router.get(id);
      const c = counts[id] ?? { threads: 0, withItems: 0, items: 0, subs: 0 };
      const info = typeof a.syncInfo === 'function' ? a.syncInfo() : { found: c.threads, pending: 0, notes: [] };
      const queued = [...this.queue].filter((k) => k.startsWith(id + ':')).length;
      out.push({ a: id, threads: c.threads, subs: c.subs, withItems: c.withItems, items: c.items, pending: queued + (info.pending ?? 0), notes: info.notes ?? [], errors: [...this.errors].filter(([k]) => k.startsWith(id + ':')).length });
    }
    return { agents: out, at: Date.now(), lastPass: this.lastPass };
  }
}
