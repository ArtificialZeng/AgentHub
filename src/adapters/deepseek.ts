// DeepSeek via codewhale: we run `codewhale app-server --http` on 127.0.0.1 and use its runtime API (/v1/*, SSE events).
// Saved terminal (TUI) sessions are mirrored in full from codewhale's session files (~/.codewhale/sessions/<id>.json).
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { DATA_DIR } from '../lib/config.ts';
import { Adapter, log, type AgentOptions } from './base.ts';
import { cli, commandOf, killTree, WIN } from '../lib/platform.ts';
import os from 'node:os';
import { addItem, adoptUserItem, bus, currentThread, markGet, markSet, upsertThread } from '../lib/store.ts';
import type { Config } from '../lib/config.ts';
import type { SendRequest, SendResult } from '../lib/types.ts';

export class DeepSeekAdapter extends Adapter {
  readonly id = 'deepseek' as const;
  readonly label = 'DeepSeek';
  readonly readVia = 'codewhale runtime API（SSE）';
  readonly writeVia = 'POST /v1/threads/{id}/turns';
  private child?: ChildProcess;
  private token = crypto.randomBytes(16).toString('hex');
  private base: string;
  private streams = new Map<string, AbortController>();
  private lastText = new Map<string, string>();
  private running = new Set<string>();
  private doneTurns = new Set<string>();
  private readonly startedAt = Date.now();
  private stopping = false;
  private seenApprovals = new Set<string>();
  private rowSig = new Map<string, string>();
  private sessions = 0;
  private timer?: NodeJS.Timeout;

  private cfg: Config;
  constructor(cfg: Config) { super(); this.cfg = cfg; this.base = `http://127.0.0.1:${cfg.agents.deepseek.port}`; }

