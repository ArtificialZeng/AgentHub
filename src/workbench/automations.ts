// Prompts that run on a schedule: as a task in a fresh worktree of a project, or as a message in a conversation.
import { need } from '../rpc.ts';
import type { Router } from '../router.ts';
import { log } from '../adapters/base.ts';
import { bus } from '../lib/store.ts';
import { Collection, newId } from './db.ts';
import type { Orchestrator } from './orchestrator.ts';
import type { Worktrees } from './worktrees.ts';

export interface Automation {
  id: string; title: string; prompt: string; agent: string; model?: string; project?: string;
  /** Five-field cron expression in this computer's local time: minute hour day month weekday (0 or 7 = Sunday). */
  cron: string; on: boolean; at: number; next?: number;
  /** Keep talking in one conversation instead of starting a new one each time (only without a project). */
  reuse?: boolean; thread?: string;
  runs: { at: number; st: 'ok' | 'error' | 'missed'; run?: string; thread?: string; x?: string }[];
}
const LATE_MS = 15 * 60000;

function field(s: string, lo: number, hi: number): Set<number> {
  const out = new Set<number>();
  for (const part of s.split(',')) {
    const m = part.match(/^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/); if (!m) throw new Error(`时间表达式看不懂：${part}`);
    const step = m[3] ? Number(m[3]) : 1; const a = m[1] === '*' ? lo : Number(m[1]); const b = m[1] === '*' ? hi : m[2] ? Number(m[2]) : m[3] ? hi : a;
    if (step < 1 || a < lo || b > hi || a > b) throw new Error(`时间表达式超出范围：${part}`);
    for (let i = a; i <= b; i += step) out.add(i);
  }
  return out;
}
/** The next time a cron expression comes up after `after` (undefined: not within five years). */
export function nextTime(cron: string, after = Date.now()): number | undefined {
  const f = cron.trim().split(/\s+/); if (f.length !== 5) throw new Error('时间表达式需要五段：分 时 日 月 周');
  const [mi, h, d, mo, wRaw] = [field(f[0], 0, 59), field(f[1], 0, 23), field(f[2], 1, 31), field(f[3], 1, 12), field(f[4], 0, 7)];
  const w = new Set([...wRaw].map((x) => x % 7));
  const day = (t: Date) => { const a = d.has(t.getDate()), b = w.has(t.getDay()); return f[2] !== '*' && f[4] !== '*' ? a || b : a && b; }; // both given: either matches, as in cron
  const t = new Date(after); t.setSeconds(0, 0); t.setMinutes(t.getMinutes() + 1);
  const end = after + 5 * 366 * 86400e3;
  while (t.getTime() < end) {
    if (!mo.has(t.getMonth() + 1)) { t.setMonth(t.getMonth() + 1, 1); t.setHours(0, 0, 0, 0); continue; }
    if (!day(t)) { t.setDate(t.getDate() + 1); t.setHours(0, 0, 0, 0); continue; }
    if (!h.has(t.getHours())) { t.setHours(t.getHours() + 1, 0, 0, 0); continue; }
    if (!mi.has(t.getMinutes())) { t.setMinutes(t.getMinutes() + 1); continue; }
    return t.getTime();
  }
  return undefined;
}

export class Automations {
  readonly items = new Collection<Automation>('automation', 'automations');
  private router: Router; private tasks: Orchestrator; private wts: Worktrees;
  constructor(router: Router, tasks: Orchestrator, wts: Worktrees) { this.router = router; this.tasks = tasks; this.wts = wts; }

  start() { setInterval(() => this.tick(), 15000).unref(); }
  private tick() {
    const now = Date.now();
    for (const a of this.items.all()) {
      if (!a.on || !a.next || a.next > now) continue;
      const due = a.next;
      this.items.patch(a.id, { next: nextTime(a.cron, now) });
      if (now - due > LATE_MS) { this.note(a, { at: due, st: 'missed', x: '当时电脑没有开机或 AgentHub 没有运行' }); continue; }
      this.run(a.id).catch((e) => log('automations', (e as Error).message));
    }
  }
  private note(a: Automation, r: Automation['runs'][0]) { this.items.patch(a.id, { runs: [r, ...a.runs].slice(0, 20) }); }

  save(p: any): Automation {
    const old = p.id ? this.items.must(p.id, '自动化') : undefined;
    const cron = need(p.cron ?? old?.cron, '时间'); const next = nextTime(cron); if (!next) throw new Error('这个时间永远不会到来');
    const agent = need(p.agent ?? old?.agent, 'agent'); const a = this.router.get(agent); if (!a) throw new Error(`${agent} 在这台电脑上没有启用`);
    const project = p.project === undefined ? old?.project : p.project || undefined;
    if (project) { this.wts.projects.must(project, '项目'); if (!a.takesFolder) throw new Error(`${a.label} 不能指定工作目录，不能用在项目里`); }
    const prompt = need(p.prompt ?? old?.prompt, '内容').slice(0, 20000); const on = p.on ?? old?.on ?? true;
    return this.items.put({ ...(old ?? { id: newId(), at: Date.now(), runs: [] }), title: String(p.title ?? old?.title ?? '').trim().slice(0, 60) || prompt.slice(0, 30), prompt, agent, model: p.model ?? old?.model, project, cron, on, reuse: p.reuse ?? old?.reuse, next: on ? next : undefined, thread: old?.agent === agent ? old?.thread : undefined } as Automation);
  }
  async run(id: string) {
    const a = this.items.must(id, '自动化');
    try {
      if (a.project) { const r = await this.tasks.create({ kind: 'single', goal: a.prompt, title: a.title, project: a.project, agents: [{ agent: a.agent, model: a.model }], auto: a.id }, 'automation'); this.note(a, { at: Date.now(), st: 'ok', run: r.id }); return r; }
      const [r] = await this.router.dispatch(a.prompt, 'api', { agent: a.agent, threadId: a.reuse ? a.thread : undefined, newThread: !(a.reuse && a.thread), title: a.title, model: a.model, background: true });
      if (r?.error) throw new Error(r.error);
      this.items.patch(a.id, { thread: r.threadId }); this.note(a, { at: Date.now(), st: 'ok', thread: r.threadId });
      return { thread: r.threadId };
    } catch (e) { this.note(a, { at: Date.now(), st: 'error', x: (e as Error).message.slice(0, 300) }); bus.emit('wbnotify', { text: `自动化「${a.title}」没能运行：${(e as Error).message.slice(0, 200)}`, push: true }); throw e; }
  }
}
