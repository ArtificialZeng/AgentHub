// Windows: what the .cmd files next to the package call. (Works on other systems too, for testing.)
//   start          start the hub in the background if it is not running, then open the phone-pairing page
//   pair           the same, for a hub that is already running
//   stop           stop the hub (exactly the process this package started)
//   autostart-on   start the hub at every logon (a small script in the Startup folder), and start it now
//   autostart-off  remove that, and stop the hub
//   status         say what is running
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DATA_DIR, loadConfig } from '../src/lib/config.ts';
import { alive, commandOf, killTree, openUrl, WIN } from '../src/lib/platform.ts';

const MAIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/main.ts');
const PID_FILE = path.join(DATA_DIR, 'hub.pid');
const LOG = path.join(DATA_DIR, 'logs', 'hub.log');
const say = (s: string) => console.log(s);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The running hub's process id (0 = not running). Only a process that really is this hub counts. */
function hubPid(): number {
  let pid = 0;
  try { pid = Number(fs.readFileSync(PID_FILE, 'utf8')); } catch {}
  if (!pid || !alive(pid)) return 0;
  return /main\.ts/.test(commandOf(pid)) ? pid : 0;
}

async function up(port: number, token: string): Promise<boolean> {
  try { return (await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000) })).ok; } catch { return false; }
}

async function start(): Promise<boolean> {
  const cfg = loadConfig();
  if (hubPid() && await up(cfg.port, cfg.token)) { say('AgentHub 已经在运行。'); return true; }
  say('正在启动 AgentHub…');
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', MAIN, '--log'], { detached: true, stdio: 'ignore', windowsHide: true, cwd: path.dirname(path.dirname(MAIN)) });
  child.on('error', (e) => say(`启动失败：${e.message}`));
  child.unref();
  for (let i = 0; i < 80; i++) { if (await up(cfg.port, cfg.token)) { say(`AgentHub 已启动（后台运行，日志在 ${LOG}）。`); return true; } await sleep(500); }
  say(`AgentHub 没有在 40 秒内启动起来。请看日志：${LOG}`);
  return false;
}

function stop() {
  const pid = hubPid();
  if (!pid) { say('AgentHub 没有在运行。'); return; }
  killTree(pid);
  try { fs.rmSync(PID_FILE, { force: true }); } catch {}
  say('AgentHub 已停止。');
}

/** %APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\AgentHub.vbs — runs the hub without a window at logon. */
function startupFile(): string {
  const base = process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(base, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'AgentHub.vbs');
}
function autostart(on: boolean) {
  const f = startupFile();
  if (!on) { try { fs.rmSync(f, { force: true }); } catch {} say('已取消开机自启。'); return; }
  if (!WIN) { say('开机自启脚本只用于 Windows（macOS 上用 launchd）。'); return; }
  const q = (s: string) => `""${s}""`; // a quoted argument inside a VBScript string
  const vbs = `' AgentHub: start the hub at logon, without a window. Remove this file to stop that.\r\nCreateObject("WScript.Shell").Run "${q(process.execPath)} --disable-warning=ExperimentalWarning ${q(MAIN)} --log", 0, False\r\n`;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(vbs, 'utf16le')])); // UTF-16: paths may hold non-ASCII characters
  say(`已设置开机自启：${f}`);
}

const cmd = process.argv[2] ?? 'status';
if (cmd === 'start' || cmd === 'pair') {
  if (await start()) {
    const cfg = loadConfig();
    openUrl(`http://127.0.0.1:${cfg.port}/pair.html#token=${cfg.token}`);
    say('已在浏览器里打开「手机配对」页面：用手机 App 扫页面上的二维码。');
    say('（二维码里是配对密钥，不要截图发给别人。）');
  }
} else if (cmd === 'stop') stop();
else if (cmd === 'autostart-on') { autostart(true); await start(); }
else if (cmd === 'autostart-off') { autostart(false); stop(); }
else {
  const cfg = loadConfig();
  const pid = hubPid();
  say(pid && await up(cfg.port, cfg.token) ? `AgentHub 正在运行（进程 ${pid}，端口 ${cfg.port}）。` : 'AgentHub 没有在运行。');
  say(fs.existsSync(startupFile()) ? '开机自启：已开启。' : '开机自启：未开启。');
  say(`数据目录：${DATA_DIR}`);
}
await sleep(300);
process.exit(0);
