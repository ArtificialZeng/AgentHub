// AgentHub entry point.
import { loadConfig } from './lib/config.ts';
import { log, type Adapter } from './adapters/base.ts';
import { CodexAdapter } from './adapters/codex.ts';
import { ClaudeAdapter } from './adapters/claude.ts';
import { DeepSeekAdapter } from './adapters/deepseek.ts';
import { AntigravityAdapter } from './adapters/antigravity.ts';
import { MuseAdapter } from './adapters/muse.ts';
import { WhatsAppWeb } from './lib/wa-web.ts';
import { Router } from './router.ts';
import { Gateway } from './gateway.ts';
import { Relay } from './relay.ts';
import { Mirror } from './mirror.ts';
import { startServer } from './server.ts';
import { Workbench } from './workbench/index.ts';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './lib/config.ts';
import { openUrl } from './lib/platform.ts';
import type { AgentId } from './lib/types.ts';

// A stray async error must not take the whole daemon down (launchd would restart it, but adapters would lose state).
process.on('unhandledRejection', (e) => console.error(new Date().toISOString().slice(11, 19), '[hub] unhandled rejection:', e));
process.on('uncaughtException', (e) => console.error(new Date().toISOString().slice(11, 19), '[hub] uncaught exception:', e));

// `--log`: keep a log file ourselves (on macOS launchd captures the output; Windows has nothing that does)
if (process.argv.includes('--log')) {
  const file = path.join(DATA_DIR, 'logs', 'hub.log');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try { if (fs.statSync(file).size > 5 * 1024 * 1024) fs.renameSync(file, file + '.old'); } catch {}
  const out = fs.createWriteStream(file, { flags: 'a' });
  const text = (x: any) => (typeof x === 'string' ? x : x instanceof Error ? x.stack ?? x.message : JSON.stringify(x));
  for (const k of ['log', 'error'] as const) { const orig = console[k].bind(console); console[k] = (...a: any[]) => { try { out.write(a.map(text).join(' ') + '\n'); } catch {} orig(...a); }; }
}

const cfg = loadConfig();
const wa = new WhatsAppWeb(cfg);
const adapters = new Map<AgentId, Adapter>();
const A = cfg.agents;
if (A.codex.enabled) adapters.set('codex', new CodexAdapter(cfg));
if (A.claude.enabled) adapters.set('claude', new ClaudeAdapter(cfg));
if (A.deepseek.enabled) adapters.set('deepseek', new DeepSeekAdapter(cfg));
if (A.antigravity.enabled) adapters.set('antigravity', new AntigravityAdapter(cfg));
if (A.muse.enabled) adapters.set('muse', new MuseAdapter(cfg, wa));

const router = new Router(adapters, () => cfg.master);
const workbench = new Workbench(cfg, router);
const gateway = new Gateway(cfg, wa, router);
const mirror = new Mirror(router);
const relay = new Relay(cfg, router, mirror, workbench.rpc);
startServer(cfg, router, gateway, relay, mirror, workbench.rpc);
workbench.start();
relay.start().catch((e) => log('relay', 'failed to start:', (e as Error).message));
log('hub', `web UI: http://127.0.0.1:${cfg.port}/#token=${cfg.token}`);
// so a "stop" script can end exactly this process (Windows has no service manager entry for it)
try { fs.writeFileSync(path.join(DATA_DIR, 'hub.pid'), String(process.pid)); } catch {}
// `--open` / `--pair`: show the web UI (or the phone-pairing page) in the browser once the server is up
if (process.argv.includes('--pair')) openUrl(`http://127.0.0.1:${cfg.port}/pair.html#token=${cfg.token}`);
else if (process.argv.includes('--open')) openUrl(`http://127.0.0.1:${cfg.port}/#token=${cfg.token}`);

// Start every adapter; one that fails (app not running yet, network down at boot…) keeps retrying in the background.
const startWithRetry = async (a: Adapter, attempt = 1): Promise<void> => {
  try { await a.start(); log(a.id, 'started:', a.status, a.detail ?? ''); }
  catch (e) {
    log(a.id, `failed to start (attempt ${attempt}):`, (e as Error).message);
    (a as any).setStatus?.('error', (e as Error).message);
    setTimeout(() => startWithRetry(a, attempt + 1), Math.min(300, 20 * attempt) * 1000).unref();
  }
};
await workbench.rescan(); // command-line agents found on this computer
await Promise.all([...adapters.values()].filter((a) => a.status === 'starting').map((a) => startWithRetry(a)));
mirror.start(); // from here on every conversation of every agent is kept mirrored in the background

// WhatsApp Web + phone gateway: retry until it works (at boot the network may not be up yet).
// (Both read WhatsApp Desktop's database, which only exists on macOS.)
if (process.platform === 'darwin' && (A.muse.enabled || cfg.gateway.enabled)) {
  (async () => {
    for (let attempt = 1; ; attempt++) {
      try { await wa.start(); await gateway.start(); return; }
      catch (e) { log('whatsapp', `start failed (attempt ${attempt}): ${(e as Error).message}`); }
      await new Promise((r) => setTimeout(r, Math.min(300, 15 * attempt) * 1000));
    }
  })();
}

const shutdown = async () => {
  log('hub', 'shutting down');
  await Promise.all([...adapters.values()].map((a) => a.stop().catch(() => {})));
  await relay.stop().catch(() => {});
  await wa.stop();
  try { fs.rmSync(path.join(DATA_DIR, 'hub.pid'), { force: true }); } catch {}
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
