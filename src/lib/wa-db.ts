// Read-only access to WhatsApp Desktop's local ChatStorage.sqlite — always scoped to ONE chat JID per query.
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const DB = path.join(os.homedir(), 'Library/Group Containers/group.net.whatsapp.WhatsApp.shared/ChatStorage.sqlite');
const APPLE_EPOCH = 978307200;

export interface WaMsg { pk: number; fromMe: boolean; text: string | null; ts: number; type: number }

// The file lives in another app's group container. Opening it can trigger macOS's "access data from other apps"
// prompt, and the open() then blocks until someone answers it, which would freeze the whole hub (node:sqlite is
// synchronous). So the first open is done in a throw-away child process with a timeout; only once that succeeded
// (= permission granted) does this process open the file itself.
let ready = false;
let probing: Promise<boolean> | undefined;
let lastProbe = 0;
export function ensureWaDb(timeoutMs = 15000): Promise<boolean> {
  if (ready) return Promise.resolve(true);
  if (probing) return probing;
  lastProbe = Date.now();
  probing = new Promise<boolean>((resolve) => {
    const code = "import {DatabaseSync} from 'node:sqlite'; const d = new DatabaseSync(process.env.WA_DB, {readOnly: true}); d.prepare('select 1').get(); d.close();";
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', code],
      { env: { ...process.env, WA_DB: DB }, stdio: 'ignore' });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', () => { clearTimeout(timer); resolve(false); });
    child.on('exit', (c) => { clearTimeout(timer); resolve(c === 0); });
  }).then((ok) => { ready = ok; probing = undefined; return ok; });
  return probing;
}
function open() {
  if (!ready) {
    if (Date.now() - lastProbe > 30000) void ensureWaDb();
    throw new Error('WhatsApp 数据库暂不可读（可能在等 macOS 的隐私授权弹窗）');
  }
  return new DatabaseSync(DB, { readOnly: true });
}
export const waDbAvailable = () => fs.existsSync(DB);

export function chatPk(jid: string): number | undefined {
  const db = open();
  try { return (db.prepare('select Z_PK pk from ZWACHATSESSION where ZCONTACTJID = ?').get(jid) as any)?.pk; } finally { db.close(); }
}

export function maxPk(jid: string): number {
  const db = open();
  try {
    const pk = (db.prepare('select Z_PK pk from ZWACHATSESSION where ZCONTACTJID = ?').get(jid) as any)?.pk;
    if (!pk) return 0;
    return Number((db.prepare('select max(Z_PK) m from ZWAMESSAGE where ZCHATSESSION = ?').get(pk) as any)?.m ?? 0);
  } finally { db.close(); }
}

export function messagesAfter(jid: string, afterPk: number, limit = 200): WaMsg[] {
  const db = open();
  try {
    const pk = (db.prepare('select Z_PK pk from ZWACHATSESSION where ZCONTACTJID = ?').get(jid) as any)?.pk;
    if (!pk) return [];
    return (db.prepare(`select Z_PK pk, ZISFROMME me, ZTEXT text, ZMESSAGEDATE d, ZMESSAGETYPE t from ZWAMESSAGE
      where ZCHATSESSION = ? and Z_PK > ? order by Z_PK limit ?`).all(pk, afterPk, limit) as any[])
      .map((r) => ({ pk: Number(r.pk), fromMe: !!r.me, text: r.text, ts: Math.round((Number(r.d) + APPLE_EPOCH) * 1000), type: Number(r.t) }));
  } finally { db.close(); }
}
