// Looking at what an agent changed, telling it what to improve line by line, and shipping the result.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { cli } from '../lib/platform.ts';
import { need } from '../rpc.ts';
import type { Router } from '../router.ts';
import type { Origin } from '../lib/types.ts';
import { changed, Collection, newId } from './db.ts';
import { git, gitTry, parseHunks, type DiffLine } from './git.ts';
import { inside, real, type Worktrees } from './worktrees.ts';

/** A remark on a line of the diff. They are collected and go to the agent together. */
export interface Note { id: string; wt: string; file: string; line: number; side: 'new' | 'old'; code: string; text: string; at: number; sent?: number }
interface FileChange { p: string; from?: string; s: string; add: number; del: number; bin?: 1 }
const UNTRACKED_MAX = 400;

export class Review {
  readonly notes = new Collection<Note>('note', 'review');
  private wts: Worktrees; private router: Router;
  constructor(wts: Worktrees, router: Router) { this.wts = wts; this.router = router; }

  /** The commit a worktree's changes are measured from: where its branch left the base (for the main checkout: HEAD). */
  private async from(w: Awaited<ReturnType<Worktrees['find']>>) { return w.main ? 'HEAD' : w.meta?.from || (await gitTry(w.path, ['merge-base', '--end-of-options', w.base, 'HEAD'])) || 'HEAD'; }

  private async files(dir: string, from: string): Promise<FileChange[]> {
    const [num, names, un] = await Promise.all([
      git(dir, ['diff', '--no-ext-diff', '--no-textconv', '--numstat', '-z', '-M', from, '--']),
      git(dir, ['diff', '--no-ext-diff', '--no-textconv', '--name-status', '-z', '-M', from, '--']),
      git(dir, ['ls-files', '-z', '--others', '--exclude-standard']),
    ]);
    const stat = new Map<string, { add: number; del: number; bin: boolean }>();
    const a = num.split('\0');
    for (let i = 0; i < a.length; i++) {
      const m = a[i].match(/^(-|\d+)\t(-|\d+)\t(.*)$/s); if (!m) continue;
      const p = m[3] || a[(i += 2)]; // a rename puts both names in the next two fields
      stat.set(p, { add: Number(m[1]) || 0, del: Number(m[2]) || 0, bin: m[1] === '-' });
    }
    const out: FileChange[] = [];
    const b = names.split('\0');
    for (let i = 0; i + 1 < b.length; i += 2) {
      const s = b[i][0]; let p = b[i + 1], from: string | undefined;
      if (s === 'R' || s === 'C') { from = p; p = b[i + 2]; i++; }
      const x = stat.get(p);
      out.push({ p, from, s, add: x?.add ?? 0, del: x?.del ?? 0, ...(x?.bin ? { bin: 1 as const } : {}) });
    }
    for (const p of un.split('\0').filter(Boolean).slice(0, UNTRACKED_MAX)) {
      let add = 0, bin = false;
      try { const f = path.join(dir, p), st = fs.lstatSync(f); if (st.isFile() && st.size < 1e6) { const buf = fs.readFileSync(f); bin = buf.subarray(0, 8000).includes(0); if (!bin) { for (const c of buf) if (c === 10) add++; if (buf.length && buf[buf.length - 1] !== 10) add++; } } else bin = true; } catch { continue; }
      out.push({ p, s: '?', add, del: 0, ...(bin ? { bin: 1 as const } : {}) });
    }
    return out.sort((x, y) => x.p.localeCompare(y.p));
  }

  async stat(dir: string, from: string) { const f = await this.files(dir, from); return { files: f.length, add: f.reduce((n, x) => n + x.add, 0), del: f.reduce((n, x) => n + x.del, 0) }; }
  async statOf(id: string) { const w = await this.wts.find(id); return this.stat(w.path, await this.from(w)); }

