// Muse (Meta), two ways in:
//  1. The Muse desktop app (macOS): every conversation of the app — main chat and side chats — is read from the app's
//     window through macOS Accessibility by a small helper (src/native/muse-bridge.swift), which can also switch
//     conversation and type a message into the message box. Muse keeps its conversations on Meta's servers and has no
//     local store or API, so the window is the only local source. Only the conversation that is open in Muse updates
//     live; opening another one from the phone switches Muse to it.
//  2. Its WhatsApp chat (older path): read from WhatsApp Desktop's local DB, write via headless WhatsApp Web. Optional;
//     when WhatsApp is not available the desktop app still works.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Adapter, log } from './base.ts';
import { addItem, bus, currentThread, firstItemText, fixItemTime, getThread, hideThread, kvGet, kvSet, listThreads, retail, showThread, threadPreview, upsertThread } from '../lib/store.ts';
import { ensureWaDb, maxPk, messagesAfter, waDbAvailable } from '../lib/wa-db.ts';
import { DATA_DIR } from '../lib/config.ts';
import type { WhatsAppWeb } from '../lib/wa-web.ts';
import type { Config } from '../lib/config.ts';
import type { Origin, SendRequest, SendResult, Thread } from '../lib/types.ts';

const THREAD = 'whatsapp';
const QUIET_MS = 6000; // Muse answers in several bubbles; a turn ends after this much silence
const BRIDGE_SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '../native/muse-bridge.swift');
const BRIDGE_DIR = path.join(DATA_DIR, 'bin');
/** The helper as first built. macOS ties its Accessibility permission to the exact program, so a rebuilt helper is a new
 *  program to macOS: each build gets its own file name, and the last one that was allowed stays in use until the new one is. */
const BRIDGE_LEGACY = path.join(BRIDGE_DIR, 'muse-bridge');

interface Chat { title: string; kind: string; current: boolean }
const sha = (s: string) => crypto.createHash('sha1').update(s).digest('hex');
/**
 * Id for a conversation the hub sees for the first time. Muse exposes no ids, so it starts out derived from the title;
 * the id then stays with the conversation when Muse renames it (see MuseAdapter.identify()).
 */
const chatId = (c: { title: string; kind: string }) => (c.kind === 'main' ? 'app:main' : `app:${c.kind}:${sha(c.title).slice(0, 10)}`);
const isWaChannel = (c: { title: string; kind: string }) => c.kind === 'channel' && /^WhatsApp/i.test(c.title);
/** Same message, whether Muse shows it rendered or as its plain-text label: compare letters and digits only. */
const norm = (s: string) => s.normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '').slice(0, 60);

/** "Nov 26 at 2:16 PM" / "Yesterday at 3:59 PM" / "4:10 AM" -> ms epoch (0 if not understood). */
function museTime(label: string): number {
  const m = label.trim().match(/^(?:(Yesterday|Today|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*|[A-Z][a-z]{2} \d{1,2}(?:, \d{4})?) (?:at )?)?(\d{1,2}):(\d{2})\s?(AM|PM)$/);
  if (!m) return 0;
  const d = new Date();
  const wd = m[1] ? ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(m[1].slice(0, 3)) : -1;
  if (wd >= 0 && !/\d/.test(m[1])) d.setDate(d.getDate() - (((d.getDay() - wd + 7) % 7) || 7)); // "Tuesday at …": the last such day
  else if (m[1] === 'Yesterday') d.setDate(d.getDate() - 1);
  else if (m[1] && m[1] !== 'Today') { const p = new Date(`${m[1]}${/\d{4}/.test(m[1]) ? '' : ', ' + d.getFullYear()}`); if (!Number.isNaN(p.getTime())) { d.setFullYear(p.getFullYear(), p.getMonth(), p.getDate()); if (d.getTime() > Date.now() + 86400e3) d.setFullYear(d.getFullYear() - 1); } }
  d.setHours((Number(m[2]) % 12) + (m[4] === 'PM' ? 12 : 0), Number(m[3]), 0, 0);
  return d.getTime();
}

