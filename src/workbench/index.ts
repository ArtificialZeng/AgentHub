// The workbench: projects, worktrees, tasks, review, terminals, schedules and usage — built here and offered as methods
// (see rpc.ts) to the desktop web UI, the phone app and the agents.
import { cliAgentSpecs } from '../agents/registry.ts';
import { BUILTIN_TUI } from '../agents/catalog.ts';
import { CliAgentAdapter } from '../adapters/cli-agent.ts';
import { log } from '../adapters/base.ts';
import { DATA_DIR, saveConfig, type Config } from '../lib/config.ts';
import { getThread } from '../lib/store.ts';
import { need, Rpc, type CallContext } from '../rpc.ts';
import type { Router } from '../router.ts';
import type { Origin } from '../lib/types.ts';
import { Automations } from './automations.ts';
import { changed } from './db.ts';
import { Orchestrator } from './orchestrator.ts';
import { Review } from './review.ts';
import { Terminals } from './terminals.ts';
import { Usage } from './usage.ts';
import { Worktrees } from './worktrees.ts';

export class Workbench {
  readonly rpc = new Rpc();
  readonly worktrees: Worktrees; readonly review: Review; readonly tasks: Orchestrator; readonly terminals = new Terminals(); readonly automations: Automations; readonly usage: Usage;
  private cfg: Config; private router: Router;

  constructor(cfg: Config, router: Router) {
    this.cfg = cfg; this.router = router;
    this.worktrees = new Worktrees(cfg);
    this.review = new Review(this.worktrees, router);
    this.tasks = new Orchestrator(cfg, router, this.worktrees, this.review);
    this.automations = new Automations(router, this.tasks, this.worktrees);
    this.usage = new Usage(router);
    this.register();
  }
  /** `records`: count usage from the agents' own records on this computer (the development hub does not). */
  start(o = { records: true }) { this.tasks.start(); this.automations.start(); this.usage.start(o.records); }

  /** Shell access: always at the computer itself, from a phone only when the owner allowed it, never for agents. */
  private shell(c: CallContext) {
    if (c.via === 'agent') throw new Error('terminals are not available to agents');
    if (c.via === 'phone' && !this.cfg.workbench.terminal) throw new Error('手机使用终端还没有开启：在电脑上打开 AgentHub 网页 →「设置」→ 打开「允许手机使用终端」');
  }
  private origin(c: CallContext): Origin { return c.via === 'phone' ? 'phone' : c.via === 'agent' ? 'agent' : 'web'; }

  private agents() {
    const specs = cliAgentSpecs(this.cfg);
    return {
      agents: this.router.enabled().map((id) => { const a = this.router.get(id)!; const s = specs.find((x) => x.id === id); return { id, label: a.label, st: a.status, detail: a.detail ?? '', folder: a.takesFolder, cli: !!s, auto: !!this.cfg.agents.cli[id]?.autoApprove, canAuto: !!s?.autoApprove, tested: !s || !!s.tested, tui: BUILTIN_TUI[id] ?? s?.tui ?? s?.cmd ?? '' }; }),
      more: specs.filter((s) => !this.router.get(s.id)).map((s) => ({ id: s.id, label: s.label, cmd: s.cmd, found: s.found, enabled: s.enabled, tested: !!s.tested })),
    };
  }
  /** Bring in command-line agents that were installed or switched on since the start. */
  async rescan() {
    for (const s of cliAgentSpecs(this.cfg)) {
      if (!s.enabled || !s.found || this.router.get(s.id)) continue;
      const a = new CliAgentAdapter(this.cfg, s);
      try { await a.start(); this.router.add(a); log('agents', `${s.label} (${s.cmd}) added`); } catch (e) { log('agents', (e as Error).message); }
    }
  }

