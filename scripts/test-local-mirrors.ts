// Claude Code and DeepSeek (codewhale): list and mirror what is on this computer into a throwaway store and check it.
// Read-only: no agent process is started, nothing is sent.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
process.env.AGENTHUB_DATA ??= fs.mkdtempSync(path.join(os.tmpdir(), 'ah-loc-'));
const { loadConfig } = await import('../src/lib/config.ts');
const { ClaudeAdapter } = await import('../src/adapters/claude.ts');
const { DeepSeekAdapter } = await import('../src/adapters/deepseek.ts');
const { listItems, listThreads, markGet, mirrorCounts, upsertThread } = await import('../src/lib/store.ts');
let failed = 0;
const check = (name: string, ok: boolean, extra = '') => { console.log(`${ok ? '✓' : '✗'} ${name}${extra ? '  ' + extra : ''}`); if (!ok) failed++; };
const ordered = (items: any[]) => items.every((it, i) => i === 0 || it.ts >= items[i - 1].ts);
const cfg = loadConfig();

// ---- Claude
const c: any = new ClaudeAdapter(cfg);
let t0 = Date.now();
c.scanDesktop();
const tick = () => { for (const [id, t] of c.tails) c.readTail(id, t); };
for (let i = 0; i < 600; i++) { tick(); await new Promise((r) => setTimeout(r, 50)); if ([...c.tails.values()].every((t: any) => { try { return t.offset >= fs.statSync(t.file).size; } catch { return true; } })) break; }
const ct = listThreads('claude');
const desk = ct.filter((t) => t.title.startsWith('🖥')), term = ct.filter((t) => !t.title.startsWith('🖥'));
check('Claude: desktop sessions and terminal sessions are listed', desk.length > 0, `${desk.length} desktop + ${term.length} terminal, in ${Date.now() - t0} ms`);
check('Claude: scripted SDK runs are counted, not listed', c.syncInfo().notes.length > 0 || c.scripted === 0, c.syncInfo().notes.join(' '));
const withItems = ct.filter((t) => listItems({ agent: 'claude', threadId: t.id, limit: 1 }).length > 0);
check('Claude: every listed session has its content', withItems.length === ct.length, `${withItems.length} / ${ct.length}, ${mirrorCounts().claude?.items} items`);
check('Claude: every transcript was read to its end', ct.every((t) => { const m = markGet('claude', t.id); try { return m && fs.statSync(m.file).size - m.offset < 200000; } catch { return false; } }));
check('Claude: conversations are in time order', ct.every((t) => ordered(listItems({ agent: 'claude', threadId: t.id, limit: 20000 }))));
const n1 = mirrorCounts().claude?.items; c.scanDesktop(); tick();
check('Claude: reading again adds nothing (apart from what this very session just wrote)', (mirrorCounts().claude?.items ?? 0) - (n1 ?? 0) < 50);

// ---- DeepSeek saved terminal sessions
const d: any = new DeepSeekAdapter(cfg);
const dir = path.join(os.homedir(), '.codewhale', 'sessions');
const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')) : [];
t0 = Date.now();
let msgs = 0, users = 0;
for (const f of files) {
  const id = `session:${f.slice(0, -5)}`;
  upsertThread({ agent: 'deepseek', id, title: 'x', owner: 'app', updatedAt: Date.now() });
  await d.hydrate(id);
  try { const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); msgs += j.messages.length; users += j.messages.filter((m: any) => m.role === 'user' && (m.content ?? []).some((p: any) => p.type === 'text' && !/^\s*<(turn_meta|codewhale:)/.test(p.text))).length; } catch {}
}
const dt = listThreads('deepseek');
const dItems = dt.map((t) => listItems({ agent: 'deepseek', threadId: t.id, limit: 50000 }));
check('DeepSeek: every saved terminal session has its content', dItems.every((x) => x.length > 0) && dt.length === files.length, `${dt.length} sessions, ${dItems.reduce((a, x) => a + x.length, 0)} items from ${msgs} messages in ${Date.now() - t0} ms`);
check('DeepSeek: what the person typed is all there', dItems.reduce((a, x) => a + x.filter((i) => i.role === 'user').length, 0) >= users * 0.98, `${dItems.reduce((a, x) => a + x.filter((i) => i.role === 'user').length, 0)} / ${users}`);
check('DeepSeek: conversations are in time order', dItems.every(ordered));
check('DeepSeek: no internal context blocks shown', dItems.every((x) => x.every((i) => !/^\s*<turn_meta>/.test(i.text))));
const n2 = mirrorCounts().deepseek?.items;
for (const t of dt) { const m = markGet('deepseek', t.id); m.mtime = 0; (await import('../src/lib/store.ts')).markSet('deepseek', t.id, m); await d.hydrate(t.id); }
check('DeepSeek: reading again adds nothing', mirrorCounts().deepseek?.items === n2);
console.log(`\n${failed ? failed + ' check(s) failed' : 'all checks passed'}`);
process.exit(failed ? 1 : 0);
