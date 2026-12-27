// Lists every Codex conversation on this computer into a throwaway store and mirrors a few of them in full.
// Read-only towards Codex (thread/list and thread/turns/list; no thread is resumed, nothing is sent).
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
process.env.AGENTHUB_DATA ??= fs.mkdtempSync(path.join(os.tmpdir(), 'ah-cdx-'));
const { loadConfig } = await import('../src/lib/config.ts');
const { CodexAdapter } = await import('../src/adapters/codex.ts');
const { listItems, listThreads, markGet, mirrorCounts } = await import('../src/lib/store.ts');

let failed = 0;
const check = (name: string, ok: boolean, extra = '') => { console.log(`${ok ? '✓' : '✗'} ${name}${extra ? '  ' + extra : ''}`); if (!ok) failed++; };
const a: any = new CodexAdapter(loadConfig());
await a.start();
for (let i = 0; i < 300 && !a.lastSubScan; i++) await new Promise((r) => setTimeout(r, 200));
const threads = listThreads('codex');
const top = threads.filter((t) => !t.parent), subs = threads.filter((t) => t.parent);
check('desktop and terminal conversations are all listed (not just the newest 30)', top.length > 30, `${top.length} conversations`);
check('sub-agent conversations hang under a listed conversation', subs.every((s) => threads.some((t) => t.id === s.parent)), `${subs.length} sub-conversations`);
check('every conversation has a name', threads.every((t) => t.title && t.title !== t.id));
console.log('  report:', JSON.stringify(a.syncInfo()));

const picks = [top[0], top[Math.min(5, top.length - 1)], subs[0]].filter(Boolean);
for (const t of picks) {
  const t0 = Date.now();
  await a.hydrate(t.id);
  const items = listItems({ agent: 'codex', threadId: t.id, limit: 20000 });
  const mark = markGet('codex', t.id) ?? {};
  let ordered = true; for (let i = 1; i < items.length; i++) if (items[i].ts < items[i - 1].ts) ordered = false;
  check(`${t.parent ? 'a sub-conversation' : 'a conversation'} is mirrored to its beginning`, mark.done === true && items.length > 0, `${items.length} items (${items.filter((i) => i.role === 'user').length} from the user, ${items.filter((i) => i.role === 'agent').length} replies) in ${Date.now() - t0} ms`);
  check('  in time order', ordered);
  const n = items.length;
  await a.hydrate(t.id);
  check('  reading it again adds nothing', listItems({ agent: 'codex', threadId: t.id, limit: 20000 }).length === n);
}
console.log(`\n${failed ? failed + ' check(s) failed' : 'all checks passed'} — ${JSON.stringify(mirrorCounts().codex)}`);
await a.stop();
process.exit(failed ? 1 : 0);
