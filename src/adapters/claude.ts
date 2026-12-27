// Claude Code: hub threads = long-lived `claude -p` processes speaking stream-json (messages can be injected any time).
// Desktop-app sessions (index: claude-code-sessions/**/local_*.json) and sessions started with `claude` in a terminal
// are mirrored in full from their transcripts (~/.claude/projects/**/<id>.jsonl) and followed while they grow.
// They can be written to as well: the desktop app offers no way to inject a message
// into its own process, so the hub continues the SAME session itself with `claude -p --resume <id>` in the session's
// folder (same transcript, full context). While the desktop app is in the middle of a turn in that session, messages
// wait until the turn has ended so the two never write at once.
import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Adapter, log, type AgentOptions } from './base.ts';
import { claudeDesktopDirs, cli } from '../lib/platform.ts';
import { addItem, adoptUserItem, currentThread, getThread, hideThread, listThreads, markGet, markSet, showThread, upsertThread } from '../lib/store.ts';
import type { Config } from '../lib/config.ts';
import type { Origin, SendRequest, SendResult, Thread } from '../lib/types.ts';
import { claudeMcpConfigFile } from '../lib/mcp-spec.ts';
import { HUB_ROLE_PROMPT } from '../lib/prompt.ts';

const PROJECTS = path.join(os.homedir(), '.claude/projects');

interface Proc {
  child: ChildProcess; sessionId?: string; waiters: ((id: string) => void)[]; lastText: string; busy: boolean;
  /** Continues a desktop-app session: its messages are recorded from the transcript (one source), not from this stream. */
  app?: boolean; idleTimer?: NodeJS.Timeout;
  /** Folder and name of a hub conversation started for a task (folder also kept when it is continued later). */
  cwd?: string; title?: string; background?: boolean; stopped?: boolean;
  /** Model + effort this process was started with (they are fixed for a process; a different choice needs a new one). */
  optKey: string;
}
/** A desktop-app transcript being followed: byte offset already consumed + the unfinished last line + where the turn stands. */
interface Tail { file: string; offset: number; rest: Buffer; open: boolean; lastAt: number }
/** What the desktop app knows about one of its sessions (needed to continue it). */
interface DeskInfo { cwd?: string; model?: string; effort?: string; /** permission mode the session is set to in the Claude app */ mode?: string }

/** A desktop turn that wrote nothing for this long is treated as over (interrupted, app closed…). */
const TURN_STALE_MS = 15 * 60000;
/** A hub process that continued a desktop session exits after this much idle time, handing the session back cleanly. */
const APP_PROC_IDLE_MS = 5 * 60000;
const PHONE_NOTE = '这条消息由用户通过 AgentHub（手机或网页）远程发来，用户可能不在电脑前：不要等待交互式确认；需要用户决定的事，在回复里说清楚并停下来。用用户的语言回答。';

const brief = (v: any, n = 300) => { const s = typeof v === 'string' ? v : JSON.stringify(v); return s.length > n ? s.slice(0, n) + '…' : s; };

/** How to start `claude` on this computer (see lib/platform.ts: on Windows the real program or npm's script has to be named). */
const claudeBin = () => cli('claude');
const NOT_INSTALLED = '这台电脑上没有找到 Claude Code 命令行（claude）';

export class ClaudeAdapter extends Adapter {
  readonly id = 'claude' as const;
  readonly label = 'Claude Code';
  readonly readVia = 'stream-json（托管会话）+ jsonl 镜像（桌面会话）';
  readonly writeVia = 'stream-json 注入';
  private procs = new Map<string, Proc>(); // sessionId -> proc
  private tails = new Map<string, Tail>(); // desktop sessionId -> transcript being followed
  private desk = new Map<string, DeskInfo>(); // desktop sessionId -> folder / model
  private queued = new Map<string, { text: string; origin: Origin; model?: string; effort?: string }[]>(); // waiting for a desktop turn to end
  private sentByHub = new Map<string, Origin>(); // `${sessionId}:${text}` of messages the hub put into a desktop session
  private files = new Map<string, string>();     // session id -> transcript file
  private kinds = new Map<string, { kind: string; title: string; cwd?: string }>(); // transcript path -> what started it (never changes)
  private rowSig = new Map<string, string>();
  private scripted = 0;                           // sessions run by scripts through the SDK: counted, not listed

