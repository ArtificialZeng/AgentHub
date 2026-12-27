// Parses "@codex @ds do X" style messages and dispatches them to adapters.
import type { Adapter } from './adapters/base.ts';
import type { AgentId, Origin } from './lib/types.ts';

export const ALIASES: Record<string, AgentId | 'all'> = {
  codex: 'codex', cx: 'codex', gpt: 'codex',
  claude: 'claude', cc: 'claude',
  deepseek: 'deepseek', ds: 'deepseek', whale: 'deepseek',
  antigravity: 'antigravity', ag: 'antigravity', gemini: 'antigravity',
  muse: 'muse', meta: 'muse',
  all: 'all', 全部: 'all', 所有: 'all',
};

export interface Parsed { targets: AgentId[]; text: string; newThread: boolean }

/** Leading @mentions pick the targets ("@codex/new …" starts a fresh thread). No mention -> master agent. */
export function parse(input: string, enabled: AgentId[], master: AgentId): Parsed {
  let rest = input.trim();
  const targets = new Set<AgentId>(); let newThread = false;
  for (;;) {
    const m = rest.match(/^[@＠]([\p{L}\p{N}_-]+)(\/new)?[\s,，:：]*/u);
    if (!m) break;
    const a = ALIASES[m[1].toLowerCase()];
    if (!a) break;
    if (a === 'all') enabled.filter((x) => x !== 'muse').forEach((x) => targets.add(x)); else targets.add(a);
    if (m[2]) newThread = true;
    rest = rest.slice(m[0].length);
  }
  if (!targets.size) targets.add(master);
  return { targets: [...targets].filter((t) => enabled.includes(t)), text: rest.trim(), newThread };
}

export class Router {
  private adapters: Map<AgentId, Adapter>;
  private master: () => AgentId;
  constructor(adapters: Map<AgentId, Adapter>, master: () => AgentId) { this.adapters = adapters; this.master = master; }
  /** An agent that became available while the hub is running. */
  add(a: Adapter) { this.adapters.set(a.id, a); ALIASES[a.id] ??= a.id; }
  label(id: string) { return this.adapters.get(id)?.label ?? id; }
  enabled() { return [...this.adapters.keys()]; }
  get(id: AgentId) { return this.adapters.get(id); }

  async dispatch(input: string, origin: Origin, opts: { agent?: AgentId; threadId?: string; newThread?: boolean; threadFor?: (a: AgentId) => string | undefined; prefix?: string; model?: string; effort?: string; cwd?: string; title?: string; background?: boolean } = {}) {
    const p = opts.agent ? { targets: [opts.agent], text: input.trim(), newThread: !!opts.newThread } : parse(input, this.enabled(), this.master());
    if (!p.text) throw new Error('消息为空');
    const results: { agent: AgentId; threadId?: string; error?: string; queued?: boolean }[] = [];
    await Promise.all(p.targets.map(async (agent) => {
      const a = this.adapters.get(agent);
      if (!a) { results.push({ agent, error: 'not enabled' }); return; }
      try {
        const pinned = opts.threadFor?.(agent);
        // threadFor given but nothing pinned yet (e.g. first phone message) -> start a fresh dedicated thread
        const newThread = p.newThread || !!opts.newThread || (!!opts.threadFor && !pinned && !opts.threadId);
        const threadId = newThread ? undefined : opts.threadId ?? pinned;
        const r = await a.send({ text: (opts.prefix ?? '') + p.text, origin, threadId, newThread, model: opts.model || undefined, effort: opts.effort || undefined, cwd: opts.cwd, title: opts.title, background: opts.background });
        results.push({ agent, threadId: r.threadId, ...(r.queued ? { queued: true } : {}) });
      } catch (e) { results.push({ agent, error: (e as Error).message }); }
    }));
    return results;
  }
}
