// Antigravity: write via its bundled `agentapi` (talks to the local language server); read by decoding the
// per-conversation SQLite step logs (~/.gemini/antigravity/conversations/<id>.db, protobuf payloads).
// Every conversation the app knows (conversation_summaries.db) is mirrored in full and followed while it changes —
// main conversations and the sub-conversations of its sub-agents alike.
// The language server's port is random and agentapi needs its CSRF token: both are discovered at runtime from the
// language server's daemon discovery file (or, on older versions, its process args) — 127.0.0.1 only, kept in memory,
// never logged or persisted.
import { execFile, execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Adapter, log, type AgentOptions } from './base.ts';
import { alive, commandOf, listeningPorts, WIN, winPidsByName } from '../lib/platform.ts';
import { addItem, adoptUserItem, bus, currentThread, getThread, kvGet, kvSet, listItems, markGet, markSet, retail, rewriteItem, upsertThread } from '../lib/store.ts';
import { getAll, getInt, getString } from '../lib/protobuf.ts';
import type { Config } from '../lib/config.ts';
import type { SendRequest, SendResult } from '../lib/types.ts';

const pexec = promisify(execFile);
const ROOT = path.join(os.homedir(), '.gemini/antigravity');
const AGENTAPI = path.join(ROOT, 'bin', WIN ? 'agentapi.exe' : 'agentapi');
/** agentapi errors that mean "wrong/old language-server address or token", not "the request itself failed". */
const RETRYABLE = /connection error|server preface|Unauthenticated|CSRF|ANTIGRAVITY_LS_ADDRESS is not set/i;

// Step statuses as stored in the step logs. 3 = done, 5 = done and later cleared from the model's context (old steps of
// long conversations: user and agent text stay, tool details are dropped), 6 = cancelled, 7 = failed (error_details set),
// 4 = invalid. Everything else is a step still in the making. (5/6/7/4 were checked against the stored data; that 9
// means "waiting for the person" is taken from the Cascade step enum this app descends from and was not seen here.)
const FINISHED = new Set([3, 4, 5, 6, 7]);
const WAITING_FOR_HUMAN = 9;
const STEPS_PER_SLICE = 250;
const cutText = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s);
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

interface Summary { conversation_id: string; title: string; preview: string; status: string; last_modified_time: string; step_count: number; parent_conversation_id: string; agent_name: string; workspace_uris: string }

/**
 * What Antigravity logs when a step goes wrong, in words for the phone. Most of these are not failures of the
 * conversation: its connection to the model service dropped and it tries again by itself, so they are shown as a
 * quiet note. Only what really stops the conversation (quota used up, no such model…) stays an error.
 */
export function stepNotice(raw: string): { role: 'system' | 'error'; text: string } {
  const e = raw.replace(/[\u0000-\u001f]+/g, ' ').trim();
  const why = (x: string) => /idle timeout|deadline exceeded/i.test(x) ? '模型服务长时间没有回应' : /EOF|connection reset|broken pipe|stream was interrupted/i.test(x) ? '连接被断开' : /429|RESOURCE_EXHAUSTED/.test(x) ? '额度暂时用完' : cutText(oneLine(x), 120);
  const m = e.match(/API error \(attempt (\d+)\):\s*(.*)$/s);
  if (m) return { role: 'system', text: `⟳ Antigravity 第 ${m[1]} 次连接模型服务没成功（${why(m[2])}），它会自己重试；你的消息已经送到` };
  if (/^(stream reading error|.?The stream was interrupted)/i.test(e)) return { role: 'system', text: `⟳ 模型的回复中途断开了（${why(e)}）` };
  if (/improperly formatted function call|model output must contain/i.test(e)) return { role: 'system', text: '⟳ 模型这一步的输出格式有误，Antigravity 让它重来' };
  if (!e || e === 'error') return { role: 'system', text: '（Antigravity 在这里记录了一次内部错误，没有给出说明）' };
  if (/RESOURCE_EXHAUSTED|quota/i.test(e)) return { role: 'error', text: `Antigravity 的模型额度用完了：${cutText(oneLine(e), 300)}` };
  return { role: 'error', text: `Antigravity 报告了错误：${cutText(e, 1400)}` };
}

