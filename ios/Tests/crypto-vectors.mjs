// Cross-check of the Swift encryption (AgentHub/Core/RelayCrypto.swift) with the computer side's own code.
//   node crypto-vectors.mjs make  <vectors.json>          messages sealed by src/lib/relay-crypto.ts, for Swift to open
//   node crypto-vectors.mjs check <sealed-by-swift.json>  messages sealed by Swift, opened by src/lib/relay-crypto.ts
// The secret is a throw-away one made for the run; it is written to the file and never printed.
import fs from 'node:fs';
import { deriveKeys, newSecret, open, seal } from '../../src/lib/relay-crypto.ts';

const [mode, file] = process.argv.slice(2);
if (mode === 'make') {
  const secret = newSecret();
  const k = deriveKeys(secret);
  const objs = [
    ['h2d', { t: 'state', i: 0, n: 1, hubName: '办公室 Mac', threads: [{ a: 'claude', id: 'c1', title: '标题 🌏', u: 1764000000000 }] }],
    ['d2h', { t: 'hello', id: '0011223344556677', dev: 'abcdef012345', ts: Date.now(), v: 7 }],
    ['h2d', { t: 'items', items: Array.from({ length: 400 }, (_, i) => ({ id: i, r: i % 2 ? 'agent' : 'user', x: `第 ${i} 条：` + '比较长的一段文字。'.repeat(40), ts: 1764000000000 + i })) }],
  ];
  const sealed = objs.map(([dir, o]) => ({ dir, json: JSON.stringify(o), b64: seal(k, dir, o).toString('base64') }));
  fs.writeFileSync(file, JSON.stringify({ secret, room: k.room, key: k.key.toString('hex'), sealed }), { mode: 0o600 });
  console.log(`wrote ${sealed.length} messages sealed by relay-crypto.ts`);
} else if (mode === 'check') {
  const v = JSON.parse(fs.readFileSync(file, 'utf8'));
  const k = deriveKeys(v.secret);
  let fails = 0;
  v.sealed.forEach((m, i) => {
    let ok = false;
    try { ok = JSON.stringify(open(k, m.dir, Buffer.from(m.b64, 'base64'))) === JSON.stringify(JSON.parse(m.json)); } catch {}
    let wrongDir = false;
    try { open(k, m.dir === 'd2h' ? 'h2d' : 'd2h', Buffer.from(m.b64, 'base64')); } catch { wrongDir = true; }
    console.log(`${ok && wrongDir ? 'PASS' : 'FAIL'}  relay-crypto.ts opens message ${i + 1} sealed by Swift (${m.dir}, ${Buffer.from(m.b64, 'base64').length} bytes), and refuses it in the other direction`);
    if (!ok || !wrongDir) fails++;
  });
  process.exit(fails || !v.sealed.length ? 1 : 0);
} else {
  console.error('usage: node crypto-vectors.mjs make|check <file>');
  process.exit(2);
}
