// Projects (git repositories on this computer) and their worktrees. As in orca, every task gets its own checkout and
// branch, so several agents can work on one repository at the same time without stepping on each other's files.
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { log } from '../adapters/base.ts';
import { killTree, WIN } from '../lib/platform.ts';
import { getThread, listThreads } from '../lib/store.ts';
import type { Config } from '../lib/config.ts';
import { changed, Collection, newId } from './db.ts';
import { defaultBase, git, gitTry, hasRef, listWorktrees, ref, slug } from './git.ts';

export interface QuickCommand { name: string; cmd: string }
export interface Project {
  id: string; name: string; path: string; base: string; at: number;
  /** Ignored folders (node_modules, .venv…) copied from the main checkout into every new worktree. */
  share: string[];
  /** Run in every new worktree (e.g. "npm install"). Can only be set at the computer. */
  setup?: string;
  commands?: QuickCommand[];
}
export interface WtMeta {
  id: string; project: string; path: string; branch: string; title: string; at: number;
  /** Branch the work is meant for… */
  base: string;
  /** …and, for a task that builds on other tasks, the commit it started from (its own changes are measured from there). */
  from?: string;
  runId?: string; taskId?: string; setup?: { state: 'running' | 'ok' | 'failed'; log: string };
  pr?: { url: string; number: number; state: string };
}

export const wtId = (p: string) => crypto.createHash('sha1').update(path.resolve(p)).digest('hex').slice(0, 12);
const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const inside = (child: string, parent: string) => { const r = path.relative(parent, child); return !r || (!r.startsWith('..') && !path.isAbsolute(r)); };

export class Worktrees {
  readonly projects = new Collection<Project>('project', 'projects');
  readonly metas = new Collection<WtMeta>('worktree', 'worktrees');
  private cfg: Config;
  private known = new Map<string, { project: string; path: string }>();
  constructor(cfg: Config) { this.cfg = cfg; for (const m of this.metas.all()) if (m.setup?.state === 'running') this.metas.patch(m.id, { setup: { state: 'failed', log: m.setup.log + '\n（AgentHub 重启，安装步骤中断）' } }); }

  // ---------- projects ----------
  async addProject(p: { path: string; name?: string }): Promise<Project> {
    const given = String(p.path ?? '').trim().replace(/^~(?=$|\/)/, process.env.HOME ?? '~');
    if (!path.isAbsolute(given)) throw new Error('请填写完整路径，例如 /Users/你/项目');
    const top = await gitTry(given, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (!top) throw new Error('这个文件夹不是 git 仓库。工作区、改动审阅和合并都靠 git，请先在里面运行 git init 并提交一次');
    // a worktree or a subfolder was given: the project is the main checkout
    const main = (await listWorktrees(given))[0];
    if (!main || main.bare) throw new Error('这是一个没有工作目录的裸仓库，暂不支持');
    if (!await gitTry(main.path, ['rev-parse', '--verify', '--quiet', 'HEAD'])) throw new Error('这个仓库还没有任何提交，请先提交一次');
    const dup = this.projects.all().find((x) => real(x.path) === real(main.path));
    if (dup) return dup;
    return this.projects.put({ id: newId(4), name: (p.name?.trim() || path.basename(main.path)).slice(0, 60), path: main.path, base: await defaultBase(main.path), share: [], at: Date.now() });
  }
  async updateProject(p: { id: string; name?: string; base?: string; share?: string[]; setup?: string; commands?: QuickCommand[] }, local: boolean) {
    const o = this.projects.must(p.id, '项目');
    if (typeof p.name === 'string' && p.name.trim()) o.name = p.name.trim().slice(0, 60);
    if (typeof p.base === 'string') { const b = ref(p.base); if (!await hasRef(o.path, b)) throw new Error(`没有这个分支：${b}`); o.base = b; }
    if (Array.isArray(p.share)) o.share = p.share.map(String).map((s) => s.trim().replace(/\/+$/, '')).filter((s) => s && !path.isAbsolute(s) && !s.split(/[\\/]/).includes('..')).slice(0, 20);
    if (p.setup !== undefined || p.commands !== undefined) {
      if (!local) throw new Error('安装命令和快捷命令只能在电脑上设置'); // they are shell commands
      if (p.setup !== undefined) o.setup = String(p.setup).trim().slice(0, 2000) || undefined;
      if (Array.isArray(p.commands)) o.commands = p.commands.filter((c) => c?.name && c?.cmd).map((c) => ({ name: String(c.name).slice(0, 40), cmd: String(c.cmd).slice(0, 1000) })).slice(0, 30);
    }
    return this.projects.put(o);
  }
  /** Take a project off the list. Nothing on the disk is touched. */
  removeProject(id: string) { this.projects.must(id, '项目'); this.projects.del(id); }

  /** Repositories the agents' conversations already work in, offered when adding a project. */
  async suggest(): Promise<{ path: string; name: string; threads: number }[]> {
    const mine = new Set(this.projects.all().map((p) => real(p.path)));
    const dirs = new Map<string, number>();
    const own = real(path.dirname(this.cfg.workspace));
    for (const t of listThreads()) if (t.cwd && path.isAbsolute(t.cwd) && !inside(path.resolve(t.cwd), own)) dirs.set(t.cwd, (dirs.get(t.cwd) ?? 0) + 1);
    const out = new Map<string, number>();
    await Promise.all([...dirs].sort((a, b) => b[1] - a[1]).slice(0, 30).map(async ([d, n]) => {
      const c = await gitTry(d, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { timeout: 4000 });
      if (path.basename(c) === '.git') { const top = path.dirname(c); if (!mine.has(real(top))) out.set(top, (out.get(top) ?? 0) + n); }
    }));
    return [...out].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([p, threads]) => ({ path: p, name: path.basename(p), threads }));
  }
  async branches(id: string) {
    const p = this.projects.must(id, '项目');
    const o = await git(p.path, ['for-each-ref', '--sort=-committerdate', '--count=200', '--format=%(refname:short)', 'refs/heads', 'refs/remotes']);
    return { base: p.base, branches: o.split('\n').filter((b) => b && b !== 'origin' && !b.endsWith('/HEAD')) };
  }

