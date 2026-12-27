// Checks that a message sent into a Claude *desktop* session is delivered by continuing that session, and that a
// message arriving while the desktop app is mid-turn waits. Uses a throw-away session, never a real one.
//   AGENTHUB_DATA=<scratch dir> node scripts/test-claude-desktop.ts <session id> <session folder>
import { loadConfig } from '../src/lib/config.ts';
import { ClaudeAdapter } from '../src/adapters/claude.ts';
import { bus, listItems, upsertThread } from '../src/lib/store.ts';

const [sid, cwd] = process.argv.slice(2);
if (!process.env.AGENTHUB_DATA || !sid || !cwd) { console.error('usage: AGENTHUB_DATA=<dir> node scripts/test-claude-desktop.ts <session id> <folder>'); process.exit(1); }
const cfg = loadConfig();
cfg.agents.claude.model = 'haiku';
const a = new ClaudeAdapter(cfg) as any;
let fails = 0;
const check = (name: string, ok: any, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`); if (!ok) fails++; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const done: any[] = [];
bus.on('turnDone', (d) => done.push(d));
const waitDone = async (n: number, ms = 120000) => { const t0 = Date.now(); while (done.length < n && Date.now() - t0 < ms) await sleep(200); return done[n - 1]; };

await a.start();
upsertThread({ agent: 'claude', id: sid, title: '🖥 throw-away test session', owner: 'app', updatedAt: Date.now(), cwd });
a.desk.set(sid, { cwd });
check('desktop sessions are writable', a.writable({ owner: 'app' }) === true);

const r1 = await a.send({ text: 'Reply with exactly the word: THREE', threadId: sid, origin: 'phone' });
check('idle desktop session: delivered at once', r1.threadId === sid && !r1.queued);
const d1 = await waitDone(1);
check('turn finished with the reply', d1?.ok && /THREE/.test(d1.finalText), JSON.stringify(d1?.finalText));
await sleep(2500);
let items = listItems({ agent: 'claude', threadId: sid, limit: 200 });
const mine = items.filter((i) => i.role === 'user' && i.text.includes('THREE'));
check('the phone message is recorded once, marked as coming from the phone', mine.length === 1 && mine[0].origin === 'phone', `count=${mine.length} origin=${mine[0]?.origin}`);
check('the reply is recorded once and marked final', items.filter((i) => i.role === 'agent' && /THREE/.test(i.text)).length === 1 && items.some((i) => i.role === 'agent' && /THREE/.test(i.text) && i.final));
check('earlier history of the session was loaded too', items.some((i) => i.role === 'agent' && /ONE/.test(i.text)));

// The desktop app "starts a turn" in that session: a message arriving now must wait.
const t = a.tails.get(sid);
t.open = true; t.lastAt = Date.now();
a.readTail = ((orig) => function (this: any, id: string, tail: any) { const o = tail.open, l = tail.lastAt; orig.call(this, id, tail); if (hold) { tail.open = o; tail.lastAt = Math.max(l, tail.lastAt); } })(a.readTail);
var hold = true;
const r2 = await a.send({ text: 'Reply with exactly the word: FOUR', threadId: sid, origin: 'phone' });
check('desktop mid-turn: message is queued, not sent', r2.queued === true && a.queued.get(sid)?.length === 1);
await sleep(4500);
check('still waiting while the desktop turn runs', done.length === 1 && a.queued.get(sid)?.length === 1);
hold = false; t.open = false; // the desktop turn ends
const d2 = await waitDone(2);
check('delivered after the desktop turn ended', d2?.ok && /FOUR/.test(d2.finalText), JSON.stringify(d2?.finalText));
await sleep(2500);
items = listItems({ agent: 'claude', threadId: sid, limit: 200 });
check('no duplicates in the conversation', new Set(items.map((i) => i.role + i.text)).size === items.length, `${items.length} items`);
const proc = a.procs.get(sid);
check('hub process is marked to hand the session back when idle', !!proc?.idleTimer && proc.app === true);
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
await a.stop();
process.exit(fails ? 1 : 0);
