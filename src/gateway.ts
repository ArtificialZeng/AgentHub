// Phone chat gateway: you write in ONE WhatsApp chat (default: "Message yourself") from your phone,
// the Hub routes it to agents; their final replies come back into the same chat as "[Codex] …".
// Reading: WhatsApp Desktop's local DB (this chat only). Writing: headless WhatsApp Web.
import { log } from './adapters/base.ts';
import { bus, kvGet, kvSet, listItems, listThreads } from './lib/store.ts';
import { chatPk, ensureWaDb, messagesAfter } from './lib/wa-db.ts';
import { saveConfig, type Config } from './lib/config.ts';
import type { WhatsAppWeb } from './lib/wa-web.ts';
import { ALIASES, type Router } from './router.ts';
import type { AgentId, Thread, TurnDone } from './lib/types.ts';

/** "Inside a conversation" mode: plain phone messages go straight into this (original) conversation. */
interface Focus { agent: AgentId; threadId: string; title: string; readOnly: boolean }
const shortTitle = (t: Thread) => (t.title || t.id).replace(/^🖥 /, '').replace(/^AgentHub · /, '').slice(0, 50);
const hhmm = (ts: number) => new Date(ts).toLocaleString('zh-CN', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

const LABEL: Record<string, string> = { codex: 'Codex', claude: 'Claude', deepseek: 'DeepSeek', antigravity: 'Antigravity', muse: 'Muse', hub: 'Hub' };
const OURS = /^\[(Hub|Codex|Claude|DeepSeek|Antigravity|Muse)\]/;

const HELP = `[Hub] 用法：
直接说话（不加 @）→ 交给主节点 Claude，它会自己去查/联系其他 agent，例如：
  「Antigravity 的官网改版进度怎么样」
  「让 Codex 和 DeepSeek 各写一版，你对比后告诉我」
@codex 内容 → 直接发给 Codex（别名 cx）
@cc / @claude，@ds / @deepseek，@ag / @antigravity，@muse
@all 内容 → 发给全部（不含 Muse）
@codex/new 内容 → 给 Codex 开新线程（清空上下文）

进入某个 agent 的原始对话（你在它 app 里开的）：
#ag → 进入 Antigravity 最近活跃的对话，并发来最近 5 条
#ag 列表 → 列出它的对话；#ag 2 / #ag 关键词 → 进入指定的
进入后，不加 @ 的消息直接发进那个对话；# → 回到主控
（#codex 可写；#cc、#ds 的 app 对话只读）

/status → 各 agent 状态   /help → 本说明`;

export class Gateway {
  private last = 0;
  /** Phone requests waiting for a reply: `${agent}:${threadId}` -> {since, text}. Persisted so a hub restart can tell you. */
  private pending = new Map<string, { since: number; text: string; sim?: boolean }>();
  private savePending() { kvSet('gateway:pending', JSON.stringify([...this.pending])); }
  enabled = false;
  detail = '';

  private cfg: Config;
  private wa: WhatsAppWeb;
  private router: Router;
  constructor(cfg: Config, wa: WhatsAppWeb, router: Router) { this.cfg = cfg; this.wa = wa; this.router = router;}

  private chat() { return { phone: this.cfg.gateway.chatPhone }; }

  private readonly startedAt = Date.now();

  async start() {
    if (!this.cfg.gateway.enabled) { this.detail = 'disabled in config'; return; }
    if (!await ensureWaDb()) throw new Error('WhatsApp 数据库暂不可读：请看 Mac 上有没有隐私授权弹窗');
    const own = this.cfg.gateway.chatPhone || await this.wa.ownNumber();
    if (!own) { this.detail = '无法识别你的 WhatsApp 号码'; return; }
    this.cfg.gateway.chatPhone = own;
    // "Message yourself" may be stored under the phone JID or (newer WhatsApp) under your LID.
    const candidates = [this.cfg.gateway.chatJid, `${own}@s.whatsapp.net`];
    const lid = await this.wa.ownLid().catch(() => undefined);
    if (lid) candidates.push(`${lid}@lid`);
    const found = candidates.filter(Boolean).find((j) => chatPk(j));
    if (found && found !== this.cfg.gateway.chatJid) { this.cfg.gateway.chatJid = found; kvSet('gateway:lastPk', '0'); }
    if (!this.cfg.gateway.chatJid) this.cfg.gateway.chatJid = lid ? `${lid}@lid` : `${own}@s.whatsapp.net`;
    saveConfig(this.cfg);
    if (!found) log('gateway', `控制对话还不存在（${candidates.join(' / ')}）：请在手机上给自己发一条消息`);
    this.candidates = [...new Set(candidates.filter(Boolean))];
    this.last = Number(kvGet('gateway:lastPk') ?? 0);
    this.enabled = true; this.detail = `控制对话：给自己发消息（${own}）`;
    bus.on('turnDone', (d: TurnDone) => this.onTurnDone(d));
    setInterval(() => this.poll(), 1000).unref();
    log('gateway', `${this.detail} → ${this.cfg.gateway.chatJid}`);
    // Requests that were still running when the hub stopped: their replies are lost — tell the human.
    try {
      const lost: [string, { since: number; text: string; sim?: boolean }][] = JSON.parse(kvGet('gateway:pending') ?? '[]').filter((x: any) => !x[1]?.sim);
      if (lost.length) {
        kvSet('gateway:pending', '[]');
        await this.reply('hub', `Hub 刚重启，下面 ${lost.length} 条请求没有处理完，请重发：\n${lost.map(([k, v]) => `• ${LABEL[k.split(':')[0]] ?? k}：${v.text.slice(0, 60)}`).join('\n')}`);
      }
    } catch {}
  }
  private candidates: string[] = [];

  /** Push a message to your phone (used by agents through the Hub MCP). */
  notify(from: string, text: string) { return this.reply(from, text); }

  private async reply(agent: string, text: string) {
    if (this.sink) { this.sink.push(`[${LABEL[agent] ?? agent}] ${text}`); return; }
    const max = this.cfg.gateway.maxReplyChars;
    const body = text.length > max ? text.slice(0, max) + `\n…（共 ${text.length} 字，已截断；完整内容在 Hub 网页里）` : text;
    await this.wa.send(this.chat(), `[${LABEL[agent] ?? agent}] ${body}`).catch((e) => log('gateway', 'reply failed', e.message));
  }

  private polling = false;
  private async poll() {
    if (this.polling) return;
    this.polling = true;
    try { await this.pollOnce(); } finally { this.polling = false; }
  }

  private async pollOnce() {
    let msgs, exists;
    try {
      msgs = messagesAfter(this.cfg.gateway.chatJid, this.last);
      exists = msgs.length > 0 || !!chatPk(this.cfg.gateway.chatJid);
    } catch { return; }
    if (!exists) {
      // control chat not created yet (or stored under the other id): look again
      const found = this.candidates.find((j) => chatPk(j));
      if (found) { this.cfg.gateway.chatJid = found; this.last = 0; saveConfig(this.cfg); log('gateway', `控制对话出现：${found}`); }
      return;
    }
    for (const m of msgs) {
      const fresh = this.last > 0 || m.ts > this.startedAt - 15 * 60000; // first sight of a chat: only recent messages
      this.last = m.pk; kvSet('gateway:lastPk', String(this.last));
      if (!fresh) continue;
      const text = (m.text ?? '').trim();
      if (!m.fromMe || !text || OURS.test(text) || this.wa.wasSentByUs(text)) continue;
      log('gateway', 'phone →', text.slice(0, 80));
      await this.handleText(text);
    }
    // Requests that never finished: tell the human instead of staying silent.
    for (const [k, v] of this.pending) {
      if (Date.now() - v.since > 20 * 60000) {
        this.pending.delete(k); this.savePending();
        if (v.sim) continue;
        await this.reply('hub', `${LABEL[k.split(':')[0]] ?? k} 20 分钟内没有完成「${v.text.slice(0, 40)}」，可能还在跑或卡住了；在网页里看详情，或发 /status。`);
      }
    }
  }

  /** One message from the phone (or from simulate()). */
  private async handleText(text: string) {
    if (/^\/(help|帮助)$/i.test(text) || text === '帮助') { await this.reply('hub', HELP.replace(/^\[Hub\] /, '')); return; }
    if (/^\/(status|状态)$/i.test(text) || text === '状态') { await this.reply('hub', this.statusText()); return; }
    if (/^[#＃]/.test(text)) { await this.handleHash(text).catch((e) => this.reply('hub', `出错：${(e as Error).message}`)); return; }
    try {
      const focus = this.getFocus();
      if (focus && !/^[@＠]/.test(text)) {
        // Inside an original conversation: send straight into it.
        if (focus.readOnly) { await this.reply('hub', `当前在只读对话「${focus.title}」，不能从手机写入。发 # 回到主控，或用 @ 发给某个 agent。`); return; }
        const results = await this.router.dispatch(text, 'phone', { agent: focus.agent, threadId: focus.threadId, prefix: '📱 ' });
        await this.afterDispatch(results, text, `${LABEL[focus.agent]}「${focus.title}」`);
      } else {
        // Each agent keeps ONE dedicated phone thread, so web/tests never hijack your phone conversation.
        const results = await this.router.dispatch(text, 'phone', { prefix: '📱 ', threadFor: (a) => kvGet(`phone:thread:${a}`) });
        for (const r of results) if (r.threadId) kvSet(`phone:thread:${r.agent}`, r.threadId);
        await this.afterDispatch(results, text);
      }
    } catch (e) { await this.reply('hub', `出错：${(e as Error).message}`); }
  }

  // ---------- test harness: run the phone logic without touching WhatsApp ----------
  private sink?: string[];
  readonly simRelays: string[] = [];
  /** Handle `text` exactly like a phone message, but return the replies instead of sending them to WhatsApp. */
  async simulate(text: string): Promise<string[]> {
    const out: string[] = [];
    this.sink = out; this.simulating = true;
    try { await this.handleText(text); } finally { this.sink = undefined; this.simulating = false; }
    return out;
  }
  private simulating = false;

  private async afterDispatch(results: { agent: AgentId; threadId?: string; error?: string }[], text: string, where?: string) {
    const ok = results.filter((r) => r.threadId);
    for (const r of ok) this.pending.set(`${r.agent}:${r.threadId}`, { since: Date.now(), text, sim: this.simulating });
    this.savePending();
    const focus = this.getFocus();
    const ack = [
      ok.length ? `收到 → ${where ?? ok.map((r) => LABEL[r.agent]).join('、')} 处理中…${focus && where ? '（发 # 回主控）' : ''}` : '',
      ...results.filter((r) => r.error).map((e) => `✗ ${LABEL[e.agent]}：${e.error}`),
    ].filter(Boolean).join('\n');
    await this.reply('hub', ack);
  }

  // ---------- "#" : enter / leave an agent's original conversation ----------
  private getFocus(): Focus | undefined { try { return JSON.parse(kvGet('phone:focus') ?? 'null') ?? undefined; } catch { return undefined; } }
  private setFocus(f?: Focus) { kvSet('phone:focus', JSON.stringify(f ?? null)); }

  /** Agent's conversations: the human's own (app) ones first, running before idle, newest first. */
  private conversations(agent: AgentId): Thread[] {
    const rank = (t: Thread) => (t.owner === 'app' ? 2 : 0) + (t.status === 'running' ? 1 : 0);
    return listThreads(agent).sort((a, b) => rank(b) - rank(a) || b.updatedAt - a.updatedAt);
  }
  private isReadOnly(agent: AgentId, t: Thread) {
    return (agent === 'claude' && t.owner === 'app') || (agent === 'deepseek' && t.id.startsWith('session:'));
  }

  private async handleHash(text: string) {
    const m = text.match(/^[#＃]\s*([^\s]*)\s*([\s\S]*)$/)!;
    const word = m[1], arg = m[2].trim();
    if (!word || /^(主控|master|退出|exit|back|返回|回去)$/i.test(word)) {
      this.setFocus(undefined);
      await this.reply('hub', `已回到主控（${LABEL[this.cfg.master]}）：不加 @ 的消息交给它。`);
      return;
    }
    const agent = ALIASES[word.toLowerCase()];
    if (!agent || agent === 'all' || !this.router.get(agent)) {
      await this.reply('hub', `不认识「#${word}」。可用：#ag #codex #cc #ds #muse；发 # 回到主控。`);
      return;
    }
    const list = this.conversations(agent);
    if (/^(列表|list|ls|[?？])$/i.test(arg)) {
      const lines = list.slice(0, 10).map((t, i) => `${i + 1}. ${t.owner === 'app' ? '' : '[Hub] '}${shortTitle(t)}${t.status === 'running' ? ' 🟡' : ''} · ${hhmm(t.updatedAt)}${this.isReadOnly(agent, t) ? ' · 只读' : ''}`);
      await this.reply('hub', `${LABEL[agent]} 的对话（🟡 = 运行中）：\n${lines.join('\n') || '（没有）'}\n\n发 #${word} 2 进入第 2 个，或 #${word} 关键词`);
      return;
    }
    let t: Thread | undefined;
    if (!arg) t = list[0];
    else if (/^\d+$/.test(arg)) t = list[Number(arg) - 1];
    else { const q = arg.toLowerCase(); t = list.find((x) => (x.title ?? '').toLowerCase().includes(q)); }
    if (!t) { await this.reply('hub', `没找到 ${LABEL[agent]} 的「${arg || '对话'}」。发 #${word} 列表 看看有哪些。`); return; }

    if (t.owner === 'app') await this.router.get(agent)!.hydrate(t.id).catch(() => {});
    const readOnly = this.isReadOnly(agent, t);
    const recent = listItems({ agent, threadId: t.id, limit: 80 }).filter((i) => ['user', 'agent', 'system'].includes(i.role)).slice(-5);
    const icon: Record<string, string> = { user: '👤', agent: '🤖', system: '📨' };
    const history = recent.map((i) => `${icon[i.role]} ${hhmm(i.ts)}\n${i.text.trim().slice(0, 700)}${i.text.length > 700 ? '…' : ''}`).join('\n\n');
    this.setFocus({ agent, threadId: t.id, title: shortTitle(t), readOnly });
    await this.reply('hub', [
      `已进入 ${LABEL[agent]}「${shortTitle(t)}」${t.status === 'running' ? '（🟡 运行中）' : ''}${readOnly ? '（只读）' : ''}`,
      readOnly ? '这个对话只能看，不能从手机写入。发 # 回到主控。' : '之后不加 @ 的消息会直接发进这个对话；发 # 回到主控。',
      '',
      `—— 最近 ${recent.length} 条 ——`,
      history || '（没有读到消息）',
    ].join('\n'));
  }

  private onTurnDone(d: TurnDone) {
    const key = `${d.agent}:${d.threadId}`;
    const p = this.pending.get(key);
    if (!p) return; // only relay replies to messages that came from the phone
    this.pending.delete(key); this.savePending();
    const body = d.finalText?.trim() || (d.ok ? '（完成，无文字回复）' : '（失败，没有回复）');
    if (p.sim) { this.simRelays.push(`[${LABEL[d.agent] ?? d.agent}] ${body}`); return; } // simulated request: don't text the phone
    this.reply(d.agent, body);
  }

  private statusText() {
    const lines = this.router.enabled().map((id) => {
      const a = this.router.get(id as AgentId)!;
      const dot = a.status === 'running' ? '🟡' : a.status === 'idle' ? '🟢' : a.status === 'error' ? '🔴' : '⚪';
      return `${dot} ${a.label}: ${a.status}${a.detail ? ` (${a.detail})` : ''}`;
    });
    const f = this.getFocus();
    return `状态：\n${lines.join('\n')}\n主节点：${this.cfg.master}${f ? `\n当前在：${LABEL[f.agent]}「${f.title}」（发 # 回主控）` : ''}`;
  }
}
