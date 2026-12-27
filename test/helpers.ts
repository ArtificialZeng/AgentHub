// Everything here runs against a scratch data folder, scratch git repositories and fake agents.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-test-')));
process.env.AGENTHUB_DATA = path.join(tmp, 'data');
process.on('exit', () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
// no global git settings (hooks, signing, proxies) of the person running the tests
process.env.GIT_CONFIG_GLOBAL = path.join(tmp, 'gitconfig'); process.env.GIT_CONFIG_NOSYSTEM = '1';
fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n');

export const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
export function repo(name = 'demo') {
  const dir = path.join(tmp, name); fs.mkdirSync(dir, { recursive: true });
  sh(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, 'app.txt'), Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'secret.env\ncache/\n');
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-qm', 'first');
  return dir;
}
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function until<T>(f: () => T | Promise<T>, what: string, ms = 15000): Promise<NonNullable<T>> {
  const t0 = Date.now();
  for (;;) { const v = await f(); if (v) return v as NonNullable<T>; if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`); await sleep(40); }
}
