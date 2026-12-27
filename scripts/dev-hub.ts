// Development hub for the phone relay: fake agents + seeded conversations, no real agent is touched.
//   AGENTHUB_DATA=/tmp/ah-dev node scripts/dev-hub.ts     (prints the pairing URI of this throw-away hub)
// Fake agents answer every message after a moment; "claude" also has a read-only desktop conversation that keeps talking.
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, saveConfig, DATA_DIR } from '../src/lib/config.ts';
import { Adapter, log } from '../src/adapters/base.ts';
import { addItem, bus, getThread, hideThread, listThreads, upsertThread } from '../src/lib/store.ts';
import { Router } from '../src/router.ts';
import { Relay } from '../src/relay.ts';
import { Mirror } from '../src/mirror.ts';
import { startServer } from '../src/server.ts';
import { Workbench } from '../src/workbench/index.ts';
import { act, seedWorkbench } from './dev-demo.ts';
import type { AgentId, SendRequest, SendResult } from '../src/lib/types.ts';

if (!process.env.AGENTHUB_DATA) { console.error('set AGENTHUB_DATA to a scratch directory'); process.exit(1); }
const cfg = loadConfig();
cfg.port = Number(process.env.DEV_PORT ?? 7799);
cfg.gateway.enabled = false;
cfg.relay.enabled = true;
cfg.relay.hubName = process.env.DEV_NAME ?? 'Dev Mac';
cfg.workbench.terminal = process.env.DEV_TERMINAL !== '0';
if (process.env.DEV_BROKER) cfg.relay.url = process.env.DEV_BROKER;
saveConfig(cfg);

let n = 0;
class FakeAgent extends Adapter {
  readonly id: AgentId; readonly label: string; readonly readVia = 'fake'; readonly writeVia = 'fake'; readonly takesFolder: boolean;
  constructor(id: AgentId, label: string) { super(); this.id = id; this.label = label; this.takesFolder = id !== 'antigravity'; }
  private turns = new Map<string, (stopped: boolean) => void>();
  async interrupt(t: string) { const end = this.turns.get(t); end?.(true); return !!end; }
  async start() { this.setStatus('idle'); }
  async options() {
    if (this.id === 'claude') return { models: [{ id: 'fable', label: 'Fable' }, { id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }, { id: 'haiku', label: 'Haiku' }], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] };
    if (this.id === 'codex') return { models: [{ id: 'gpt-big', label: 'GPT Big', efforts: ['low', 'high', 'ultra'] }, { id: 'gpt-small', label: 'GPT Small', efforts: ['low', 'medium'] }], efforts: ['low', 'medium', 'high', 'ultra'] };
    return { models: [], efforts: [] };
  }
  async send(req: SendRequest): Promise<SendResult> {
    let threadId = req.newThread ? undefined : req.threadId;
    if (req.text === '(测试) 删除旧对话') hideThread('codex', 'x-old-1'); // plays "this conversation was deleted in the agent's app"
    // "c-app-2" plays a desktop conversation that is mid-turn: the message is accepted but delivered a little later
    if (threadId === 'c-app-2' && !req.text.startsWith('(排队后送达)')) { setTimeout(() => this.send({ ...req, text: '(排队后送达) ' + req.text }).catch(() => {}), 6000); return { threadId, queued: true }; }
    if (!threadId) {
      threadId = `${this.id}-hub-${Date.now().toString(36)}${n++}`;
      upsertThread({ agent: this.id, id: threadId, title: `AgentHub · ${req.title || req.text.slice(0, 40)}`, owner: 'hub', updatedAt: Date.now(), cwd: req.cwd });
    }
    const id = threadId;
    // tasks of the workbench: the fake agents really edit files in the worktree they were given
    const work = act(this.id, req.text, getThread(this.id, id)?.cwd);
    addItem({ agent: this.id, threadId: id, role: 'user', text: req.text, ts: Date.now(), origin: req.origin });
    upsertThread({ agent: this.id, id, title: '', owner: getThread(this.id, id)?.owner ?? 'hub', status: 'running', updatedAt: Date.now() });
    this.setStatus('running');
    setTimeout(() => addItem({ agent: this.id, threadId: id, role: 'reasoning', text: work?.think ?? '用户发来一条消息，我先想一下怎么回答。', ts: Date.now() }), 500);
    setTimeout(() => addItem({ agent: this.id, threadId: id, role: 'tool', text: work?.tool ?? '$ ls -la  (exit 0)\ntotal 8\ndrwxr-xr-x  3 dev  staff   96 README.md', ts: Date.now() }), 900);
    const finish = (cut: boolean) => {
      if (this.turns.get(id) !== finish) return;
      this.turns.delete(id);
      const text = cut ? '（已停止）' : work ? work.run() : `收到（${this.label}${req.model || req.effort ? `，模型 ${req.model || '默认'}，思考 ${req.effort || '默认'}` : ''}）：${req.text.slice(0, 200)}\n\n这是一条**模拟回复**，带一点 \`行内代码\` 和列表：\n- 第一点\n- 第二点\n\n\`\`\`python\nprint("hello from ${this.id}")\n\`\`\``;
      addItem({ agent: this.id, threadId: id, role: 'agent', text, ts: Date.now(), final: true });
      upsertThread({ agent: this.id, id, title: '', owner: getThread(this.id, id)?.owner ?? 'hub', status: 'idle', updatedAt: Date.now() });
      this.setStatus('idle');
      this.turnDone({ threadId: id, finalText: text, ok: !cut });
    };
    this.turns.set(id, finish);
    setTimeout(() => finish(false), work?.ms ?? (/^slow|^慢慢来/.test(req.text) ? 20000 : 1800)); // "slow …": time to try the stop button
    return { threadId: id };
  }
}

