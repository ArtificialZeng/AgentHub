// End-to-end smoke test through the Hub API: new thread per agent, PONG prompt, wait for turnDone via SSE.
// Usage: node scripts/smoke.ts [agents=codex,claude,deepseek,antigravity]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), 'AgentHub-data/config.json'), 'utf8'));
const base = `http://127.0.0.1:${cfg.port}`;
const H = { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' };
const agents = (process.argv[2] ?? 'codex,claude,deepseek,antigravity').split(',');

const done = new Map<string, { ms: number; text: string; ok: boolean }>();
const starts = new Map<string, number>();
const threadOf = new Map<string, string>();

const ac = new AbortController();
const sse = (async () => {
  const r = await fetch(`${base}/api/events`, { headers: H, signal: ac.signal });
  const reader = r.body!.getReader(); const dec = new TextDecoder(); let buf = '';
  for (;;) {
    const { done: end, value } = await reader.read(); if (end) break;
    buf += dec.decode(value, { stream: true });
    let i; while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2);
      if (!block.startsWith('event: turnDone')) continue;
      const d = JSON.parse(block.split('\ndata: ')[1]);
      if (threadOf.get(d.agent) === d.threadId && !done.has(d.agent)) done.set(d.agent, { ms: Date.now() - starts.get(d.agent)!, text: d.finalText, ok: d.ok });
    }
  }
})().catch(() => {});

await new Promise((r) => setTimeout(r, 300));
await Promise.all(agents.map(async (agent) => {
  starts.set(agent, Date.now());
  const r = await (await fetch(`${base}/api/send`, { method: 'POST', headers: H, body: JSON.stringify({ agent, newThread: true, text: `AgentHub P1 smoke test. Do not use any tools. Reply with exactly: PONG-${agent}` }) })).json();
  const res = r.results?.[0];
  if (res?.error) { done.set(agent, { ms: 0, text: `SEND ERROR: ${res.error}`, ok: false }); return; }
  threadOf.set(agent, res.threadId);
  console.log(`sent → ${agent} thread ${res.threadId}`);
}));

const deadline = Date.now() + 240000;
while (done.size < agents.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 500));
ac.abort();
console.log('\n=== results ===');
for (const a of agents) {
  const d = done.get(a);
  console.log(d ? `${d.ok && d.text.includes(`PONG-${a}`) ? '✅' : '❌'} ${a.padEnd(12)} ${String(d.ms).padStart(6)} ms  ${JSON.stringify(d.text.slice(0, 80))}` : `⏱ ${a.padEnd(12)} no turnDone within 240 s`);
}
process.exit(0);