  private cfg: Config;
  constructor(cfg: Config) { super(); this.cfg = cfg; }

  async start() {
    // without the command-line tool conversations are still mirrored (from their transcripts); only sending needs it
    this.setStatus('idle', claudeBin().found ? undefined : `${NOT_INSTALLED}：对话照常同步，但发不了消息`);
    this.scanDesktop();
    setInterval(() => this.scanDesktop(), 15000).unref();
    // Follow the transcripts of hydrated desktop sessions so their new messages show up live (one stat() per file).
    setInterval(() => {
      for (const [id, t] of this.tails) { const p = this.procs.get(id); if (!p || p.app) this.readTail(id, t); }
      for (const [id, q] of this.queued) {
        if (this.midTurn(id)) continue;
        this.queued.delete(id);
        for (const m of q) { try { this.deliverDesktop(id, m.text, m.origin, m); } catch (e) { addItem({ agent: 'claude', threadId: id, role: 'error', text: `排队的消息没能送达：${(e as Error).message}`, ts: Date.now() }); } }
      }
    }, 2000).unref();
  }

  /** What a desktop session is set to on the computer (shown on the phone as its default). */
  deskDefaults(threadId: string) { const d = this.desk.get(threadId); return { model: d?.model ?? '', effort: d?.effort ?? '' }; }

  async refresh() { this.scanDesktop(); for (const [id, t] of this.tails) { const p = this.procs.get(id); if (!p || p.app) this.readTail(id, t); } }

  syncInfo() {
    const mine = listThreads('claude').filter((t) => t.owner === 'app');
    return { found: mine.length, pending: mine.filter((t) => !this.tails.has(t.id)).length, notes: this.scripted ? [`另有 ${this.scripted} 次脚本批量运行（通过 SDK 启动）不作为对话列出`] : [] };
  }

  /** Every conversation can be written to, desktop-app sessions included (see sendToDesktop()). */
  writable(_t: Thread) { return true; }

  readonly takesFolder = true;

  /** Claude Code's stream-json mode takes an interrupt request; the process and the conversation stay. */
  async interrupt(threadId: string) {
    const p = this.procs.get(threadId);
    if (!p?.busy) return false;
    p.stopped = true;
    p.child.stdin!.write(JSON.stringify({ type: 'control_request', request_id: `stop-${Date.now()}`, request: { subtype: 'interrupt' } }) + '\n');
    return true;
  }