export class AntigravityAdapter extends Adapter {
  readonly id = 'antigravity' as const;
  readonly label = 'Antigravity';
  readonly readVia = '对话 SQLite + protobuf 解码';
  readonly writeVia = 'agentapi（本机 language server）';
  private ls?: { addr: string; token: string; pid: number };
  private next = new Map<string, number>();        // conversation -> first step index not mirrored yet (also in `marks`)
  private sig = new Map<string, string>();         // conversation -> what its summary row looked like when last handled
  private threadSig = new Map<string, string>();   // conversation -> last thread row written to the store
  private dirty = new Set<string>();               // conversations with steps to read
  private stepTs = new Map<string, number>();      // conversation -> time of the step read last (for steps that carry none)
  private stuck = new Map<string, number>();       // `${conversation}:${idx}` of an unfinished step -> when first seen
  private asked = new Set<string>();               // steps already reported as "waiting for you"
  private runStatus = new Map<string, string>();
  private lastText = new Map<string, string>();
  private lastStepAt = new Map<string, number>();
  private parents = new Map<string, string>();
  private working = false;
  private total = 0;
  private sending = new Map<string, { origin: SendRequest['origin']; seen: boolean }>(); // text the hub is sending right now
  private sentAt = new Map<string, number>();      // conversation -> when the hub last sent into it

  private cfg: Config;
  constructor(cfg: Config) { super(); this.cfg = cfg; }

  async start() {
    // Earlier versions stored every problem Antigravity logged as a red error line. Most are its own retries after a
    // dropped connection: reword what is stored, once (new ones are worded when they are read).
    if (kvGet('antigravity:noticev') !== '1') {
      const touched = new Set<string>();
      for (const it of listItems({ agent: 'antigravity', roles: ['error'], limit: 20000 })) {
        const n = stepNotice(it.text);
        rewriteItem(it.id!, n.role, n.text);
        touched.add(it.threadId);
      }
      for (const id of touched) retail('antigravity', id);
      kvSet('antigravity:noticev', '1');
    }
    await this.discover().catch((e) => this.setStatus('error', e.message));
    if (this.ls) this.setStatus('idle');
    this.poll();
    setInterval(() => this.poll(), 1500).unref();
  }

