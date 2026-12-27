// Phone relay bridge: mirrors every agent conversation to the paired Android app and takes messages back from it.
//
// Neither side knows the other's address. The hub and each phone both dial OUT to an MQTT broker and meet on topics
// derived from a shared pairing secret; everything on the wire is AES-256-GCM (see lib/relay-crypto.ts), so the broker
// (a public one by default) only relays opaque bytes.
//
//   ah1/<room>/up        device -> hub   requests   { t, id, dev, ts, … }
//   ah1/<room>/d/<dev>   hub -> device   replies    { t, re, hubTime, … }
//   ah1/<room>/ev        hub -> devices  live events (batched)
//   ah1/<room>/hub       hub presence (retained; last-will flips it to offline)
//
// The hub's SQLite store stays the source of truth: the phone keeps a cache and asks for pages / catches up on connect.
import mqtt, { type MqttClient } from 'mqtt';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from './adapters/base.ts';
import { execFileSync } from 'node:child_process';
import { addItem, bus, getThread, kvGet, kvSet, listItems, listThreads, searchItems, setAlias, setPinned, threadPreview, threadPreviews, upsertThread } from './lib/store.ts';
import { DATA_DIR, saveConfig, type Config } from './lib/config.ts';
import { deriveKeys, newSecret, open, seal, type RelayKeys } from './lib/relay-crypto.ts';
import type { Router } from './router.ts';
import type { Mirror } from './mirror.ts';
import type { Rpc } from './rpc.ts';
import type { AgentId, Item, Thread, TurnDone } from './lib/types.ts';