export class MuseAdapter extends Adapter {
  readonly id = 'muse' as const;
  readonly label = 'Muse';
  readonly readVia = 'Muse 桌面版窗口（辅助功能）+ WhatsApp 本地库';
  readonly writeVia = 'Muse 桌面版输入框 / 后台 WhatsApp Web';
  /** Reading a conversation means showing it in the Muse window. */
  readonly intrusiveHydrate = true;
  // WhatsApp path
  private last = 0;
  private pendingOrigin = new Map<string, Origin>(); // text we sent -> origin
  private waiting?: { since: number; lastAt: number; parts: string[] };
  private waOk = false;
  // desktop app path
  private bridge?: ChildProcess;
  private stopping = false;
  private cmdId = 0;
  private waiters = new Map<number, (r: any) => void>();
  private chats = new Map<string, Chat>();           // thread id -> conversation in Muse
  /** thread id -> what Muse calls that conversation now. Persisted: this is what keeps a conversation one conversation
   *  when Muse renames it (it names a new side chat after its first reply, in its own words). */
  private reg = new Map<string, { kind: string; title: string }>();
  private present = new Set<string>();               // thread ids in Muse's side panel at the last look
  private known = new Map<string, Set<string>>();    // thread id -> message keys already recorded
  private sentByHub = new Map<string, Origin>();     // `${thread}:${norm(text)}` of messages the hub typed into Muse
  private appOk = false;
  private appDetail = '';
  private wantBin = '';      // helper built from the current source
  private bridgeBin = '';    // helper in use (an older, already allowed one while the new one waits for permission)
  private askedFor = '';
  private prompted = false;
  private lastApproval = '';
  private untrustedSince = 0;
  private idle = 0;                  // seconds since the person last touched the Mac
  private front = true;              // the person is in the Muse window right now
  private panel = true;              // Muse's list of conversations is showing (it can be collapsed)
  private sweeping = false;
  private swept = new Map<string, number>(); // conversation -> when it was last visited to load its messages (persisted)
  private lastSend = 0;
  private curId = '';                // the conversation Muse was showing at the last look…
  private curSince = 0;              // …and since when: what turns up right after a switch is the conversation loading

  private cfg: Config;
  private wa: WhatsAppWeb;
  constructor(cfg: Config, wa: WhatsAppWeb) { super(); this.cfg = cfg; this.wa = wa; }

  async start() {
    // WhatsApp's database can be briefly unreadable (macOS asks for permission, WhatsApp is still starting): keep trying.
    const tryWhatsApp = (attempt: number) => this.startWhatsApp().catch((e) => {
      if (attempt === 1) log('muse', 'WhatsApp path not available yet:', (e as Error).message);
      if (attempt < 40) setTimeout(() => tryWhatsApp(attempt + 1), 30000).unref();
    });
    tryWhatsApp(1);
    if (process.platform !== 'darwin') this.appDetail = 'Muse 桌面版的同步目前只支持 macOS';
    if (process.platform === 'darwin') this.startBridge().catch((e) => { this.appDetail = `桌面版桥接没启动：${(e as Error).message}`; log('muse', this.appDetail); this.refreshStatus(); });
    this.refreshStatus();
  }

  private refreshStatus() {
    if (this.appOk || this.waOk) this.setStatus(this.waiting ? 'running' : 'idle', this.appDetail || undefined);
    else this.setStatus('error', this.appDetail || 'Muse 桌面版和 WhatsApp 都不可用');
  }

