// Simulated phone: runs the relay protocol end to end against a hub (normally scripts/dev-hub.ts) and checks the answers.
//   node scripts/relay-sim.ts <file containing the pairing URI>
import mqtt from 'mqtt';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { deriveKeys, open, seal } from '../src/lib/relay-crypto.ts';

const uri = new URL(fs.readFileSync(process.argv[2], 'utf8').trim());
const keys = deriveKeys(uri.searchParams.get('k')!);
const broker = uri.searchParams.get('b')!;
const dev = 'sim-' + crypto.randomBytes(4).toString('hex');
const T = (s: string) => `ah1/${keys.room}/${s}`;
const c = mqtt.connect(broker, { clientId: 'ah-dev-' + dev, clean: true });
const waiters = new Map<string, (m: any) => void>();
const events: any[] = [];
let presence: any;
let fails = 0;
const check = (name: string, ok: any, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`); if (!ok) fails++; };

c.on('message', (topic, payload) => {
  let m: any; try { m = open(keys, 'h2d', payload); } catch { console.log('undecryptable message on', topic.split('/').pop()); return; }
  if (m.t === 'hub') { presence = m; return; }
  if (m.t === 'ev') { events.push(m); return; }
  waiters.get(m.re)?.(m);
});
const req = (t: string, body: any = {}, opts: { ts?: number; multi?: (m: any) => boolean } = {}) => new Promise<any>((resolve, reject) => {
  const id = crypto.randomBytes(8).toString('hex');
  const parts: any[] = [];
  const timer = setTimeout(() => { waiters.delete(id); reject(new Error(`timeout waiting for reply to ${t}`)); }, 15000);
  waiters.set(id, (m) => {
    if (opts.multi) { parts.push(m); if (!opts.multi(m)) return; clearTimeout(timer); waiters.delete(id); resolve(parts); return; }
    clearTimeout(timer); waiters.delete(id); resolve(m);
  });
  c.publish(T('up'), seal(keys, 'd2h', { t, id, dev, ts: opts.ts ?? Date.now(), ...body }), { qos: 1 });
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const waitEv = async (pred: (e: any) => boolean, ms = 12000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const e = events.find(pred); if (e) return e; await sleep(100); } return undefined; };

c.on('connect', async () => {
  try {
    await new Promise<void>((r) => c.subscribe([T(`d/${dev}`), T('ev'), T('hub')], { qos: 1 }, () => r()));
    for (let i = 0; i < 40 && !presence; i++) await sleep(100); // retained messages of a far-away broker take a moment
    // Some public brokers (broker.emqx.io at the end of 2026) never deliver retained messages. The apps do not need them:
    // the answer to "hello" tells them the computer is there.
    if (presence) check('hub presence is retained and online', presence.online === true, `name=${presence.name}`);
    else console.log('SKIP  hub presence: this broker does not deliver retained messages');

    const st = await req('hello', { name: 'Simulator', v: 6 }, { multi: (m) => m.i === m.n - 1 });
    const threads = st.flatMap((p: any) => p.threads);
    check('state: agents + threads', st[0].agents?.length >= 4 && threads.length >= 8, `${st[0].agents?.length} agents, ${threads.length} threads`);
    const ro = threads.find((t: any) => t.id === 'c-app-1');
    check('state: Claude desktop conversation is writable, with preview', ro && ro.w === 1 && ro.la?.x?.includes('性能记录') && !ro.title.startsWith('🖥'), `title="${ro?.title}"`);

    const sub1 = threads.find((t: any) => t.id === 'a-sub-1'), sub2 = threads.find((t: any) => t.id === 'a-sub-2');
    check('state: sub-conversations point at their parent', sub1?.p === 'a-app-1' && sub2?.p === 'a-sub-1' && sub1.sub === 'Researcher' && !threads.find((t: any) => t.id === 'a-app-1').p);
    const longT = threads.find((t: any) => t.id === 'c-app-2');
    check('state: every conversation says how much is stored', longT?.n === 60 && longT.hi > 0 && typeof st[0].e === 'number' && typeof st[0].s === 'number' && !!st[0].ver, `n=${longT?.n} hub ${st[0].ver}`);
    const hist = await req('items', { agent: 'codex', thread: 'x-app-1', limit: 20 });
    const hx = hist.items.map((i: any) => i.x);
    check('items: history learned later is shown where it happened', hx[0].startsWith('更早的历史：先看') && hx[1].startsWith('更早的历史：现状') && hist.items[0].id > hist.items.at(-1).id && hist.items.every((i: any, k: number) => k === 0 || i.ts >= hist.items[k - 1].ts), `${hist.items.length} items, hi=${hist.hi}`);
    const firstNormal = hist.items[2];
    const before = await req('items', { agent: 'codex', thread: 'x-app-1', limit: 20, before: firstNormal.id });
    check('items: "before" pages by time, not by arrival', before.items.length === 2 && before.items.every((i: any) => i.x.startsWith('更早的历史')));
    const light = await req('items', { agent: 'claude', thread: 'c-app-1', limit: 20, light: 1 });
    check('items: light preload page', light.items.length > 0 && light.items.every((i: any) => i.x.length <= 1500) && light.hi > 0);
    const again = await req('hello', { name: 'Simulator', v: 6, have: { e: st[0].e, s: st[0].s } }, { multi: (m) => m.i === m.n - 1 });
    check('hello with what the phone already has: only changes come back', again[0].partial === 1 && again.flatMap((p: any) => p.threads).length < threads.length, `${again.flatMap((p: any) => p.threads).length} of ${threads.length}`);
    const si = await req('syncinfo', {});
    check('syncinfo: per-agent report', si.t === 'syncinfo' && si.agents?.length >= 4 && si.agents.every((a: any) => typeof a.threads === 'number' && typeof a.items === 'number'), JSON.stringify(si.agents?.find((a: any) => a.a === 'antigravity')));

    const page = await req('items', { agent: 'claude', thread: 'c-app-2', limit: 20 });
    check('items: newest page', page.items.length === 20 && page.more === true && page.items.at(-1).x.includes('第 59 条'));
    const older = await req('items', { agent: 'claude', thread: 'c-app-2', limit: 20, before: page.items[0].id });
    check('items: older page before cursor', older.items.length === 20 && older.items.at(-1).id < page.items[0].id);

    const sent = await req('send', { agent: 'codex', thread: 'x-hub-1', text: '手机发来的测试消息' });
    check('send: accepted into existing conversation', sent.ok && sent.threadId === 'x-hub-1');
    const live = await waitEv((e) => e.items?.some((i: any) => i.th === 'x-hub-1' && i.r === 'agent'));
    check('live: agent reply arrives as an event', !!live);
    const done = await waitEv((e) => e.done?.some((d: any) => d.th === 'x-hub-1'));
    check('live: "reply finished" announcement', !!done, done ? `"${done.done[0].x.slice(0, 24)}…"` : '');
    check('live: user message from this phone is echoed with origin phone', events.some((e) => e.items?.some((i: any) => i.th === 'x-hub-1' && i.r === 'user' && i.o === 'phone')));

    const ro2 = await req('send', { agent: 'claude', thread: 'c-app-1', text: '手机发到桌面对话' });
    const ro2Live = await waitEv((e) => e.items?.some((i: any) => i.th === 'c-app-1' && i.r === 'agent' && i.x.includes('手机发到桌面对话')));
    check('send: desktop conversation accepts the message and answers', ro2.ok === true && !ro2.queued && !!ro2Live);
    const q = await req('send', { agent: 'claude', thread: 'c-app-2', text: '电脑正忙时发的' });
    check('send: busy desktop conversation reports "queued"', q.ok === true && q.queued === 1);
    const qLive = await waitEv((e) => e.items?.some((i: any) => i.th === 'c-app-2' && i.r === 'agent' && i.x.includes('电脑正忙时发的')), 15000);
    check('send: the queued message is delivered afterwards', !!qLive);

    const nw = await req('send', { agent: 'deepseek', newThread: true, text: '开一个新对话' });
    check('send: new conversation created', nw.ok && nw.threadId && nw.threadId !== 'd-hub-1', nw.threadId);

    const rn = await req('rename', { agent: 'codex', thread: 'x-app-1', alias: '支付项目 01' });
    const rnEv = await waitEv((e) => e.threads?.some((t: any) => t.id === 'x-app-1' && t.alias === '支付项目 01'));
    check('rename: alias stored and broadcast, title untouched', rn.ok && !!rnEv && rnEv.threads.find((t: any) => t.id === 'x-app-1').title === '重构支付回调接口');

    const two = page.items.slice(-2).map((i: any) => i.id);
    const fw = await req('forward', { src: { agent: 'claude', thread: 'c-app-2' }, ids: two, dst: [{ agent: 'antigravity', thread: 'a-app-2' }, { agent: 'codex' }], note: '请看这两条' });
    check('forward: selected messages to two targets (one new conversation)', fw.ok && fw.results?.length === 2, fw.error ?? '');
    const fwItems = await req('items', { agent: 'antigravity', thread: 'a-app-2', limit: 5 });
    const fwMsg = fwItems.items.find((i: any) => i.r === 'user' && i.x.startsWith('【转发】'));
    check('forward: target received header, note and both messages', fwMsg && fwMsg.x.includes('附言：请看这两条') && fwMsg.x.includes('第 59 条') && fwMsg.x.includes('Claude「用户反馈整理（长对话）」'));
    const fwAll = await req('forward', { src: { agent: 'claude', thread: 'c-app-2' }, all: true, dst: [{ agent: 'codex', thread: 'x-hub-1' }] });
    const allItems = await req('items', { agent: 'codex', thread: 'x-hub-1', limit: 6 });
    const allMsg = allItems.items.find((i: any) => i.r === 'user' && i.x.includes('完整对话'));
    const file = allMsg?.x.match(/\n(\/.+\.md)\n/)?.[1];
    check('forward all: long history saved to a file the agents can read', fwAll.ok && file && fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('第 0 个问题'), file ?? '');

    const comp = await req('compose', { src: { agent: 'claude', thread: 'c-app-2' }, ids: two, note: '跨电脑' });
    check('compose: forward text for another computer names this computer', comp.t === 'composed' && comp.count === 2 && /来自 \S.* 上 Claude「/.test(comp.text) && comp.text.includes('附言：跨电脑'));
    const compAll = await req('compose', { src: { agent: 'claude', thread: 'c-app-2' }, all: true });
    check('compose: long history is cut to its recent part', compAll.text.length < 13000 && compAll.text.includes('已省略') && compAll.text.includes('第 59 条'));
    const pin = await req('pin', { agent: 'deepseek', thread: 'd-hub-1', on: true });
    const pinEv = await waitEv((e) => e.threads?.some((t: any) => t.id === 'd-hub-1' && t.pin > 0));
    check('pin: stored and broadcast', pin.ok && !!pinEv);
    await req('pin', { agent: 'deepseek', thread: 'd-hub-1', on: false });
    const ic = await req('icons', {});
    check('icons: reply has the right shape', ic.t === 'icons' && typeof ic.icons === 'object', `${Object.keys(ic.icons).length} icons`);
    const cfgFile = process.argv[2].replace(/pairing-uri\.txt$/, 'config.json');
    const hubCfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    const nr = await fetch(`http://127.0.0.1:${hubCfg.port}/api/notify`, { method: 'POST', headers: { authorization: `Bearer ${hubCfg.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ from: 'codex', text: '构建完成，请查看' }) });
    const nEv = await waitEv((e) => e.done?.some((d: any) => d.a === 'hub' && d.x.includes('【Codex】构建完成')));
    check('notify: an agent\'s hub_notify_phone reaches the phone', nr.status === 200 && !!nEv);
    const cmd = await req('send', { agent: 'hub', thread: 'notify', text: '@codex 从通知对话里发指令' });
    const cmdEv = await waitEv((e) => e.items?.some((i: any) => i.a === 'codex' && i.r === 'user' && i.x.includes('从通知对话里发指令')));
    check('hub conversation: "@codex …" is routed to that agent', cmd.ok && !!cmdEv);

    const op = await req('options', {});
    check('options: models and thinking efforts per agent', op.agents?.claude?.models?.length === 4 && op.agents.codex.models[0].efforts.includes('ultra') && !op.agents.deepseek);
    const nm = await req('send', { agent: 'claude', newThread: true, text: '用指定模型开新对话', model: 'opus', effort: 'high' });
    const nmEv = await waitEv((e) => e.items?.some((i: any) => i.th === nm.threadId && i.r === 'agent' && i.x.includes('模型 opus，思考 high')));
    check('new conversation uses the model and effort picked on the phone', nm.ok && !!nmEv);
    await req('send', { agent: 'claude', thread: nm.threadId, text: '第二条' });
    const nm2 = await waitEv((e) => e.items?.some((i: any) => i.th === nm.threadId && i.r === 'agent' && i.x.includes('模型 opus，思考 high）：第二条')));
    check('later messages in it keep that choice', !!nm2);
    const so = await req('setopts', { agent: 'claude', thread: nm.threadId, model: 'haiku', effort: '' });
    const soEv = await waitEv((e) => e.threads?.some((t: any) => t.id === nm.threadId && t.m === 'haiku' && t.e === ''));
    await req('send', { agent: 'claude', thread: nm.threadId, text: '第三条' });
    const nm3 = await waitEv((e) => e.items?.some((i: any) => i.th === nm.threadId && i.r === 'agent' && i.x.includes('模型 haiku，思考 默认）：第三条')));
    check('changing the model of an existing conversation applies to the next message', so.ok && !!soEv && !!nm3);

    await req('send', { agent: 'codex', thread: 'x-hub-1', text: '(测试) 删除旧对话' });
    const goneEv = await waitEv((e) => e.gone?.some((g: any) => g.id === 'x-old-1'));
    const st3 = await req('hello', { name: 'Simulator', v: 6 }, { multi: (m) => m.i === m.n - 1 });
    const part3 = await req('hello', { name: 'Simulator', v: 6, have: { e: st[0].e, s: st[0].s } }, { multi: (m) => m.i === m.n - 1 });
    check('a conversation deleted on the computer disappears from the phone', !!goneEv && !st3.flatMap((p: any) => p.threads).some((t: any) => t.id === 'x-old-1') && part3[0].gone?.some((g: any) => g.id === 'x-old-1'));

    // ---- the list sorts by the newest real message, not by when the hub last touched the conversation
    const st4 = (await req('hello', { name: 'Simulator', v: 7 }, { multi: (m) => m.i === m.n - 1 })).flatMap((p: any) => p.threads);
    check('list order: a conversation sorts by the time of its newest message', st4.filter((t: any) => t.l).every((t: any) => t.u === t.l.ts) && st4.every((t: any) => typeof t.rt === 'number'));

    // ---- a file from the phone: sent in pieces, stored on the computer, its path handed to the agent
    const fileBytes = crypto.randomBytes(300 * 1024 + 123);
    const uid = crypto.randomBytes(8).toString('hex');
    const PIECE = 120 * 1024; const nPieces = Math.ceil(fileBytes.length / PIECE);
    let up: any;
    for (let i = 0; i < nPieces; i++) {
      up = await req('upload', { uid, i, n: nPieces, name: '../报告 v2.pdf', size: fileBytes.length, data: fileBytes.subarray(i * PIECE, (i + 1) * PIECE).toString('base64') });
      if (i === 0) { const again = await req('upload', { uid, i: 0, n: nPieces, name: 'x', size: fileBytes.length, data: fileBytes.subarray(0, PIECE).toString('base64') }); check('upload: a piece sent twice is not stored twice', again.ok && again.next === 1); }
    }
    check('upload: file received whole', up?.ok && up.done === 1 && typeof up.path === 'string' && fs.existsSync(up.path) && fs.readFileSync(up.path).equals(fileBytes), up?.error ?? '');
    check('upload: stored under the hub workspace with a safe name', /\/uploads\/\d{8}\/[0-9a-f]{6}-.*报告 v2\.pdf$/.test(up?.path ?? '') && !String(up?.path).includes('..'));
    const sf = await req('send', { agent: 'codex', thread: 'x-hub-1', text: '看一下这个文件', files: [{ uid }] });
    check('send with a file: the agent is given the path', sf.ok && String(sf.text).includes(up.path) && String(sf.text).startsWith('看一下这个文件'));
    const sf2 = await req('send', { agent: 'codex', thread: 'x-hub-1', text: '', files: [{ uid: crypto.randomBytes(8).toString('hex') }] });
    check('send with a file that never arrived is refused', sf2.ok === false);
    const big = await req('upload', { uid: crypto.randomBytes(8).toString('hex'), i: 0, n: 9999, name: 'big.bin', size: 900 * 1024 * 1024, data: 'AAAA' });
    check('upload: too large is refused', big.ok === false && /上限/.test(big.error ?? ''));

    const se = await req('search', { q: '常量时间' });
    check('search', se.items?.some((i: any) => i.th === 'x-app-1'));

    // ---- the workbench: projects, tasks, review and terminals through the relay
    const rpc = async (m: string, p: any = {}) => { const parts = await req('rpc', { m, p }, { multi: (x) => x.i === x.n - 1 || x.t !== 'rpc' }); return JSON.parse(parts.sort((a: any, b: any) => a.i - b.i).map((x: any) => x.x).join('')); };
    const home = await rpc('home');
    check('workbench: overview with projects, tasks and agents', st[0].wb === 1 && home.ok && home.r.projects.length === 1 && home.r.runs.length >= 2 && home.r.agents.some((a: any) => a.id === 'codex' && a.folder), home.error ?? '');
    const pj = home.r?.projects[0]?.id;
    const race = await rpc('run.create', { kind: 'race', goal: '给购物车加一个清空按钮', project: pj, agents: ['claude', 'codex'] });
    const wbEv = await waitEv((e) => e.wb?.includes('runs'));
    let got: any; for (let i = 0; i < 60; i++) { got = (await rpc('run.get', { id: race.r?.id })).r; if (got?.end) break; await sleep(500); }
    check('workbench: a race started on the phone runs in two worktrees', race.ok && !!wbEv && got?.state === 'completed' && got.tasks.every((t: any) => t.stat?.files > 0) && new Set(got.tasks.map((t: any) => t.branch)).size === 2, JSON.stringify(got?.tasks?.map((t: any) => [t.state, t.error, t.stat])));
    const rv = await rpc('review.status', { id: got?.tasks[0].wt });
    const rf = await rpc('review.file', { id: got?.tasks[0].wt, file: rv.r?.files[0]?.p });
    check('workbench: its changes can be read line by line', rv.ok && rf.ok && rf.r.hunks[0].lines.length > 0, rv.error ?? rf.error ?? '');
    const no = await rpc('settings.set', { terminal: true });
    check('workbench: a phone cannot change what phones may do', no.ok === false && /只能在电脑上/.test(no.error), no.error);
    const tm = await rpc('terminal.open', {});
    if (tm.ok) { await rpc('terminal.write', { id: tm.r.id, text: 'echo relay-$((6*7))', keys: ['Enter'] }); let scr: any; for (let i = 0; i < 20 && !scr?.r?.text?.includes('relay-42'); i++) scr = await rpc('terminal.read', { id: tm.r.id, have: scr?.r?.v, waitMs: 1000 }); check('workbench: terminal output arrives on the phone', scr?.r?.text?.includes('relay-42')); await rpc('terminal.close', { id: tm.r.id }); }
    else console.log('SKIP  terminal:', tm.error);
    const open1 = home.r?.gates[0];
    if (open1) {
      const an = await rpc('gate.answer', { id: open1.id, answer: open1.options[0] });
      const closed = await waitEv((e) => e.attn?.some((x: any) => x.kind === 'question' && !x.open && x.x === open1.q));
      check('workbench: answering a question takes the reminder away on every phone', an.ok && !!closed && !(await rpc('gates')).r.length, an.error ?? '');
    } else console.log('SKIP  no open question');
    check('workbench: unknown method gives a readable error', /没有这个功能/.test((await rpc('nope')).error));

    const stale = await req('hello', {}, { ts: Date.now() - 20 * 60000 }).catch((e) => e);
    check('replay protection: stale request is not executed', stale?.t === 'err' && stale.code === 'clock' && typeof stale.hubTime === 'number');
    const badKey = deriveKeys(crypto.randomBytes(32).toString('base64url'));
    c.publish(T('up'), seal({ room: keys.room, key: badKey.key }, 'd2h', { t: 'send', id: 'evil', dev: 'attacker1', ts: Date.now(), agent: 'codex', thread: 'x-hub-1', text: 'INJECTED' }), { qos: 1 });
    c.publish(T('up'), seal(keys, 'h2d', { t: 'send', id: 'evil2', dev: 'attacker2', ts: Date.now(), agent: 'codex', thread: 'x-hub-1', text: 'REFLECTED' }), { qos: 1 });
    await sleep(2500);
    const after = await req('items', { agent: 'codex', thread: 'x-hub-1', limit: 30 });
    check('authentication: wrong-key and wrong-direction messages are ignored', !after.items.some((i: any) => /INJECTED|REFLECTED/.test(i.x)));
  } catch (e) { check('run completed', false, (e as Error).message); }
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
  c.end(); process.exit(fails ? 1 : 0);
});
