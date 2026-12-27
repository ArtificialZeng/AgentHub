// Config lives outside the repo: ~/AgentHub-data/config.json (0600). Created with defaults on first run.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import type { AgentId } from './types.ts';

export const DATA_DIR = process.env.AGENTHUB_DATA ?? path.join(os.homedir(), 'AgentHub-data');
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');

export interface Config {
  port: number;
  /** Bearer token for the HTTP API / web UI. */
  token: string;
  /** Default working directory for hub-managed agent threads. */
  workspace: string;
  /** Agent that receives messages without an @mention (e.g. from the phone). */
  master: AgentId;
  agents: {
    codex: { enabled: boolean; sandbox: 'read-only' | 'workspace-write' | 'danger-full-access'; model?: string };
    claude: { enabled: boolean; permissionMode: 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions'; model?: string;
      /** Mode for turns the hub runs inside a desktop-app session (a message from the phone). Unset = permissionMode; "inherit" = that session's own mode in the Claude app. Set by the owner only. */
      desktopMode?: 'inherit' | 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions' };
    deepseek: { enabled: boolean; port: number };
    antigravity: { enabled: boolean; model: string };
    muse: { enabled: boolean; jid: string; chatTitle: string };
    zcode: { enabled: boolean };
    /** Command-line agents (see agents/catalog.ts): overrides for the known ones, and any further command. */
    cli: Record<string, { enabled?: boolean; /** let it act without asking (adds the tool's own flag) */ autoApprove?: boolean | string[]; label?: string; cmd?: string; turn?: string[]; resume?: string[]; model?: string[]; out?: string; tui?: string }>;
  };
  workbench: {
    /** Shell access (terminals, setup commands) for paired phones. Off until the owner turns it on at the computer. */
    terminal: boolean;
    /** Tasks that may run at the same time. */
    maxParallel: number;
    /** Where the worktrees of tasks are created. */
    worktreeDir: string;
  };
  whatsapp: {
    /** Headless WhatsApp Web profile (a linked device) used for all outgoing WhatsApp messages. */
    profileDir: string;
    /** Minimum gap between two outgoing WhatsApp messages. */
    minIntervalMs: number;
  };
  gateway: {
    /** Phone chat gateway: messages you send in this WhatsApp chat are routed to agents; replies come back here. */
    enabled: boolean;
    /** ChatStorage JID of the control chat, e.g. "<your number>@s.whatsapp.net" for "Message yourself". Auto-detected if empty. */
    chatJid: string;
    /** Phone number (digits) used to open the control chat in WhatsApp Web. Auto-detected if empty. */
    chatPhone: string;
    /** Max characters per relayed reply. */
    maxReplyChars: number;
  };
  relay: {
    /** Phone app relay: mirror every conversation to the paired Android app through an MQTT broker (end-to-end encrypted). */
    enabled: boolean;
    /** MQTT broker both sides dial out to (mqtts://host:8883). The broker only ever sees ciphertext. */
    url: string;
    /** Pairing secret (base64url, 32 bytes). Topic names and the AES-256-GCM key are derived from it; shown to the phone as a QR code. */
    secret: string;
    /** Name shown in the phone app for this computer. */
    hubName: string;
  };
}

const defaults = (): Config => ({
  port: 7788,
  token: crypto.randomBytes(18).toString('base64url'),
  workspace: path.join(DATA_DIR, 'workspace'),
  master: 'claude',
  agents: {
    codex: { enabled: true, sandbox: 'workspace-write' },
    claude: { enabled: true, permissionMode: 'acceptEdits' },
    deepseek: { enabled: true, port: 7879 },
    antigravity: { enabled: true, model: 'flash' },
    muse: { enabled: true, jid: '', chatTitle: 'Muse' },
    zcode: { enabled: false },
    cli: {},
  },
  workbench: { terminal: false, maxParallel: 4, worktreeDir: path.join(DATA_DIR, 'worktrees') },
  whatsapp: { profileDir: path.join(DATA_DIR, 'wa-chrome-profile'), minIntervalMs: 3000 },
  gateway: { enabled: true, chatJid: '', chatPhone: '', maxReplyChars: 3500 },
  relay: { enabled: false, url: 'mqtts://broker.emqx.io:8883', secret: '', hubName: os.hostname().replace(/\.local$/, '') },
});

function merge<T>(base: T, over: any): T {
  if (over === undefined || over === null || typeof base !== 'object' || Array.isArray(base)) return (over ?? base) as T;
  const out: any = { ...base };
  for (const k of Object.keys(over)) out[k] = k in (base as any) ? merge((base as any)[k], over[k]) : over[k];
  return out;
}

export function loadConfig(): Config {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  let cfg = defaults();
  if (fs.existsSync(CONFIG_PATH)) cfg = merge(cfg, JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')));
  else if (process.platform !== 'darwin') {
    // First start on Windows / Linux. Muse's desktop app and the WhatsApp channel are read through macOS-only means;
    // the phone app is the way in, so the relay is on from the start (pairing still needs the QR code).
    cfg.agents.muse.enabled = false;
    cfg.gateway.enabled = false;
    cfg.relay.enabled = true;
    cfg.master = 'claude';
  }
  saveConfig(cfg);
  fs.mkdirSync(cfg.workspace, { recursive: true });
  return cfg;
}

export function saveConfig(cfg: Config) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  try { fs.chmodSync(CONFIG_PATH, 0o600); } catch {}
}
