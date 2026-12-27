// Any command-line coding agent: one process per turn, in the folder the conversation belongs to. What the tool prints
// is turned into the same items every other agent produces, so its conversations are stored, searched, mirrored to the
// phone, forwarded and used in tasks exactly like those of the big desktop apps. See agents/catalog.ts for the list.
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Adapter, log, type AgentOptions } from './base.ts';
import { addItem, bus, currentThread, getThread, kvGet, kvSet, upsertThread } from '../lib/store.ts';
import { cli, killTree, WIN } from '../lib/platform.ts';
import type { CliAgentSpec } from '../agents/catalog.ts';
import type { Config } from '../lib/config.ts';
import type { SendRequest, SendResult } from '../lib/types.ts';

const TURN_LIMIT_MS = 60 * 60000;
const brief = (v: any, n = 400) => { const s = typeof v === 'string' ? v : JSON.stringify(v ?? ''); return s.length > n ? s.slice(0, n) + '…' : s; };
/** Colour codes and other terminal control sequences have no place in a chat bubble. */
export const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-_]/g, '').replace(/\r(?!\n)/g, '\n');

interface Turn { child: ChildProcess; text: string; parts: string[]; stopped: boolean; err: string; failed?: string }

export class CliAgentAdapter extends Adapter {
  readonly id: string;
  readonly label: string;
  readonly readVia = '命令行输出（逐条）';
  readonly writeVia: string;
  readonly takesFolder = true;
  readonly spec: CliAgentSpec;
  private cfg: Config;
  private turns = new Map<string, Turn>();
  private queue = new Map<string, SendRequest[]>();

  constructor(cfg: Config, spec: CliAgentSpec) { super(); this.cfg = cfg; this.spec = spec; this.id = spec.id; this.label = spec.label; this.writeVia = `${spec.cmd} ${spec.turn.filter((a) => !a.includes('{')).join(' ')}`; }

  async start() {
    if (!cli(this.spec.cmd).found) throw new Error(`这台电脑上没有找到 ${this.spec.cmd}`);
    this.setStatus('idle');
  }

  private optCache?: { at: number; v: AgentOptions };
  async options(): Promise<AgentOptions> {
    if (!this.spec.listModels || !this.spec.model) return { models: [], efforts: [] };
    if (this.optCache && Date.now() - this.optCache.at < 30 * 60000) return this.optCache.v;
    const bin = cli(this.spec.cmd);
    const out = await new Promise<string>((resolve) => execFile(bin.file, [...bin.pre, ...this.spec.listModels!], { timeout: 20000, cwd: this.cfg.workspace, windowsHide: true, maxBuffer: 4e6 }, (_e, so) => resolve(String(so ?? ''))).stdin?.end());
    // one model per line; a tool that prints a table or a sentence instead is left without a choice
    const ids = stripAnsi(out).split('\n').map((l) => l.trim().split(/\s{2,}|\t/)[0]).filter((l) => /^[\w.:-]+(\/[\w.:@-]+)*$/.test(l) && l.length < 80);
    const v = { models: [...new Set(ids)].slice(0, 60).map((id) => ({ id, label: id.split('/').pop()! })), efforts: [] };
    if (v.models.length) this.optCache = { at: Date.now(), v };
    return v;
  }

  private session(threadId: string) { return kvGet(`cli:${this.id}:${threadId}`) ?? ''; }

  async send(req: SendRequest): Promise<SendResult> {
    let threadId = req.newThread ? undefined : req.threadId ?? currentThread.get(this.id);
    if (!threadId) {
      threadId = `${this.id}-${crypto.randomBytes(6).toString('hex')}`;
      upsertThread({ agent: this.id, id: threadId, title: `AgentHub · ${req.title || req.text.replace(/\s+/g, ' ').slice(0, 40)}`, owner: 'hub', status: 'idle', updatedAt: Date.now(), cwd: req.cwd ?? this.cfg.workspace });
      if (!req.background) currentThread.set(this.id, threadId);
    }
    if (this.turns.has(threadId)) { // one turn at a time per conversation
      const q = this.queue.get(threadId) ?? []; q.push(req); this.queue.set(threadId, q);
      return { threadId, queued: true };
    }
    this.run(threadId, req);
    return { threadId };
  }

