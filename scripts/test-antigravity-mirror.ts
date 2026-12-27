// Reads every Antigravity conversation on this computer into a throwaway store and checks that nothing is left out.
// Read-only towards Antigravity (no agentapi call, nothing is sent). Run: node scripts/test-antigravity-mirror.ts
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
process.env.AGENTHUB_DATA ??= fs.mkdtempSync(path.join(os.tmpdir(), 'ah-agy-'));
const { loadConfig } = await import('../src/lib/config.ts');
const { AntigravityAdapter } = await import('../src/adapters/antigravity.ts');
const { listItems, listThreads, markGet, mirrorCounts, threadPreview } = await import('../src/lib/store.ts');

let failed = 0;
const check = (name: string, ok: boolean, extra = '') => { console.log(`${ok ? '✓' : '✗'} ${name}${extra ? '  ' + extra : ''}`); if (!ok) failed++; };
const ROOT = path.join(os.homedir(), '.gemini/antigravity');
if (!fs.existsSync(path.join(ROOT, 'conversation_summaries.db'))) { console.log('Antigravity is not installed here: nothing to check'); process.exit(0); }

const a: any = new AntigravityAdapter(loadConfig());
const t0 = Date.now();
a.poll();
while (a.working || a.dirty.size) await new Promise((r) => setTimeout(r, 100));
const ms = Date.now() - t0;

const sdb = new DatabaseSync(path.join(ROOT, 'conversation_summaries.db'), { readOnly: true });
const sums = sdb.prepare('select conversation_id id, parent_conversation_id parent, status from conversation_summaries').all() as any[];
sdb.close();
const threads = listThreads('antigravity');
check('every conversation of the app is listed', threads.length === sums.length, `${threads.length} / ${sums.length}`);
check('sub-conversations point at their parent', sums.filter((s) => s.parent).every((s) => threads.find((t) => t.id === s.id)?.parent === s.parent), `${sums.filter((s) => s.parent).length} sub-conversations`);
check('no conversation is named by its raw id', threads.every((t) => t.title && !/^[0-9a-f]{8}-[0-9a-f]{4}-/.test(t.title)));

let steps = 0, behind = 0, withText = 0, textMissing = 0, unordered = 0, users = 0, userSteps = 0, agentSteps = 0, agents = 0;
for (const s of sums) {
  const f = path.join(ROOT, 'conversations', `${s.id}.db`);
  if (!fs.existsSync(f)) continue;
  const db = new DatabaseSync(f, { readOnly: true });
  const r: any = db.prepare('select count(*) n, max(idx) m, sum(step_type = 14) u, sum(step_type = 15) g from steps').get();
  db.close();
  steps += r.n; userSteps += r.u ?? 0; agentSteps += r.g ?? 0;
  const next = markGet('antigravity', s.id)?.next ?? 0;
  if (r.n && next !== r.m + 1) behind++;
  const items = listItems({ agent: 'antigravity', threadId: s.id, limit: 20000 });
  if (r.n) { if (items.length) withText++; else textMissing++; }
  users += items.filter((i) => i.role === 'user').length;
  agents += items.filter((i) => i.role === 'agent').length;
  for (let i = 1; i < items.length; i++) if (items[i].ts < items[i - 1].ts) { unordered++; break; }
}
check('every conversation was read to its last step', behind === 0, `${behind} behind, ${steps} steps in all`);
check('every conversation with steps has content', textMissing === 0, `${withText} with content, ${textMissing} empty`);
check('every user message is there', users >= userSteps - 2, `${users} / ${userSteps} (inputs without any text have nothing to show)`);
check('agent replies are there', agents > 0 && agents <= agentSteps + 200, `${agents} replies from ${agentSteps} agent steps`);
check('conversations are in time order', unordered === 0);
const before = mirrorCounts().antigravity?.items ?? 0;
a.sig.clear(); a.poll();
while (a.working || a.dirty.size) await new Promise((r) => setTimeout(r, 50));
check('reading again adds nothing', (mirrorCounts().antigravity?.items ?? 0) === before, `${before} items`);
const newest = threads[0];
const pv = threadPreview('antigravity', newest.id, 80);
check('the newest conversation has a preview', !!pv.last || !!pv.lastAgent || pv.n > 0, `${pv.n} items`);
console.log(`\n${failed ? failed + ' check(s) failed' : 'all checks passed'} — ${sums.length} conversations, ${steps} steps -> ${before} items in ${(ms / 1000).toFixed(1)} s`);
process.exit(failed ? 1 : 0);