  // ---------- worktrees ----------
  /** Where a worktree id points, checked against git's own list (an id can never name a folder outside a project). */
  async find(id: any): Promise<{ project: Project; path: string; main: boolean; branch: string; meta?: WtMeta; base: string }> {
    const key = String(id ?? '');
    const hit = this.known.get(key);
    const order = this.projects.all().sort((a, b) => Number(b.id === hit?.project) - Number(a.id === hit?.project));
    for (const p of order) {
      const list = await listWorktrees(p.path).catch(() => []);
      const i = list.findIndex((w) => wtId(w.path) === key);
      if (i < 0) continue;
      this.known.set(key, { project: p.id, path: list[i].path });
      const meta = this.metas.get(key);
      return { project: p, path: list[i].path, main: i === 0, branch: list[i].branch, meta, base: i === 0 ? 'HEAD' : meta?.base || p.base };
    }
    throw new Error('工作区不存在（可能已经删除）');
  }
  /** The worktree a folder lies in, if it belongs to a project (used to tell which task an agent is calling from). */
  byFolder(dir: string): WtMeta | undefined { const d = real(dir); return this.metas.all().find((m) => inside(d, real(m.path))); }

  async list(projectId?: string) {
    const ps = projectId ? [this.projects.must(projectId, '项目')] : this.projects.all();
    const threads = listThreads().filter((t) => t.cwd);
    return Promise.all(ps.map(async (p) => {
      let list: Awaited<ReturnType<typeof listWorktrees>> = []; let error = '';
      try { list = (await listWorktrees(p.path)).filter((w) => !w.bare && !w.prunable); } catch (e) { error = (e as Error).message; }
      const worktrees = await Promise.all(list.map(async (w, i) => {
        const id = wtId(w.path), meta = this.metas.get(id), main = i === 0, base = main ? '' : meta?.base || p.base;
        this.known.set(id, { project: p.id, path: w.path });
        const [st, lr, last] = await Promise.all([
          gitTry(w.path, ['status', '--porcelain', '--untracked-files=normal'], { timeout: 15000 }),
          base ? gitTry(w.path, ['rev-list', '--left-right', '--count', '--end-of-options', `${base}...HEAD`]) : '',
          gitTry(w.path, ['log', '-1', '--format=%ct%x09%s']),
        ]);
        const [behind, ahead] = lr ? lr.split(/\s+/).map(Number) : [0, 0];
        const r = real(w.path);
        const here = threads.filter((t) => real(t.cwd!) === r).slice(0, 8).map((t) => ({ agent: t.agent, id: t.id, title: t.alias || t.title, st: t.status ?? '', u: t.updatedAt }));
        return { id, title: main ? p.name : meta?.title || w.branch || path.basename(w.path), branch: w.branch || w.head.slice(0, 8), base, main, mine: !!meta, dirty: st ? st.split('\n').length : 0, ahead, behind,
          last: { ts: Number(last.split('\t')[0] || 0) * 1000, x: last.split('\t').slice(1).join('\t').slice(0, 120) }, threads: here, runId: meta?.runId, taskId: meta?.taskId, setup: meta?.setup?.state, pr: meta?.pr, at: meta?.at ?? 0, folder: path.basename(w.path) };
      }));
      return { id: p.id, name: p.name, path: p.path, base: p.base, share: p.share, setup: p.setup ?? '', commands: p.commands ?? [], error, worktrees: worktrees.sort((a, b) => Number(b.main) - Number(a.main) || b.at - a.at) };
    }));
  }