  private run(threadId: string, req: SendRequest) {
    const s = this.spec, bin = cli(s.cmd);
    if (!bin.found) throw new Error(`这台电脑上没有找到 ${s.cmd}`);
    const cwd = getThread(this.id, threadId)?.cwd ?? this.cfg.workspace;
    if (!fs.existsSync(cwd)) throw new Error(`这个对话的工作目录已经不存在：${cwd}`);
    const session = this.session(threadId);
    const prompt = req.text.startsWith('-') ? ' ' + req.text : req.text; // must not look like an option
    const fill = (a: string[]) => a.map((x) => x.replace('{prompt}', () => prompt).replace('{session}', () => session).replace('{model}', () => req.model ?? ''));
    const turn = fill(s.turn);
    // options go before the prompt: some tools take everything after the first plain word as the message
    const at = s.turn.findIndex((x) => x.includes('{prompt}'));
    const cut = at > 0 && s.turn[at - 1].startsWith('-') ? at - 1 : Math.max(at, 0);
    const own = (this.cfg.agents.cli?.[this.id] ?? {}) as { autoApprove?: boolean };
    const extra = [...(req.model && s.model ? fill(s.model) : []), ...(session && s.resume ? fill(s.resume) : []), ...(own.autoApprove && s.autoApprove ? s.autoApprove : [])];
    const args = [...bin.pre, ...turn.slice(0, cut), ...extra, ...turn.slice(cut)];
    addItem({ agent: this.id, threadId, role: 'user', text: req.text, ts: Date.now(), origin: req.origin });
    const child = spawn(bin.file, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: !WIN, env: { ...process.env, NO_COLOR: '1', TERM: 'dumb', CI: '1' } });
    const t: Turn = { child, text: '', parts: [], stopped: false, err: '' };
    this.turns.set(threadId, t);
    upsertThread({ agent: this.id, id: threadId, title: '', owner: 'hub', status: 'running', updatedAt: Date.now() });
    this.setStatus('running');
    const timer = setTimeout(() => { t.failed = '超过一小时没有完成，已停止'; if (child.pid) killTree(child.pid); }, TURN_LIMIT_MS);
    let rest = '';
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (d: string) => {
      if (s.out === 'text') { t.text += d; bus.emit('delta', { agent: this.id, threadId, key: `${threadId}:live`, role: 'agent', text: stripAnsi(t.text).slice(-3000) }); return; }
      rest += d;
      let i; while ((i = rest.indexOf('\n')) >= 0) { const line = rest.slice(0, i).trim(); rest = rest.slice(i + 1); if (line) this.onLine(threadId, t, line); }
    });
    child.stderr!.on('data', (b) => { t.err = (t.err + b).slice(-4000); });
    let over = false;
    const finish = (code: number | null, why?: string) => {
      if (over) return; over = true;
      clearTimeout(timer);
      if (rest.trim()) this.onLine(threadId, t, rest.trim());
      this.flushText(threadId, t);
      const final = s.out === 'text' ? stripAnsi(t.text).trim() : t.parts.at(-1) ?? '';
      const ok = !t.stopped && !t.failed && code === 0 && !!final;
      const reason = t.stopped ? '已停止' : t.failed || why || stripAnsi(t.err).trim().slice(-500) || (code ? `退出码 ${code}` : '没有返回内容');
      if (s.out === 'text' && final) addItem({ agent: this.id, threadId, role: 'agent', text: final, ts: Date.now(), final: true });
      if (!ok) addItem({ agent: this.id, threadId, role: t.stopped ? 'system' : 'error', text: t.stopped ? '⏹ 已停止' : `${this.label} 这一轮没有完成：${reason}`, ts: Date.now() });
      this.turns.delete(threadId);
      upsertThread({ agent: this.id, id: threadId, title: '', owner: 'hub', status: 'idle', updatedAt: Date.now() });
      this.setStatus(this.turns.size ? 'running' : 'idle');
      this.turnDone({ threadId, finalText: final || reason, ok });
      const q = this.queue.get(threadId); const next = q?.shift();
      if (q && !q.length) this.queue.delete(threadId);
      if (next) { try { this.run(threadId, next); } catch (e) { addItem({ agent: this.id, threadId, role: 'error', text: `排队的消息没能送达：${(e as Error).message}`, ts: Date.now() }); } }
    };
    child.on('error', (e) => finish(-1, e.message));
    child.on('close', (code) => finish(code));
  }

  /** Text streamed in pieces becomes one message when the tool moves on to something else. */
  private flushText(threadId: string, t: Turn) {
    const text = t.text.trim();
    if (this.spec.out === 'text' || !text) return;
    t.text = '';
    t.parts.push(text);
    addItem({ agent: this.id, threadId, role: 'agent', text, ts: Date.now() });
  }
  private say(threadId: string, t: Turn, piece: string) {
    t.text += piece;
    bus.emit('delta', { agent: this.id, threadId, key: `${threadId}:live`, role: 'agent', text: t.text.slice(-3000) });
  }
  private tool(threadId: string, t: Turn, text: string) { this.flushText(threadId, t); addItem({ agent: this.id, threadId, role: 'tool', text: text.slice(0, 1200), ts: Date.now() }); }
  private keep(threadId: string, session: any) { if (typeof session === 'string' && session && this.session(threadId) !== session) kvSet(`cli:${this.id}:${threadId}`, session); }
  private spent(model: string, u: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }) { bus.emit('usage', { agent: this.id, model, ...u }); }

  private onLine(threadId: string, t: Turn, line: string) {
    let m: any; try { m = JSON.parse(line); } catch { return; }
    if (this.spec.out === 'opencode') {
      this.keep(threadId, m.sessionID);
      const p = m.part ?? {};
      if (m.type === 'text') { this.say(threadId, t, String(p.text ?? '')); this.flushText(threadId, t); }
      else if (m.type === 'reasoning') addItem({ agent: this.id, threadId, role: 'reasoning', text: String(p.text ?? ''), ts: Date.now() });
      else if (m.type === 'tool_use') this.tool(threadId, t, `⚙ ${p.tool ?? ''} ${brief(p.state?.input)}${p.state?.output ? `\n↳ ${brief(p.state.output, 600)}` : ''}${p.state?.error ? `\n✗ ${brief(p.state.error, 300)}` : ''}`);
      else if (m.type === 'step_finish') { const k = p.tokens ?? {}; this.spent(String(p.model ?? ''), { input: k.input, output: (k.output ?? 0) + (k.reasoning ?? 0), cacheRead: k.cache?.read, cacheWrite: k.cache?.write }); }
      else if (m.type === 'error') t.failed = String(m.error?.data?.message ?? m.error?.message ?? m.error?.name ?? brief(m.error ?? m, 300));
      return;
    }
    if (this.spec.out === 'agy') {
      this.keep(threadId, m.conversation_id ?? m.step_update?.conversation_id);
      const u = m.step_update;
      if (u) {
        if (u.step_type === 'agent_response') { if (u.text_delta) this.say(threadId, t, u.text_delta); if (u.thinking_delta) return; if (u.state === 'DONE') this.flushText(threadId, t); }
        else if (u.state === 'DONE' && !/user_input|system_message/.test(u.step_type ?? '')) this.tool(threadId, t, `⚙ ${u.step_type}${u.tool_name ? ` ${u.tool_name}` : ''} ${brief(u.tool_args ?? u.args ?? u.summary ?? u.text ?? '')}`.trim());
      }
      if (m.result) {
        if (m.result.status && m.result.status !== 'SUCCESS') t.failed = String(m.result.error ?? m.result.status);
        else if (!t.parts.length && !t.text && m.result.response) this.say(threadId, t, m.result.response);
        const k = m.result.usage ?? {}; this.spent('', { input: k.input_tokens, output: k.output_tokens, cacheRead: k.cache_read_tokens });
      }
      return;
    }
    // stream-json: Claude Code's shape (cursor-agent) and Gemini's (gemini, qwen)
    this.keep(threadId, m.session_id ?? m.sessionId);
    if (m.type === 'assistant') {
      for (const c of m.message?.content ?? []) {
        if (c.type === 'text') { this.say(threadId, t, c.text ?? ''); this.flushText(threadId, t); }
        else if (c.type === 'thinking') addItem({ agent: this.id, threadId, role: 'reasoning', text: c.thinking ?? '', ts: Date.now() });
        else if (c.type === 'tool_use') this.tool(threadId, t, `⚙ ${c.name} ${brief(c.input)}`);
      }
    } else if (m.type === 'message' && m.role === 'assistant') { this.say(threadId, t, String(m.content ?? '')); if (!m.delta) this.flushText(threadId, t); }
    else if (m.type === 'tool_use') this.tool(threadId, t, `⚙ ${m.tool_name ?? m.name ?? ''} ${brief(m.parameters ?? m.input)}`);
    else if (m.type === 'tool_result') this.tool(threadId, t, `↳ ${brief(m.output ?? m.content ?? m.status, 600)}`);
    else if (m.type === 'error') t.failed = brief(m.message ?? m.error ?? m, 300);
    else if (m.type === 'result') {
      if (m.is_error || m.status === 'error') t.failed = brief(m.error?.message ?? m.error ?? m.result ?? '出错', 300);
      else if (!t.parts.length && !t.text && typeof m.result === 'string') this.say(threadId, t, m.result);
      const k = m.usage ?? m.stats ?? {}; this.spent('', { input: k.input_tokens, output: k.output_tokens, cacheRead: k.cache_read_input_tokens ?? k.cached });
    }
  }

  async interrupt(threadId: string) {
    this.queue.delete(threadId);
    const t = this.turns.get(threadId);
    if (!t?.child.pid) return false;
    t.stopped = true;
    killTree(t.child.pid);
    return true;
  }
  async stop() { for (const [, t] of this.turns) { t.stopped = true; if (t.child.pid) killTree(t.child.pid); } if (this.turns.size) log(this.id, `stopped ${this.turns.size} running turn(s)`); }
}
