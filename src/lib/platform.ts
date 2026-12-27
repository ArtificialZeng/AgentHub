// What differs between macOS / Linux and Windows: starting a command-line tool, looking at other processes,
// stopping what the hub started, opening a page in the browser.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const WIN = process.platform === 'win32';

/**
 * How to start a command-line tool. `file` + `pre` replace the bare name: on Windows spawn() only finds real
 * programs (….exe), and the .cmd shims npm installs cannot be spawned at all — the script a shim wraps is run with
 * this Node instead. `found` = false: the tool is not installed on this computer.
 */
export interface Cli { file: string; pre: string[]; found: boolean }

const known = new Map<string, { at: number; v: Cli }>();
/** Where Windows installers put these tools when they are not on PATH (a program started at logon may see a short PATH). */
const WIN_PLACES: Record<string, string[]> = {
  claude: ['%USERPROFILE%\\.local\\bin\\claude.exe', '%APPDATA%\\npm\\claude.cmd', '%LOCALAPPDATA%\\Programs\\claude\\claude.exe'],
  codex: ['%APPDATA%\\npm\\codex.cmd', '%USERPROFILE%\\.local\\bin\\codex.exe', '%LOCALAPPDATA%\\Programs\\codex\\codex.exe'],
  codewhale: ['%APPDATA%\\npm\\codewhale.cmd', '%USERPROFILE%\\.cargo\\bin\\codewhale.exe', '%USERPROFILE%\\.local\\bin\\codewhale.exe'],
};
const expand = (p: string) => p.replace(/%([A-Z_]+)%/g, (_m, k) => process.env[k] ?? (k === 'USERPROFILE' ? os.homedir() : ''));

/** The script an npm .cmd shim runs (`"%dp0%\node_modules\<package>\<entry>" %*`). */
function shimTarget(shim: string): string | undefined {
  try {
    const m = fs.readFileSync(shim, 'utf8').match(/"%(?:~?dp0)%\\(node_modules\\[^"]+)"/i);
    const js = m ? path.join(path.dirname(shim), m[1]) : '';
    return js && fs.existsSync(js) ? js : undefined;
  } catch { return undefined; }
}

/** Where installers put these tools on macOS / Linux: a service started at login sees a much shorter PATH than a shell. */
const POSIX_PLACES = ['.local/bin', '.opencode/bin', '.bun/bin', '.cargo/bin', '.npm-global/bin', '.deno/bin', 'bin', 'go/bin'].map((d) => path.join(os.homedir(), d)).concat(['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']);
function posixCli(name: string): Cli {
  const hit = known.get(name);
  if (hit && ((hit.v.found && fs.existsSync(hit.v.file)) || (!hit.v.found && Date.now() - hit.at < 60000))) return hit.v;
  let v: Cli = { file: name, pre: [], found: false };
  const dirs = name.includes('/') ? [''] : [...(process.env.PATH ?? '').split(':'), ...POSIX_PLACES];
  for (const d of dirs) {
    const f = d ? path.join(d, name) : name;
    if (!d && !path.isAbsolute(name)) continue;
    try { fs.accessSync(f, fs.constants.X_OK); if (fs.statSync(f).isFile()) { v = { file: f, pre: [], found: true }; break; } } catch {}
  }
  known.set(name, { at: Date.now(), v });
  return v;
}

export function cli(name: string): Cli {
  if (!WIN) return posixCli(name);
  const hit = known.get(name);
  if (hit && (hit.v.found || Date.now() - hit.at < 60000)) return hit.v; // a missing tool is looked for again after a minute
  let found: string[] = [];
  try { found = execFileSync('where', [name], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/).map((l) => l.trim()).filter(Boolean); } catch {}
  for (const p of (WIN_PLACES[name] ?? []).map(expand)) if (p && fs.existsSync(p)) found.push(p);
  let v: Cli = { file: name, pre: [], found: false };
  const exe = found.find((f) => /\.exe$/i.test(f));
  if (exe) v = { file: exe, pre: [], found: true };
  else for (const shim of found.filter((f) => /\.(cmd|bat)$/i.test(f))) {
    const js = shimTarget(shim);
    if (js) { v = { file: process.execPath, pre: [js], found: true }; break; }
  }
  known.set(name, { at: Date.now(), v });
  return v;
}

const ps = (script: string, timeout = 15000) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout, stdio: ['ignore', 'pipe', 'ignore'] });

/** Command line of a running process ('' when it is gone or cannot be read). */
export function commandOf(pid: number): string {
  try {
    if (!WIN) return execFileSync('ps', ['-o', 'command=', '-p', String(Number(pid))], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return ps(`(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`);
  } catch { return ''; }
}

/** Is this process still running? */
export function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Ids of running processes whose program name starts with `prefix` (Windows only; elsewhere callers use pgrep). */
export function winPidsByName(prefix: string): number[] {
  if (!WIN || !/^[\w.-]+$/.test(prefix)) return [];
  try { return ps(`(Get-CimInstance Win32_Process | Where-Object { $_.Name -like '${prefix}*' }).ProcessId`).split(/\s+/).map(Number).filter(Boolean); } catch { return []; }
}

/** 127.0.0.1 TCP ports a process listens on. */
export function listeningPorts(pid: number): string[] {
  try {
    if (!WIN) {
      return execFileSync('lsof', ['-nP', '-a', '-p', String(Number(pid)), '-iTCP', '-sTCP:LISTEN'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
        .split('\n').slice(1).map((l) => l.match(/127\.0\.0\.1:(\d+)/)?.[1]).filter(Boolean) as string[];
    }
    return ps(`(Get-NetTCPConnection -OwningProcess ${Number(pid)} -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.LocalAddress -eq '127.0.0.1' }).LocalPort`).split(/\s+/).filter((x) => /^\d+$/.test(x));
  } catch { return []; }
}

/** Stop a process the hub started, together with what that process started. */
export function killTree(pid: number) {
  if (!pid) return;
  if (WIN) { try { execFileSync('taskkill', ['/PID', String(Number(pid)), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch {} return; }
  try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch {} }
}

/** Show a page in the person's browser. */
export function openUrl(url: string) {
  try {
    const c = WIN ? spawn('rundll32', ['url.dll,FileProtocolHandler', url], { stdio: 'ignore', detached: true, windowsHide: true })
      : spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore', detached: true });
    c.on('error', () => {});
    c.unref();
  } catch {}
}

/** Folders in which the Claude desktop app keeps its list of Code sessions (the app's data folder differs per system and per installer). */
export function claudeDesktopDirs(): string[] {
  const home = os.homedir();
  const out: string[] = [];
  if (process.platform === 'darwin') out.push(path.join(home, 'Library/Application Support/Claude'));
  else if (WIN) {
    if (process.env.APPDATA) out.push(path.join(process.env.APPDATA, 'Claude'));
    // the Microsoft Store / MSIX build keeps its data inside its package folder
    const pk = path.join(process.env.LOCALAPPDATA ?? path.join(home, 'AppData/Local'), 'Packages');
    try { for (const d of fs.readdirSync(pk)) if (/claude/i.test(d)) out.push(path.join(pk, d, 'LocalCache/Roaming/Claude')); } catch {}
  } else out.push(path.join(process.env.XDG_CONFIG_HOME ?? path.join(home, '.config'), 'Claude'));
  return out.map((d) => path.join(d, 'claude-code-sessions')).filter((d) => fs.existsSync(d));
}