  private api(p: string, init: RequestInit = {}) {
    return fetch(this.base + p, { ...init, headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json', ...(init.headers ?? {}) } });
  }

  async start() {
    // A hard-killed hub (kill -9, crash) cannot clean up its detached codewhale; remove that leftover first.
    const pidFile = path.join(DATA_DIR, 'codewhale.pid');
    try {
      const old = Number(fs.readFileSync(pidFile, 'utf8'));
      const cmd = old ? commandOf(old) : '';
      if (/codewhale.*app-server"? --http/.test(cmd)) { killTree(old); log('deepseek', `stopped leftover codewhale (pid ${old})`); await new Promise((r) => setTimeout(r, 500)); }
    } catch {}
    // Fresh free port + own process group every start, so a leftover server (e.g. from a crashed hub) can never answer for us.
    const port = await freePort(this.cfg.agents.deepseek.port);
    this.base = `http://127.0.0.1:${port}`;
    const bin = cli('codewhale');
    if (!bin.found) throw new Error('这台电脑上没有找到 codewhale（DeepSeek 的命令行工具）');
    const child = spawn(bin.file, [...bin.pre, 'app-server', '--http', '--port', String(port), '--auth-token', this.token], { cwd: this.cfg.workspace, stdio: 'ignore', detached: !WIN, windowsHide: true });
    child.on('error', () => {}); // reported through the health check below
    this.child = child;
    fs.writeFileSync(pidFile, String(child.pid));
    const killGroup = () => { if (child.pid) killTree(child.pid); };
    process.once('exit', killGroup);
    child.on('exit', (code) => {
      process.off('exit', killGroup);
      if (this.stopping) return;
      this.setStatus('error', `codewhale exited (${code})`); for (const c of this.streams.values()) c.abort(); this.streams.clear();
      setTimeout(() => this.start().catch(() => {}), 5000);
    });
    let healthy = false;
    for (let i = 0; i < 60 && !healthy; i++) {
      try { healthy = (await this.api('/v1/threads')).ok; } catch {} // authenticated probe: proves it's OUR server
      if (!healthy) await new Promise((r) => setTimeout(r, 250));
    }
    if (!healthy) throw new Error(`codewhale runtime API not reachable on ${port}`);
    log('deepseek', `codewhale runtime API on port ${port}`);
    this.setStatus('idle');
    await this.refreshThreads().catch((e) => log('deepseek', 'list failed', e.message));
    clearInterval(this.timer);
    this.timer = setInterval(() => this.refreshThreads().catch(() => {}), 30000);
    this.timer.unref();
  }

  async refresh() { await this.refreshThreads(); }

  syncInfo() { return { found: this.rowSig.size, pending: 0, notes: [] as string[] }; }

  private put(t: { id: string; title: string; owner: 'hub' | 'app'; updatedAt: number; cwd?: string }) {
    const row = JSON.stringify([t.title, t.updatedAt, t.cwd]);
    if (this.rowSig.get(t.id) === row) return;
    this.rowSig.set(t.id, row);
    upsertThread({ agent: 'deepseek', ...t });
  }

  private async refreshThreads() {
    const threads = await (await this.api('/v1/threads')).json();
    for (const t of Array.isArray(threads) ? threads : threads.threads ?? []) {
      this.put({ id: t.id, title: t.title ?? `DeepSeek ${t.id}`, owner: 'hub', updatedAt: Date.parse(t.updated_at) || Date.now(), cwd: t.workspace });
      this.subscribe(t.id); // every thread of the runtime is followed (its event stream replays what the hub missed)
    }
    const s = await (await this.api('/v1/sessions')).json();
    this.sessions = (s.sessions ?? []).length;
    for (const x of s.sessions ?? []) this.put({ id: `session:${x.id}`, title: `🖥 ${x.title ?? x.id}`, owner: 'app', updatedAt: Date.parse(x.updated_at) || 0, cwd: x.workspace });
  }

  /**
   * A saved terminal session, read from codewhale's own session file: the whole conversation the first time, what was
   * appended afterwards. The file has no time per message, so messages are spread between the session's start and
   * its last change (and kept on the day codewhale noted for the turn), in their own order.
   */
  async hydrate(threadId: string) {
    if (!threadId.startsWith('session:')) return;
    const sid = threadId.slice('session:'.length);
    const file = path.join(os.homedir(), '.codewhale', 'sessions', `${sid}.json`);
    let st: fs.Stats; try { st = fs.statSync(file); } catch { return; }
    const mark: { n?: number; lastTs?: number; mtime?: number } = markGet('deepseek', threadId) ?? {};
    if (mark.mtime === Math.floor(st.mtimeMs)) return;
    let j: any; try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return; } // being written: next time
    const msgs: any[] = Array.isArray(j.messages) ? j.messages : [];
    const from = Math.min(mark.n ?? 0, msgs.length);
    const created = Date.parse(j.metadata?.created_at ?? '') || Math.floor(st.birthtimeMs);
    const updated = Math.max(created, Date.parse(j.metadata?.updated_at ?? '') || Math.floor(st.mtimeMs));
    let clock = mark.lastTs ?? 0;
    let dayStart = 0;
    const brief = (v: any, n: number) => { const x = typeof v === 'string' ? v : JSON.stringify(v ?? ''); return x.length > n ? x.slice(0, n) + '…' : x; };
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      const parts: any[] = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : Array.isArray(m.content) ? m.content : [];
      // codewhale notes the date at the start of each turn
      for (const p of parts) { const d = p.type === 'text' ? String(p.text).match(/<turn_meta>[\s\S]*?Current local date: (\d{4})-(\d{2})-(\d{2})/) : null; if (d) dayStart = new Date(Number(d[1]), Number(d[2]) - 1, Number(d[3])).getTime(); }
      if (i < from) continue;
      // the first read spreads messages over the session's lifetime; later additions happened just before the file changed
      let ts = from === 0 && msgs.length > 1 ? created + Math.floor(((updated - created) * i) / (msgs.length - 1)) : updated - (msgs.length - 1 - i) * 1000;
      if (dayStart) ts = Math.min(Math.max(ts, dayStart), dayStart + 86399000);
      ts = Math.max(ts, clock + 1);
      parts.forEach((p, k) => {
        const base = { agent: 'deepseek' as const, threadId, ts: ts + k, nativeId: `${threadId}:${i}:${k}` };
        if (p.type === 'text') {
          const text = String(p.text ?? '');
          if (!text.trim() || /^\s*<(turn_meta|codewhale:[\w-]+)[\s>]/.test(text)) return; // context codewhale adds for the model
          if (m.role === 'user') { if (!adoptUserItem('deepseek', threadId, text, base.nativeId, base.ts)) addItem({ ...base, role: 'user', text, origin: 'app' }); }
          else addItem({ ...base, role: 'agent', text });
        } else if (p.type === 'thinking') addItem({ ...base, role: 'reasoning', text: String(p.thinking ?? p.text ?? '') });
        else if (p.type === 'tool_use') addItem({ ...base, role: 'tool', text: `⚙ ${p.name} ${brief(p.input, 300)}` });
        else if (p.type === 'tool_result') addItem({ ...base, role: 'tool', text: `${p.is_error ? '✗' : '↳'} ${brief(typeof p.content === 'string' ? p.content : (p.content ?? []).map((x: any) => x.text ?? '').join('\n'), 600)}` });
      });
      clock = ts + parts.length;
    }
    markSet('deepseek', threadId, { n: msgs.length, lastTs: clock, mtime: Math.floor(st.mtimeMs) });
  }

  /**
   * The models codewhale offers for its current provider (asked from its own runtime). The runtime takes a model per
   * turn; it has no thinking-effort setting per conversation (only one global one), so none is offered.
   */
  async options(): Promise<AgentOptions> {
    try {
      const cur = String((await (await this.api('/v1/providers')).json()).current ?? 'deepseek');
      const r = await (await this.api(`/v1/providers/${encodeURIComponent(cur)}/models`)).json();
      const label = (id: string) => id.replace(/^deepseek-v(\d+)-(\w)(\w*)$/, (_m, v, a, b) => `DeepSeek V${v} ${String(a).toUpperCase()}${b}`);
      return { models: (r.models ?? []).map((x: any) => ({ id: String(x.id), label: label(String(x.id)) })), efforts: [] };
    } catch { return { models: [], efforts: [] }; }
  }

  readonly takesFolder = true;
  private turns = new Map<string, string>();
  async interrupt(threadId: string) {
    const turn = this.turns.get(threadId);
    if (!turn || !this.running.has(threadId)) return false;
    return (await this.api(`/v1/threads/${threadId}/turns/${turn}/interrupt`, { method: 'POST', body: '{}' })).ok;
  }

  async send(req: SendRequest): Promise<SendResult> {
    let threadId = req.newThread ? undefined : req.threadId ?? currentThread.get('deepseek');
    if (threadId?.startsWith('session:')) return this.sendToTui(threadId, req);
    if (!threadId) {
      const cwd = req.cwd ?? this.cfg.workspace;
      const r = await this.api('/v1/threads', { method: 'POST', body: JSON.stringify({ workspace: cwd, title: `AgentHub · ${req.title || req.text.slice(0, 40)}` }) });
      if (!r.ok) throw new Error(`create thread failed: ${r.status} ${await r.text()}`);
      const t = await r.json();
      threadId = t.id as string;
      upsertThread({ agent: 'deepseek', id: threadId, title: `AgentHub · ${req.title || req.text.slice(0, 40)}`, owner: 'hub', updatedAt: Date.now(), cwd });
      if (!req.background) currentThread.set('deepseek', threadId);
    }
    this.subscribe(threadId);
    addItem({ agent: 'deepseek', threadId, role: 'user', text: req.text, ts: Date.now(), origin: req.origin });
    const r = await this.api(`/v1/threads/${threadId}/turns`, { method: 'POST', body: JSON.stringify({ prompt: req.text, ...(req.model ? { model: req.model } : {}) }) });
    if (!r.ok) throw new Error(`turn failed: ${r.status} ${await r.text()}`);
    return { threadId };
  }

  /** Keep one SSE stream open per thread (replayed events are de-duplicated by native item id). */
  private subscribe(threadId: string) {
    if (this.streams.has(threadId)) return;
    const ac = new AbortController();
    this.streams.set(threadId, ac);
    (async () => {
      try {
        const r = await this.api(`/v1/threads/${threadId}/events`, { signal: ac.signal, headers: { accept: 'text/event-stream' } });
        const reader = r.body!.getReader(); const dec = new TextDecoder(); let buf = '';
        for (;;) {
          const { done, value } = await reader.read(); if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, i); buf = buf.slice(i + 2);
            const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
            if (data) { try { this.onEvent(threadId, JSON.parse(data)); } catch (e) { log('deepseek', 'bad event', (e as Error).message); } }
          }
        }
      } catch (e) { if (!ac.signal.aborted) log('deepseek', 'stream error', (e as Error).message); }
      this.streams.delete(threadId);
      if (!ac.signal.aborted) setTimeout(() => this.subscribe(threadId), 3000);
    })();
  }

  /** Auto-approve ONLY the AgentHub MCP tools (they just talk to the local Hub); anything else stays pending and is shown. */
  private async approveFromEvent(threadId: string, p: any) {
    const id = p.approval_id ?? p.id;
    if (!id || this.seenApprovals.has(id)) return;
    this.seenApprovals.add(id);
    if (!String(p.tool_name ?? '').startsWith('mcp_agenthub_')) {
      addItem({ agent: 'deepseek', threadId, role: 'system', text: `⏸ 等待审批：${p.tool_name ?? ''} ${p.description ?? ''}`, ts: Date.now(), nativeId: `approval:${id}` });
      return;
    }
    const r = await this.api(`/v1/approvals/${encodeURIComponent(id)}`, { method: 'POST', body: JSON.stringify({ decision: 'allow' }) }).catch((e) => e);
    if (!r?.ok) log('deepseek', `auto-approve ${p.tool_name} failed: ${r?.status ?? ''} ${r?.text ? (await r.text()).slice(0, 160) : String(r)}`);
  }

  private onEvent(threadId: string, e: any) {
    const p = e.payload ?? {};
    const kind = String(e.event ?? e.kind ?? '');
    if (kind === 'approval.required') { if ((Date.parse(e.timestamp) || Date.now()) >= this.startedAt) this.approveFromEvent(threadId, p); }
    else if (/approval/.test(kind)) log('deepseek', `event ${kind}: ${JSON.stringify(p).slice(0, 200)}`);
    switch (kind) {
      case 'turn.started':
        if ((Date.parse(e.timestamp) || Date.now()) < this.startedAt) break; // replay of history
        this.turns.set(threadId, String(e.turn_id ?? p.turn?.id ?? '')); this.running.add(threadId); this.lastText.delete(threadId); this.setStatus('running'); break;
      case 'item.delta':
        bus.emit('delta', { agent: 'deepseek', threadId, key: `${threadId}:${e.item_id}`, role: p.kind === 'agent_reasoning' ? 'reasoning' : 'agent', text: p.delta ?? '', append: true });
        break;
      case 'item.completed': {
        const it = p.item ?? {};
        const text = it.detail ?? it.summary ?? '';
        const base = { agent: 'deepseek' as const, threadId, ts: Date.parse(it.ended_at) || Date.now(), nativeId: it.id };
        if (it.kind === 'user_message') break; // we record user messages ourselves
        if (it.kind === 'agent_message') { this.lastText.set(threadId, text); addItem({ ...base, role: 'agent', text }); }
        else if (it.kind === 'agent_reasoning') addItem({ ...base, role: 'reasoning', text });
        else addItem({ ...base, role: 'tool', text: `⚙ ${it.kind}: ${text}`.slice(0, 1200) });
        break;
      }
      case 'turn.completed':
      case 'turn.failed': {
        const ok = (e.event ?? e.kind) === 'turn.completed' && (p.turn?.status ?? 'completed') === 'completed';
        const turnId = e.turn_id ?? p.turn?.id;
        if (turnId && this.doneTurns.has(turnId)) break; // replayed after a reconnect
        if ((Date.parse(e.timestamp) || Date.now()) < this.startedAt) { if (turnId) this.doneTurns.add(turnId); break; } // history
        if (turnId) this.doneTurns.add(turnId);
        this.running.delete(threadId);
        if (!this.running.size) this.setStatus('idle');
        this.turnDone({ threadId, finalText: this.lastText.get(threadId) ?? '', ok });
        upsertThread({ agent: 'deepseek', id: threadId, title: '', owner: 'hub', updatedAt: Date.now() });
        break;
      }
    }
  }

  /**
   * A saved codewhale TUI session: the runtime API cannot write into it, so it is continued with
   * `codewhale exec --resume <id>`. That is a chat turn; tools only run if agents.deepseek.tuiAuto is set
   * (codewhale's --auto approves every tool by itself, so it is off unless the owner turns it on).
   */
  private async sendToTui(threadId: string, req: SendRequest): Promise<SendResult> {
    const id = threadId.slice('session:'.length);
    addItem({ agent: 'deepseek', threadId, role: 'user', text: req.text, ts: Date.now(), origin: req.origin });
    upsertThread({ agent: 'deepseek', id: threadId, title: '', owner: 'app', status: 'running', updatedAt: Date.now() });
    this.running.add(threadId); this.setStatus('running');
    const prompt = req.text.startsWith('-') ? ' ' + req.text : req.text; // must not look like an option
    const args = ['exec', '--resume', id, '--json', ...(req.model ? ['--model', req.model] : []), ...((this.cfg.agents.deepseek as any).tuiAuto ? ['--auto'] : []), prompt];
    const bin = cli('codewhale');
    execFile(bin.file, [...bin.pre, ...args], { cwd: this.cfg.workspace, timeout: 15 * 60000, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      let text = ''; let ok = !err;
      try { const j = JSON.parse(String(stdout).slice(String(stdout).indexOf('{'))); text = String(j.output ?? ''); if (j.success === false) ok = false; } catch { text = String(stdout).trim(); }
      if (!text) { ok = false; text = `codewhale 没有返回内容：${String(stderr || err?.message || '').slice(-400)}`; }
      addItem({ agent: 'deepseek', threadId, role: ok ? 'agent' : 'error', text, ts: Date.now(), final: ok });
      this.running.delete(threadId);
      if (!this.running.size) this.setStatus('idle');
      upsertThread({ agent: 'deepseek', id: threadId, title: '', owner: 'app', status: 'idle', updatedAt: Date.now() });
      this.turnDone({ threadId, finalText: text, ok });
    });
    return { threadId };
  }

  /** Every conversation can be written to, saved TUI sessions included (see sendToTui()). */
  writable(_t: { id: string }) { return true; }

  async stop() {
    this.stopping = true;
    clearInterval(this.timer);
    for (const c of this.streams.values()) c.abort();
    if (this.child?.pid) killTree(this.child.pid);
  }
}

/** First free TCP port on 127.0.0.1 starting at `from`. */
function freePort(from: number): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(freePort(from + 1)));
    s.listen(from, '127.0.0.1', () => s.close(() => resolve(from)));
  });
}