  // ------------------------------------------------------------------ desktop app
  private async startBridge() {
    if (!fs.existsSync(BRIDGE_SRC)) throw new Error('muse-bridge.swift 不存在');
    // Messages read from the Muse window used to be stored with the moment they were read. Visit every conversation
    // once more (as always: only while nobody is using the computer) so their times are set from Muse's own labels.
    if (kvGet('muse:timev') !== '1') { kvSet('muse:swept', '{}'); kvSet('muse:timev', '1'); }
    fs.mkdirSync(BRIDGE_DIR, { recursive: true });
    this.wantBin = path.join(BRIDGE_DIR, `muse-bridge-${sha(fs.readFileSync(BRIDGE_SRC, 'utf8')).slice(0, 8)}`);
    if (!fs.existsSync(this.wantBin)) {
      log('muse', 'compiling the desktop bridge…');
      await new Promise<void>((resolve, reject) => execFile('swiftc', ['-O', BRIDGE_SRC, '-o', this.wantBin], { timeout: 300000 }, (err, _o, stderr) => (err ? reject(new Error(`swiftc: ${String(stderr || err.message).slice(-300)}`)) : resolve())));
    }
    const trusted = (bin: string, ask = false) => new Promise<boolean>((resolve) => execFile(bin, [ask ? '--ask' : '--trust'], { timeout: 15000 }, (_e, out) => { try { resolve(JSON.parse(String(out).trim().split('\n').pop() ?? '{}').trusted === true); } catch { resolve(false); } }));
    // Use the new helper when macOS already lets it work; otherwise keep the last one that was allowed, ask macOS to
    // show its prompt for the new one, and switch as soon as the owner has allowed it.
    const lastOk = kvGet('muse:bridgeOk') ?? (fs.existsSync(BRIDGE_LEGACY) ? BRIDGE_LEGACY : '');
    let bin = this.wantBin;
    if (!await trusted(this.wantBin)) {
      if (lastOk && lastOk !== this.wantBin && fs.existsSync(lastOk)) {
        bin = lastOk;
        log('muse', 'the updated desktop bridge has no Accessibility permission yet: using the previous one until it is allowed');
        if (this.askedFor !== this.wantBin) { this.askedFor = this.wantBin; trusted(this.wantBin, true).catch(() => {}); }
        const again = setInterval(async () => {
          if (this.stopping || this.bridgeBin === this.wantBin) { clearInterval(again); return; }
          if (await trusted(this.wantBin)) { clearInterval(again); log('muse', 'the updated desktop bridge is allowed now: switching to it'); this.bridge?.kill(); }
        }, 20000);
        again.unref();
      }
    }
    this.bridgeBin = bin;
    const child = spawn(bin, [], { stdio: ['pipe', 'pipe', 'ignore'] });
    this.bridge = child;
    createInterface({ input: child.stdout! }).on('line', (line) => { try { this.onBridge(JSON.parse(line)); } catch (e) { log('muse', 'bridge message failed', (e as Error).message); } });
    child.on('exit', () => {
      this.bridge = undefined; this.appOk = false;
      for (const w of this.waiters.values()) w({ ok: false, error: 'Muse 桥接程序退出了' });
      this.waiters.clear();
      if (!this.stopping) setTimeout(() => this.startBridge().catch(() => {}), this.bridgeBin === this.wantBin ? 5000 : 500).unref();
    });
  }

  /** The helper in use is an older build (the new one is waiting for the owner to allow it in System Settings). */
  get bridgeOutdated() { return !!this.bridgeBin && this.bridgeBin !== this.wantBin; }

  private command(cmd: Record<string, any>, timeoutMs = 45000): Promise<any> {
    return new Promise((resolve) => {
      if (!this.bridge) { resolve({ ok: false, error: this.appDetail || 'Muse 桌面版桥接没有运行' }); return; }
      const id = ++this.cmdId;
      const timer = setTimeout(() => { this.waiters.delete(id); resolve({ ok: false, error: 'Muse 没有在规定时间内响应' }); }, timeoutMs);
      this.waiters.set(id, (r) => { clearTimeout(timer); this.waiters.delete(id); resolve(r); });
      this.bridge.stdin!.write(JSON.stringify({ id, ...cmd }) + '\n');
    });
  }