  private register() {
    const r = this.rpc, W = this.worktrees, R = this.review, T = this.tasks, X = this.terminals, A = this.automations;
    // one call that fills the phone's workbench screen
    r.add('home', async (_p, c) => ({
      runs: T.list(30), gates: T.openGates(), projects: W.projects.all().map((p) => ({ id: p.id, name: p.name, base: p.base })),
      automations: A.items.all().length, terminal: X.unavailable() ? 'none' : c.via === 'phone' && !this.cfg.workbench.terminal ? 'off' : 'on', ...this.agents(),
    }));
    r.add('agents', () => this.agents());
    r.add('agents.rescan', async () => { await this.rescan(); changed('agents'); return this.agents(); });
    r.add('agents.set', async (p) => {
      const id = need(p.id, 'agent');
      if (!cliAgentSpecs(this.cfg).some((s) => s.id === id)) throw new Error(`没有这个命令行 agent：${id}`);
      const o = (this.cfg.agents.cli[id] ??= {});
      if (typeof p.enabled === 'boolean') o.enabled = p.enabled;
      if (typeof p.autoApprove === 'boolean') o.autoApprove = p.autoApprove;
      saveConfig(this.cfg); await this.rescan(); changed('agents'); return this.agents();
    }, { only: ['local'] });
    r.add('agent.stop', async (p) => { const a = this.router.get(need(p.agent, 'agent')); if (!a) throw new Error('这个 agent 没有启用'); const ok = await a.interrupt(need(p.thread, '对话')); if (!ok) throw new Error(getThread(p.agent, p.thread)?.owner === 'app' ? '这一轮是在电脑上的 app 里开始的，只能在电脑上停止' : '它现在没有在运行，或者不支持从外面停止'); return { ok: true }; });

    r.add('projects', () => W.projects.all());
    r.add('project.add', (p) => W.addProject(p));
    r.add('project.update', (p, c) => W.updateProject(p, c.via === 'local'), { only: ['local', 'phone'] });
    r.add('project.remove', (p) => W.removeProject(p.id), { only: ['local', 'phone'] });
    r.add('project.suggest', () => W.suggest());
    r.add('project.branches', (p) => W.branches(p.id));

    r.add('worktrees', (p) => W.list(p.project || undefined));
    r.add('worktree.create', async (p, c) => {
      const m = await W.create({ project: p.project, title: p.title, base: p.base || undefined, branch: p.branch || undefined });
      if (!p.agent) return { id: m.id };
      const [x] = await this.router.dispatch(need(p.prompt, '消息'), this.origin(c), { agent: p.agent, newThread: true, cwd: m.path, title: m.title, model: p.model, background: true });
      return { id: m.id, thread: x?.threadId, error: x?.error };
    });
    r.add('worktree.remove', (p) => W.remove({ id: p.id, force: !!p.force, stop: async (a, t) => this.router.get(a)?.interrupt(t) }), { only: ['local', 'phone'] });
    r.add('worktree.merge', async (p) => { const o = await W.merge(p); for (const t of T.tasks.all()) if (t.wt === p.id) T.tasks.patch(t.id, { merged: true }); return o; }, { only: ['local', 'phone'] });
    /** Talk to an agent in a worktree: its latest conversation there, or a new one. */
    r.add('worktree.send', async (p, c) => {
      const w = await W.find(p.id);
      const [x] = await this.router.dispatch(need(p.text, '消息'), this.origin(c), { agent: need(p.agent, 'agent'), threadId: p.thread || undefined, newThread: !p.thread, cwd: w.path, title: w.meta?.title ?? w.project.name, model: p.model, background: true });
      if (x?.error) throw new Error(x.error);
      return x;
    });

    r.add('review.status', (p) => R.status(p.id));
    r.add('review.file', (p) => R.file(p.id, p.file));
    r.add('review.patch', (p) => R.patch(p.id));
    r.add('note.add', (p) => R.addNote(p));
    r.add('note.del', (p) => R.delNote(p.id));
    r.add('note.send', (p, c) => R.sendNotes(p, this.origin(c)));
    const human = { only: ['local', 'phone'] as ('local' | 'phone')[] };
    r.add('git.commit', (p) => R.commit(p.id, p.message), human);
    r.add('git.push', (p) => R.push(p.id), human);
    r.add('git.pr', (p) => R.pr(p), human);
    r.add('git.prstatus', (p) => R.prStatus(p.id));
    r.add('files.ls', (p) => R.ls(p.id, p.path));
    r.add('files.read', (p) => R.read(p.id, p.path));

    r.add('runs', (p) => T.list(Number(p.limit) || 50));
    r.add('run.get', (p) => T.view(T.runs.must(p.id, '任务'), true));
    r.add('run.create', (p, c) => T.create(p, c.via === 'agent' ? c.who ?? 'agent' : c.via));
    r.add('run.approve', (p) => T.approve(p.id), human);
    r.add('run.stop', (p) => T.stop(p.id));
    r.add('run.remove', (p) => T.remove(p.id), human);
    r.add('run.judge', (p) => T.judge(p));
    r.add('run.pick', (p) => T.pick(p), human);
    r.add('task.edit', (p) => T.editTask(p), human);
    r.add('task.stop', (p) => T.stopTask(p.id));
    r.add('task.retry', (p) => T.retry(p));
    r.add('gates', () => T.openGates());
    r.add('gate.answer', (p, c) => T.answer(p, this.origin(c)), human);
    // called by an agent; the reply may take as long as the human takes, so it is asked for in turns
    r.add('gate.ask', async (p, c) => { const { gate, answered } = await T.ask({ agent: c.who ?? String(p.agent ?? ''), q: p.question, options: p.options, cwd: p.cwd, waitMs: Math.min(Number(p.waitSec) || 50, 50) * 1000 }); return { id: gate.id, answered, answer: T.gates.get(gate.id)?.answer }; }, { only: ['agent', 'local'] });
    r.add('gate.wait', async (p) => { const answered = await T.wait(p.id, Math.min(Number(p.waitSec) || 50, 50) * 1000); return { id: p.id, answered, answer: T.gates.get(p.id)?.answer }; }, { only: ['agent', 'local'] });

    r.add('automations', () => A.items.all().sort((a, b) => a.at - b.at));
    r.add('automation.save', (p) => A.save(p), human);
    r.add('automation.remove', (p) => A.items.del(p.id), human);
    r.add('automation.run', (p) => A.run(p.id), human);

    r.add('usage', (p) => this.usage.report(Number(p.days) || 14));

    r.add('terminals', async (_p, c) => { this.shell(c); return { unavailable: X.unavailable(), list: await X.list() }; });
    r.add('terminal.open', async (p, c) => { this.shell(c); const w = p.wt ? await W.find(p.wt) : undefined; return X.open({ cwd: w?.path ?? this.cfg.workspace, cmd: p.cmd, title: p.title || w?.meta?.title || w?.project.name, cols: p.cols, rows: p.rows }); });
    r.add('terminal.read', (p, c) => { this.shell(c); return X.read(p); });
    r.add('terminal.write', (p, c) => { this.shell(c); return X.write(p); });
    r.add('terminal.resize', (p, c) => { this.shell(c); return X.resize(p); });
    r.add('terminal.close', (p, c) => { this.shell(c); return X.close(p.id); });

    r.add('settings', () => ({ terminal: this.cfg.workbench.terminal, terminalWhy: X.unavailable(), maxParallel: this.cfg.workbench.maxParallel, master: this.cfg.master, worktreeDir: this.cfg.workbench.worktreeDir, dataDir: DATA_DIR }), { only: ['local'] });
    r.add('settings.set', (p) => {
      if (typeof p.terminal === 'boolean') this.cfg.workbench.terminal = p.terminal;
      if (Number(p.maxParallel) >= 1) this.cfg.workbench.maxParallel = Math.min(16, Math.round(Number(p.maxParallel)));
      if (p.master && this.router.get(p.master)) this.cfg.master = p.master;
      saveConfig(this.cfg); changed('settings');
    }, { only: ['local'] });
  }
}
