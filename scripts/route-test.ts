// Routing test: ONE global message with @mentions, into each agent's current thread; wait for every turnDone.
// Usage: node scripts/route-test.ts "@codex @ds @cc @ag <text>"
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), 'AgentHub-data/config.json'), 'utf8'));
const base = `http://127.0.0.1:${cfg.port}`;
const H = { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' };
const text = process.argv[2] ?? '@codex @ds @cc @ag Second turn in the same thread. No tools. Reply with exactly PONG2 followed by the exact word you replied last time.';

const got = new Map<string, any>(); const want = new Map<string, string>();
const ac = new AbortController();
(async () => {
  const r = await fetch(`${base}/api/events`, { headers: H, signal: ac.signal });
  const rd = r.body!.getReader(); const dec = new TextDecoder(); let buf = '';
  for (;;) {
    const { done, value } = await rd.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    let i; while ((i = buf.indexOf('\n\n')) >= 0) {
      const b = buf.slice(0, i); buf = buf.slice(i + 2);
      if (b.startsWith('event: turnDone')) { const d = JSON.parse(b.split('\ndata: ')[1]); if (want.get(d.agent) === d.threadId) got.set(d.agent, d); }
    }
  }
})().catch(() => {});
await new Promise((r) => setTimeout(r, 300));
const t0 = Date.now();
const res = await (await fetch(`${base}/api/send`, { method: 'POST', headers: H, body: JSON.stringify({ text }) })).json();
for (const x of res.results) { if (x.threadId) want.set(x.agent, x.threadId); else console.log('send error', x); }
console.log('routed to:', [...want.keys()].join(', '));
while (got.size < want.size && Date.now() - t0 < 240000) await new Promise((r) => setTimeout(r, 500));
ac.abort();
for (const [a, th] of want) { const d = got.get(a); console.log(d ? `✅ ${a.padEnd(12)} ${JSON.stringify(d.finalText.slice(0, 80))}` : `⏱ ${a} (thread ${th}) no turnDone`); }
const items = await (await fetch(`${base}/api/items?agent=antigravity&thread=${want.get('antigravity')}&limit=20`, { headers: H })).json();
console.log('antigravity user items in thread:', items.filter((i: any) => i.role === 'user').length);
process.exit(0);