  private onBridge(m: any) {
    if (m.t === 'result') { this.waiters.get(m.id)?.(m); return; }
    if (m.t !== 'state') return;
    const was = this.appOk;
    if (!m.trusted) {
      this.appOk = false;
      this.appDetail = '读写 Muse 桌面版需要 macOS 的「辅助功能」权限：系统设置 → 隐私与安全性 → 辅助功能 里允许 AgentHub 的 node / muse-bridge';
      if (!this.prompted) { this.prompted = true; this.untrustedSince = Date.now(); this.bridge?.stdin!.write(JSON.stringify({ cmd: 'prompt' }) + '\n'); log('muse', 'no Accessibility permission yet: asked macOS to show the prompt'); }
      // macOS applies the permission only to a helper started after it was granted: start a fresh one every half minute
      else if (Date.now() - this.untrustedSince > 30000) { this.untrustedSince = Date.now(); this.bridge?.kill(); }
    } else if (!m.running || !m.window) {
      this.appOk = false; this.appDetail = 'Muse 桌面版没有打开（或没有窗口）';
    } else {
      this.appOk = true;
      this.appDetail = this.bridgeOutdated ? '更新后的 Muse 桥接在等 macOS「辅助功能」授权（系统设置 → 隐私与安全性 → 辅助功能，打开新出现的 muse-bridge），暂时用旧版' : '';
      if (!this.bridgeOutdated && kvGet('muse:bridgeOk') !== this.bridgeBin) kvSet('muse:bridgeOk', this.bridgeBin);
      this.idle = Number(m.idle ?? 0);
      this.front = m.front !== false;
      this.panel = m.panel !== false;
      // a message that never got an answer must not keep the conversation "running" for ever
      if (this.waiting && !this.waiting.lastAt && Date.now() - this.waiting.since > 15 * 60000) this.waiting = undefined;
      const ids = this.syncChats(m.chats ?? [], m.blocks ?? []);
      const cur = [...ids.keys()].find((c) => c.current);
      const curId = cur ? ids.get(cur)! : '';
      if (curId !== this.curId) { this.curId = curId; this.curSince = Date.now(); }
      if (cur) this.syncMessages(curId, m.blocks ?? []);
      this.syncApproval(m.approval);
      this.sweep().catch((e) => log('muse', 'sweep failed', (e as Error).message));
    }
    if (was !== this.appOk) { log('muse', this.appOk ? `desktop app connected (${this.chats.size} conversations)` : `desktop app not available: ${this.appDetail}`); }
    this.refreshStatus();
  }

  private loadReg() {
    if (this.reg.size) return;
    try { for (const [id, v] of Object.entries(JSON.parse(kvGet('muse:chats') ?? '{}'))) this.reg.set(id, v as any); } catch {}
    if (this.reg.size) return;
    // first run with the register: what the store already knows, under the names it knows them by
    for (const t of listThreads('muse')) { const m = t.id.match(/^app:(side|channel):/); if (m) this.reg.set(t.id, { kind: m[1], title: t.title }); }
  }
  private saveReg() { kvSet('muse:chats', JSON.stringify(Object.fromEntries(this.reg))); }
  private idOf(c: { title: string; kind: string }): string | undefined {
    if (c.kind === 'main') return 'app:main';
    for (const [id, v] of this.reg) if (v.kind === c.kind && v.title === c.title) return id;
    return undefined;
  }
  private firstUser(blocks: { k: string; x: string }[] | undefined) { const b = blocks?.find((x) => x.k === 'user'); return b ? norm(b.x) : ''; }

  /**
   * Which hub conversation is each entry of Muse's side panel? Names it knows keep their conversation. A name it has
   * never seen is either a new conversation or — much more often — one that Muse just renamed: the one conversation
   * that left the panel in the same moment, or the one whose first message is what the open conversation starts with.
   */
  private identify(list: Chat[], blocks?: { k: string; x: string }[]): Map<Chat, string> {
    this.loadReg();
    const out = new Map<Chat, string>();
    const names = new Set(list.map((c) => `${c.kind}|${c.title}`));
    const gone = (id: string) => { const v = this.reg.get(id); return !!v && !names.has(`${v.kind}|${v.title}`); };
    const appeared = list.filter((c) => !this.idOf(c));
    const justLeft = [...this.present].filter((id) => id !== 'app:main' && gone(id));
    const taken = new Set<string>();
    let changed = false;
    for (const c of list) {
      let id = this.idOf(c);
      if (!id) {
        const sameKind = (ids: string[]) => ids.filter((x) => this.reg.get(x)?.kind === c.kind && !taken.has(x));
        const first = c.current ? this.firstUser(blocks) : '';
        // the open conversation starts with the same message as one that is no longer in the panel
        if (first) id = sameKind([...this.reg.keys()].filter(gone)).find((x) => norm(firstItemText('muse', x, 'user') ?? '') === first);
        // one name went and one came in the same moment
        if (!id && sameKind(justLeft).length === 1 && appeared.filter((a) => a.kind === c.kind).length === 1) id = sameKind(justLeft)[0];
        if (id) { log('muse', `a conversation was renamed in Muse (kept as one conversation)`); taken.add(id); }
        else { id = chatId(c); if (this.reg.has(id)) id = `app:${c.kind}:${sha(c.title + Date.now()).slice(0, 10)}`; }
        this.reg.set(id, { kind: c.kind, title: c.title });
        changed = true;
      }
      out.set(c, id);
    }
    if (changed) this.saveReg();
    return out;
  }

