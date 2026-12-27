// Codex: our own embedded `codex app-server` (stdio JSON-RPC) sharing ~/.codex with the desktop app.
// Hub threads: full read/write + live events. Every conversation of the desktop app and the terminal — and the
// sub-agent conversations they started — is listed and mirrored in full from Codex's own history (thread/turns/list),
// and re-read whenever Codex reports it changed.
import { Adapter, log } from './base.ts';
import { spawnRpc, type RpcClient } from '../lib/jsonrpc.ts';
import { cli } from '../lib/platform.ts';
import { addItem, adoptUserItem, bus, currentThread, fixItemTime, getThread, hideThread, kvGet, kvSet, markGet, markSet, rawDb, retail, threadPreview, upsertThread } from '../lib/store.ts';
import type { Config } from '../lib/config.ts';
import type { SendRequest, SendResult } from '../lib/types.ts';
import { mcpSpec } from '../lib/mcp-spec.ts';
import { HUB_ROLE_PROMPT } from '../lib/prompt.ts';

const textOf = (v: any): string => {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(textOf).filter(Boolean).join('\n');
  return v.text ?? v.summary ?? v.content ?? '';
};

export class CodexAdapter extends Adapter {
  readonly id = 'codex' as const;
  readonly label = 'Codex';
  readonly readVia = 'codex app-server（实时事件）';
  readonly writeVia = 'turn/start';
  private rpc?: RpcClient;
  private deltas = new Map<string, string>();
  private lastAgentText = new Map<string, string>(); // threadId -> last agent message this turn
  private running = new Set<string>();
  private own = new Map<string, { model: string; effort: string }>(); // what each conversation uses on the computer
  private rowSig = new Map<string, string>();
  private born = new Map<string, number>();    // when each conversation was created (for turns that carry no time)
  private touched = new Map<string, number>(); // when Codex itself last changed each conversation
  private found = 0;
  private batchRuns = 0;       // `codex exec` runs (scripts): counted, not listed as conversations
  private orphanSubs = 0;      // sub-agent conversations whose parent is such a run
  private lastSubScan = 0;
  private timers: NodeJS.Timeout[] = [];
  private hydrating = new Map<string, Promise<void>>();

  private cfg: Config;
  constructor(cfg: Config) { super(); this.cfg = cfg; }

  async start() {
    for (const t of this.timers.splice(0)) clearInterval(t);
    // Codex item ids repeat across conversations (a forked conversation carries its parent's items, ids included), so
    // an item is identified by conversation + id. Items stored under the bare id by earlier versions are re-keyed
    // once, and every conversation is read again so that what the old key had made it skip is filled in.
    if (kvGet('codex:idv') !== '2') {
      rawDb.exec("update items set native_id = thread_id || ':' || native_id where agent = 'codex' and native_id is not null and substr(native_id, 1, length(thread_id) + 1) != thread_id || ':'");
      rawDb.exec("delete from marks where agent = 'codex'");
      rawDb.exec("delete from marks where agent = 'mirror' and id like 'codex:%'");
      kvSet('codex:idv', '2');
      log('codex', 'stored items re-keyed by conversation; all conversations will be read again');
    }
    // Items were stored with the time their turn started, and turns without a start time (conversations imported from
    // older versions of Codex) with the time they were read. Read every conversation once more: hydrate() now spreads
    // a turn's items over the turn's real duration and corrects stored times that fall outside it.
    if (kvGet('codex:timev') !== '3') {
      rawDb.exec("delete from marks where agent = 'codex'");
      rawDb.exec("delete from marks where agent = 'mirror' and id like 'codex:%'");
      kvSet('codex:timev', '3');
      log('codex', 'message times will be checked against Codex\'s own history; all conversations are read again');
    }
    const bin = cli('codex');
    if (!bin.found) throw new Error('这台电脑上没有找到 Codex 命令行（codex）');
    this.rpc = spawnRpc(bin.file, [...bin.pre, 'app-server']);
    this.rpc.onExit((code) => { this.setStatus('error', `app-server exited (${code})`); setTimeout(() => this.start().catch(() => {}), 5000); });
    this.rpc.onMessage((m) => this.onMessage(m));
    await this.rpc.request('initialize', { clientInfo: { name: 'agenthub', version: '0.1.0' } }, 30000);
    this.rpc.notify('initialized', {});
    this.setStatus('idle');
    this.refreshThreads(true).catch((e) => log('codex', 'thread list failed', e.message));
    // the newest conversations often (cheap), the whole list now and then
    this.timers.push(setInterval(() => this.refreshThreads(false).catch(() => {}), 10000), setInterval(() => this.refreshThreads(true).catch(() => {}), 120000));
    for (const t of this.timers) t.unref();
  }

