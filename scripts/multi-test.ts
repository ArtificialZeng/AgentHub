// Many-to-many pairing check: two throw-away hubs ("computers") and two simulated phones, every phone paired with
// both computers. Nothing real is touched (fake agents, scratch data directories).
//   node scripts/multi-test.ts <scratch dir>
import mqtt from 'mqtt';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { deriveKeys, open, seal } from '../src/lib/relay-crypto.ts';

const root = process.argv[2];
if (!root) { console.error('usage: node scripts/multi-test.ts <scratch dir>'); process.exit(1); }
let fails = 0;
const check = (name: string, ok: any, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`); if (!ok) fails++; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const hubs = ['A', 'B'].map((n, i) => {
  const dir = path.join(root, `hub-${n}`);
  fs.mkdirSync(dir, { recursive: true });
  const child = spawn(process.execPath, ['scripts/dev-hub.ts'], { env: { ...process.env, AGENTHUB_DATA: dir, DEV_PORT: String(7821 + i), DEV_NAME: `电脑 ${n}` }, stdio: 'ignore' });
  return { name: `电脑 ${n}`, dir, child, port: 7821 + i };
});
const stopHubs = () => { for (const h of hubs) try { h.child.kill(); } catch {} };
process.on('exit', stopHubs);

class Link { // one phone's connection to one computer
  events: any[] = []; waiters = new Map<string, (m: any) => void>(); c: mqtt.MqttClient; keys: ReturnType<typeof deriveKeys>;
  dev: string;
  constructor(dev: string, uriFile: string) {
    this.dev = dev;
    const uri = new URL(fs.readFileSync(uriFile, 'utf8').trim());
    this.keys = deriveKeys(uri.searchParams.get('k')!);
    this.c = mqtt.connect(uri.searchParams.get('b')!, { clientId: `ah-dev-${dev}-${crypto.randomBytes(3).toString('hex')}`, clean: true });
    this.c.on('message', (_t, payload) => {
      let m: any; try { m = open(this.keys, 'h2d', payload); } catch { return; }
      if (m.t === 'ev') this.events.push(m); else if (m.re) this.waiters.get(m.re)?.(m);
    });
  }
  ready() { return new Promise<void>((res) => { this.c.on('connect', () => { this.c.subscribe([`ah1/${this.keys.room}/d/${this.dev}`, `ah1/${this.keys.room}/ev`], { qos: 1 }, () => res()); }); }); }
  req(t: string, body: any = {}, multi = false) {
    return new Promise<any>((resolve, reject) => {
      const id = crypto.randomBytes(8).toString('hex'); const parts: any[] = [];
      const timer = setTimeout(() => { this.waiters.delete(id); reject(new Error(`timeout: ${t}`)); }, 15000);
      this.waiters.set(id, (m) => { if (multi) { parts.push(m); if (m.i !== m.n - 1) return; } clearTimeout(timer); this.waiters.delete(id); resolve(multi ? parts : m); });
      this.c.publish(`ah1/${this.keys.room}/up`, seal(this.keys, 'd2h', { t, id, dev: this.dev, ts: Date.now(), ...body }), { qos: 1 });
    });
  }
  async waitEv(pred: (e: any) => boolean, ms = 12000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { const e = this.events.find(pred); if (e) return e; await sleep(100); } return undefined; }
}

try {
  for (let i = 0; i < 80 && !hubs.every((h) => fs.existsSync(path.join(h.dir, 'pairing-uri.txt'))); i++) await sleep(250);
  await sleep(2500); // let both hubs reach the relay
  const phones = ['手机一', '手机二'].map((name) => ({ name, dev: 'multi-' + crypto.randomBytes(4).toString('hex'), links: [] as Link[] }));
  for (const p of phones) { p.links = hubs.map((h) => new Link(p.dev, path.join(h.dir, 'pairing-uri.txt'))); await Promise.all(p.links.map((l) => l.ready())); }
  const [p1, p2] = phones;

  // every phone gets the full picture from every computer
  for (const p of phones) for (const [i, l] of p.links.entries()) {
    const st = await l.req('hello', { name: p.name, v: 7 }, true);
    check(`${p.name} ← ${hubs[i].name}: conversations and agents`, st[0].hubName === hubs[i].name && st.flatMap((x: any) => x.threads).length > 5 && st[0].agents.length >= 3, `${st.flatMap((x: any) => x.threads).length} 个对话`);
  }
  // one computer, two phones: what one phone sends, the other sees — the message and the agent's reply
  const text1 = '手机一发给电脑A ' + crypto.randomBytes(3).toString('hex');
  const ack1 = await p1.links[0].req('send', { agent: 'codex', thread: 'x-hub-1', text: text1 });
  const seenBy2 = await p2.links[0].waitEv((e) => e.items?.some((it: any) => it.r === 'user' && it.x === text1));
  const replyBy2 = await p2.links[0].waitEv((e) => e.items?.some((it: any) => it.r === 'agent' && String(it.x).includes(text1)));
  check('电脑A：手机一发的消息，手机二实时看到（消息和回复）', ack1.ok && !!seenBy2 && !!replyBy2);
  check('电脑B 上没有出现这条消息（两台电脑互不串）', !p1.links[1].events.some((e) => JSON.stringify(e).includes(text1)) && !p2.links[1].events.some((e) => JSON.stringify(e).includes(text1)));
  // one phone, two computers: the same phone talks to the other computer
  const text2 = '手机二发给电脑B ' + crypto.randomBytes(3).toString('hex');
  const ack2 = await p2.links[1].req('send', { agent: 'claude', thread: '', newThread: true, text: text2 });
  const seenBy1 = await p1.links[1].waitEv((e) => e.threads?.some((t: any) => t.id === ack2.threadId));
  check('电脑B：手机二新建的对话，手机一实时看到', ack2.ok && !!ack2.threadId && !!seenBy1);
  // changes made on one phone hold for the other (they are stored on the computer)
  await p2.links[0].req('rename', { agent: 'codex', thread: 'x-hub-1', alias: '多对多测试' });
  const renamed = await p1.links[0].waitEv((e) => e.threads?.some((t: any) => t.id === 'x-hub-1' && t.alias === '多对多测试'));
  check('电脑A：手机二改的对话名，手机一也跟着变', !!renamed);
  // each computer knows both phones
  for (const h of hubs) {
    const cfg = JSON.parse(fs.readFileSync(path.join(h.dir, 'config.json'), 'utf8'));
    const r = await (await fetch(`http://127.0.0.1:${h.port}/api/relay`, { headers: { authorization: `Bearer ${cfg.token}` } })).json();
    check(`${h.name} 的已配对设备里有两部手机`, phones.every((p) => r.devices.some((d: any) => d.name === p.name)), r.devices.map((d: any) => d.name).join('、'));
  }
  // one phone leaving does not affect the other
  await p1.links[0].req('bye').catch(() => {});
  await sleep(800);
  const still = await p2.links[0].req('items', { agent: 'codex', thread: 'x-hub-1', limit: 5 });
  check('手机一解除配对后，手机二照常使用', still.t === 'items' && still.items.length > 0);
  for (const p of phones) for (const l of p.links) l.c.end();
} catch (e) { check('run completed', false, (e as Error).message); }
stopHubs();
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