  async status(id: string) {
    const w = await this.wts.find(id);
    const from = await this.from(w);
    const [files, dirty, up, remote, log] = await Promise.all([
      this.files(w.path, from), git(w.path, ['status', '--porcelain']), gitTry(w.path, ['rev-list', '--left-right', '--count', '@{upstream}...HEAD']), gitTry(w.path, ['remote']),
      w.main ? '' : gitTry(w.path, ['log', '--format=%h%x09%ct%x09%s', '-n', '30', `${from}..HEAD`]),
    ]);
    const notes = this.notes.all().filter((n) => n.wt === id);
    return {
      id, title: w.main ? w.project.name : w.meta?.title ?? w.branch, project: w.project.name, projectId: w.project.id, branch: w.branch, base: w.main ? '' : w.base, main: w.main, mine: !!w.meta,
      files: files.slice(0, 500), total: files.length, dirty: dirty.trim() ? dirty.trim().split('\n').length : 0,
      remote: !!remote, unpushed: up ? Number(up.split(/\s+/)[1]) : -1, pr: w.meta?.pr, setup: w.meta?.setup, runId: w.meta?.runId, taskId: w.meta?.taskId,
      commits: log.split('\n').filter(Boolean).map((l) => { const [h, t, ...s] = l.split('\t'); return { h, ts: Number(t) * 1000, x: s.join('\t').slice(0, 160) }; }),
      threads: this.wts.threadsIn(w.path).slice(0, 10).map((t) => ({ agent: t.agent, id: t.id, title: t.alias || t.title, st: t.status ?? '' })),
      notes: notes.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line),
    };
  }

  async file(id: string, file: string) {
    const w = await this.wts.find(id);
    const p = need(file, '文件名');
    const from = await this.from(w);
    const list = await this.files(w.path, from);
    const f = list.find((x) => x.p === p);
    if (!f) throw new Error('这个文件没有改动（可能刚刚被改回去了）');
    if (f.s === '?') {
      if (f.bin) return { file: p, s: f.s, binary: true, cut: false, hunks: [] };
      const lines = fs.readFileSync(path.join(w.path, p), 'utf8').split('\n'); if (lines.at(-1) === '') lines.pop();
      return { file: p, s: f.s, binary: false, cut: lines.length > 4000, hunks: [{ h: '新文件', lines: lines.slice(0, 4000).map((x, i): DiffLine => ({ t: '+', n: i + 1, x: x.slice(0, 2000) })) }] };
    }
    const d = await git(w.path, ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '-U3', '-M', from, '--', ...(f.from ? [f.from] : []), p]);
    return { file: p, s: f.s, from: f.from, ...parseHunks(d) };
  }

  /** The whole change as text (for an agent that reviews it). */
  async patch(id: string, max = 60000) {
    const w = await this.wts.find(id);
    const from = await this.from(w);
    let out = await git(w.path, ['diff', '--no-ext-diff', '--no-textconv', '-M', from, '--']);
    for (const f of await this.files(w.path, from)) if (f.s === '?' && !f.bin) { try { out += `\n--- /dev/null\n+++ b/${f.p}\n${fs.readFileSync(path.join(w.path, f.p), 'utf8').split('\n').map((l) => '+' + l).join('\n')}\n`; } catch {} }
    return out.length > max ? out.slice(0, max) + `\n… (${out.length - max} more characters cut)` : out;
  }

  // ---------- line comments ----------
  addNote(p: any): Note {
    const line = Number(p.line);
    if (!(line >= 0)) throw new Error('缺少行号');
    return this.notes.put({ id: newId(), wt: need(p.wt, '工作区'), file: need(p.file, '文件名'), line, side: p.side === 'old' ? 'old' : 'new', code: String(p.code ?? '').slice(0, 300), text: need(p.text, '批注内容').slice(0, 4000), at: Date.now() });
  }
  delNote(id: string) { this.notes.del(id); }

  /** All open remarks go to the agent as one message, each with its file and line. */
  async sendNotes(p: { wt: string; agent?: string; thread?: string; note?: string }, origin: Origin) {
    const w = await this.wts.find(p.wt);
    const list = this.notes.all().filter((n) => n.wt === p.wt && !n.sent).sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
    if (!list.length && !p.note?.trim()) throw new Error('还没有批注');
    const last = this.wts.threadsIn(w.path)[0];
    const agent = p.agent || last?.agent; const thread = p.agent ? p.thread : last?.id;
    if (!agent) throw new Error('这个工作区里还没有 agent，请选择发给谁');
    const text = [`Review comments on your changes in ${w.path} (branch ${w.branch}). Address every one of them, then summarise what you changed for each. Reply in the language of the comments.`,
      ...(p.note?.trim() ? [p.note.trim()] : []),
      ...list.map((n, i) => `${i + 1}. ${n.file}:${n.line}${n.side === 'old' ? ' (removed line)' : ''}\n   > ${n.code.trim()}\n   ${n.text.replace(/\n/g, '\n   ')}`)].join('\n\n');
    const [r] = await this.router.dispatch(text, origin, { agent, threadId: thread || undefined, newThread: !thread, cwd: w.path, title: `审阅 · ${w.meta?.title ?? w.branch}`, background: true });
    if (r?.error) throw new Error(r.error);
    const at = Date.now();
    for (const n of list) this.notes.patch(n.id, { sent: at });
    return { agent, thread: r.threadId, count: list.length, queued: !!r.queued };
  }

  // ---------- shipping ----------
  async commit(id: string, message: string) {
    const w = await this.wts.find(id);
    if (!w.branch) throw new Error('这个工作区不在任何分支上，不能提交');
    if (!(await git(w.path, ['status', '--porcelain'])).trim()) throw new Error('没有需要提交的改动');
    await git(w.path, ['add', '-A'], { read: false });
    await git(w.path, ['commit', '-m', need(message, '提交说明').slice(0, 5000)], { read: false, timeout: 300000 }); // the project's own hooks run
    changed('worktrees');
    return { head: await gitTry(w.path, ['log', '-1', '--format=%h %s']) };
  }
  async push(id: string) {
    const w = await this.wts.find(id);
    if (!w.branch) throw new Error('这个工作区不在任何分支上，不能推送');
    const remotes = (await git(w.path, ['remote'])).split('\n').filter(Boolean);
    if (!remotes.length) throw new Error('这个仓库没有设置远程地址');
    const remote = remotes.includes('origin') ? 'origin' : remotes[0];
    await git(w.path, ['push', '-u', '--end-of-options', remote, `refs/heads/${w.branch}:refs/heads/${w.branch}`], { read: false, timeout: 180000 });
    changed('worktrees');
    return { remote, branch: w.branch };
  }
  private gh(cwd: string, args: string[], timeout = 60000): Promise<string> {
    const bin = cli('gh');
    if (!bin.found) throw new Error('这台电脑上没有 GitHub 命令行工具 gh，装好并登录后才能建 PR');
    return new Promise((res, rej) => execFile(bin.file, [...bin.pre, ...args], { cwd, timeout, windowsHide: true, maxBuffer: 8e6, env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } }, (e, so, se) => (e ? rej(new Error(String(se || e.message).trim().split('\n').slice(0, 4).join('\n').slice(0, 500))) : res(String(so)))).stdin?.end());
  }
  /** Push the branch and open a pull request on GitHub. */
  async pr(p: { wt: string; title?: string; body?: string; draft?: boolean }) {
    const w = await this.wts.find(p.wt);
    if (w.main) throw new Error('请在任务的工作区里建 PR');
    if ((await git(w.path, ['status', '--porcelain'])).trim()) throw new Error('还有没提交的改动，先提交');
    await this.push(p.wt);
    const base = w.base.replace(/^origin\//, '');
    const title = p.title?.trim() || w.meta?.title || w.branch;
    await this.gh(w.path, ['pr', 'create', '--head', w.branch, '--base', base, '--title', title, '--body', String(p.body ?? '').trim() || `${title}\n\nCreated from AgentHub.`, ...(p.draft ? ['--draft'] : [])]);
    return this.prStatus(p.wt);
  }
  async prStatus(id: string) {
    const w = await this.wts.find(id);
    let j: any; try { j = JSON.parse(await this.gh(w.path, ['pr', 'view', w.branch, '--json', 'url,number,state,isDraft,mergeable,reviewDecision,statusCheckRollup'])); } catch (e) { if (/no pull requests/i.test((e as Error).message)) return { pr: null }; throw e; }
    const checks = (j.statusCheckRollup ?? []).map((c: any) => ({ name: c.name ?? c.context, st: String(c.conclusion || c.state || c.status || '').toLowerCase() }));
    const pr = { url: j.url, number: j.number, state: String(j.state).toLowerCase() };
    if (w.meta) this.wts.metas.patch(id, { pr });
    return { pr: { ...pr, draft: j.isDraft, mergeable: j.mergeable, review: j.reviewDecision, checks } };
  }

  // ---------- files ----------
  private async inTree(id: string, rel: any) {
    const w = await this.wts.find(id);
    const root = real(w.path), f = real(path.join(root, String(rel ?? '')));
    // links are resolved first, so nothing outside the checkout can be reached through one
    if (!inside(f, root)) throw new Error('只能查看这个工作区里的文件');
    if (path.relative(root, f).split(path.sep)[0] === '.git') throw new Error('不能查看 .git 的内容');
    return { root, f };
  }
  async ls(id: string, rel: any) {
    const { root, f } = await this.inTree(id, rel);
    const all = fs.readdirSync(f, { withFileTypes: true }).filter((d) => !(f === root && d.name === '.git'));
    const names = all.map((d) => path.relative(root, path.join(f, d.name)).split(path.sep).join('/'));
    const ign = new Set(names.length ? (await git(root, ['check-ignore', '-z', '--stdin'], { ok: [1, 128], input: names.join('\0') })).split('\0') : []);
    const items = all.map((d, i) => { let size = 0; const dir = d.isDirectory(); if (!dir) try { size = fs.statSync(path.join(f, d.name)).size; } catch {} return { name: d.name, p: names[i], dir, size, ign: ign.has(names[i]) }; });
    return { path: path.relative(root, f).split(path.sep).join('/'), items: items.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)).slice(0, 1000) };
  }
  async read(id: string, rel: any) {
    const { f } = await this.inTree(id, rel);
    const st = fs.statSync(f);
    if (!st.isFile()) throw new Error('这不是一个文件');
    const ext = path.extname(f).slice(1).toLowerCase();
    const mime = ({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' } as Record<string, string>)[ext];
    if (mime) { if (st.size > 480_000) throw new Error('图片太大，请在电脑上查看'); return { kind: 'image', mime, size: st.size, data: fs.readFileSync(f).toString('base64') }; }
    const MAX = 300_000; const buf = Buffer.alloc(Math.min(st.size, MAX)); const fd = fs.openSync(f, 'r');
    try { fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
    if (buf.subarray(0, 8000).includes(0)) return { kind: 'binary', size: st.size };
    return { kind: 'text', size: st.size, cut: st.size > MAX, text: buf.toString('utf8') };
  }
}