  /** What a conversation is set to on the computer (shown on the phone as its default). */
  deskDefaults(threadId: string) { return this.own.get(threadId) ?? { model: '', effort: '' }; }

  syncInfo() {
    const notes: string[] = [];
    if (this.batchRuns) notes.push(`另有 ${this.batchRuns} 次脚本批量运行（codex exec）${this.orphanSubs ? `及其 ${this.orphanSubs} 个子代理对话` : ''}不作为对话列出`);
    return { found: this.found, pending: 0, notes };
  }

  async refresh() { if (this.rpc) await this.refreshThreads(true); }

  /** Models as the Codex app-server lists them, each with the reasoning efforts it supports. */
  async options() {
    if (!this.rpc) return { models: [], efforts: [] };
    const r = await this.rpc.request('model/list', { limit: 50 }, 15000).catch(() => ({ data: [] }));
    const eff = (v: any): string => (typeof v === 'string' ? v : v?.reasoningEffort ?? v?.effort ?? '');
    const models = (r.data ?? []).filter((m: any) => !m.hidden).map((m: any) => ({
      id: String(m.model ?? m.id), label: String(m.displayName ?? m.model ?? m.id),
      efforts: (m.supportedReasoningEfforts ?? []).map(eff).filter(Boolean),
    }));
    const all = [...new Set<string>(models.flatMap((m: any) => m.efforts))];
    return { models, efforts: all.length ? all : ['low', 'medium', 'high'] };
  }

  private async listAll(params: any, firstPageOnly = false): Promise<any[]> {
    const out: any[] = []; let cursor: any;
    for (let page = 0; page < 300; page++) {
      const r = await this.rpc!.request('thread/list', { limit: 100, useStateDbOnly: true, ...params, ...(cursor ? { cursor } : {}) }, 60000);
      out.push(...(r.data ?? []));
      cursor = r.nextCursor;
      if (!cursor || firstPageOnly) break;
    }
    return out;
  }

  /** The conversation that started a sub-agent conversation (the thread list keeps it inside `source`). */
  private parentOf(t: any): string | undefined {
    return t.parentThreadId ?? t.source?.subAgent?.thread_spawn?.parent_thread_id ?? t.source?.subagent?.thread_spawn?.parent_thread_id ?? undefined;
  }

  private upsert(t: any, parentKnown: boolean) {
    const hubOwned = (t.name ?? '').startsWith('AgentHub');
    const sub = parentKnown ? String(t.agentNickname ?? t.agentRole ?? '子代理') : undefined;
    const title = t.name || (sub && t.agentNickname ? `${t.agentNickname}${t.preview ? ' · ' + String(t.preview).replace(/\s+/g, ' ').slice(0, 60) : ''}` : '') || t.preview || t.id;
    const updatedAt = (t.updatedAt ?? t.createdAt ?? 0) * 1000 || Date.now();
    this.own.set(t.id, { model: String(t.model ?? ''), effort: String(t.reasoningEffort ?? '') });
    if (t.createdAt) this.born.set(t.id, t.createdAt * 1000);
    if (t.updatedAt) this.touched.set(t.id, t.updatedAt * 1000);
    const parent = parentKnown ? this.parentOf(t) : undefined;
    const row = JSON.stringify([title, updatedAt, t.cwd, parent ?? '', sub]);
    if (this.rowSig.get(t.id) === row) return;
    this.rowSig.set(t.id, row);
    upsertThread({ agent: 'codex', id: t.id, title, owner: hubOwned ? 'hub' : 'app', updatedAt, cwd: t.cwd, parent, sub });
  }

