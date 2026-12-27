// Read-only check of the Muse desktop bridge: conversations and messages are mirrored, switching conversation works.
// Sends nothing.   AGENTHUB_DATA=<scratch dir> node scripts/test-muse-app.ts
import { loadConfig } from '../src/lib/config.ts';
import { MuseAdapter } from '../src/adapters/muse.ts';
import { listItems, listThreads } from '../src/lib/store.ts';

if (!process.env.AGENTHUB_DATA) { console.error('set AGENTHUB_DATA to a scratch directory'); process.exit(1); }
const cfg = loadConfig();
const a = new MuseAdapter(cfg, { ready: false, send: async () => { throw new Error('no WhatsApp in this test'); } } as any) as any;
a.startWhatsApp = async () => {}; // desktop app only
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (name: string, ok: any, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`); if (!ok) fails++; };

await a.start();
for (let i = 0; i < 120 && !a.appOk; i++) await sleep(500);
check('bridge compiled, started and allowed to read Muse', a.appOk, a.appDetail);
await sleep(3500);
const threads = listThreads('muse');
check('conversations of the Muse app are listed', threads.length >= 2 && threads.some((t) => t.id === 'app:main'), `${threads.length} conversations`);
const cur = [...a.chats.entries()].find(([, c]: any) => c.current) as any;
const curId = cur?.[0];
const items = curId ? listItems({ agent: 'muse', threadId: curId, limit: 500 }) : [];
check('messages of the open conversation are recorded', items.length > 0, `${items.length} messages in ${curId}; roles: ${[...new Set(items.map((i) => i.role))].join(',')}`);
check('history is not mistaken for something that just happened', items.every((i) => !i.final) && items.filter((i) => Date.now() - i.ts < 120000).length === 0);
const n1 = items.length;
await sleep(6000);
check('reading it again adds nothing', listItems({ agent: 'muse', threadId: curId, limit: 500 }).length === n1);
// switch to another conversation and back
const other = [...a.chats.entries()].find(([id, c]: any) => id !== curId && c.kind === 'side') as any;
if (other && process.argv.includes('--switch')) {
  await a.hydrate(other[0]);
  await sleep(3500);
  const got = listItems({ agent: 'muse', threadId: other[0], limit: 500 }).length;
  check('opening another conversation loads its messages', got > 0 && a.chats.get(other[0])?.current, `${got} messages`);
  await a.hydrate(curId); await sleep(2500);
  check('switched back to where Muse was', a.chats.get(curId)?.current === true);
}
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
await a.stop();
process.exit(fails ? 1 : 0);