  async create(o: { project: string; title: string; base?: string; /** start from this branch instead of the base (work of an earlier task) */ start?: string; branch?: string; runId?: string; taskId?: string }): Promise<WtMeta> {
    const p = this.projects.must(o.project, '项目');
    const title = String(o.title ?? '').trim().slice(0, 80) || '新工作区';
    const base = o.base ? ref(o.base) : p.base;
    if (!await hasRef(p.path, base)) throw new Error(`没有这个分支：${base}`);
    const start = o.start ? ref(o.start) : base;
    let name = o.branch ? ref(o.branch) : `agenthub/${slug(title) || `task-${newId(3)}`}`;
    const root = path.join(this.cfg.workbench.worktreeDir, `${slug(p.name) || 'project'}-${p.id}`);
    fs.mkdirSync(root, { recursive: true });
    const free = async (b: string) => !await hasRef(p.path, `refs/heads/${b}`) && !fs.existsSync(path.join(root, b.replace(/^agenthub\//, '').replace(/\//g, '-')));
    if (!await free(name)) { if (o.branch) throw new Error(`分支 ${name} 已经存在`); name = `${name}-${newId(2)}`; }
    const dir = path.join(root, name.replace(/^agenthub\//, '').replace(/\//g, '-'));
    await git(p.path, ['worktree', 'add', '--no-track', '-b', name, '--end-of-options', dir, start], { timeout: 300000, read: false });
    const id = wtId(dir);
    this.known.set(id, { project: p.id, path: dir });
    const meta = this.metas.put({ id, project: p.id, path: dir, branch: name, base, title, at: Date.now(), runId: o.runId, taskId: o.taskId });
    try { await this.bringOver(p, dir); } catch (e) { log('worktree', `copying ignored files failed: ${(e as Error).message}`); }
    if (p.setup) await this.runSetup(p, meta);
    return meta;
  }

  /** What a fresh checkout lacks: files named in .worktreeinclude (copied) and the project's shared folders. */
  private async bringOver(p: Project, dir: string) {
    const inc = path.join(p.path, '.worktreeinclude');
    if (fs.existsSync(inc)) {
      const want = (await git(p.path, ['ls-files', '-z', '--others', '--ignored', `--exclude-from=${inc}`])).split('\0').filter(Boolean).slice(0, 2000);
      // only files git ignores: anything tracked or merely untracked is not ours to spread
      const ignored = want.length ? (await git(p.path, ['check-ignore', '-z', '--stdin'], { ok: [1], input: want.join('\0') })).split('\0').filter(Boolean) : [];
      for (const f of ignored) { const from = path.join(p.path, f), to = path.join(dir, f); if (fs.lstatSync(from).isFile() && !fs.existsSync(to)) { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE); } }
    }
    for (const s of p.share) {
      const from = path.join(p.path, s), to = path.join(dir, s);
      if (!fs.existsSync(from) || fs.existsSync(to) || !(await gitTry(p.path, ['check-ignore', '--', s]))) continue;
      fs.mkdirSync(path.dirname(to), { recursive: true });
      // copy-on-write where the file system can (APFS, btrfs…): instant, and each worktree still owns its copy
      const args = process.platform === 'darwin' ? ['-cR', from, to] : ['-R', '--reflink=auto', from, to];
      if (WIN) fs.cpSync(from, to, { recursive: true });
      else await new Promise<void>((res, rej) => execFile('cp', args, { timeout: 300000 }, (e) => (e ? rej(e) : res())));
    }
  }

  private runSetup(p: Project, meta: WtMeta) {
    this.metas.patch(meta.id, { setup: { state: 'running', log: '' } });
    return new Promise<void>((resolve) => {
      const child = execFile(WIN ? 'cmd' : '/bin/sh', WIN ? ['/d', '/s', '/c', p.setup!] : ['-c', p.setup!], { cwd: meta.path, timeout: 15 * 60000, maxBuffer: 32e6, windowsHide: true, env: { ...process.env, CI: '1', AGENTHUB_MAIN_CHECKOUT: p.path } }, (e, so, se) => {
        this.metas.patch(meta.id, { setup: { state: e ? 'failed' : 'ok', log: `${so}\n${se}`.trim().slice(-4000) } });
        resolve();
      });
      child.stdin?.end();
    });
  }

  async remove(o: { id: string; force?: boolean; stop?: (agent: string, thread: string) => Promise<any> }) {
    const w = await this.find(o.id);
    if (w.main) throw new Error('这是项目本身的目录，不能删除');
    if (!w.meta) throw new Error('这个工作区不是 AgentHub 创建的，请在电脑上自己删除');
    const st = await git(w.path, ['status', '--porcelain']);
    if (st.trim() && !o.force) throw new Error(`还有 ${st.trim().split('\n').length} 个文件没有提交，删除会丢失这些改动`);
    for (const t of listThreads()) if (t.cwd && real(t.cwd) === real(w.path) && t.status === 'running') await o.stop?.(t.agent, t.id).catch(() => {});
    await git(w.project.path, ['worktree', 'remove', ...(o.force ? ['--force'] : []), '--end-of-options', w.path], { read: false, timeout: 120000 });
    // the branch goes too once its work is in the base; otherwise it is kept, so nothing committed is lost
    let branchKept = '';
    if (w.branch) {
      const merged = await git(w.project.path, ['merge-base', '--is-ancestor', `refs/heads/${w.branch}`, w.base]).then(() => true, () => false);
      if (merged) await gitTry(w.project.path, ['branch', '-D', '--end-of-options', w.branch], { read: false }); else branchKept = w.branch;
    }
    this.metas.del(String(o.id)); this.known.delete(String(o.id));
    return { branchKept };
  }

  /** Save everything in the worktree as a commit on its own branch (a checkpoint: no hooks, no signing prompt). */
  async checkpoint(dir: string, message: string) {
    if (!(await git(dir, ['status', '--porcelain'])).trim()) return false;
    await git(dir, ['add', '-A'], { read: false });
    if (await git(dir, ['diff', '--cached', '--quiet']).then(() => true, () => false)) return false;
    await git(dir, ['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-q', '-m', message.slice(0, 2000)], { read: false });
    changed('worktrees');
    return true;
  }

  /** Bring a worktree's branch into the branch it started from. Nothing is left half-merged. */
  async merge(o: { id: string; into?: string }) {
    const w = await this.find(o.id);
    if (w.main) throw new Error('这是项目本身的目录，没有可以合并的分支');
    if (!w.branch) throw new Error('这个工作区不在任何分支上');
    if ((await git(w.path, ['status', '--porcelain'])).trim()) await this.checkpoint(w.path, `AgentHub: ${w.meta?.title ?? w.branch}`);
    let into = o.into ? ref(o.into) : w.base;
    if (into.startsWith('origin/') && await hasRef(w.project.path, `refs/heads/${into.slice(7)}`)) into = into.slice(7);
    if (!await hasRef(w.project.path, `refs/heads/${into}`)) throw new Error(`${into} 不是这台电脑上的本地分支，请改用「推送并建 PR」`);
    if (await git(w.path, ['merge-base', '--is-ancestor', 'HEAD', `refs/heads/${into}`]).then(() => true, () => false)) return { into, already: true };
    const msg = `Merge ${w.branch}: ${w.meta?.title ?? ''}`.trim();
    const at = (await listWorktrees(w.project.path)).find((x) => x.branch === into);
    if (at) {
      if ((await git(at.path, ['status', '--porcelain', '--untracked-files=no'])).trim()) throw new Error(`${into} 所在的目录（${path.basename(at.path)}）有没提交的改动，先处理好再合并`);
      try { await git(at.path, ['-c', 'commit.gpgsign=false', 'merge', '--no-ff', '--no-edit', '-m', msg, '--end-of-options', w.branch], { read: false, timeout: 120000 }); }
      catch (e) {
        const files = (await gitTry(at.path, ['diff', '--name-only', '--diff-filter=U'])).split('\n').filter(Boolean);
        await gitTry(at.path, ['merge', '--abort'], { read: false });
        throw new Error(files.length ? `和 ${into} 有冲突，没有合并：\n${files.slice(0, 10).join('\n')}` : (e as Error).message);
      }
    } else {
      // the target is not checked out anywhere: merge in the object store and move the branch, no folder is touched
      const old = await git(w.project.path, ['rev-parse', `refs/heads/${into}`]);
      let tree: string;
      try { tree = (await git(w.project.path, ['merge-tree', '--write-tree', '--name-only', into, w.branch], { read: false })).split('\n')[0]; }
      catch { throw new Error(`和 ${into} 有冲突，没有合并。可以让这个工作区里的 agent 先把 ${into} 合进来解决冲突`); }
      const c = (await git(w.project.path, ['commit-tree', tree, '-p', into, '-p', w.branch, '-m', msg], { read: false })).trim();
      await git(w.project.path, ['update-ref', `refs/heads/${into}`, c, old.trim()], { read: false });
    }
    changed('worktrees');
    return { into, already: false };
  }

  /** Conversations that work in this folder, newest first. */
  threadsIn(dir: string) { const r = real(dir); return listThreads().filter((t) => t.cwd && real(t.cwd) === r); }
  static thread(agent: string, id: string) { return getThread(agent, id); }
}
export { killTree, inside, real };