  /**
   * Conversations of the desktop app and the terminal (all of them when `full`, else the 100 most recent), plus the
   * sub-agent conversations they started. `codex exec` batch runs are scripts, not conversations: counted only.
   */
  private async refreshThreads(full: boolean) {
    const mine = await this.listAll({}, !full);
    for (const t of mine) this.upsert(t, false);
    if (full) this.found = mine.length;
    const scanSubs = full && Date.now() - this.lastSubScan > 10 * 60000;
    let subs: any[] = [];
    try { subs = await this.listAll({ sourceKinds: ['subAgent'] }, !scanSubs); } catch (e) { log('codex', 'sub-agent list failed', (e as Error).message); }
    // a sub-agent conversation belongs under its parent; keep those whose chain of parents ends in a listed conversation
    const byId = new Map(subs.map((t) => [t.id, t]));
    const listed = (id: string | undefined, depth = 0): boolean => !!id && depth < 8 && (!!getThread('codex', id) && !byId.has(id) || (byId.has(id) && listed(this.parentOf(byId.get(id)), depth + 1)));
    let kept = 0;
    for (const t of subs) if (listed(this.parentOf(t))) { this.upsert(t, true); kept++; }
    if (scanSubs) {
      this.lastSubScan = Date.now();
      this.found = mine.length + kept;
      this.orphanSubs = subs.length - kept;
      try { this.batchRuns = (await this.listAll({ sourceKinds: ['exec'] })).length; } catch {}
    }
  }

  readonly takesFolder = true;
  private turns = new Map<string, string>(); // conversation -> its running turn
  async interrupt(threadId: string) {
    const turnId = this.turns.get(threadId);
    if (!this.rpc || !turnId || !this.running.has(threadId)) return false;
    await this.rpc.request('turn/interrupt', { threadId, turnId }, 15000);
    return true;
  }

  /** How much of the plan's rate limits is used, as Codex itself reports it (no credentials are read by the hub). */
  async limits() {
    if (!this.rpc) return [];
    const r = await this.rpc.request('account/rateLimits/read', undefined, 15000);
    const s = r.rateLimits ?? r;
    return [s.primary, s.secondary].filter(Boolean).map((w: any) => ({ used: Number(w.usedPercent ?? w.used_percent ?? 0), minutes: Number(w.windowDurationMins ?? w.window_minutes ?? 0), resets: Number(w.resetsAt ?? w.resets_at ?? 0) * 1000 }));
  }