  private spawnProc(resumeId?: string, desk?: DeskInfo, pick: { model?: string; effort?: string; cwd?: string; title?: string; background?: boolean } = {}): Proc {
    const a = this.cfg.agents.claude;
    // the sender's choice first; otherwise a continued desktop session keeps what it had on the computer
    const model = pick.model || a.model || desk?.model;
    const effort = pick.effort || desk?.effort;
    // Files sent from a phone are stored under the hub's workspace: every Claude process may read them.
    const uploads = path.join(this.cfg.workspace, 'uploads');
    try { fs.mkdirSync(uploads, { recursive: true }); } catch {}
    // A turn the hub runs in a desktop-app session uses the hub's own permission mode (config: agents.claude.permissionMode),
    // which is stricter than what many sessions are set to in the app. Only the owner can change that, in config.json:
    // agents.claude.desktopMode = "inherit" (each session's own mode from the Claude app) or a mode name.
    const mode = desk && a.desktopMode ? (a.desktopMode === 'inherit' ? desk.mode || a.permissionMode : a.desktopMode) : a.permissionMode;
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--mcp-config', claudeMcpConfigFile(), '--allowedTools', 'mcp__agenthub',
      '--append-system-prompt', desk ? PHONE_NOTE : HUB_ROLE_PROMPT,
      '--permission-mode', mode, ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []), ...(resumeId ? ['--resume', resumeId] : []),
      '--add-dir', uploads];
    const bin = claudeBin();
    if (!bin.found) throw new Error(NOT_INSTALLED);
    // a hub conversation goes on in the folder it was started in
    const cwd = desk?.cwd ?? pick.cwd ?? (resumeId ? getThread('claude', resumeId)?.cwd : undefined) ?? this.cfg.workspace;
    if (!fs.existsSync(cwd)) throw new Error(`这个对话的工作目录已经不存在：${cwd}`);
    const child = spawn(bin.file, [...bin.pre, ...args], { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const proc: Proc = { child, sessionId: resumeId, waiters: [], lastText: '', busy: false, app: !!desk, cwd, title: pick.title, background: pick.background, optKey: `${pick.model ?? ''}|${pick.effort ?? ''}` };
    if (resumeId && desk) this.procs.set(resumeId, proc);
    child.on('error', (e) => { log('claude', `could not start claude: ${e.message}`); if (proc.sessionId) { this.procs.delete(proc.sessionId); if (proc.busy) this.turnDone({ threadId: proc.sessionId, finalText: `(claude 没能启动：${e.message})`, ok: false }); } proc.busy = false; this.refreshStatus(); });
    let err = '';
    child.stderr!.on('data', (b) => { err = (err + b).slice(-2000); });
    createInterface({ input: child.stdout! }).on('line', (line) => this.onLine(proc, line));
    child.on('exit', (code) => {
      log('claude', `process for ${proc.sessionId ?? 'new'} exited (${code}) ${err.slice(-300)}`);
      clearTimeout(proc.idleTimer);
      if (proc.sessionId && this.procs.get(proc.sessionId) === proc) this.procs.delete(proc.sessionId);
      if (proc.app && proc.busy && proc.sessionId && code) addItem({ agent: 'claude', threadId: proc.sessionId, role: 'error', text: `没能续上这个会话（claude 退出码 ${code}）：${err.slice(-300).trim() || '没有错误输出'}`, ts: Date.now() });
      if (proc.busy && proc.sessionId) this.turnDone({ threadId: proc.sessionId, finalText: proc.lastText || `(process exited ${code})`, ok: false });
      this.refreshStatus();
    });
    return proc;
  }

  async send(req: SendRequest): Promise<SendResult> {
    let threadId = req.newThread ? undefined : req.threadId ?? currentThread.get('claude');
    if (threadId && getThread('claude', threadId)?.owner === 'app') return this.sendToDesktop(threadId, req);
    let proc = threadId ? this.procs.get(threadId) : undefined;
    proc = this.retireIfChanged(threadId, proc, req);
    if (!proc) proc = this.spawnProc(threadId, undefined, req);
    proc.busy = true; proc.lastText = '';
    this.refreshStatus();
    proc.child.stdin!.write(JSON.stringify({ type: 'user', message: { role: 'user', content: req.text } }) + '\n');
    if (!proc.sessionId) {
      threadId = await new Promise<string>((resolve, reject) => {
        proc!.waiters.push(resolve);
        setTimeout(() => reject(new Error('claude did not report a session id')), 60000);
      });
    }
    threadId = proc.sessionId!;
    addItem({ agent: 'claude', threadId, role: 'user', text: req.text, ts: Date.now(), origin: req.origin });
    return { threadId };
  }

  /** A different model / effort than the idle process was started with: let it go, the next one resumes the conversation. */
  private retireIfChanged(threadId: string | undefined, proc: Proc | undefined, pick: { model?: string; effort?: string }) {
    if (!proc || !threadId || proc.busy || (!pick.model && !pick.effort)) return proc;
    if (proc.optKey === `${pick.model ?? ''}|${pick.effort ?? ''}`) return proc;
    this.procs.delete(threadId);
    proc.child.kill();
    return undefined;
  }

  /**
   * The models Claude Code itself offers this account, each with the effort levels it supports: asked from the CLI
   * (the "initialize" control request of its stream-json mode — no message is sent, no turn runs, nothing is saved).
   */
  private optCache?: { at: number; v: AgentOptions };
  async options(): Promise<AgentOptions> {
    if (this.optCache && Date.now() - this.optCache.at < 30 * 60000) return this.optCache.v;
    const v = await new Promise<AgentOptions>((resolve) => {
      const none: AgentOptions = { models: [], efforts: [] };
      let child: ChildProcess;
      const bin = claudeBin();
      if (!bin.found) { resolve(none); return; }
      try { child = spawn(bin.file, [...bin.pre, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence'], { cwd: this.cfg.workspace, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }); }
      catch { resolve(none); return; }
      let settled = false;
      const done = (o: AgentOptions) => { if (settled) return; settled = true; clearTimeout(timer); try { child.kill(); } catch {} resolve(o); };
      const timer = setTimeout(() => done(none), 20000);
      child.on('error', () => done(none));
      child.on('exit', () => done(none));
      createInterface({ input: child.stdout! }).on('line', (line) => {
        let m: any; try { m = JSON.parse(line); } catch { return; }
        if (m.type !== 'control_response') return;
        const list: any[] = m.response?.response?.models ?? [];
        // "default" is what the phone already offers as 默认 (nothing chosen)
        const models = list.filter((x) => x?.value && x.value !== 'default').map((x) => ({ id: String(x.value), label: String(x.displayName ?? x.value), efforts: (Array.isArray(x.supportedEffortLevels) ? x.supportedEffortLevels : []).map(String) }));
        done({ models, efforts: [...new Set(models.flatMap((x) => x.efforts))] });
      });
      try { child.stdin!.write(JSON.stringify({ type: 'control_request', request_id: 'opts', request: { subtype: 'initialize' } }) + '\n'); } catch { done(none); }
    });
    if (v.models.length) this.optCache = { at: Date.now(), v };
    return v;
  }

  /** Message for a desktop-app session: continue that session from the hub, or wait if the app is mid-turn in it. */
  private async sendToDesktop(threadId: string, req: SendRequest): Promise<SendResult> {
    await this.hydrate(threadId); // know where its transcript is and how its last turn ended
    if (!this.tails.has(threadId)) throw new Error('找不到这个会话在电脑上的记录文件，没法续上');
    const proc = this.procs.get(threadId);
    if (!(proc?.app && proc.busy) && this.midTurn(threadId)) {
      const q = this.queued.get(threadId) ?? [];
      q.push({ text: req.text, origin: req.origin, model: req.model, effort: req.effort });
      this.queued.set(threadId, q);
      return { threadId, queued: true };
    }
    this.deliverDesktop(threadId, req.text, req.origin, req);
    return { threadId };
  }

  /** Is the desktop app itself in the middle of a turn in this session right now? */
  private midTurn(threadId: string) {
    const t = this.tails.get(threadId);
    if (!t) return false;
    this.readTail(threadId, t);
    const p = this.procs.get(threadId);
    if (p?.app && p.busy) return false; // that turn is ours
    return t.open && Date.now() - t.lastAt < TURN_STALE_MS;
  }

  private deliverDesktop(threadId: string, text: string, origin: Origin, pick: { model?: string; effort?: string } = {}) {
    let proc = this.retireIfChanged(threadId, this.procs.get(threadId), pick);
    if (!proc) {
      const info = this.desk.get(threadId) ?? {};
      if (info.cwd && !fs.existsSync(info.cwd)) throw new Error(`这个会话的工作目录已经不存在：${info.cwd}`);
      proc = this.spawnProc(threadId, info, pick);
    }
    proc.busy = true; proc.lastText = '';
    clearTimeout(proc.idleTimer);
    this.sentByHub.set(`${threadId}:${text.trim()}`, origin);
    proc.child.stdin!.write(JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n');
    upsertThread({ agent: 'claude', id: threadId, title: '', owner: 'app', status: 'running', updatedAt: Date.now() });
    this.refreshStatus();
  }

  private onLine(proc: Proc, line: string) {
    let m: any;
    try { m = JSON.parse(line); } catch { return; }
    if (proc.app) { this.onAppLine(proc, m); return; }
    if (m.session_id && !proc.sessionId) {
      proc.sessionId = m.session_id;
      this.procs.set(m.session_id, proc);
      upsertThread({ agent: 'claude', id: m.session_id, title: proc.title || 'AgentHub 托管会话', owner: 'hub', updatedAt: Date.now(), cwd: proc.cwd });
      if (!proc.background) currentThread.set('claude', m.session_id);
      for (const w of proc.waiters.splice(0)) w(m.session_id);
    }
    const threadId = proc.sessionId;
    if (!threadId) return;
    const ts = Date.now();
    if (m.type === 'assistant') {
      for (const c of m.message?.content ?? []) {
        const nativeId = `${m.uuid ?? m.message?.id}:${c.id ?? c.type}`;
        if (c.type === 'text') { proc.lastText = c.text; addItem({ agent: 'claude', threadId, role: 'agent', text: c.text, ts, nativeId }); }
        else if (c.type === 'thinking') addItem({ agent: 'claude', threadId, role: 'reasoning', text: c.thinking ?? '', ts, nativeId });
        else if (c.type === 'tool_use') addItem({ agent: 'claude', threadId, role: 'tool', text: `⚙ ${c.name} ${brief(c.input, 400)}`, ts, nativeId });
      }
    } else if (m.type === 'user') {
      for (const c of Array.isArray(m.message?.content) ? m.message.content : []) {
        if (c.type === 'tool_result') addItem({ agent: 'claude', threadId, role: 'tool', text: `↳ ${brief(typeof c.content === 'string' ? c.content : (c.content ?? []).map((x: any) => x.text ?? '').join('\n'), 600)}`, ts, nativeId: `${m.uuid}:${c.tool_use_id}` });
      }
    } else if (m.type === 'result') {
      proc.busy = false;
      const finalText = (m.result ?? proc.lastText) || (proc.stopped ? '已停止' : '');
      if (m.is_error && !proc.stopped) addItem({ agent: 'claude', threadId, role: 'error', text: `turn error: ${finalText}`, ts });
      this.turnDone({ threadId, finalText, ok: !m.is_error && !proc.stopped });
      proc.stopped = false;
      upsertThread({ agent: 'claude', id: threadId, title: '', owner: 'hub', updatedAt: ts });
      this.refreshStatus();
    }
  }

  /** Stream of a process continuing a desktop session: content comes from the transcript, this only marks the turn's end. */
  private onAppLine(proc: Proc, m: any) {
    const threadId = proc.sessionId!;
    if (m.type === 'assistant') { for (const c of m.message?.content ?? []) if (c.type === 'text') proc.lastText = c.text; return; }
    if (m.type !== 'result') return;
    proc.busy = false;
    const t = this.tails.get(threadId);
    if (t) this.readTail(threadId, t); // make sure the reply is recorded before the turn is announced as finished
    const finalText = m.result ?? proc.lastText;
    if (m.is_error) addItem({ agent: 'claude', threadId, role: 'error', text: `turn error: ${finalText}`, ts: Date.now() });
    this.turnDone({ threadId, finalText, ok: !m.is_error });
    upsertThread({ agent: 'claude', id: threadId, title: '', owner: 'app', status: 'idle', updatedAt: Date.now() });
    this.refreshStatus();
    // hand the session back: nothing of ours keeps it open once the conversation has gone quiet
    clearTimeout(proc.idleTimer);
    proc.idleTimer = setTimeout(() => { if (!proc.busy) proc.child.kill(); }, APP_PROC_IDLE_MS);
    proc.idleTimer.unref();
  }

  private refreshStatus() {
    this.setStatus([...this.procs.values()].some((p) => p.busy) ? 'running' : 'idle');
  }

  /** What started a transcript ("claude-desktop", "cli", "sdk-cli"…), its first user message and folder. Read once per file. */
  private kindOf(file: string) {
    let k = this.kinds.get(file);
    if (k) return k;
    k = { kind: '', title: '' };
    try {
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(256 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      for (const line of buf.subarray(0, n).toString('utf8').split('\n')) {
        let d: any; try { d = JSON.parse(line); } catch { continue; }
        if (!k.kind && typeof d.entrypoint === 'string') k.kind = d.entrypoint;
        if (!k.cwd && typeof d.cwd === 'string') k.cwd = d.cwd;
        if (d.type === 'summary' && typeof d.summary === 'string' && !k.title) k.title = d.summary;
        if (!k.title && d.type === 'user' && !d.isMeta && !d.isSidechain) {
          const c = d.message?.content;
          const text = typeof c === 'string' ? c : Array.isArray(c) ? (c.find((x: any) => x.type === 'text')?.text ?? '') : '';
          if (text && !text.startsWith('<') && !text.startsWith('[Request interrupted')) k.title = text.replace(/\s+/g, ' ').trim().slice(0, 60);
        }
        if (k.kind && k.title && k.cwd) break;
      }
    } catch {}
    if (k.kind) this.kinds.set(file, k); // an empty file is looked at again next time
    return k;
  }

  /**
   * List the conversations people have with Claude Code on this computer: the desktop app's Code sessions and the
   * sessions started with `claude` in a terminal. Sessions that scripts run through the SDK are batch jobs, not
   * conversations: they are counted for the report and left out. Every listed session is followed from here on.
   */
  private scanDesktop() {
    const seen = new Set<string>();
    const put = (id: string, title: string, updatedAt: number, cwd: string | undefined, info: DeskInfo) => {
      seen.add(id);
      this.desk.set(id, info);
      const row = JSON.stringify([title, updatedAt, cwd]);
      if (this.rowSig.get(id) !== row) {
        this.rowSig.set(id, row);
        if (getThread('claude', id)?.hidden) showThread('claude', id);
        upsertThread({ agent: 'claude', id, title, owner: 'app', updatedAt, cwd });
      }
      this.follow(id);
    };
    // transcripts: session id -> file
    let indexed = false;
    try {
      for (const d of fs.readdirSync(PROJECTS)) {
        const dir = path.join(PROJECTS, d);
        let names: string[]; try { names = fs.readdirSync(dir); } catch { continue; }
        for (const f of names) if (f.endsWith('.jsonl')) this.files.set(f.slice(0, -6), path.join(dir, f));
      }
      indexed = true;
    } catch {}
    // 1. the desktop app's sessions
    let deskOk = false;
    for (const DESKTOP_INDEX of claudeDesktopDirs()) {
      try {
        for (const a of fs.readdirSync(DESKTOP_INDEX)) {
          const d1 = path.join(DESKTOP_INDEX, a); if (!fs.statSync(d1).isDirectory()) continue;
          for (const b of fs.readdirSync(d1)) {
            const d2 = path.join(d1, b); if (!fs.statSync(d2).isDirectory()) continue;
            for (const f of fs.readdirSync(d2)) {
              if (!f.startsWith('local_') || !f.endsWith('.json')) continue;
              try {
                const j = JSON.parse(fs.readFileSync(path.join(d2, f), 'utf8'));
                if (!j.cliSessionId || j.isArchived) continue; // archived in the app = put away there, so not listed here either
                put(j.cliSessionId, `🖥 ${j.title ?? j.cliSessionId}`, j.lastActivityAt ?? Date.now(), j.cwd,
                  { cwd: j.originCwd ?? j.cwd, model: typeof j.model === 'string' ? j.model : undefined, effort: typeof j.effort === 'string' ? j.effort : undefined, mode: typeof j.permissionMode === 'string' ? j.permissionMode : undefined });
              } catch {}
            }
          }
        }
        deskOk = true;
      } catch {}
    }
    // 2. terminal sessions (and a count of scripted runs)
    let scripted = 0;
    for (const [id, file] of this.files) {
      if (seen.has(id)) continue;
      const k = this.kindOf(file);
      if (k.kind === 'sdk-cli' || k.kind === 'sdk-ts' || k.kind === 'sdk-py') { if (getThread('claude', id)?.owner !== 'hub') scripted++; continue; }
      if (k.kind !== 'cli' || getThread('claude', id)?.owner === 'hub') continue;
      let mtime = Date.now(); try { mtime = fs.statSync(file).mtimeMs; } catch { continue; }
      put(id, k.title || `终端会话 ${id.slice(0, 8)}`, Math.floor(mtime), k.cwd, { cwd: k.cwd });
    }
    this.scripted = scripted;
    // 3. a session that is gone from the app (deleted or archived there) is no longer listed
    if (deskOk && indexed) for (const t of listThreads('claude')) if (t.owner === 'app' && !seen.has(t.id)) { hideThread('claude', t.id); this.tails.delete(t.id); this.rowSig.delete(t.id); }
  }

  /** Start following a session's transcript (from where the last run of the hub stopped reading). */
  private follow(threadId: string) {
    if (this.tails.has(threadId)) return this.tails.get(threadId);
    const file = this.files.get(threadId);
    if (!file) return undefined;
    const mark = markGet('claude', threadId);
    const t: Tail = { file, offset: mark?.file === file ? Number(mark.offset) || 0 : 0, rest: Buffer.alloc(0), open: !!mark?.open, lastAt: Number(mark?.lastAt) || 0 };
    this.tails.set(threadId, t);
    return t;
  }

  /** Load a session's transcript into the store and keep following it (read-only, incremental). */
  async hydrate(threadId: string) {
    if (getThread('claude', threadId)?.owner !== 'app') return; // hub threads are recorded live from stream-json
    let t = this.tails.get(threadId);
    if (!t) {
      if (!this.files.has(threadId)) { try { for (const d of fs.readdirSync(PROJECTS)) { const p = path.join(PROJECTS, d, `${threadId}.jsonl`); if (fs.existsSync(p)) { this.files.set(threadId, p); break; } } } catch {} }
      t = this.follow(threadId);
      if (!t) return;
    }
    this.readTail(threadId, t);
  }

  /** Consume whatever was appended to the transcript since the last call (complete lines only). */
  private readTail(threadId: string, t: Tail) {
    let size: number;
    try { size = fs.statSync(t.file).size; } catch { return; }
    if (size < t.offset) { t.offset = 0; t.rest = Buffer.alloc(0); } // file was rewritten
    if (size === t.offset) return;
    // big transcripts are taken in pieces, so one long history never blocks everything else for seconds
    const want = Math.min(size - t.offset, 8 * 1024 * 1024);
    const buf = Buffer.alloc(want);
    const fd = fs.openSync(t.file, 'r');
    try { fs.readSync(fd, buf, 0, buf.length, t.offset); } finally { fs.closeSync(fd); }
    t.offset += want;
    const data = t.rest.length ? Buffer.concat([t.rest, buf]) : buf;
    const nl = data.lastIndexOf(10);
    if (nl < 0) { t.rest = data; return; }
    t.rest = Buffer.from(data.subarray(nl + 1));
    let newest = 0;
    for (const line of data.subarray(0, nl).toString('utf8').split('\n')) {
      if (!line) continue;
      let d: any; try { d = JSON.parse(line); } catch { continue; }
      if (d.isSidechain || d.isMeta || (d.type !== 'user' && d.type !== 'assistant')) continue;
      const ts = Date.parse(d.timestamp ?? '') || Date.now();
      const content = d.message?.content;
      let added = false;
      // where the turn stands: open until the assistant ends it (or the user interrupts)
      t.lastAt = ts;
      t.open = d.type === 'user' ? !(typeof content === 'string' && content.startsWith('[Request interrupted')) : d.message?.stop_reason !== 'end_turn';
      if (d.type === 'user' && typeof content === 'string') {
        const k = `${threadId}:${content.trim()}`;
        const origin = this.sentByHub.get(k) ?? 'app'; // typed in the desktop app, unless the hub put it there
        this.sentByHub.delete(k);
        if (!adoptUserItem('claude', threadId, content, d.uuid, ts)) added = !!addItem({ agent: 'claude', threadId, role: 'user', text: content, ts, nativeId: d.uuid, origin });
      }
      else if (d.type === 'user' && Array.isArray(content)) {
        for (const c of content) if (c.type === 'text') {
          const k = `${threadId}:${String(c.text).trim()}`;
          const origin = this.sentByHub.get(k) ?? 'app';
          this.sentByHub.delete(k);
          if (!adoptUserItem('claude', threadId, String(c.text), `${d.uuid}:t`, ts)) added = !!addItem({ agent: 'claude', threadId, role: 'user', text: c.text, ts, nativeId: `${d.uuid}:t`, origin }) || added;
        }
      } else if (d.type === 'assistant' && Array.isArray(content)) {
        const final = d.message?.stop_reason === 'end_turn'; // last message of the turn
        content.forEach((c: any, i: number) => {
          const nativeId = `${d.uuid}:${i}`;
          if (c.type === 'text') added = !!addItem({ agent: 'claude', threadId, role: 'agent', text: c.text, ts, nativeId, final }) || added;
          else if (c.type === 'thinking') added = !!addItem({ agent: 'claude', threadId, role: 'reasoning', text: c.thinking ?? '', ts, nativeId }) || added;
          else if (c.type === 'tool_use') added = !!addItem({ agent: 'claude', threadId, role: 'tool', text: `⚙ ${c.name} ${brief(c.input, 300)}`, ts, nativeId }) || added;
        });
      }
      if (added) newest = Math.max(newest, ts);
    }
    if (newest) upsertThread({ agent: 'claude', id: threadId, title: '', owner: 'app', updatedAt: newest });
    markSet('claude', threadId, { file: t.file, offset: t.offset - t.rest.length, open: t.open, lastAt: t.lastAt });
    if (t.offset < size) setImmediate(() => this.readTail(threadId, t)); // the rest of a long history
  }

  async stop() { for (const p of this.procs.values()) p.child.kill(); }
}