const ITEM_TEXT_MAX = 24000;      // longer messages are cut; the phone fetches the rest on demand ("full")
const PAGE_CHAR_BUDGET = 120000;  // max characters of message text in one reply
const LIVE_WINDOW_MS = 120000;    // items older than this are history being loaded, not something that just happened
const CLOCK_SKEW_MS = 5 * 60000;
const LIGHT_TEXT_MAX = 1500;      // background preload of a conversation's latest messages: short cuts, small page
const LIGHT_BUDGET = 16000;
const TOMBSTONE_APP = 6;          // app builds from this one on understand "this conversation is gone"
const LABEL: Record<string, string> = { codex: 'Codex', claude: 'Claude', deepseek: 'DeepSeek', antigravity: 'Antigravity', muse: 'Muse', zcode: 'ZCode', hub: 'Hub' };
/** The hub's own conversation on the phone: agents' notifications arrive here, and what the human types here is routed like a command line ("@codex …", no mention = master agent). */
const HUB_AGENT = 'hub';
const HUB_THREAD = 'notify';
const FORWARD_INLINE_MAX = 12000;
const UPLOAD_MAX = 64 * 1024 * 1024; // largest file a phone may send
const UPLOAD_KEEP_MS = 30 * 60000;   // an upload nobody finished or used is dropped after this
const fmtSize = (n: number) => (n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(n >= 10 << 20 ? 0 : 1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);
/** A file name as the phone gave it, made safe to store: no folders, no control characters, not hidden, not too long. */
const safeName = (n: string) => { const s = n.normalize('NFC').replace(/[\u0000-\u001f\\/:*?"<>|]+/g, '_').replace(/^\.+/, '').trim().slice(-120); return s || 'file'; };
interface Upload { file: string; name: string; size: number; got: number; next: number; at: number; done?: boolean }

/** First meaningful line of an error, in words the owner can act on. */
function plainError(e: string): string {
  if (/ProcessSingleton|launchPersistentContext|未登录/.test(e)) return '这条对话走 WhatsApp 网页版，而这台电脑上的 WhatsApp 网页版没有登录，Muse 桌面版当前也不可用，所以发不出去';
  const first = e.split('\n').map((l) => l.trim()).find(Boolean) ?? e;
  return first.length > 240 ? first.slice(0, 240) + '…' : first;
}

export interface Attention { id: string; a: string; th: string; kind: string; x: string; ts: number; open: boolean }
interface Device { name: string; lastSeen: number; focus?: string; v?: number }

const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);
/** Conversation name as the phone shows it after the agent prefix: no desktop marker, no "AgentHub · " lead-in, one line. */
const cleanTitle = (t: Thread) => (t.title ?? '').replace(/^🖥\s*/, '').replace(/^AgentHub\s*·\s*/, '').replace(/\s+/g, ' ').trim() || t.id.slice(0, 8);
const key = (agent: string, thread: string) => `${agent}:${thread}`;
const fmtTime = (ts: number) => new Date(ts).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });

export class Relay {
  private cfg: Config;
  private router: Router;
  private keys?: RelayKeys;
  private client?: MqttClient;
  private since = 0;
  connected = false;
  private devices = new Map<string, Device>();
  private seen = new Map<string, number>();        // request id -> time (replay protection)
  private lastClockErr = 0;
  // pending live events, flushed together
  private qItems: Item[] = [];
  private qDone: any[] = [];
  private qAttn: Attention[] = [];
  private dirtyThreads = new Set<string>();
  private dirtyAgents = false;
  private deltas = new Map<string, any>();
  private lastDeltaFlush = 0;
  private sentThread = new Map<string, string>();  // thread key -> JSON last sent (change detection)
  private prevStatus = new Map<string, string>();
  private notified = new Map<string, number>();    // thread key -> agent item id already announced as "reply finished"
  private attn = new Map<string, Attention>();
  private timers: NodeJS.Timeout[] = [];
  private mirrorEngine: Mirror;
  private rpc?: Rpc;
  private qWb = new Set<string>();                 // workbench topics that changed (the phone asks for what it is showing)
  // Which conversations changed since a phone last had the whole list: a phone that reconnects (the public relay drops
  // connections every few minutes) only gets those instead of everything again.
  private readonly epoch = Date.now();
  private seq = 0;
  private threadSeq = new Map<string, number>();
  private slowDirty = new Set<string>();           // changed only by history being loaded: sent at a slower pace
  private lastSlowFlush = 0;
  private gone: { a: string; id: string; seq: number }[] = [];
  private uploads = new Map<string, Upload>();      // files a phone is sending (or has sent and not attached to a message yet)
  private readonly version: string = (() => { try { return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? ''; } catch { return ''; } })();

  constructor(cfg: Config, router: Router, mirror: Mirror, rpc?: Rpc) { this.cfg = cfg; this.router = router; this.mirrorEngine = mirror; this.rpc = rpc; }

  get enabled() { return this.cfg.relay.enabled; }

  /** What the phone scans. Contains the pairing secret: never log it. */
  pairingUri() {
    const r = this.cfg.relay;
    return `agenthub://pair?v=1&b=${encodeURIComponent(r.url)}&k=${r.secret}&n=${encodeURIComponent(r.hubName)}`;
  }
  deviceList() { return [...this.devices.entries()].map(([id, d]) => ({ id: id.slice(0, 6), name: d.name, lastSeen: d.lastSeen })); }

  async start() {
    try { for (const [id, d] of Object.entries(JSON.parse(kvGet('relay:devices') ?? '{}'))) this.devices.set(id, d as Device); } catch {}
    // Nothing is queued while the relay is off (no client), so these listeners cost nothing then.
    bus.on('item', (it: Item) => { if (this.client) this.onItem(it); });
    bus.on('thread', (t: Thread) => { if (this.client) this.dirtyThreads.add(key(t.agent, t.id)); });
    bus.on('threadGone', (t: { agent: string; id: string }) => { this.gone.push({ a: t.agent, id: t.id, seq: ++this.seq }); this.sentThread.delete(key(t.agent, t.id)); this.threadSeq.delete(key(t.agent, t.id)); if (this.gone.length > 500) this.gone.shift(); });
    bus.on('status', () => { if (this.client) this.dirtyAgents = true; });
    bus.on('turnDone', (d: TurnDone) => { if (this.client) this.announce(d.agent, d.threadId, d.finalText, d.ok); });
    bus.on('delta', (d: any) => { if (this.client && this.focused(key(d.agent, d.threadId))) this.deltas.set(d.key, { a: d.agent, th: d.threadId, k: d.key, r: d.role ?? 'agent', x: String(d.text ?? '').slice(-3000) }); });
    bus.on('attention', (a: any) => { if (this.client) this.raiseAttention(a); });
    // answered somewhere (web page, another phone): the reminder goes away everywhere
    bus.on('attentionDone', (d: any) => { for (const a of this.attn.values()) if (a.open && a.kind === 'question' && a.a === d.agent && a.x === cut(String(d.text), 600)) { a.open = false; this.qAttn.push(a); } });
    bus.on('wb', (topic: string) => { if (this.client) this.qWb.add(topic); });
    bus.on('wbnotify', (n: any) => { if (n.push) this.notify('hub', String(n.text)); });
    if (this.enabled) this.connect();
  }

  // ---------- configuration (web UI / CLI) ----------
  setEnabled(on: boolean, url?: string) {
    if (url) this.cfg.relay.url = url;
    this.cfg.relay.enabled = on;
    saveConfig(this.cfg);
    this.disconnect();
    if (on) this.connect();
  }
  /** Name of this computer as the phone shows it in its list of computers. */
  rename(name: string) {
    const n = name.trim().slice(0, 40);
    if (!n) return;
    this.cfg.relay.hubName = n;
    saveConfig(this.cfg);
    if (this.enabled) { this.disconnect(); this.connect(); }
  }
  /** New secret: every paired phone is cut off until it scans the new code. */
  rotate() {
    this.cfg.relay.secret = newSecret();
    saveConfig(this.cfg);
    this.devices.clear(); kvSet('relay:devices', '{}');
    this.disconnect();
    if (this.enabled) this.connect();
  }

  private name(id: string) { return LABEL[id] ?? this.router.get(id)?.label ?? id; }
  private topic(s: string) { return `ah1/${this.keys!.room}/${s}`; }

  private connect() {
    if (!this.cfg.relay.secret) { this.cfg.relay.secret = newSecret(); saveConfig(this.cfg); }
    this.keys = deriveKeys(this.cfg.relay.secret);
    this.since = Date.now();
    const presence = (online: boolean) => seal(this.keys!, 'h2d', { t: 'hub', online, since: this.since, name: this.cfg.relay.hubName });
    const c = mqtt.connect(this.cfg.relay.url, {
      clientId: 'ah-hub-' + crypto.randomBytes(6).toString('hex'), clean: true, keepalive: 30, reconnectPeriod: 4000, connectTimeout: 15000,
      will: { topic: this.topic('hub'), payload: presence(false), qos: 1, retain: true },
    });
    this.client = c;
    c.on('connect', () => {
      this.connected = true;
      log('relay', `connected to ${new URL(this.cfg.relay.url).host}`);
      c.subscribe(this.topic('up'), { qos: 1 });
      c.publish(this.topic('hub'), presence(true), { qos: 1, retain: true });
    });
    c.on('close', () => { if (this.connected) log('relay', 'disconnected, retrying'); this.connected = false; });
    c.on('error', (e) => log('relay', 'mqtt error', e.message));
    c.on('message', (_t, payload) => { this.onRequest(payload).catch((e) => log('relay', 'request failed', (e as Error).message)); });
    this.timers.push(setInterval(() => this.flush(), 500), setInterval(() => this.refreshFocused().catch(() => {}), 5000), setInterval(() => this.housekeeping(), 60000));
    for (const t of this.timers) t.unref();
  }

  private disconnect() {
    for (const t of this.timers.splice(0)) clearInterval(t);
    const c = this.client; this.client = undefined; this.connected = false;
    if (c && this.keys) {
      try { c.publish(this.topic('hub'), seal(this.keys, 'h2d', { t: 'hub', online: false, since: this.since, name: this.cfg.relay.hubName }), { qos: 1, retain: true }); } catch {}
      c.end();
    }
  }
  async stop() { this.disconnect(); }

  private publish(topic: string, obj: any) {
    if (!this.client || !this.keys) return;
    const buf = seal(this.keys, 'h2d', { ...obj, hubTime: Date.now() });
    if (buf.length > 900_000) { log('relay', `dropping oversized ${obj.t} message (${buf.length} bytes)`); return; }
    this.client.publish(this.topic(topic), buf, { qos: 1 });
  }
  private reply(m: any, obj: any) {
    // A phone shows errors as one line under the message: keep the reason, drop stack traces and call logs.
    if (typeof obj?.error === 'string') obj = { ...obj, error: plainError(obj.error) };
    this.publish(`d/${m.dev}`, { ...obj, re: m.id });
  }

  // ---------- requests from a phone ----------
  private async onRequest(payload: Buffer) {
    let m: any;
    try { m = open(this.keys!, 'd2h', payload); } catch { return; } // not encrypted with our key: ignore silently
    if (typeof m?.id !== 'string' || typeof m.dev !== 'string' || !/^[\w-]{6,40}$/.test(m.dev) || typeof m.t !== 'string') return;
    if (this.seen.has(m.id)) return; // replayed
    if (Math.abs(Date.now() - Number(m.ts)) > CLOCK_SKEW_MS) {
      // Stale (replayed) or the phone's clock is off: tell it our time (at most once every few seconds) and drop the request.
      if (Date.now() - this.lastClockErr > 3000) { this.lastClockErr = Date.now(); this.reply(m, { t: 'err', code: 'clock', error: 'clock skew' }); }
      return;
    }
    this.seen.set(m.id, Date.now());
    const dev = this.devices.get(m.dev) ?? { name: '手机', lastSeen: 0 };
    const isNew = !this.devices.has(m.dev);
    dev.lastSeen = Date.now();
    if (typeof m.name === 'string' && m.name) dev.name = cut(m.name, 40);
    if (m.t === 'hello') dev.v = Number(m.v) || 0;
    this.devices.set(m.dev, dev);
    if (isNew) { log('relay', `new device paired: ${dev.name}`); this.saveDevices(); }
    try {
      const r = await this.handle(m, dev);
      if (r) this.reply(m, r);
    } catch (e) {
      this.reply(m, { t: 'ack', ok: false, error: (e as Error).message });
    }
  }

  private async handle(m: any, dev: Device): Promise<any> {
    switch (m.t) {
      case 'hello': this.saveDevices(); this.sendState(m); return;
      case 'items': return this.items(m);
      case 'rpc': return this.call(m, dev);
      case 'full': this.fullText(m); return;
      case 'upload': return this.upload(m);
      case 'send': {
        // files the phone uploaded for this message: the agent gets their paths on this computer and reads them itself
        const files: Upload[] = [];
        for (const f of (Array.isArray(m.files) ? m.files : []).slice(0, 20)) {
          const u = this.uploads.get(String(f?.uid));
          if (!u?.done) throw new Error('附件没有传完整，请重发');
          files.push(u);
        }
        const note = files.length ? `📎 用户从手机发来 ${files.length} 个文件，已保存在这台电脑上，请按路径直接读取：\n${files.map((u) => `📎 ${u.file} (${fmtSize(u.size)})`).join('\n')}` : '';
        const text = [String(m.text ?? '').trim(), note].filter(Boolean).join('\n\n');
        if (!text) throw new Error('消息为空');
        if (m.agent === HUB_AGENT) return this.command(text);
        if (!this.router.get(m.agent)) throw new Error(`${this.name(m.agent)} 在这台电脑上没有启用`);
        // model / thinking effort: what the phone picks for a new conversation, otherwise what was last chosen for this one
        const pick = m.thread ? this.picked(m.agent, m.thread) : { model: String(m.model ?? ''), effort: String(m.effort ?? '') };
        const [r] = await this.router.dispatch(text, 'phone', { agent: m.agent, threadId: m.thread || undefined, newThread: !!m.newThread || !m.thread, model: pick.model, effort: pick.effort });
        if (r?.threadId && !m.thread && (pick.model || pick.effort)) kvSet(`opt:${m.agent}:${r.threadId}`, JSON.stringify(pick));
        if (r?.threadId) this.dirtyThreads.add(key(m.agent, r.threadId));
        if (!r?.error) for (const f of Array.isArray(m.files) ? m.files : []) this.uploads.delete(String(f?.uid)); // delivered: the file stays, the bookkeeping goes
        return { t: 'ack', ok: !r?.error, threadId: r?.threadId, error: r?.error, ...(r?.queued ? { queued: 1 } : {}), ...(files.length ? { text } : {}) };
      }
      case 'rename': {
        const t = setAlias(String(m.agent), String(m.thread), String(m.alias ?? ''));
        if (!t) throw new Error('对话不存在');
        return { t: 'ack', ok: true };
      }
      case 'sync': {
        // "立即同步" next to one agent on the phone: re-read that agent's list of conversations now and push it again
        // (their contents are kept up to date in the background all the time; the newest ones are re-read here too)
        const agent = String(m.agent);
        const a = this.router.get(agent as AgentId);
        if (!a) throw new Error(`${this.name(agent)} 在这台电脑上没有启用`);
        await a.refresh();
        const mine = listThreads(agent);
        for (const t of a.intrusiveHydrate ? [] : mine.slice(0, 8)) await Promise.race([this.mirrorEngine.touch(t.agent, t.id).catch(() => {}), new Promise((r) => setTimeout(r, 4000))]);
        for (const t of mine) { this.sentThread.delete(key(t.agent, t.id)); this.dirtyThreads.add(key(t.agent, t.id)); } // send them all again
        const rep = this.mirrorEngine.report().agents.find((x: any) => x.a === agent);
        return { t: 'ack', ok: true, threads: mine.length, withItems: rep?.withItems ?? 0, pending: rep?.pending ?? 0 };
      }
      case 'syncinfo': return { t: 'syncinfo', ver: this.version, ...this.mirrorEngine.report() };
      case 'setopts': {
        // "模型与思考" on the phone for an existing conversation; empty = back to what the conversation uses on the computer
        const pick = { model: String(m.model ?? '').slice(0, 80), effort: String(m.effort ?? '').slice(0, 20) };
        kvSet(`opt:${m.agent}:${m.thread}`, JSON.stringify(pick));
        this.dirtyThreads.add(key(String(m.agent), String(m.thread)));
        return { t: 'ack', ok: true };
      }
      case 'options': return { t: 'options', agents: await this.agentOptions() };
      case 'hubname': {
        const n = String(m.name ?? '').trim();
        if (!n) throw new Error('名字不能为空');
        setTimeout(() => this.rename(n), 400); // after this reply is on its way
        return { t: 'ack', ok: true };
      }
      case 'pin': {
        if (m.agent === HUB_AGENT) this.hubThread();
        if (!setPinned(String(m.agent), String(m.thread), !!m.on)) throw new Error('对话不存在');
        return { t: 'ack', ok: true };
      }
      case 'forward': return this.forward(m);
      case 'compose': { const c = await this.composeForward(m); return { t: 'composed', text: c.portable, count: c.items.length }; } // forwarding to another computer: the phone carries the text across
      case 'icons': return { t: 'icons', icons: this.agentIcons() };
      case 'focus': dev.focus = m.agent && m.thread ? key(m.agent, m.thread) : undefined; if (dev.focus) this.mirrorEngine.touch(m.agent, m.thread).catch(() => {}); return;
      case 'search': {
        const q = String(m.q ?? '').trim().slice(0, 100);
        if (!q) return { t: 'search', items: [] };
        // ASCII queries go to full-text search as one quoted phrase (so punctuation cannot break the query syntax)
        const hits = searchItems(/[^\x00-\x7f]/.test(q) ? q : `"${q.replace(/"/g, '""')}"`, 40);
        return { t: 'search', items: hits.map((it) => ({ ...this.itemDto(it, 300), a: it.agent, th: it.threadId })) };
      }
      case 'attn': { const a = this.attn.get(String(m.attnId)); if (a?.open) { a.open = false; this.qAttn.push(a); } return { t: 'ack', ok: true }; }
      case 'ping': return; // keeps lastSeen fresh so live events keep flowing to this phone
      case 'bye': this.devices.delete(m.dev); this.saveDevices(); return;
      default: return { t: 'ack', ok: false, error: `unknown request ${m.t}` };
    }
  }

  /** A workbench method (projects, tasks, review, terminals…; see workbench/index.ts). Long answers go out in parts. */
  private async call(m: any, dev: Device): Promise<any> {
    if (!this.rpc) throw new Error('电脑端 AgentHub 没有工作台功能，请升级');
    let body: string;
    try { body = JSON.stringify({ ok: true, r: await this.rpc.call(String(m.m), m.p, { via: 'phone', who: dev.name }) }); }
    catch (e) { body = JSON.stringify({ ok: false, error: cut((e as Error).message, 1500) }); }
    const PART = 250_000; const n = Math.max(1, Math.ceil(body.length / PART));
    if (n > 40) body = JSON.stringify({ ok: false, error: '内容太大，请在电脑上查看' });
    for (let i = 0; i < (n > 40 ? 1 : n); i++) this.reply(m, { t: 'rpc', i, n: n > 40 ? 1 : n, x: body.slice(i * PART, (i + 1) * PART) });
  }

  /**
   * One piece of a file a phone is sending (pieces arrive in order, each is acknowledged). The file is stored under
   * the hub's workspace (uploads/<date>/), where every local agent can read it; nothing else on the disk is touched.
   */
  private upload(m: any) {
    const uid = String(m.uid ?? '');
    if (!/^[0-9a-f]{16}$/.test(uid)) throw new Error('上传请求不完整');
    const i = Number(m.i), n = Number(m.n);
    let u = this.uploads.get(uid);
    if (!u) {
      if (i !== 0) throw new Error('上传中断了（电脑端重启过），请重发');
      const size = Number(m.size);
      if (!(size > 0)) throw new Error('文件是空的');
      if (size > UPLOAD_MAX) throw new Error(`文件太大（${fmtSize(size)}），上限 ${fmtSize(UPLOAD_MAX)}`);
      const d = new Date(); const day = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
      const dir = path.join(this.cfg.workspace, 'uploads', day);
      fs.mkdirSync(dir, { recursive: true });
      u = { file: path.join(dir, `${uid.slice(0, 6)}-${safeName(String(m.name ?? ''))}`), name: safeName(String(m.name ?? '')), size, got: 0, next: 0, at: Date.now() };
      fs.writeFileSync(u.file + '.part', '');
      this.uploads.set(uid, u);
    }
    if (u.done || i < u.next) return { t: 'ack', ok: true, next: u.next, ...(u.done ? { done: 1, path: u.file } : {}) }; // sent again after a lost reply
    if (i !== u.next) throw new Error('上传顺序错乱，请重发');
    const buf = Buffer.from(String(m.data ?? ''), 'base64');
    if (!buf.length || u.got + buf.length > u.size) { this.dropUpload(uid); throw new Error('上传的数据和文件大小对不上，请重发'); }
    fs.appendFileSync(u.file + '.part', buf);
    u.got += buf.length; u.next++; u.at = Date.now();
    if (u.next < n) return { t: 'ack', ok: true, next: u.next };
    if (u.got !== u.size) { this.dropUpload(uid); throw new Error('文件没有传完整，请重发'); }
    fs.renameSync(u.file + '.part', u.file);
    u.done = true;
    log('relay', `file received from a phone: ${fmtSize(u.size)}`);
    return { t: 'ack', ok: true, next: u.next, done: 1, path: u.file };
  }
  private dropUpload(uid: string) {
    const u = this.uploads.get(uid); if (!u) return;
    this.uploads.delete(uid);
    try { fs.rmSync(u.file + '.part', { force: true }); } catch {}
    if (u.done) try { fs.rmSync(u.file, { force: true }); } catch {} // uploaded but never sent with a message
  }

  /** Model / effort chosen on a phone for a conversation ('' = not chosen). */
  private picked(agent: string, thread: string): { model: string; effort: string } {
    try { const o = JSON.parse(kvGet(`opt:${agent}:${thread}`) ?? '{}'); return { model: String(o.model ?? ''), effort: String(o.effort ?? '') }; } catch { return { model: '', effort: '' }; }
  }
  private optCache?: { at: number; v: Record<string, any> };
  private async agentOptions() {
    if (this.optCache && Date.now() - this.optCache.at < 10 * 60000) return this.optCache.v;
    const v: Record<string, any> = {};
    for (const id of this.router.enabled()) { try { const o = await this.router.get(id)!.options(); if (o.models.length || o.efforts.length) v[id] = o; } catch {} }
    this.optCache = { at: Date.now(), v };
    return v;
  }

  private saveDevices() { kvSet('relay:devices', JSON.stringify(Object.fromEntries([...this.devices].map(([id, d]) => [id, { name: d.name, lastSeen: d.lastSeen }])))); }
  private focused(k: string) { const now = Date.now(); for (const d of this.devices.values()) if (d.focus === k && now - d.lastSeen < 10 * 60000) return true; return false; }

  private itemDto(it: Item, max = ITEM_TEXT_MAX) {
    const o: any = { id: it.id, r: it.role, x: cut(it.text, max), ts: it.ts };
    if (it.text.length > max) o.xl = it.text.length;
    if (it.origin) o.o = it.origin;
    if (it.final) o.f = 1;
    return o;
  }

  private threadDto(t: Thread, pv?: ReturnType<typeof threadPreview>) {
    const a = this.router.get(t.agent);
    const pick = this.picked(t.agent, t.id);
    // what the conversation uses on the computer, where the agent's app records it (Claude desktop sessions, Codex threads)
    const own = t.owner === 'app' && typeof (a as any)?.deskDefaults === 'function' ? (a as any).deskDefaults(t.id) : { model: '', effort: '' };
    const o: any = {
      m: pick.model, e: pick.effort, dm: own.model, de: own.effort,
      a: t.agent, id: t.id, title: cut(cleanTitle(t), 120), alias: t.alias ?? '', pin: t.pinned ?? 0, owner: t.owner, st: t.status ?? '',
      // where it sorts in the list: the time of its newest real message (what the agent's app or the hub last did to the
      // conversation's record does not count); a conversation with nothing read yet keeps the agent app's own time
      u: pv?.last ? pv.last.ts : t.updatedAt,
      w: t.agent === HUB_AGENT ? 1 : a ? (a.writable(t) ? 1 : 0) : 0, cwd: t.cwd ? path.basename(t.cwd) : '',
      l: pv?.last ? { r: pv.last.role, x: cut(pv.last.text, 160), ts: pv.last.ts } : null,
      // sub-conversations do not appear in the feed of latest replies: their preview stays short
      la: pv?.lastAgent ? { x: t.parent ? cut(pv.lastAgent.text, 80) : pv.lastAgent.text, ts: pv.lastAgent.ts, id: pv.lastAgent.id } : null,
      hi: pv?.hi ?? 0, n: pv?.n ?? 0, // newest stored item and how many: lets the phone see that it is behind
      rt: pv?.rt ?? 0,               // stored messages were corrected at this time: a phone with an older copy fetches again
    };
    if (t.parent) o.p = t.parent;
    if (t.sub) o.sub = t.sub;
    return o;
  }
  private agentsDto() {
    return this.router.enabled().map((id) => { const i = this.router.get(id)!.info(); const a = this.router.get(id)!; return { id: i.id, label: LABEL[i.id] ?? i.label, st: i.status, detail: i.detail ?? '', ...(a.takesFolder ? { folder: 1 } : {}) }; });
  }

  /**
   * The picture for a phone that just connected: agents, conversations with previews, open attention requests.
   * A phone that already has the whole list from this run of the hub (it says so: `have`) only gets what changed since.
   */
  private sendState(m: any) {
    const skip = new Set<string>(Array.isArray(m.skip) ? m.skip.map(String) : []); // agents whose sync this phone's owner switched off
    const have = m.have && Number(m.have.e) === this.epoch ? Number(m.have.s) : -1;
    const partial = have >= 0;
    const pv = threadPreviews(400);
    let list = listThreads().filter((t) => !skip.has(t.agent));
    if (partial) list = list.filter((t) => (this.threadSeq.get(key(t.agent, t.id)) ?? Infinity) > have);
    const threads = list.map((t) => this.threadDto(t, pv.get(key(t.agent, t.id))));
    for (const t of threads) { const k = key(t.a, t.id); this.sentThread.set(k, JSON.stringify(t)); if (!this.threadSeq.has(k)) this.threadSeq.set(k, this.seq); }
    const gone = partial ? this.gone.filter((g) => g.seq > have).map((g) => ({ a: g.a, id: g.id })) : [];
    const PAGE = 100; const n = Math.max(1, Math.ceil(threads.length / PAGE));
    for (let i = 0; i < n; i++) {
      this.reply(m, {
        t: 'state', i, n, threads: threads.slice(i * PAGE, (i + 1) * PAGE),
        ...(i === 0 ? { agents: this.agentsDto(), master: this.cfg.master, hubName: this.cfg.relay.hubName, attn: [...this.attn.values()].filter((a) => a.open), ver: this.version, ...(this.rpc ? { wb: 1 } : {}), e: this.epoch, s: this.seq, ...(partial ? { partial: 1, gone } : {}) } : {}),
      });
    }
  }

  private async items(m: any) {
    const agent = String(m.agent), thread = String(m.thread);
    const light = !!m.light; // background preload: the newest messages, cut short
    // Refresh from the agent's own storage, but never keep the phone waiting on it: what is stored is sent now, and
    // whatever the refresh adds reaches the phone as an update ("hi" of the conversation moves).
    if (!m.before && !light && !m.copy && this.router.get(agent as AgentId)) await Promise.race([this.mirrorEngine.touch(agent as AgentId, thread).catch(() => {}), new Promise((r) => setTimeout(r, 2500))]);
    const limit = Math.min(Math.max(Number(m.limit) || 40, 1), 100);
    const textMax = light ? LIGHT_TEXT_MAX : ITEM_TEXT_MAX, budget = light ? LIGHT_BUDGET : PAGE_CHAR_BUDGET;
    let items = listItems({ agent, threadId: thread, before: Number(m.before) || undefined, after: Number(m.after) || undefined, limit });
    let more = items.length === limit;
    // keep the newest messages that fit the size budget
    let chars = 0, from = items.length;
    while (from > 0) { const c = Math.min(items[from - 1].text.length, textMax); if (chars + c > budget && from < items.length) break; chars += c; from--; }
    if (from > 0) { items = items.slice(from); more = true; }
    const pv = threadPreview(agent, thread, 1);
    return { t: 'items', a: agent, th: thread, before: Number(m.before) || 0, after: Number(m.after) || 0, more, hi: pv.hi, n: pv.n, pend: this.mirrorEngine.pending(agent, thread) ? 1 : 0, items: items.map((it) => this.itemDto(it, textMax)) };
  }

  private fullText(m: any) {
    const [it] = listItems({ ids: [Number(m.itemId)] });
    if (!it) { this.reply(m, { t: 'ack', ok: false, error: '消息不存在' }); return; }
    const PART = 60000; const n = Math.max(1, Math.ceil(it.text.length / PART));
    for (let i = 0; i < n; i++) this.reply(m, { t: 'full', itemId: it.id, i, n, x: it.text.slice(i * PART, (i + 1) * PART) });
  }

  /** Text of a forward: selected messages, or a whole conversation. */
  private async composeForward(m: any) {
    const src = getThread(String(m.src?.agent), String(m.src?.thread));
    if (!src) throw new Error('源对话不存在');
    const all = !!m.all;
    if (all) await Promise.race([this.mirrorEngine.touch(src.agent, src.id).catch(() => {}), new Promise((r) => setTimeout(r, 20000))]); // the whole conversation: make sure it is all here
    const items = all
      ? listItems({ agent: src.agent, threadId: src.id, roles: ['user', 'agent'], limit: 20000 })
      : listItems({ agent: src.agent, threadId: src.id, ids: (Array.isArray(m.ids) ? m.ids : []).slice(0, 300).map(Number) });
    if (!items.length) throw new Error('没有可转发的消息');
    const who = (it: Item) => (it.role === 'user' ? '用户' : it.role === 'agent' ? this.name(src.agent) : it.role);
    const lines = items.map((it) => `[${fmtTime(it.ts)}] ${who(it)}：\n${it.text}`);
    const body = lines.join('\n\n');
    const srcName = `${this.name(src.agent)}「${src.alias || cleanTitle(src)}」`;
    const note = String(m.note ?? '').trim();
    const header = `【转发】来自 ${this.cfg.relay.hubName} 上 ${srcName}的${all ? '完整对话，共 ' : ' '}${items.length} 条消息${note ? `\n附言：${note}` : ''}`;
    // For another computer there is no shared disk: long histories keep their most recent part.
    const portable = body.length <= FORWARD_INLINE_MAX ? `${header}\n\n${body}` : `${header}\n（内容较长，前面的 ${body.length - FORWARD_INLINE_MAX} 字已省略，完整记录在原电脑上）\n\n…${body.slice(-FORWARD_INLINE_MAX)}`;
    return { src, items, lines, body, header, portable };
  }

  /** Forward selected messages (or a whole conversation) into one or more other conversations on this computer. */
  private async forward(m: any) {
    const { src, lines, body, header } = await this.composeForward(m);
    let text = `${header}\n\n${body}`;
    if (body.length > FORWARD_INLINE_MAX) {
      // Too long for one message: save the transcript where the local agents can read it and send a pointer + the tail.
      const dir = path.join(this.cfg.workspace, 'forwards');
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const file = path.join(dir, `${src.agent}-${src.id.replace(/[^\w-]/g, '').slice(0, 8)}-${stamp}.md`);
      fs.writeFileSync(file, `# ${header}\n\n${body}\n`);
      text = `${header}\n内容较长（${body.length} 字），完整记录已保存在本机文件：\n${file}\n请先阅读这个文件。下面是最后几条的摘录：\n\n${lines.slice(-6).join('\n\n').slice(-4000)}`;
    }
    const results: any[] = [];
    for (const d of (Array.isArray(m.dst) ? m.dst : []).slice(0, 10)) {
      if (!this.router.get(d.agent)) { results.push({ agent: d.agent, error: '没有启用' }); continue; }
      const [r] = await this.router.dispatch(text, 'phone', { agent: d.agent, threadId: d.thread || undefined, newThread: !d.thread });
      if (r?.threadId) this.dirtyThreads.add(key(d.agent, r.threadId));
      results.push(r);
    }
    if (!results.length) throw new Error('没有选择转发目标');
    const failed = results.filter((r) => r?.error);
    return { t: 'ack', ok: !failed.length, error: failed.map((r) => `${this.name(r.agent)}: ${r.error}`).join('; ') || undefined, results };
  }

  // ---------- the hub's own conversation: notifications from agents, commands from the human ----------
  private hubThread() {
    if (!getThread(HUB_AGENT, HUB_THREAD)) upsertThread({ agent: HUB_AGENT as AgentId, id: HUB_THREAD, title: '通知与指令', owner: 'hub', updatedAt: Date.now() });
  }

  /** An agent (or the hub itself) wants the human's attention on the phone: hub_notify_phone lands here. */
  notify(from: string, text: string) {
    if (!this.client) return false;
    this.hubThread();
    const body = `【${this.name(from)}】${String(text).trim()}`;
    const it = addItem({ agent: HUB_AGENT as AgentId, threadId: HUB_THREAD, role: 'agent', text: body, ts: Date.now(), final: true });
    upsertThread({ agent: HUB_AGENT as AgentId, id: HUB_THREAD, title: '', owner: 'hub', updatedAt: Date.now() });
    this.announce(HUB_AGENT, HUB_THREAD, body, true, it?.id);
    return true;
  }

  /** Typed into the hub conversation: "@codex @ds do X" goes to those agents, plain text to the master agent. */
  private async command(text: string) {
    this.hubThread();
    addItem({ agent: HUB_AGENT as AgentId, threadId: HUB_THREAD, role: 'user', text, ts: Date.now(), origin: 'phone' });
    const results = await this.router.dispatch(text, 'phone', {});
    const lines = results.map((r) => (r.error ? `${this.name(r.agent)}：没发出去（${r.error}）` : `已发给 ${this.name(r.agent)}${r.queued ? '（它正在忙，回合结束后送达）' : ''}，回复会出现在它的对话里。`));
    for (const r of results) if (r.threadId) this.dirtyThreads.add(key(r.agent, r.threadId));
    addItem({ agent: HUB_AGENT as AgentId, threadId: HUB_THREAD, role: 'system', text: lines.join('\n') || '没有可用的 agent', ts: Date.now() });
    upsertThread({ agent: HUB_AGENT as AgentId, id: HUB_THREAD, title: '', owner: 'hub', updatedAt: Date.now() });
    return { t: 'ack', ok: results.some((r) => !r.error), threadId: HUB_THREAD, error: results.every((r) => r.error) ? lines.join('; ') : undefined };
  }

  // ---------- avatars: the icon of each agent's own app, as installed on this computer ----------
  private iconCache?: Record<string, string>;
  private agentIcons(): Record<string, string> {
    if (this.iconCache) return this.iconCache;
    const dir = path.join(DATA_DIR, 'icons');
    fs.mkdirSync(dir, { recursive: true });
    const out: Record<string, string> = {};
    const apps: Record<string, string[]> = {
      claude: ['/Applications/Claude.app'], antigravity: ['/Applications/Antigravity.app'], deepseek: ['/Applications/DeepSeek.app'],
      codex: ['/Applications/Codex.app'], muse: ['/Applications/Meta AI.app'],
    };
    if (process.platform === 'darwin') {
      // the Codex desktop app ships under another bundle name; recognise it by its framework
      try { for (const a of fs.readdirSync('/Applications')) if (a.endsWith('.app') && fs.existsSync(`/Applications/${a}/Contents/Frameworks/Codex Framework.framework`)) apps.codex.push(`/Applications/${a}`); } catch {}
    }
    for (const id of Object.keys(apps)) {
      const png = path.join(dir, `${id}.png`); // drop your own <agent>.png here to override (any platform)
      if (!fs.existsSync(png) && process.platform === 'darwin') {
        for (const app of apps[id]) {
          try {
            const plist = fs.readFileSync(path.join(app, 'Contents/Info.plist'), 'utf8');
            let icon = plist.match(/<key>CFBundleIconFile<\/key>\s*<string>([^<]+)<\/string>/)?.[1];
            if (!icon) continue;
            if (!icon.endsWith('.icns')) icon += '.icns';
            execFileSync('sips', ['-s', 'format', 'png', '-Z', '144', path.join(app, 'Contents/Resources', icon), '--out', png], { stdio: 'ignore' });
            break;
          } catch {}
        }
      }
      // no icon taken from the installed app (other systems than macOS, or the app is not installed): the one shipped with the hub
      const shipped = path.join(path.dirname(fileURLToPath(import.meta.url)), '../assets/icons', `${id}.png`);
      try { const b = fs.readFileSync(fs.existsSync(png) ? png : shipped); if (b.length < 200_000) out[id] = b.toString('base64'); } catch {}
    }
    return (this.iconCache = out);
  }

  // ---------- conversations a phone is looking at ----------
  /** Their agents' own apps may be writing to them right now: re-read them every few seconds (cheap when nothing is new). */
  private async refreshFocused() {
    for (const d of this.devices.values()) {
      if (!d.focus || Date.now() - d.lastSeen > 10 * 60000) continue;
      const i = d.focus.indexOf(':');
      const agent = d.focus.slice(0, i) as AgentId;
      // not for agents whose app has to show a conversation to read it (Muse): that would keep pulling the app back
      // to what the phone has open while someone is using it at the computer
      if (!this.router.get(agent) || this.router.get(agent)!.intrusiveHydrate) continue;
      await this.mirrorEngine.touch(agent, d.focus.slice(i + 1)).catch(() => {});
    }
  }

  // ---------- live events ----------
  private onItem(it: Item) {
    const k = key(it.agent, it.threadId);
    if (Date.now() - it.ts > LIVE_WINDOW_MS) { this.slowDirty.add(k); return; } // history being loaded
    this.dirtyThreads.add(k);
    this.qItems.push(it);
    if (it.role === 'agent' && it.final && getThread(it.agent, it.threadId)?.owner === 'app') this.announce(it.agent, it.threadId, it.text, true, it.id);
    // the agent moved on in this conversation: whatever it was waiting for has been answered
    for (const a of this.attn.values()) if (a.open && a.a === it.agent && a.th === it.threadId && it.ts > a.ts + 1500) { a.open = false; this.qAttn.push(a); }
  }

  /** "This conversation has a finished reply" -> phone notification + moments. De-duplicated per agent message. */
  private announce(agent: string, thread: string, text: string, ok: boolean, itemId?: number) {
    const k = key(agent, thread);
    const id = itemId ?? threadPreview(agent, thread, 1).lastAgent?.id ?? 0;
    if (id && this.notified.get(k) === id) return;
    if (id) this.notified.set(k, id);
    if (!String(text ?? '').trim()) return;
    this.qDone.push({ a: agent, th: thread, x: cut(String(text), 400), ok: ok ? 1 : 0, ts: Date.now() });
  }

  /** An agent is waiting for the human (permission prompt, question…). Shown at once on every phone. */
  raiseAttention(a: { agent: string; threadId?: string; kind?: string; text?: string }) {
    const th = a.threadId ?? '';
    const kind = a.kind ?? 'permission';
    const x = cut(String(a.text ?? ''), 600);
    // same prompt reported again -> keep one
    for (const o of this.attn.values()) if (o.open && o.a === a.agent && o.th === th && o.kind === kind && (kind !== 'question' || o.x === x) && Date.now() - o.ts < 30000) return o;
    const at: Attention = { id: crypto.randomBytes(6).toString('hex'), a: a.agent, th, kind, x, ts: Date.now(), open: true };
    this.attn.set(at.id, at);
    this.qAttn.push(at);
    return at;
  }

  /** Has any paired phone been heard from lately? (They ping every few minutes while connected.) */
  private hasAudience() { const now = Date.now(); for (const d of this.devices.values()) if (now - d.lastSeen < 26 * 3600e3) return true; return false; }

  private flush() {
    // Nobody to tell (no relay connection, or no phone paired / none seen for a day): send nothing, keep nothing.
    // A phone that comes back asks for the whole state anyway.
    // conversations that only got history loaded are announced every few seconds, not at every batch of old messages
    if (this.slowDirty.size && Date.now() - this.lastSlowFlush > 4000) { this.lastSlowFlush = Date.now(); for (const k of this.slowDirty) this.dirtyThreads.add(k); this.slowDirty.clear(); }
    if (!this.connected || !this.hasAudience()) {
      // remember what changed, so a phone that comes back with an older list can be brought up to date
      if (this.dirtyThreads.size) { const s = ++this.seq; for (const k of this.dirtyThreads) { this.threadSeq.set(k, s); this.sentThread.delete(k); } }
      this.deltas.clear(); this.qItems.length = 0; this.qDone.length = 0; this.qAttn.length = 0; this.qWb.clear(); this.dirtyThreads.clear(); this.dirtyAgents = false;
      return;
    }
    const ev: any = {};
    const tomb = this.gone.filter((g) => !(g as any).sent);
    if (tomb.length && [...this.devices.values()].every((d) => Date.now() - d.lastSeen > 26 * 3600e3 || (d.v ?? 0) >= TOMBSTONE_APP)) { ev.gone = tomb.map((g) => ({ a: g.a, id: g.id })); for (const g of tomb) (g as any).sent = true; }
    if (this.dirtyThreads.size) {
      const changed: any[] = [];
      const s = ++this.seq;
      for (const k of this.dirtyThreads) {
        const i = k.indexOf(':'); const agent = k.slice(0, i), id = k.slice(i + 1);
        const t = getThread(agent, id); if (!t || t.hidden) continue;
        const dto = this.threadDto(t, threadPreview(agent, id, 400));
        const json = JSON.stringify(dto);
        if (this.sentThread.get(k) === json) continue;
        this.sentThread.set(k, json);
        this.threadSeq.set(k, s);
        changed.push(dto);
        // desktop-app conversations have no "turn finished" event: a running -> idle transition stands in for it
        const prev = this.prevStatus.get(k);
        if (t.owner === 'app' && prev === 'running' && t.status !== 'running' && dto.la && Date.now() - dto.la.ts < 30 * 60000) this.announce(agent, id, dto.la.x, true, dto.la.id);
        this.prevStatus.set(k, t.status ?? '');
      }
      this.dirtyThreads.clear();
      if (changed.length) ev.threads = changed.slice(0, 150);
    }
    if (this.qItems.length) {
      let chars = 0; const out: any[] = [];
      while (this.qItems.length && out.length < 60) {
        const it = this.qItems[0]; const c = Math.min(it.text.length, ITEM_TEXT_MAX);
        if (out.length && chars + c > PAGE_CHAR_BUDGET) break;
        chars += c; out.push({ ...this.itemDto(it), a: it.agent, th: it.threadId }); this.qItems.shift();
      }
      ev.items = out;
    }
    if (this.qDone.length) ev.done = this.qDone.splice(0);
    if (this.qAttn.length) ev.attn = this.qAttn.splice(0);
    if (this.qWb.size) { ev.wb = [...this.qWb]; this.qWb.clear(); }
    if (this.dirtyAgents) { this.dirtyAgents = false; ev.agents = this.agentsDto(); }
    if (this.deltas.size && Date.now() - this.lastDeltaFlush > 1000) { this.lastDeltaFlush = Date.now(); ev.deltas = [...this.deltas.values()]; this.deltas.clear(); }
    if (Object.keys(ev).length) this.publish('ev', { t: 'ev', ...ev });
  }

  private housekeeping() {
    const now = Date.now();
    this.saveDevices();
    for (const [id, t] of this.seen) if (now - t > 2 * CLOCK_SKEW_MS) this.seen.delete(id);
    for (const [uid, u] of this.uploads) if (now - u.at > UPLOAD_KEEP_MS) this.dropUpload(uid);
    for (const [id, a] of this.attn) {
      if (a.open && now - a.ts > 60 * 60000) { a.open = false; this.qAttn.push(a); }
      if (!a.open && now - a.ts > 2 * 60 * 60000) this.attn.delete(id);
    }
  }
}
