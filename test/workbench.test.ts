import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { repo, sh, sleep, tmp, until } from './helpers.ts';
import type { SendRequest } from '../src/lib/types.ts';

const { loadConfig } = await import('../src/lib/config.ts');
const { Adapter } = await import('../src/adapters/base.ts');
const { addItem, bus, getThread, upsertThread } = await import('../src/lib/store.ts');
const { Router } = await import('../src/router.ts');
const { Workbench } = await import('../src/workbench/index.ts');
const { nextTime } = await import('../src/workbench/automations.ts');
const { parseHunks, ref, slug } = await import('../src/workbench/git.ts');
const { lastJson } = await import('../src/workbench/orchestrator.ts');

type Act = (req: SendRequest, cwd: string) => string | Promise<string>;
class Fake extends Adapter {
  readonly id: string; readonly label: string; readonly readVia = 'fake'; readonly writeVia = 'fake'; readonly takesFolder: boolean;
  act: Act = () => 'done'; seen: SendRequest[] = []; stopped: string[] = []; n = 0; delay = 30;
  constructor(id: string, folder = true) { super(); this.id = id; this.label = id.toUpperCase(); this.takesFolder = folder; }
  async start() { this.setStatus('idle'); }
  async send(req: SendRequest) {
    this.seen.push(req);
    const id = req.threadId ?? `${this.id}-${++this.n}`;
    if (!req.threadId) upsertThread({ agent: this.id, id, title: req.title ?? '', owner: 'hub', updatedAt: Date.now(), cwd: req.cwd });
    addItem({ agent: this.id, threadId: id, role: 'user', text: req.text, ts: Date.now() });
    setTimeout(async () => { let ok = true, text: string; try { text = await this.act(req, getThread(this.id, id)?.cwd ?? ''); } catch (e) { ok = false; text = (e as Error).message; } this.turnDone({ threadId: id, finalText: text, ok }); }, this.delay);
    return { threadId: id };
  }
  async interrupt(t: string) { this.stopped.push(t); return true; }
}

const cfg = loadConfig(); cfg.workbench.maxParallel = 2;
const a = new Fake('aa'), b = new Fake('bb'), chat = new Fake('chat', false);
const router = new Router(new Map([a, b, chat].map((x) => [x.id, x as any])), () => 'aa');
const wb = new Workbench(cfg, router);
wb.tasks.start();
const call = (m: string, p: any = {}, via: 'local' | 'phone' | 'agent' = 'phone', who?: string) => wb.rpc.call(m, p, { via, who });
const dir = repo();
const project = await call('project.add', { path: dir });
const run = (id: string) => call('run.get', { id });
const over = (id: string) => until(async () => { const r = await run(id); return !['running', 'planning'].includes(r.state) && r; }, `run ${id}`);
after(async () => { for (const t of await wb.terminals.list()) await wb.terminals.close(t.id); setTimeout(() => process.exit(), 50).unref(); });

test('project: main checkout found from a subfolder, base detected, added once', async () => {
  assert.equal(project.base, 'main'); assert.equal(project.path, dir);
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  assert.equal((await call('project.add', { path: path.join(dir, 'sub') })).id, project.id);
  await assert.rejects(call('project.add', { path: tmp }), /不是 git 仓库/);
  await assert.rejects(call('project.add', { path: 'relative' }), /完整路径/);
});

test('worktree: own branch and folder, ignored files brought over, listed, removed', async () => {
  fs.writeFileSync(path.join(dir, 'secret.env'), 'KEY=1'); fs.mkdirSync(path.join(dir, 'cache'), { recursive: true }); fs.writeFileSync(path.join(dir, 'cache/x'), 'x');
  fs.writeFileSync(path.join(dir, '.worktreeinclude'), 'secret.env\n'); sh(dir, 'add', '-A'); sh(dir, 'commit', '-qm', 'include');
  await call('project.update', { id: project.id, share: ['cache', '../outside'] });
  const { id } = await call('worktree.create', { project: project.id, title: 'Fix the Login bug!' });
  const w = await wb.worktrees.find(id);
  assert.equal(w.branch, 'agenthub/fix-the-login-bug');
  assert.equal(fs.readFileSync(path.join(w.path, 'secret.env'), 'utf8'), 'KEY=1'); assert.ok(fs.existsSync(path.join(w.path, 'cache/x')));
  assert.equal(sh(w.path, 'status', '--porcelain'), '');
  const [p] = await call('worktrees', { project: project.id });
  assert.deepEqual(p.share, ['cache']); assert.equal(p.worktrees.length, 2); assert.equal(p.worktrees[0].main, true);
  const same = await call('worktree.create', { project: project.id, title: 'Fix the Login bug!' });
  assert.notEqual(same.id, id);
  fs.writeFileSync(path.join(w.path, 'new.txt'), 'x');
  await assert.rejects(call('worktree.remove', { id }), /1 个文件没有提交/);
  await call('worktree.remove', { id, force: true }); await call('worktree.remove', { id: same.id });
  assert.equal(fs.existsSync(w.path), false); assert.equal(sh(dir, 'branch', '--list', 'agenthub/*'), '');
  await assert.rejects(call('worktree.remove', { id: p.worktrees[0].id }), /项目本身/);
});