  async send(req: SendRequest): Promise<SendResult> {
    if (!this.rpc) throw new Error('codex not started');
    let threadId = req.newThread ? undefined : req.threadId ?? currentThread.get('codex');
    // Hub-managed Codex threads get the AgentHub MCP server (per-thread config override; ~/.codex/config.toml untouched).
    // default_tools_approval_mode=approve: the agenthub tools themselves run without a prompt (they only talk to the local Hub).
    const config = { mcp_servers: { agenthub: { ...mcpSpec('codex'), tool_timeout_sec: 660, default_tools_approval_mode: 'approve' } } };
    if (threadId) {
      // Make sure this app-server has the thread loaded (no-op if already loaded).
      await this.rpc.request('thread/resume', { threadId, config }).catch(() => {});
    } else {
      const cwd = req.cwd ?? this.cfg.workspace;
      const t = await this.rpc.request('thread/start', {
        cwd, sandbox: this.cfg.agents.codex.sandbox, approvalPolicy: 'never', config,
        developerInstructions: HUB_ROLE_PROMPT,
        ...(req.model || this.cfg.agents.codex.model ? { model: req.model || this.cfg.agents.codex.model } : {}),
      });
      threadId = t.thread?.id ?? t.threadId;
      const title = `AgentHub · ${req.title || req.text.slice(0, 40)}`;
      await this.rpc.request('thread/name/set', { threadId, name: title }).catch(() => {});
      upsertThread({ agent: 'codex', id: threadId!, title, owner: 'hub', updatedAt: Date.now(), cwd });
      if (!req.background) currentThread.set('codex', threadId!);
    }
    addItem({ agent: 'codex', threadId: threadId!, role: 'user', text: req.text, ts: Date.now(), origin: req.origin });
    // model / effort can be chosen per turn; nothing chosen = whatever the conversation already uses
    await this.rpc.request('turn/start', { threadId, input: [{ type: 'text', text: req.text }], ...(req.model ? { model: req.model } : {}), ...(req.effort ? { effort: req.effort } : {}) });
    return { threadId: threadId! };
  }

  private onMessage(m: any) {
    if (m.id !== undefined && m.method) {
      // Server -> client request (approvals). Hub threads run with approvalPolicy=never; decline anything else.
      log('codex', 'declining server request', m.method);
      this.rpc!.respond(m.id, { decision: 'decline' });
      return;
    }
    const p = m.params ?? {};
    const threadId: string | undefined = p.threadId ?? p.thread?.id;
    switch (m.method) {
      case 'turn/started':
        if (threadId) { this.turns.set(threadId, String(p.turn?.id ?? p.turnId ?? '')); this.running.add(threadId); this.lastAgentText.delete(threadId); }
        this.setStatus('running');
        break;
      case 'turn/completed': {
        if (!threadId) break;
        this.running.delete(threadId);
        if (!this.running.size) this.setStatus('idle');
        const failed = p.turn?.status && p.turn.status !== 'completed';
        if (failed) addItem({ agent: 'codex', threadId, role: 'error', text: `turn ${p.turn.status}: ${textOf(p.turn.error?.message ?? p.turn.error)}`, ts: Date.now() });
        this.turnDone({ threadId, finalText: this.lastAgentText.get(threadId) ?? '', ok: !failed });
        upsertThread({ agent: 'codex', id: threadId, title: '', owner: 'hub', updatedAt: Date.now() });
        break;
      }
      case 'item/agentMessage/delta':
      case 'item/reasoning/summaryTextDelta': {
        const key = `${threadId}:${p.itemId}`;
        const text = (this.deltas.get(key) ?? '') + (p.delta ?? '');
        this.deltas.set(key, text);
        bus.emit('delta', { agent: 'codex', threadId, key, role: m.method.includes('reasoning') ? 'reasoning' : 'agent', text });
        break;
      }
      case 'item/completed': {
        const it = p.item ?? {};
        if (!threadId) break;
        this.deltas.delete(`${threadId}:${it.id}`);
        if (it.type === 'userMessage') break; // recorded when it was sent
        if (it.type === 'agentMessage') this.lastAgentText.set(threadId, it.text ?? '');
        this.record(threadId, it, Date.now(), true);
        break;
      }
      case 'error':
        addItem({ agent: 'codex', threadId: threadId ?? currentThread.get('codex') ?? 'unknown', role: 'error', text: textOf(p.error?.message ?? p.message ?? p), ts: Date.now() });
        break;
    }
  }