  /**
   * Find the language server's address + CSRF token. Two sources, tried in order:
   *  1. Daemon discovery file (LS ≥ 2.33, `--standalone`): ~/.gemini/antigravity/daemon/hub_<httpPort>.json, mode 0600,
   *     written by the language server itself for local clients: { pid, httpPort, httpsPort, lsVersion, csrfToken }.
   *  2. Legacy: `--csrf_token` in the language_server process args (older Antigravity versions).
   * The token is kept in memory only (this.ls) and never logged, persisted or put into an error message.
   */
  private async discover() {
    if (!fs.existsSync(ROOT)) throw new Error('这台电脑上没有找到 Antigravity 的数据（~/.gemini/antigravity）');
    const dir = path.join(ROOT, 'daemon');
    let pids: Set<number>;
    if (WIN) {
      // Windows: the language servers by program name, plus whatever the discovery files name that is still running
      pids = new Set(winPidsByName('language_server'));
      try { for (const f of fs.readdirSync(dir)) if (/^hub_\d+\.json$/.test(f)) { const pid = Number(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).pid); if (pid && alive(pid)) pids.add(pid); } } catch {}
    } else {
      let pgrep = '';
      try { pgrep = execFileSync('pgrep', ['-f', process.platform === 'darwin' ? 'Antigravity.app/Contents/Resources/bin/language_server' : 'antigravity.*language_server']).toString(); } catch {} // exit 1 = none
      pids = new Set(pgrep.trim().split('\n').map(Number).filter(Boolean));
    }
    if (!pids.size) throw new Error('Antigravity 没在运行');
    if (!fs.existsSync(AGENTAPI)) throw new Error(`Antigravity 自带的 agentapi 不在 ${AGENTAPI}（这个版本的 Antigravity 可能不带它）`);
    const candidates: { pid: number; port: string; token: string }[] = [];
    // 1. discovery files, newest first; skip stale ones whose pid is no longer a running language server
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^hub_\d+\.json$/.test(f))
      .map((f) => path.join(dir, f)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs) : [];
    for (const f of files) {
      try {
        const d = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (pids.has(Number(d.pid)) && d.httpPort && typeof d.csrfToken === 'string' && d.csrfToken)
          candidates.push({ pid: Number(d.pid), port: String(d.httpPort), token: d.csrfToken });
      } catch {}
    }
    // 2. legacy process-arg token, probed on every 127.0.0.1 port that process listens on
    if (!candidates.length) {
      for (const pid of pids) {
        const token = commandOf(pid).match(/--csrf_token[= ](\S+)/)?.[1];
        if (!token) continue;
        for (const port of listeningPorts(pid)) candidates.push({ pid, port, token });
      }
    }
    if (!candidates.length) throw new Error('no language-server discovery file (~/.gemini/antigravity/daemon/hub_*.json) and no --csrf_token arg');
    const probe = this.summaries(1)[0]?.conversation_id ?? '00000000-0000-0000-0000-000000000000';
    for (const c of candidates) {
      try {
        const { stdout } = await pexec(AGENTAPI, ['get-conversation-metadata', probe],
          { env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${c.port}`, ANTIGRAVITY_CSRF_TOKEN: c.token }, timeout: 10000 });
        if (!RETRYABLE.test(stdout)) { this.ls = { addr: `127.0.0.1:${c.port}`, token: c.token, pid: c.pid }; log('antigravity', `language server pid ${c.pid} on port ${c.port}`); return; }
      } catch {}
    }
    throw new Error('no working language-server port (connection or CSRF auth failed)');
  }

  private async agentapi(args: string[]): Promise<any> {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!this.ls) await this.discover();
      let stdout: string;
      try {
        ({ stdout } = await pexec(AGENTAPI, args, { env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: this.ls!.addr, ANTIGRAVITY_CSRF_TOKEN: this.ls!.token }, timeout: 30000 }));
      } catch (e) {
        if (attempt === 0) { this.ls = undefined; continue; } // agentapi itself failed (e.g. Antigravity updated) -> rediscover once
        throw e;
      }
      const j = JSON.parse(stdout);
      if (!j.error) return j.response;
      // Only rediscover when the language server was unreachable or rejected the token (Antigravity restarted);
      // any other error may come after the message was accepted, so don't risk sending it twice.
      if (attempt === 0 && RETRYABLE.test(j.error)) { this.ls = undefined; continue; }
      throw new Error(j.error);
    }
  }

  async send(req: SendRequest): Promise<SendResult> {
    let threadId = req.newThread ? undefined : req.threadId ?? currentThread.get('antigravity');
    // The step log may show the message before agentapi returns: whoever sees it first records it, once.
    const mine = { origin: req.origin, seen: false };
    const sendKey = req.text.trim();
    this.sending.set(sendKey, mine);
    const t0 = Date.now();
    if (threadId) this.sentAt.set(threadId, t0);
    try {
      if (threadId) {
        await this.agentapi(['send-message', '--title=AgentHub', threadId, req.text]);
      } else {
        const r = await this.agentapi(['new-conversation', `--model=${await this.modelArg(req)}`, `--title=AgentHub · ${req.title || req.text.slice(0, 40)}`, req.text]);
        threadId = r.newConversation?.conversationId;
        if (!threadId) throw new Error('agentapi returned no conversationId');
        upsertThread({ agent: 'antigravity', id: threadId, title: `AgentHub · ${req.title || req.text.slice(0, 40)}`, owner: 'hub', updatedAt: Date.now() });
        if (!req.background) currentThread.set('antigravity', threadId);
        const hub = new Set(JSON.parse(kvGet('antigravity:hubThreads') ?? '[]')); hub.add(threadId);
        kvSet('antigravity:hubThreads', JSON.stringify([...hub]));
        this.sentAt.set(threadId, t0);
      }
    } finally { if (this.sending.get(sendKey) === mine) this.sending.delete(sendKey); }
    this.runStatus.set(threadId, 'SENT');
    this.lastText.delete(threadId); // only text produced after this message counts as the reply
    if (!mine.seen) addItem({ agent: 'antigravity', threadId, role: 'user', text: req.text, ts: t0, origin: req.origin });
    this.dirty.add(threadId);
    this.setStatus('running');
    return { threadId };
  }

  async refresh() { this.poll(); await this.work(); }

  /**
   * The models of Antigravity's own picker, in its order, each with its thinking levels: asked from the local language
   * server (read-only call). A level is part of the model id there ("gemini-4-neon" + "xhigh" = "gemini-4-neon-xhigh").
   * agentapi takes a model only when a conversation is created, so the choice is for new conversations.
   */
  private levels = new Map<string, { list: string[]; def: string }>();
  async options(): Promise<AgentOptions> {
    const none: AgentOptions = { models: [], efforts: [], newOnly: true };
    if (!this.ls) await this.discover().catch(() => {});
    if (!this.ls) return none;
    let d: any;
    try {
      const r = await fetch(`http://${this.ls.addr}/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData`, {
        method: 'POST', body: '{}', signal: AbortSignal.timeout(10000),
        headers: { 'content-type': 'application/json', 'connect-protocol-version': '1', 'x-antigravity-csrf-token': this.ls.token },
      });
      if (!r.ok) return none;
      d = await r.json();
    } catch { return none; }
    const groups = Object.entries<any>(d.groupedModels ?? {});
    const models: AgentOptions['models'] = []; const seen = new Set<string>();
    for (const c of d.clientModelConfigs ?? []) {
      const g = groups.find(([id, x]) => (x.supportedThinkingLevels ?? []).some((t: any) => `${id}-${t.thinkingSuffix}` === c.modelId));
      const id = g ? g[0] : String(c.modelId ?? '');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const efforts: string[] = g ? g[1].supportedThinkingLevels.map((t: any) => String(t.thinkingSuffix)) : [];
      if (g) this.levels.set(id, { list: efforts, def: String(g[1].defaultThinkingSuffix ?? efforts[0] ?? '') });
      models.push({ id, label: String((g ? g[1].displayName : c.label) ?? id), efforts });
    }
    return { models, efforts: [...new Set(models.flatMap((m) => m.efforts ?? []))], newOnly: true };
  }
  /** Model id as agentapi wants it for a phone's choice (model + thinking level). */
  private async modelArg(req: SendRequest): Promise<string> {
    if (!req.model) return this.cfg.agents.antigravity.model;
    if (!this.levels.size) await this.options().catch(() => {});
    const lv = this.levels.get(req.model);
    if (!lv) return req.model; // a model without thinking levels, or a tier alias
    return `${req.model}-${req.effort && lv.list.includes(req.effort) ? req.effort : lv.def}`;
  }

  /** What there is to mirror on this computer, for the sync report. */
  syncInfo() {
    let pending = 0;
    for (const id of this.sig.keys()) if (this.dirty.has(id)) pending++;
    return { found: this.total, pending, notes: [] as string[] };
  }

  /** Every conversation the Antigravity app lists (no limit: sub-agent conversations included). */
  private summaries(limit = 0): Summary[] {
    const f = path.join(ROOT, 'conversation_summaries.db');
    if (!fs.existsSync(f)) return [];
    const db = new DatabaseSync(f, { readOnly: true });
    try {
      return db.prepare(`select conversation_id, title, substr(preview, 1, 200) preview, status, last_modified_time, step_count, parent_conversation_id, agent_name, workspace_uris
        from conversation_summaries order by last_modified_time desc ${limit ? 'limit ' + Number(limit) : ''}`).all() as any[];
    } finally { db.close(); }
  }

  private openConv(id: string) {
    const f = path.join(ROOT, 'conversations', `${id}.db`);
    return fs.existsSync(f) ? new DatabaseSync(f, { readOnly: true }) : null;
  }

  private nextIdx(id: string) {
    let n = this.next.get(id);
    if (n === undefined) { n = Number(markGet('antigravity', id)?.next ?? 0); this.next.set(id, n); }
    return n;
  }

  /**
   * Mirror the next slice of a conversation's steps. Returns true when there is more to read right away.
   * Steps are written while still in progress and filled in later, so reading stops at an unfinished step — but only
   * while the conversation is actually running: in an idle conversation every status is final.
   */
  private readSteps(id: string, running: boolean): boolean {
    const db = this.openConv(id); if (!db) return false;
    const from = this.nextIdx(id);
    let next = from; let more = false;
    try {
      const rows = db.prepare('select idx, step_type, status, step_payload, error_details from steps where idx >= ? order by idx limit ?').all(from, STEPS_PER_SLICE) as any[];
      more = rows.length === STEPS_PER_SLICE;
      for (const r of rows) {
        const idx = Number(r.idx); const status = Number(r.status);
        const b = Buffer.from(r.step_payload ?? []);
        if (!FINISHED.has(status) && running) {
          const k = `${id}:${idx}`;
          if (!this.stuck.has(k)) this.stuck.set(k, Date.now());
          if (status === WAITING_FOR_HUMAN && !this.asked.has(k)) {
            this.asked.add(k);
            const what = oneLine(`${getString(b, '5.4.2') ?? ''} ${getString(b, '5.4.3') ?? ''}`) || '有一步操作在等你确认';
            bus.emit('attention', { agent: 'antigravity', threadId: id, kind: 'permission', text: cutText(what, 300) });
          }
          // a step that has been "in progress" for half an hour is shown as it is rather than holding everything back
          if (Date.now() - this.stuck.get(k)! < 30 * 60000) { more = false; break; }
        }
        this.stuck.delete(`${id}:${idx}`);
        try { this.emitStep(id, idx, Number(r.step_type), status, b, r.error_details ? Buffer.from(r.error_details) : undefined); }
        catch (e) { log('antigravity', `step ${id.slice(0, 8)}#${idx} not decoded:`, (e as Error).message); }
        next = idx + 1;
      }
    } catch (e) { log('antigravity', 'read failed', (e as Error).message); more = false; }
    finally { db.close(); }
    if (next !== from) { this.next.set(id, next); markSet('antigravity', id, { next }); this.lastStepAt.set(id, Date.now()); }
    return more;
  }

  /** One step of a conversation -> what the phone shows for it. */
  private emitStep(id: string, idx: number, type: number, status: number, b: Buffer, errCol?: Buffer) {
    const nativeId = `${id}:${idx}`;
    const sec = getInt(b, '5.1.1') ?? 0;
    // a step without a time of its own happened right after the step before it (not "now": it may be read much later)
    const ts = sec ? sec * 1000 + Math.floor((getInt(b, '5.1.2') ?? 0) / 1e6) : (this.stepTs.get(id) ?? (Date.parse(String(this.sig.get(id) ?? '').split('|')[1] ?? '') || Date.now())) + 1;
    this.stepTs.set(id, ts);
    const base = { agent: 'antigravity' as const, threadId: id, ts, nativeId };
    const errText = () => { const e = errCol ? getString(errCol, '2') ?? getString(errCol, '1') ?? getString(errCol, '3') : undefined; return e ?? getString(b, '31.2') ?? getString(b, '31.1') ?? getString(b, '31.3'); };
    switch (type) {
      case 14: { // what the person (or, in a sub-conversation, the parent agent) typed
        // 19.2 is the typed text; old steps that were cleared from the model's context keep it only as input items (19.3.*.1)
        const text = getString(b, '19.2') ?? getAll(b, '19.3.1').filter((v) => Buffer.isBuffer(v)).map((v) => (v as Buffer).toString('utf8')).join('\n')
          ?? '';
        if (!text.trim() || adoptUserItem('antigravity', id, text, nativeId, ts)) break; // already recorded when the hub sent it
        const mine = this.sending.get(text.trim()); // the hub is sending exactly this right now
        if (mine) mine.seen = true;
        addItem({ ...base, role: 'user', text, origin: mine?.origin ?? (this.parents.get(id) ? 'agent' : 'app') });
        break;
      }
      case 15: { // the agent: thinking + what it says
        const reasoning = getString(b, '20.3'); const text = getString(b, '20.1');
        if (reasoning) addItem({ ...base, nativeId: nativeId + ':r', role: 'reasoning', text: reasoning });
        if (text) { if (ts >= (this.sentAt.get(id) ?? 0) - 2000) this.lastText.set(id, text); addItem({ ...base, role: 'agent', text }); }
        if (status === 7) { const e = errText(); if (e) addItem({ ...base, nativeId: nativeId + ':e', ...stepNotice(e) }); }
        break;
      }
      case 17: addItem({ ...base, ...stepNotice(getString(b, '24.3.2') ?? errText() ?? '') }); break;
      case 23: // checkpoint: the app summarised the conversation so far to make room
        if (getString(b, '30.5')) addItem({ ...base, role: 'system', text: '（对话较长，Antigravity 在这里整理了一次上下文）' });
        break;
      case 101: { // notes the app injects: task finished, a message from another agent…
        const text = getString(b, '114.1'); if (!text) break; // cleared
        const kind = getString(b, '114.3') ?? '';
        addItem({ ...base, role: 'system', text: cutText(text, kind === 'agent_message' ? 8000 : 1500) });
        break;
      }
      case 132: { // tool call
        const name = getString(b, '5.4.2'); if (!name) break;
        const argsJ = getString(b, '5.4.3') ?? '';
        let args: any; try { args = argsJ ? JSON.parse(argsJ) : undefined; } catch {}
        if (name === 'send_message' && typeof args?.Message === 'string') {
          // a message to another agent (a sub-agent's report to its parent, usually): that is the content, not a detail
          const to = getString(b, '140.2.3.9.1') ?? args.Recipient ?? args.RecipientId ?? '';
          const text = `→ 发给 ${to || '另一个 agent'}\n${args.Message}`;
          if (ts >= (this.sentAt.get(id) ?? 0) - 2000) this.lastText.set(id, args.Message);
          addItem({ ...base, role: 'agent', text });
          break;
        }
        const verb = getString(b, '140.2.3.5');
        const result = (getString(b, '140.2.1') ?? '').replace(/^Created At: \S+\s+Completed At: \S+\s*/, '');
        const lines = [`⚙ ${name}${argsJ ? ' ' + cutText(oneLine(name === 'invoke_subagent' && typeof args?.Prompt === 'string' ? args.Prompt : argsJ), 300) : verb ? `（${verb}）` : ''}`];
        if (status === 6) lines.push('（已取消）');
        else if (status === 7 || status === 4) lines.push(`✗ ${cutText(oneLine(errText() ?? '失败'), 400)}`);
        else if (result) lines.push(`↳ ${cutText(oneLine(result), 400)}`);
        addItem({ ...base, role: 'tool', text: lines.join('\n') });
        break;
      }
    }
  }

  /** Re-read the list of conversations; anything that changed is queued for reading. Cheap: runs every 1.5 s. */
  private poll() {
    try {
      const sums = this.summaries();
      this.total = sums.length;
      const hubIds = new Set<string>(JSON.parse(kvGet('antigravity:hubThreads') ?? '[]'));
      for (const s of sums) {
        const id = s.conversation_id;
        const running = !/IDLE/.test(s.status);
        if (s.parent_conversation_id) this.parents.set(id, s.parent_conversation_id);
        let cwd: string | undefined;
        try { const u = JSON.parse(s.workspace_uris || '[]')[0]; if (typeof u === 'string' && u.startsWith('file://')) cwd = decodeURIComponent(u.slice(7)); } catch {}
        const title = oneLine(s.title || '') || s.agent_name || cutText(oneLine(s.preview || ''), 60) || id.slice(0, 8);
        const updatedAt = Date.parse(s.last_modified_time) || Date.now();
        const row = JSON.stringify([title, running, updatedAt, s.parent_conversation_id, s.agent_name, cwd]);
        if (this.threadSig.get(id) !== row) {
          this.threadSig.set(id, row);
          upsertThread({ agent: 'antigravity', id, title, owner: hubIds.has(id) ? 'hub' : 'app', status: running ? 'running' : 'idle', updatedAt, cwd, parent: s.parent_conversation_id || undefined, sub: s.agent_name || undefined });
        }
        const sig = `${s.step_count}|${s.last_modified_time}|${s.status}`;
        if (this.sig.get(id) !== sig || running) { this.sig.set(id, sig); this.dirty.add(id); }
        // Only messages the hub sent wait for a "turn done". A reply counts as finished when the conversation goes idle,
        // or — for long-running conversations that stay "running" (e.g. periodic self-checks) — when it has answered
        // and no new step arrived for 20 s.
        const st = this.runStatus.get(id);
        if (st !== 'SENT' && st !== 'RUNNING') continue;
        if (running) this.runStatus.set(id, 'RUNNING');
        const answered = this.lastText.has(id);
        const quiet = Date.now() - (this.lastStepAt.get(id) ?? 0) > 20000;
        if (answered && (!running || quiet)) {
          this.runStatus.set(id, 'IDLE');
          this.turnDone({ threadId: id, finalText: this.lastText.get(id) ?? '', ok: true });
          this.lastText.delete(id);
        }
      }
      if (this.ls) this.setStatus([...this.runStatus.values()].some((v) => v === 'RUNNING' || v === 'SENT') ? 'running' : 'idle');
      this.work().catch((e) => log('antigravity', 'mirror failed', (e as Error).message));
    } catch (e) { log('antigravity', 'poll failed', (e as Error).message); }
  }

  /** Read queued conversations, a slice at a time, letting other work run in between (step logs can be large). */
  private async work() {
    if (this.working) return;
    this.working = true;
    try {
      for (const id of [...this.dirty]) {
        const running = () => !/IDLE/.test(String(this.sig.get(id) ?? '').split('|')[2] ?? 'IDLE');
        this.dirty.delete(id);
        while (this.readSteps(id, running())) await new Promise((r) => setTimeout(r, 15));
        if (running()) this.dirty.add(id); // keep following it
      }
    } finally { this.working = false; }
  }

  /** Make sure one conversation is fully read now (a phone is opening it). */
  async hydrate(threadId: string) {
    const running = !/IDLE/.test(String(this.sig.get(threadId) ?? '').split('|')[2] ?? 'IDLE');
    for (let i = 0; i < 400 && this.readSteps(threadId, running); i++) await new Promise((r) => setImmediate(r));
  }
}