test('race: isolated worktrees, stats, judge, winner merged, loser cleared', async () => {
  a.act = (_r, cwd) => { fs.writeFileSync(path.join(cwd, 'feature.txt'), 'from a\n'); return 'A did it'; };
  b.act = (_r, cwd) => { assert.equal(fs.existsSync(path.join(cwd, 'feature.txt')), false, 'must not see the other one'); fs.writeFileSync(path.join(cwd, 'feature.txt'), 'from b\nmore\n'); return 'B did it'; };
  const { id } = await call('run.create', { kind: 'race', goal: 'Add feature.txt', project: project.id, agents: ['aa', { agent: 'bb', model: 'm1' }] });
  const r = await over(id);
  assert.equal(r.state, 'completed'); assert.deepEqual(r.tasks.map((t: any) => t.stat), [{ files: 1, add: 1, del: 0 }, { files: 1, add: 2, del: 0 }]);
  assert.equal(b.seen.at(-1)!.model, 'm1'); assert.equal(b.seen.at(-1)!.background, true); assert.match(b.seen.at(-1)!.text, /own git worktree/);
  a.act = () => 'B is better.\n```json\n{"winner": 2, "reason": "complete"}\n```';
  await call('run.judge', { id, agent: 'aa' });
  const j = await until(async () => { const x = await run(id); return x.judge?.state === 'done' && x; }, 'verdict');
  assert.match(a.seen.at(-1)!.text, /from a[\s\S]*from b/); assert.equal(j.judge.pick, r.tasks[1].id); assert.equal(j.judge.text, 'B is better.\n\ncomplete');
  const o = await call('run.pick', { task: r.tasks[1].id, clean: true });
  assert.equal(o.into, 'main'); assert.equal(fs.readFileSync(path.join(dir, 'feature.txt'), 'utf8'), 'from b\nmore\n');
  assert.deepEqual(o.kept, ['agenthub/' + r.tasks[0].branch.split('/')[1]], 'the unmerged branch of the other entry is kept');
  assert.equal(sh(dir, 'worktree', 'list').split('\n').length, 1);
});

test('plan: proposed by an agent, waits for approval, runs in order with the earlier work present', async () => {
  a.act = (req, cwd) => {
    if (req.text.startsWith('You are the planner')) return 'Here:\n```json\n{"tasks":[{"id":"x","title":"Base","spec":"make base","agent":"aa","deps":[]},{"id":"y","title":"Other","spec":"make other","agent":"bb","deps":[]},{"id":"z","title":"Join","spec":"join","agent":"nobody","deps":["x","y"]}]}\n```';
    if (req.text.includes('] Base')) { fs.writeFileSync(path.join(cwd, 'base.txt'), '1\n'); return 'base ready'; }
    assert.ok(fs.existsSync(path.join(cwd, 'base.txt')) && fs.existsSync(path.join(cwd, 'other.txt')), 'sees the work of both dependencies');
    assert.match(req.text, /base ready[\s\S]*other ready/); return 'joined';
  };
  b.act = (_r, cwd) => { fs.writeFileSync(path.join(cwd, 'other.txt'), '2\n'); return 'other ready'; };
  const { id } = await call('run.create', { kind: 'plan', goal: 'Build it', project: project.id, agents: ['aa', 'bb'] });
  const p = await until(async () => { const x = await run(id); return x.state === 'review' && x; }, 'plan');
  assert.equal(p.tasks.length, 3); assert.equal(p.tasks[2].agent, 'aa', 'unknown agent replaced by the planner'); assert.equal(p.tasks[2].deps.length, 2);
  await assert.rejects(call('run.approve', { id }, 'agent', 'aa'), /not available/);
  await call('run.approve', { id });
  const r = await over(id);
  assert.equal(r.state, 'completed', JSON.stringify(r.tasks.map((t: any) => t.error)));
  assert.equal(r.tasks[2].stat.files, 0, 'only its own changes are counted, not those of the tasks before it');
  const m = await call('worktree.merge', { id: r.tasks[2].wt });
  assert.equal(m.into, 'main'); assert.ok(fs.existsSync(path.join(dir, 'base.txt')) && fs.existsSync(path.join(dir, 'other.txt')));
});

