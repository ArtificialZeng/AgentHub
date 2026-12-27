// Git, called as a program with an argument list (never through a shell). Reading never takes locks or writes to the
// repository; every name that comes from a phone or an agent is checked before it reaches a command line.
import { execFile } from 'node:child_process';

export class GitError extends Error {}

export function git(cwd: string, args: string[], opt: { ok?: number[]; timeout?: number; input?: string; read?: boolean; max?: number } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile('git', ['-c', 'core.quotepath=off', '-c', 'color.ui=false', ...args], {
      cwd, timeout: opt.timeout ?? 60000, maxBuffer: opt.max ?? 64 * 1024 * 1024, windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', GIT_EDITOR: 'true', ...(opt.read === false ? {} : { GIT_OPTIONAL_LOCKS: '0' }) },
    }, (err: any, out, stderr) => {
      if (!err || (typeof err.code === 'number' && opt.ok?.includes(err.code))) { resolve(String(out)); return; }
      if (err.code === 'ENOENT') { reject(new GitError('这台电脑上没有找到 git，或者这个文件夹已经不在了')); return; }
      if (err.killed) { reject(new GitError(`git ${args[0]} 超时了`)); return; }
      const lines = `${stderr}\n${out}`.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('hint:'));
      reject(new GitError(lines.slice(0, 6).join('\n').slice(0, 600) || err.message));
    });
    if (opt.input !== undefined) { child.stdin!.on('error', () => {}); child.stdin!.end(opt.input); }
  });
}
export const gitTry = (cwd: string, args: string[], opt: Parameters<typeof git>[2] = {}) => git(cwd, args, opt).then((s) => s.trim(), () => '');

/** A branch, tag or commit name that is safe to hand to git. */
export function ref(v: any, what = '分支名'): string {
  const s = String(v ?? '').trim();
  if (!s || s.length > 200 || s.startsWith('-') || s.includes('..') || s.includes('@{') || /[\s~^:?*[\\\u0000-\u001f\u007f]/.test(s) || s.endsWith('.lock') || s.endsWith('/') || s.endsWith('.')) throw new Error(`${what}不合法：${s.slice(0, 60)}`);
  return s;
}

/** Turn a title into the readable part of a branch name ('' when nothing usable is left, e.g. a Chinese title). */
export const slug = (s: string) => s.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');

export interface WorktreeEntry { path: string; head: string; branch: string; bare?: boolean; prunable?: boolean }
export async function listWorktrees(repo: string): Promise<WorktreeEntry[]> {
  const out: WorktreeEntry[] = [];
  for (const block of (await git(repo, ['worktree', 'list', '--porcelain'])).split('\n\n')) {
    const w: WorktreeEntry = { path: '', head: '', branch: '' };
    for (const l of block.split('\n')) {
      if (l.startsWith('worktree ')) w.path = l.slice(9);
      else if (l.startsWith('HEAD ')) w.head = l.slice(5);
      else if (l.startsWith('branch ')) w.branch = l.slice(7).replace('refs/heads/', '');
      else if (l === 'bare') w.bare = true;
      else if (l.startsWith('prunable')) w.prunable = true;
    }
    if (w.path) out.push(w);
  }
  return out;
}

export async function hasRef(cwd: string, name: string) { return !!(await gitTry(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${name}^{commit}`])); }

/** The branch new work starts from: what the remote calls its default, else main / master, else what is checked out. */
export async function defaultBase(repo: string): Promise<string> {
  const h = (await gitTry(repo, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])).replace(/^origin\//, '');
  for (const b of [h, 'main', 'master']) if (b && await hasRef(repo, `refs/heads/${b}`)) return b;
  return (await gitTry(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD'])) || 'HEAD';
}

export interface DiffLine { t: ' ' | '+' | '-'; o?: number; n?: number; x: string }
export interface Hunk { h: string; lines: DiffLine[] }
/** Unified diff of one file -> hunks with line numbers on both sides. */
export function parseHunks(diff: string, maxLines = 4000): { hunks: Hunk[]; binary: boolean; cut: boolean } {
  const hunks: Hunk[] = []; let cur: Hunk | undefined; let o = 0, n = 0, count = 0, cut = false;
  const binary = /^(Binary files |GIT binary patch)/m.test(diff.slice(0, 4000));
  for (const line of diff.split('\n')) {
    const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/);
    if (m) { cur = { h: m[3], lines: [] }; hunks.push(cur); o = Number(m[1]); n = Number(m[2]); continue; }
    if (!cur) continue;
    if (++count > maxLines) { cut = true; break; }
    const c = line[0]; const x = line.slice(1).slice(0, 2000);
    if (c === '+') cur.lines.push({ t: '+', n: n++, x });
    else if (c === '-') cur.lines.push({ t: '-', o: o++, x });
    else if (c === ' ') cur.lines.push({ t: ' ', o: o++, n: n++, x });
  }
  return { hunks, binary, cut };
}