  private syncChats(list: Chat[], blocks?: { k: string; x: string }[]): Map<Chat, string> {
    // The WhatsApp channel is the same conversation the WhatsApp path already mirrors (and Muse has no message box for it).
    const mine = list.filter((c) => !isWaChannel(c));
    const ids = this.identify(mine, blocks);
    const now = new Set<string>();
    let i = 0;
    for (const c of mine) {
      const id = ids.get(c)!;
      now.add(id);
      const title = c.kind === 'main' ? '主对话' : c.title;
      const old = getThread('muse', id);
      if (old?.hidden) showThread('muse', id);
      if (!this.chats.has(id) || !old || old.title !== title || old.hidden) {
        // first sight: order them like Muse's side panel, below anything with real activity
        upsertThread({ agent: 'muse', id, title, owner: 'app', status: 'idle', updatedAt: old?.updatedAt ?? Date.now() - 3600e3 - i * 60e3 });
      }
      this.chats.set(id, c);
      i++;
    }
    // A conversation that left the panel and starts with the same message as one that is there is that one before it
    // was renamed (older versions of the hub took a renamed conversation for a new one): stop listing the leftover.
    const cur = mine.find((c) => c.current);
    const first = this.firstUser(blocks);
    if (cur && first) {
      for (const [id, v] of this.reg) {
        if (now.has(id) || id === 'app:main' || v.kind !== cur.kind || getThread('muse', id)?.hidden) continue;
        if (norm(firstItemText('muse', id, 'user') ?? '') === first) { hideThread('muse', id); this.chats.delete(id); }
      }
    }
    // Only a list that is really there says anything about what is gone: with the side panel filtered by its search
    // box, collapsed or still loading, Muse shows few or no rows, and nothing must be forgotten because of that.
    if (now.has('app:main') && now.size > 1) {
      for (const id of [...this.chats.keys()]) if (!now.has(id) && id.startsWith('app:')) this.chats.delete(id); // not in Muse any more: cannot be opened
      // A name that is gone and never had a message was not a conversation of its own (a row caught while Muse was
      // renaming it, or read together with a status label such as "Unread updates"): stop listing it.
      let dropped = false;
      for (const t of listThreads('muse')) {
        if (!t.id.startsWith('app:') || now.has(t.id) || threadPreview('muse', t.id, 1).n > 0) continue;
        hideThread('muse', t.id);
        if (this.reg.delete(t.id)) dropped = true;
      }
      if (dropped) this.saveReg();
      this.present = now;
    }
    return ids;
  }

  /**
   * Muse only shows one conversation at a time, so the others are loaded by visiting each in turn — only while nobody
   * is using the computer (the window must not change under the person's eyes, and visiting moves keyboard focus inside
   * Muse), never while a message sent from the phone is waiting for its reply, and Muse is put back where it was.
   * A conversation is visited once, and again after six hours when the computer has been left alone for a while.
   */
  private canSweep() { return this.idle >= 20 && !this.waiting && Date.now() - this.lastSend > 90000; }
  private async sweep() {
    if (this.sweeping || !this.canSweep()) return;
    // with the list collapsed only the open conversation is known: show the list first (the next look sees them all)
    if (!this.panel) { this.sweeping = true; try { await this.command({ cmd: 'panel' }, 15000); } finally { this.sweeping = false; } return; }
    if (!this.swept.size) { try { for (const [id, at] of Object.entries(JSON.parse(kvGet('muse:swept') ?? '{}'))) this.swept.set(id, Number(at)); } catch {} }
    const now = Date.now();
    const due = (id: string) => { const at = this.swept.get(id) ?? 0; return !at || (this.idle >= 600 && now - at > 6 * 3600e3); };
    for (const [id, c] of this.chats) if (c.current) this.swept.set(id, now);
    const todo = [...this.chats.entries()].filter(([id, c]) => due(id) && !c.current && !isWaChannel(c));
    if (!todo.length) return;
    this.sweeping = true;
    const home = [...this.chats.values()].find((c) => c.current);
    try {
      for (const [id, c] of todo) {
        if (!this.canSweep()) break; // the person is back in Muse (or a message is on its way): continue another time
        const r = await this.command({ cmd: 'open', title: c.title, kind: c.kind }, 20000);
        if (r.ok) { await new Promise((res) => setTimeout(res, 3200)); this.swept.set(id, Date.now()); } // the next state carries its messages
      }
    } finally {
      if (home) await this.command({ cmd: 'open', title: home.title, kind: home.kind }, 20000);
      kvSet('muse:swept', JSON.stringify(Object.fromEntries(this.swept)));
      this.sweeping = false;
    }
  }