const adapters = new Map<AgentId, Adapter>();
for (const [id, label] of [['claude', 'Claude Code'], ['codex', 'Codex'], ['antigravity', 'Antigravity'], ['deepseek', 'DeepSeek'], ['opencode', 'OpenCode']] as [AgentId, string][]) adapters.set(id, new FakeAgent(id, label));
const router = new Router(adapters, () => 'claude');
const mirror = new Mirror(router);
const workbench = new Workbench(cfg, router);
const relay = new Relay(cfg, router, mirror, workbench.rpc);
startServer(cfg, router, { enabled: false, detail: '' } as any, relay, mirror, workbench.rpc);
workbench.start({ records: false }); // nothing of the person running this ends up in the demo
mirror.start();

// ---- seed (once) ----
if (!listThreads().length) {
  const H = 3600e3, now = Date.now();
  const seed = (agent: AgentId, id: string, title: string, owner: 'hub' | 'app', ago: number, msgs: [string, string][], cwd?: string) => {
    upsertThread({ agent, id, title, owner, status: 'idle', updatedAt: now - ago, cwd });
    msgs.forEach(([role, text], i) => addItem({ agent, threadId: id, role: role as any, text, ts: now - ago - (msgs.length - i) * 60e3, origin: role === 'user' ? (owner === 'app' ? 'app' : 'web') : undefined, final: role === 'agent' && i === msgs.length - 1 }));
  };
  seed('claude', 'c-app-1', '🖥 结算页性能优化', 'app', 2 * H, [
    ['user', '结算页首屏要 3 秒，帮我找出慢在哪里，并核对 5 个接口的返回是否一致。'],
    ['reasoning', '先看接口瀑布图，再对比新旧两个版本的返回。'],
    ['tool', '⚙ Bash {"command":"npm run bench -- --route /checkout"}'],
    ['tool', '↳ first contentful paint 2.9s → 1.1s'],
    ['agent', '已完成：\n\n1. **性能记录** `docs/perf-checkout.md` 已写入，慢在 `getCoupons` 被串行调用了三次。\n2. 5 个接口的返回新旧两版**逐字段一致**。\n\n| 接口 | 结果 |\n|---|---|\n| /cart | 一致 |\n| /coupons | 一致 |\n\n下一步需要你确认是否把缓存时间定为 60 秒。'],
  ], '/Users/dev/shop');
  seed('claude', 'c-hub-1', 'AgentHub 托管会话', 'hub', 5 * H, [['user', '今天各个 agent 的进度汇总一下'], ['agent', '汇总如下：Codex 完成了接口重构；Antigravity 仍在跑基准；DeepSeek 空闲。']]);
  seed('codex', 'x-app-1', '重构支付回调接口', 'app', 1 * H, [['user', '把回调验签改成常量时间比较'], ['tool', '✎ src/pay/callback.ts'], ['agent', '已改为 `crypto.timingSafeEqual`，并补了 3 个单元测试，全部通过。']], '/Users/dev/shop');
  seed('codex', 'x-hub-1', 'AgentHub · 查一下昨天的构建失败', 'hub', 26 * H, [['user', '查一下昨天的构建失败'], ['agent', '失败原因是依赖镜像超时，重试后已通过。']]);
  seed('antigravity', 'a-app-1', '官网改版方案对比', 'app', 0.2 * H, [['user', '比较三个首页方案，按转化率预估排序。'], ['agent', '排序（高 → 低）：\n1. 方案 B：首屏直接放产品演示\n2. 方案 A：客户案例在前\n3. 方案 C：长文介绍\n\n主要不确定性：方案 B 的演示视频在移动端加载偏慢。']]);
  seed('antigravity', 'a-app-2', '无障碍检查', 'app', 8 * H, [['user', '检查导航栏的键盘操作'], ['agent', '焦点顺序正确，缺少一个跳转到正文的链接，已列出修改建议。']]);
  seed('opencode', 'o-hub-1', 'AgentHub · 给日志模块补类型', 'hub', 3 * H, [['user', '给日志模块补全类型'], ['tool', '⚙ edit {"file":"src/log.ts"}'], ['agent', '`src/log.ts` 的 6 个导出函数都已补上参数和返回类型，`tsc` 通过。']]);
  seed('deepseek', 'd-hub-1', 'DeepSeek 翻译发布说明', 'hub', 50 * H, [['user', '把发布说明翻译成英文'], ['agent', 'Here is the English version of the release notes…']]);
  const long = Array.from({ length: 60 }, (_, i) => [i % 2 ? 'agent' : 'user', i % 2 ? `第 ${i} 条回复：这里是比较长的一段说明文字，用来测试向上翻页加载历史消息。`.repeat(12) : `第 ${i} 个问题？`] as [string, string]);
  seed('claude', 'c-app-2', '🖥 用户反馈整理（长对话）', 'app', 30 * H, long, '/Users/dev/feedback');
  // sub-agent conversations under a conversation, two levels deep
  upsertThread({ agent: 'antigravity', id: 'a-sub-1', title: 'Researcher', owner: 'app', status: 'idle', updatedAt: now - 0.3 * H, parent: 'a-app-1', sub: 'Researcher' });
  addItem({ agent: 'antigravity', threadId: 'a-sub-1', role: 'user', text: '查一下方案 B 的演示视频有多大', ts: now - 0.4 * H, origin: 'agent' });
  addItem({ agent: 'antigravity', threadId: 'a-sub-1', role: 'agent', text: '→ 发给 Parent Agent\n演示视频 18 MB，移动端首屏需要 4 秒，建议改成 3 MB 的动图。', ts: now - 0.3 * H });
  upsertThread({ agent: 'antigravity', id: 'a-sub-2', title: 'SpeedChecker', owner: 'app', status: 'idle', updatedAt: now - 0.35 * H, parent: 'a-sub-1', sub: 'SpeedChecker' });
  addItem({ agent: 'antigravity', threadId: 'a-sub-2', role: 'agent', text: '已在 4G 网络下测了 5 次加载时间。', ts: now - 0.35 * H });
  // history that the hub only learns about later (older than what is already stored)
  addItem({ agent: 'codex', threadId: 'x-app-1', role: 'user', text: '更早的历史：先看一下回调的现状', ts: now - 3 * H, origin: 'app' });
  addItem({ agent: 'codex', threadId: 'x-app-1', role: 'agent', text: '更早的历史：现状是用 == 比较签名。', ts: now - 3 * H + 60e3 });
  seed('codex', 'x-old-1', '很久以前的对话', 'app', 400 * H, [['user', '旧问题'], ['agent', '旧回答']]);
  log('dev', 'seeded demo conversations');
}
const demo = process.env.DEV_DEMO !== '0' && !workbench.worktrees.projects.all().length;

await Promise.all([...adapters.values()].map((a) => a.start()));
await relay.start();
if (demo) await seedWorkbench(workbench).catch((e) => log('dev', 'demo workbench failed', (e as Error).stack));
fs.writeFileSync(path.join(DATA_DIR, 'pairing-uri.txt'), relay.pairingUri(), { mode: 0o600 });
log('dev', `hub on http://127.0.0.1:${cfg.port}  pairing URI written to ${path.join(DATA_DIR, 'pairing-uri.txt')}`);

// A desktop conversation that keeps talking on its own (DEV_TICK seconds), and an attention request on demand via /api/attention.
const tick = Number(process.env.DEV_TICK ?? 0);
if (tick) setInterval(() => {
  const ts = Date.now();
  addItem({ agent: 'antigravity', threadId: 'a-app-1', role: 'agent', text: `定时进度（${new Date(ts).toLocaleTimeString('zh-CN')}）：基准第 ${Math.floor(ts / 1000) % 100} 轮完成。`, ts, final: true });
  upsertThread({ agent: 'antigravity', id: 'a-app-1', title: '', owner: 'app', updatedAt: ts });
}, tick * 1000);
bus.on('attention', (a: any) => log('dev', 'attention', a.agent, a.kind));