  /** One item of a turn -> what the phone shows for it. */
  private record(threadId: string, it: any, ts: number, live = false) {
    if (!it?.id) return;
    const base = { agent: 'codex' as const, threadId, ts, nativeId: `${threadId}:${it.id}` };
    const cut = (v: any, n: number) => { const x = typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v); return x.length > n ? x.slice(0, n) + '…' : x; };
    switch (it.type) {
      case 'userMessage': {
        const text = (it.content ?? []).map((c: any) => c.text ?? '').filter(Boolean).join('\n');
        if (text.trim() && !adoptUserItem('codex', threadId, text, base.nativeId, ts)) addItem({ ...base, role: 'user', origin: 'app', text });
        break;
      }
      case 'agentMessage': {
        const qs = Array.isArray(it.questions) ? it.questions.map((q: any) => (typeof q === 'string' ? q : q?.question ?? q?.text ?? '')).filter(Boolean) : [];
        addItem({ ...base, role: 'agent', text: [it.text ?? '', ...qs.map((q: string) => `❓ ${q}`)].filter(Boolean).join('\n'), final: it.phase === 'final_answer' });
        if (live && qs.length) bus.emit('attention', { agent: 'codex', threadId, kind: 'question', text: qs.join('；').slice(0, 300) });
        break;
      }
      case 'reasoning': addItem({ ...base, role: 'reasoning', text: textOf(it.summary) || textOf(it.content) }); break;
      case 'plan': addItem({ ...base, role: 'reasoning', text: `计划：\n${it.text}` }); break;
      case 'commandExecution': {
        const out = String(it.aggregatedOutput ?? '').slice(-600);
        addItem({ ...base, role: 'tool', text: `$ ${it.command}${it.exitCode != null ? `  (exit ${it.exitCode})` : ''}${out ? '\n' + out : ''}` });
        break;
      }
      case 'fileChange': addItem({ ...base, role: 'tool', text: `✎ ${(it.changes ?? []).map((c: any) => c.path ?? c.file ?? '').join(', ')}` }); break;
      case 'webSearch': addItem({ ...base, role: 'tool', text: `🔍 ${cut(it.query, 300)}` }); break;
      case 'mcpToolCall': addItem({ ...base, role: 'tool', text: `⚙ ${it.server}.${it.tool} ${cut(it.arguments, 300)}${it.error ? '\n✗ ' + cut(it.error?.message ?? it.error, 300) : ''}` }); break;
      case 'dynamicToolCall': addItem({ ...base, role: 'tool', text: `⚙ ${it.tool} ${cut(it.arguments, 300)}` }); break;
      case 'collabAgentToolCall': addItem({ ...base, role: 'tool', text: `⚙ 子代理 ${it.tool ?? ''}${it.prompt ? ' ' + cut(it.prompt, 400) : ''}` }); break;
      case 'subAgentActivity': addItem({ ...base, role: 'tool', text: `⚙ 子代理 ${it.kind ?? ''} ${it.agentPath ?? ''}`.trim() }); break;
      case 'imageView': addItem({ ...base, role: 'tool', text: `🖼 ${it.path ?? ''}` }); break;
      case 'imageGeneration': addItem({ ...base, role: 'tool', text: `🖼 生成图片 ${cut(it.revisedPrompt, 200)}${it.savedPath ? '\n' + it.savedPath : ''}` }); break;
      case 'contextCompaction': addItem({ ...base, role: 'system', text: '（对话较长，Codex 在这里整理了一次上下文）' }); break;
    }
  }

  /**
   * Mirror a conversation from Codex's own history: everything the first time (newest turns first, so the end of the
   * conversation is readable at once), afterwards only what is new. Read-only; does not resume the thread.
   * Mark: { top: newest turn already read, cursor: where the first full read still has to continue, done }.
   */
  async hydrate(threadId: string) {
    const running = this.hydrating.get(threadId);
    if (running) return running;
    const p = this.hydrateNow(threadId).finally(() => this.hydrating.delete(threadId));
    this.hydrating.set(threadId, p);
    return p;
  }

  private async hydrateNow(threadId: string) {
    if (!this.rpc) return;
    const mark: { top?: string; cursor?: string | null; done?: boolean; ceil?: number } = markGet('codex', threadId) ?? {};
    const page = (cursor?: string | null) => this.rpc!.request('thread/turns/list', { threadId, limit: 20, itemsView: 'full', sortDirection: 'desc', ...(cursor ? { cursor } : {}) }, 60000);
    // Codex records when a turn started and ended, not when each item was written: the first item (what the person
    // typed) gets the start, the last one (the answer) the end, the ones in between are spread evenly, in order.
    // Turns are read newest first. A turn with no time of its own (conversations imported from other tools have many)
    // happened before the turn after it: it is placed just before that one (`ceiling`), in order.
    let fixed = false;
    // Conversations of the Codex app are only ever stored from this history, so a stored time that differs from the
    // one worked out here is simply an older estimate; in conversations the hub runs itself, items were stored the
    // moment they happened and are only touched when they lie outside their turn.
    const fromHistory = getThread('codex', threadId)?.owner === 'app';
    let ceiling = (!mark.top || !mark.done ? Number(mark.ceil) : 0) || this.touched.get(threadId) || Date.now();
    const put = (turns: any[]) => {
      for (const turn of turns) {
        const items: any[] = turn.items ?? [];
        let end = (turn.completedAt ?? 0) * 1000;
        let start = (turn.startedAt ?? 0) * 1000 || (end && turn.durationMs ? end - turn.durationMs : end);
        if (!start) { end = ceiling - 1; start = end - items.length; }
        ceiling = Math.min(ceiling, start);
        const span = end > start ? end - start : 0;
        items.forEach((it: any, i: number) => {
          const ts = span > items.length ? start + Math.round((span * i) / Math.max(items.length - 1, 1)) : start + i;
          this.record(threadId, it, ts);
          // already stored with a time outside this turn (the time it was read): put it where it belongs
          if (it?.id && (fromHistory ? fixItemTime('codex', `${threadId}:${it.id}`, ts, ts - 1000, ts + 1000) : fixItemTime('codex', `${threadId}:${it.id}`, ts, start - 5000, (end || Date.now()) + 60000))) fixed = true;
        });
      }
      mark.ceil = ceiling;
    };
    // 1. what is new since last time (or, the first time, the newest page)
    let cursor: string | null | undefined; let newTop: string | undefined; let reached = false;
    for (let n = 0; n < 500 && !reached; n++) {
      const r = await page(cursor);
      const turns: any[] = r.data ?? [];
      newTop ??= turns[0]?.id;
      const at = mark.top ? turns.findIndex((t) => t.id === mark.top) : -1;
      put(at >= 0 ? turns.slice(0, at + 1) : turns); // the known newest turn is read again: it may have grown
      cursor = r.nextCursor || null;
      if (at >= 0 || !cursor) reached = true;
      if (!mark.top) { mark.cursor = cursor; mark.done = !cursor; break; } // first time: the rest is step 2
      await new Promise((res) => setImmediate(res));
    }
    if (newTop) mark.top = newTop;
    markSet('codex', threadId, mark);
    // 2. the first full read, continued from where it stopped
    for (let n = 0; n < 2000 && !mark.done && mark.cursor; n++) {
      const r = await page(mark.cursor);
      put(r.data ?? []);
      mark.cursor = r.nextCursor || null;
      mark.done = !mark.cursor;
      markSet('codex', threadId, mark);
      await new Promise((res) => setTimeout(res, 20));
    }
    if (!mark.done && !mark.cursor) { mark.done = true; markSet('codex', threadId, mark); }
    if (fixed) retail('codex', threadId);
    // A sub-agent conversation whose history Codex no longer keeps on this computer has nothing to show: not listed.
    if (mark.done && getThread('codex', threadId)?.parent && threadPreview('codex', threadId, 1).n === 0) hideThread('codex', threadId);
  }

  async stop() { for (const t of this.timers.splice(0)) clearInterval(t); this.rpc?.close(); }
}