test('failed task blocks what depends on it; retry goes on in the same conversation and unblocks', async () => {
  let fail = true;
  a.act = (req) => { if (req.text.startsWith('You are the planner')) return '{"tasks":[{"id":1,"title":"One","spec":"s","agent":"bb"},{"id":2,"title":"Two","spec":"s","agent":"bb","deps":[1]}]}'; return 'ok'; };
  b.act = () => { if (fail) throw new Error('boom'); return 'fine'; };
  const { id } = await call('run.create', { kind: 'plan', goal: 'g', project: project.id, agents: ['aa'] });
  await until(async () => (await run(id)).state === 'review', 'plan'); await call('run.approve', { id });
  const r = await over(id);
  assert.equal(r.state, 'failed'); assert.deepEqual(r.tasks.map((t: any) => t.state), ['failed', 'blocked']); assert.equal(r.tasks[0].error, 'boom');
  fail = false; const before = b.n;
  await call('task.retry', { id: r.tasks[0].id, text: 'try the other way' });
  const r2 = await over(id);
  assert.equal(r2.state, 'completed'); assert.equal(b.n, before + 1, 'only the second task opened a new conversation'); assert.ok(b.seen.some((s) => s.text.startsWith('try the other way') && s.threadId === r.tasks[0].thread));
});

test('limits: parallel tasks, chat-only agents, stop', async () => {
  await assert.rejects(call('run.create', { kind: 'single', goal: 'x', project: project.id, agents: ['chat'] }), /不能指定工作目录/);
  chat.act = () => 'hi'; assert.equal((await over((await call('run.create', { goal: 'say hi', agents: ['chat'] })).id)).tasks[0].result, 'hi');
  a.delay = 60000; const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await call('run.create', { goal: `long ${i}`, agents: ['aa'] })).id);
  await sleep(150);
  assert.deepEqual((await Promise.all(ids.map(run))).map((r) => r.tasks[0].state), ['running', 'running', 'pending']);
  for (const id of ids.toReversed()) await call('run.stop', { id });
  assert.equal(a.stopped.length, 2); assert.equal((await run(ids[2])).state, 'cancelled'); a.delay = 30;
});

test('review: hunks with line numbers, notes sent as one message, commit, safe file access', async () => {
  const { id } = await call('worktree.create', { project: project.id, title: 'review me' });
  const w = await wb.worktrees.find(id);
  const lines = fs.readFileSync(path.join(w.path, 'app.txt'), 'utf8').split('\n'); lines[9] = 'changed ten'; fs.writeFileSync(path.join(w.path, 'app.txt'), lines.join('\n'));
  fs.writeFileSync(path.join(w.path, '名字 with space.txt'), 'neu\n');
  sh(w.path, 'mv', '.worktreeinclude', '.renamed');
  const s = await call('review.status', { id });
  assert.deepEqual(s.files.map((f: any) => [f.p, f.s, f.add, f.del]), [['.renamed', 'R', 0, 0], ['app.txt', 'M', 1, 1], ['名字 with space.txt', '?', 1, 0]]);
  const f = await call('review.file', { id, file: 'app.txt' });
  assert.deepEqual(f.hunks[0].lines.filter((l: any) => l.t !== ' '), [{ t: '-', o: 10, x: 'line 10' }, { t: '+', n: 10, x: 'changed ten' }]);
  assert.equal((await call('review.file', { id, file: '名字 with space.txt' })).hunks[0].lines[0].x, 'neu');
  await call('note.add', { wt: id, file: 'app.txt', line: 10, side: 'new', code: 'changed ten', text: 'say why' });
  await assert.rejects(call('note.send', { wt: id }), /还没有 agent/);
  const sent = await call('note.send', { wt: id, agent: 'bb' });
  assert.equal(sent.count, 1); assert.match(b.seen.at(-1)!.text, /app\.txt:10\n   > changed ten\n   say why/); assert.equal(b.seen.at(-1)!.cwd, w.path);
  assert.ok((await call('review.status', { id })).notes[0].sent);
  await call('git.commit', { id, message: 'my change' }); assert.equal(sh(w.path, 'log', '-1', '--format=%s'), 'my change');
  await assert.rejects(call('git.commit', { id, message: 'again' }), /没有需要提交/); await assert.rejects(call('git.push', { id }), /没有设置远程/);
  await assert.rejects(call('git.push', { id }, 'agent', 'aa'), /not available/);
  assert.equal((await call('files.read', { id, path: 'app.txt' })).text.split('\n')[9], 'changed ten');
  fs.symlinkSync(tmp, path.join(w.path, 'link'));
  for (const p of ['../..', 'link', 'link/gitconfig', '/etc/passwd', '.git']) await assert.rejects(call('files.read', { id, path: p }), /只能查看|\.git|不是一个文件|ENOENT/, p);
  assert.ok((await call('files.ls', { id, path: '' })).items.some((x: any) => x.name === 'app.txt'));
});