  /**
   * Record what the open conversation shows. Muse puts a time above each group of messages, not on each message: a
   * message happened at or after the time above it and before the next time shown. Only a message that turns up at
   * the end of a conversation the hub has been watching for a moment (or has just written into) "just happened";
   * everything else is history and gets the time Muse shows for it — also when it was stored earlier with the moment
   * it was read.
   */
  private syncMessages(threadId: string, blocks: { k: string; x: string }[]) {
    let seen = this.known.get(threadId);
    const first = !seen;
    if (!seen) { seen = new Set(); this.known.set(threadId, seen); }
    type Group = { lo: number; hi: number; n: number };
    const msgs: { role: 'user' | 'agent'; text: string; key: string; g: Group; k: number }[] = [];
    let g: Group = { lo: 0, hi: 0, n: 0 };
    for (const b of blocks) {
      if (b.k === 'time') { const c = museTime(b.x); if (c && !g.hi) g.hi = c; g = { lo: c, hi: 0, n: 0 }; continue; } // a label that is not understood starts a group of unknown time
      if (b.k !== 'user' && b.k !== 'agent') continue;
      msgs.push({ role: b.k, text: b.x, key: `${b.k}:${sha(norm(b.x)).slice(0, 16)}`, g, k: g.n++ });
    }
    const now = Date.now();
    const SPAN = 3 * 3600e3;                                 // a group does not run longer than this without a new time label
    const mine = !!this.waiting || now - this.lastSend < 180000; // the hub has just put a message into Muse
    const settled = now - this.curSince > 8000;
    let lastKnown = -1;
    msgs.forEach((m, i) => { if (seen!.has(m.key)) lastKnown = i; });
    const stored = threadPreview('muse', threadId, 1).last?.ts ?? 0;
    let newest = 0, step = 0, fixed = false, gotReply = false;
    msgs.forEach((m, i) => {
      // New at the end, and not followed by a later time label. Right after a switch it is the conversation loading;
      // a little later it still is if Muse files it under an old time — unless the conversation has been open and
      // unchanged for a while, or the hub itself has just written into it.
      const stale = m.g.lo > 0 && now - m.g.lo > SPAN;
      const live = !first && i > lastKnown && !m.g.hi && (mine || now - this.curSince > 60000 || (settled && !stale));
      if (seen!.has(m.key) && !live) return;
      const sentKey = `${threadId}:${norm(m.text)}`;
      const origin = m.role === 'user' ? this.sentByHub.get(sentKey) ?? 'app' : undefined;
      if (m.role === 'user') this.sentByHub.delete(sentKey);
      const base = `muse:${threadId}:${m.key}`;
      if (live) {
        // a repeated text arriving live ("继续" twice) is a new message, so it gets its own id
        const it = addItem({ agent: 'muse', threadId, role: m.role, text: m.text, ts: now + step++, nativeId: base + (seen!.has(m.key) ? ':' + now : ''), origin, final: m.role === 'agent' });
        seen!.add(m.key);
        if (it) { newest = Math.max(newest, it.ts); if (m.role === 'agent') gotReply = true; }
        return;
      }
      const shown = m.g.lo ? m.g.lo + m.k * 1000 : m.g.hi ? m.g.hi - (m.g.n - m.k) * 1000 : 0; // from Muse's own time labels
      // no label in sight: a conversation the hub is writing into is happening now; otherwise after what is stored
      const ts = shown || (mine && i > lastKnown ? now + step++ : (stored || getThread('muse', threadId)?.updatedAt || now - 86400e3) + ++step * 1000);
      const it = addItem({ agent: 'muse', threadId, role: m.role, text: m.text, ts, nativeId: base, origin });
      seen!.add(m.key);
      if (it) { newest = Math.max(newest, ts); if (m.role === 'agent' && mine && i > lastKnown) gotReply = true; }
      // stored earlier with a time that Muse's labels rule out: correct it
      else if (shown && fixItemTime('muse', base, shown, (m.g.lo || 1) - 60000, Math.min(m.g.hi || now, m.g.lo ? m.g.lo + SPAN : Infinity) + 60000)) fixed = true;
    });
    if (fixed) retail('muse', threadId);
    if (newest) upsertThread({ agent: 'muse', id: threadId, title: '', owner: 'app', updatedAt: newest });
    if (this.waiting && gotReply && msgs.at(-1)?.role === 'agent') { this.waiting = undefined; this.refreshStatus(); }
  }

  /** Muse is waiting for the owner to allow something: tell the phone (the helper never answers it). */
  private syncApproval(a: any) {
    const sig = a?.pending ? `${a.title}|${a.detail}` : '';
    if (sig && sig !== this.lastApproval) bus.emit('attention', { agent: 'muse', threadId: 'app:main', kind: 'permission', text: [a.title, a.detail].filter(Boolean).join(' — ') || 'Muse 有一项操作在等你批准' });
    this.lastApproval = sig;
  }

  private async sendToApp(threadId: string | undefined, req: SendRequest): Promise<SendResult> {
    if (!this.appOk) throw new Error(this.appDetail || 'Muse 桌面版不可用');
    if (!threadId) {
      this.lastSend = Date.now();
      for (let i = 0; i < 100 && this.sweeping; i++) await new Promise((res) => setTimeout(res, 200));
      const r = await this.command({ cmd: 'new', text: req.text }, 150000);
      if (!r.ok) throw new Error(r.error || '没能在 Muse 里新建对话');
      const c = { title: String(r.title), kind: String(r.kind ?? 'side'), current: true };
      this.loadReg();
      let id = this.idOf(c); // the state that followed the command may have registered it already
      if (!id) { id = chatId(c); if (this.reg.has(id)) id = `app:${c.kind}:${sha(c.title + Date.now()).slice(0, 10)}`; this.reg.set(id, { kind: c.kind, title: c.title }); this.saveReg(); }
      this.present.add(id);
      this.chats.set(id, c);
      this.sentByHub.set(`${id}:${norm(req.text)}`, req.origin);
      upsertThread({ agent: 'muse', id, title: c.title, owner: 'app', status: 'idle', updatedAt: Date.now() });
      currentThread.set('muse', id);
      return { threadId: id };
    }
    let c = this.known_chat(threadId);
    if (!c) { await this.command({ cmd: 'dump' }, 15000); c = this.known_chat(threadId); } // look again: it may just have been renamed
    if (!c) throw new Error('Muse 里已经找不到这个对话（在 Muse 里被删除了）');
    this.sentByHub.set(`${threadId}:${norm(req.text)}`, req.origin);
    this.lastSend = Date.now();
    for (let i = 0; i < 100 && this.sweeping; i++) await new Promise((res) => setTimeout(res, 200)); // let a round of visits finish first
    let r = await this.command({ cmd: 'send', title: c.title, kind: c.kind, text: req.text }, 150000);
    if (!r.ok && r.code === 'nochat') {
      // Muse renamed it between two looks: the fresh state has its new name
      const again = this.known_chat(threadId);
      if (again && again.title !== c.title) r = await this.command({ cmd: 'send', title: again.title, kind: again.kind, text: req.text }, 150000);
    }
    if (!r.ok) { this.sentByHub.delete(`${threadId}:${norm(req.text)}`); throw new Error(r.error || '没能把消息输入到 Muse'); }
    this.waiting = { since: Date.now(), lastAt: 0, parts: [] };
    this.setStatus('running');
    return { threadId };
  }

  /**
   * A conversation as Muse names it now: from the side panel when it is showing, otherwise from the register (the
   * panel can be collapsed; the helper opens it itself when it has to switch conversation).
   */
  private known_chat(threadId: string): Chat | undefined {
    const c = this.chats.get(threadId);
    if (c) return c;
    if (threadId === 'app:main') return { title: 'Main chat', kind: 'main', current: false };
    this.loadReg();
    const r = this.reg.get(threadId);
    return r && !getThread('muse', threadId)?.hidden ? { title: r.title, kind: r.kind, current: false } : undefined;
  }

  /** Opening a Muse conversation on the phone switches the Muse app to it, so its messages can be read. */
  async hydrate(threadId: string) {
    const c = this.known_chat(threadId);
    if (!c || !this.appOk || c.current) return;
    const r = await this.command({ cmd: 'open', title: c.title, kind: c.kind }, 20000);
    if (!r.ok) log('muse', `could not open "${c.title}" in Muse: ${r.error}`);
    await new Promise((res) => setTimeout(res, 1200)); // the state that follows carries its messages
  }