test('merge conflict leaves everything as it was', async () => {
  const { id } = await call('worktree.create', { project: project.id, title: 'conflict' }); const w = await wb.worktrees.find(id);
  fs.writeFileSync(path.join(w.path, 'app.txt'), 'theirs\n'); fs.writeFileSync(path.join(dir, 'app.txt'), 'ours\n'); sh(dir, 'commit', '-qam', 'ours');
  const head = sh(dir, 'rev-parse', 'HEAD');
  await assert.rejects(call('worktree.merge', { id }), /有冲突，没有合并：\napp\.txt/);
  assert.equal(sh(dir, 'rev-parse', 'HEAD'), head); assert.equal(sh(dir, 'status', '--porcelain', '-uno'), '');
  sh(dir, 'checkout', '-q', '-b', 'elsewhere'); // the target is not checked out: merged without touching a folder
  await assert.rejects(call('worktree.merge', { id }), /有冲突/);
  fs.writeFileSync(path.join(w.path, 'app.txt'), 'line 1\n'); sh(w.path, 'checkout', '-q', 'main~1', '--', 'app.txt'); fs.writeFileSync(path.join(w.path, 'only.txt'), '1');
  assert.equal((await call('worktree.merge', { id })).into, 'main'); assert.equal(sh(dir, 'show', 'main:only.txt'), '1'); assert.equal(sh(dir, 'show', 'main:app.txt'), 'ours');
  sh(dir, 'checkout', '-q', 'main');
});

test('question to the human: attention raised, answered from the phone, late answer arrives as a message', async () => {
  let attn: any; bus.once('attention', (x) => { attn = x; });
  const p = call('gate.ask', { question: 'Which database?', options: ['Postgres', 'SQLite'], waitSec: 5 }, 'agent', 'aa');
  const g = await until(async () => (await call('gates'))[0], 'question');
  assert.equal(attn.kind, 'question'); assert.deepEqual(g.options, ['Postgres', 'SQLite']);
  await call('gate.answer', { id: g.id, answer: 'SQLite' });
  assert.deepEqual(await p, { id: g.id, answered: true, answer: 'SQLite' }); assert.equal((await call('gates')).length, 0);
  await assert.rejects(call('gate.answer', { id: g.id, answer: 'x' }), /已经回答/);
});

test('phones get no shell until it is allowed at the computer', async () => {
  await assert.rejects(call('terminal.open', {}), /还没有开启/); await assert.rejects(call('settings.set', { terminal: true }), /只能在电脑上改/);
  await assert.rejects(call('project.update', { id: project.id, setup: 'touch x' }), /只能在电脑上/); await assert.rejects(call('terminals', {}, 'agent'), /not available/);
});

test('terminal: type, read the screen, keys, close', { skip: wb.terminals.unavailable() || false }, async () => {
  await call('settings.set', { terminal: true }, 'local');
  const { id } = await call('terminal.open', { cols: 60, rows: 10 });
  await call('terminal.write', { id, text: 'echo $((40+2))-中文', keys: ['Enter'] });
  const s = await until(async () => { const x = await call('terminal.read', { id }); return x.text.includes('42-中文') && x; }, 'output');
  assert.equal(s.cols, 60); const again = await call('terminal.read', { id, have: s.v }); assert.ok(again.same || again.v !== s.v);
  await assert.rejects(call('terminal.write', { id, keys: ['kill-server'] }), /不支持的按键/); await assert.rejects(call('terminal.read', { id: 'main; kill' }), /已经关闭/);
  assert.equal((await call('terminals')).list.length, 1); await call('terminal.close', { id }); assert.equal((await call('terminals')).list.length, 0);
});

test('schedule: next time, conversation reuse', async () => {
  const at = (s: string) => new Date(s).getTime();
  assert.equal(nextTime('0 9 * * 1-5', at('2026-12-25T10:00:00')), at('2026-12-28T09:00:00')); // Friday -> Monday
  assert.equal(nextTime('*/15 * * * *', at('2026-12-27T10:07:30')), at('2026-12-27T10:15:00'));
  assert.equal(nextTime('0 0 29 2 *', at('2026-12-27T00:00:00')), at('2028-02-29T00:00:00')); assert.equal(nextTime('0 0 31 2 *'), undefined);
  for (const bad of ['* * * *', '61 * * * *', 'a * * * *', '*/0 * * * *']) assert.throws(() => nextTime(bad), bad);
  const x = await call('automation.save', { title: 'Morning', prompt: 'Summarise', agent: 'aa', cron: '0 9 * * *', reuse: true });
  assert.ok(x.next > Date.now());
  const one = await call('automation.run', { id: x.id }); const two = await call('automation.run', { id: x.id }); assert.equal(one.thread, two.thread);
  const [y] = await call('automations'); assert.equal(y.runs.length, 2); assert.equal((await call('automation.save', { id: x.id, on: false })).next, undefined);
});

test('usage: repeated lines are counted once, later reads only add what is new', async () => {
  const root = path.join(tmp, 'usage'); fs.mkdirSync(path.join(root, 'c'), { recursive: true }); fs.mkdirSync(path.join(root, 'x'), { recursive: true });
  const ts = new Date().toISOString(); const c = path.join(root, 'c/s.jsonl');
  const line = (id: string, out: number) => JSON.stringify({ type: 'assistant', timestamp: ts, message: { id, model: 'opus', usage: { input_tokens: 10, output_tokens: out, cache_read_input_tokens: 5 } } }) + '\n';
  fs.writeFileSync(c, line('m1', 1) + line('m1', 7) + '{"broken\n' + line('m2', 3));
  const tc = (total: number, inp: number) => JSON.stringify({ type: 'event_msg', timestamp: ts, payload: { type: 'token_count', info: { total_token_usage: { total_tokens: total }, last_token_usage: { input_tokens: inp, cached_input_tokens: 4, output_tokens: 2 } } } }) + '\n';
  fs.writeFileSync(path.join(root, 'x/r.jsonl'), JSON.stringify({ type: 'turn_context', payload: { model: 'gpt' } }) + '\n' + tc(12, 10) + tc(12, 10) + tc(30, 16));
  const roots = { claude: path.join(root, 'c'), codex: path.join(root, 'x') };
  await wb.usage.scan(roots); await wb.usage.scan(roots);
  let u = await call('usage'); const pick = (ag: string) => { const r = u.rows.find((x: any) => x.a === ag); return [r.m, r.in, r.out, r.cr, r.n]; };
  assert.deepEqual(pick('claude'), ['opus', 20, 10, 10, 2]); assert.deepEqual(pick('codex'), ['gpt', 18, 4, 8, 2]);
  fs.appendFileSync(c, line('m2', 9)); await wb.usage.scan(roots); u = await call('usage'); assert.deepEqual(pick('claude'), ['opus', 20, 16, 10, 2]);
});

test('names from outside are checked before they reach git', () => {
  for (const bad of ['--upload-pack=x', 'a..b', 'a b', 'x~1', 'a@{1}', '', 'a\nb', 'x.lock']) assert.throws(() => ref(bad), bad);
  assert.equal(ref('feature/x-1'), 'feature/x-1'); assert.equal(slug('Fix: Ünïcode & 中文 Title'), 'fix-u-ni-code-title');
  assert.equal(parseHunks('Binary files a and b differ').binary, true); assert.deepEqual(lastJson('x ```json\n{"a":1}\n``` y'), { a: 1 }); assert.equal(lastJson('no'), undefined);
});