  async refresh() { if (this.bridge) await this.command({ cmd: 'dump' }, 15000); }
  writable(_t: Thread) { return true; }

  // ------------------------------------------------------------------ WhatsApp
  private async startWhatsApp() {
    if (!waDbAvailable()) return;
    if (!await ensureWaDb()) throw new Error('WhatsApp 数据库暂不可读：请看 Mac 上有没有隐私授权弹窗');
    const jid = this.cfg.agents.muse.jid;
    this.last = Number(kvGet('muse:lastPk') ?? 0) || Math.max(0, maxPk(jid) - 30); // first run: last 30 messages
    // keep its place by real activity (not "now"), so the desktop app's main chat is not pushed down at every start
    upsertThread({ agent: 'muse', id: THREAD, title: 'WhatsApp 频道', owner: 'hub', updatedAt: getThread('muse', THREAD)?.updatedAt ?? Date.now() });
    this.waOk = true;
    this.refreshStatus();
    setInterval(() => this.poll(), 1000).unref();
  }

  async send(req: SendRequest): Promise<SendResult> {
    const threadId = req.newThread ? undefined : req.threadId ?? currentThread.get('muse');
    if (process.platform === 'darwin') {
      if (req.newThread) return this.sendToApp(undefined, req);                       // a new side chat in the Muse app
      if (threadId?.startsWith('app:')) return this.sendToApp(threadId, req);         // a conversation of the Muse app
      // nobody named a conversation (e.g. another agent's hub_send): Muse's main chat, unless WhatsApp is the working path
      if (this.appOk && !req.threadId && !this.wa.ready) return this.sendToApp('app:main', req);
      // The WhatsApp conversation, but WhatsApp Web on this computer is not signed in: the message still has to reach
      // Muse, so it goes into the main chat of the desktop app, and the conversation says so.
      if (threadId === THREAD && !this.wa.ready && this.appOk) {
        addItem({ agent: 'muse', threadId: THREAD, role: 'user', text: req.text, ts: Date.now(), origin: req.origin });
        await this.sendToApp('app:main', req);
        addItem({ agent: 'muse', threadId: THREAD, role: 'system', text: '这台电脑的 WhatsApp 网页版没有登录，这条消息已改发到「Muse · 主对话」，回复会出现在那里。', ts: Date.now() + 1 });
        return { threadId: THREAD };
      }
    }
    this.pendingOrigin.set(req.text.trim(), req.origin);
    this.waiting = { since: Date.now(), lastAt: 0, parts: [] };
    this.setStatus('running');
    await this.wa.send({ title: this.cfg.agents.muse.chatTitle }, req.text);
    return { threadId: THREAD };
  }

  private poll() {
    try {
      for (const m of messagesAfter(this.cfg.agents.muse.jid, this.last)) {
        this.last = m.pk;
        const text = m.text ?? (m.type === 0 || m.type === 71 ? '' : `[非文本消息 type ${m.type}]`);
        if (m.fromMe) {
          const origin = this.pendingOrigin.get((m.text ?? '').trim());
          if (origin) this.pendingOrigin.delete((m.text ?? '').trim());
          addItem({ agent: 'muse', threadId: THREAD, role: 'user', text, ts: m.ts, nativeId: `wa:${m.pk}`, origin: origin ?? 'phone' });
        } else {
          addItem({ agent: 'muse', threadId: THREAD, role: 'agent', text, ts: m.ts, nativeId: `wa:${m.pk}` });
          if (this.waiting) { this.waiting.parts.push(text); this.waiting.lastAt = Date.now(); }
        }
      }
      kvSet('muse:lastPk', String(this.last));
      const w = this.waiting;
      if (w && w.lastAt && Date.now() - w.lastAt > QUIET_MS) {
        this.waiting = undefined;
        this.turnDone({ threadId: THREAD, finalText: w.parts.join('\n\n'), ok: true });
        this.refreshStatus();
      } else if (w && !w.lastAt && Date.now() - w.since > 15 * 60000) {
        this.waiting = undefined;
        this.refreshStatus();
      }
    } catch (e) { log('muse', 'poll failed', (e as Error).message); }
  }

  async stop() { this.stopping = true; this.bridge?.kill(); }
}
