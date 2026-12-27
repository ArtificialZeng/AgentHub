#!/usr/bin/env node
// Claude Code "Notification" hook: tells AgentHub that a Claude session is waiting for the human (permission prompt,
// question), so the phone app shows it at once. Notify-only: it never answers the prompt and never blocks Claude.
//
// Install (once, in ~/.claude/settings.json):
//   "hooks": { "Notification": [ { "hooks": [ { "type": "command", "command": "/opt/homebrew/bin/node /Users/<you>/AgentHub/scripts/claude-attention-hook.mjs" } ] } ] }
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

try {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const ev = JSON.parse(input || '{}');
  const msg = String(ev.message ?? '');
  const type = String(ev.notification_type ?? '');
  // "Claude is waiting for your input" after a finished turn is not a prompt: the reply itself is already announced.
  const idle = type === 'idle_prompt' || /waiting for your input/i.test(msg);
  if (!idle && ev.session_id) {
    const kind = type === 'permission_prompt' || /permission/i.test(msg) ? 'permission' : 'question';
    const cfg = JSON.parse(fs.readFileSync(path.join(process.env.AGENTHUB_DATA ?? path.join(os.homedir(), 'AgentHub-data'), 'config.json'), 'utf8'));
    const r = await fetch(`http://127.0.0.1:${cfg.port}/api/attention`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'claude', threadId: ev.session_id, kind, text: msg }),
      signal: AbortSignal.timeout(3000),
    });
    if (process.env.AGENTHUB_HOOK_DEBUG) console.error(`agenthub attention (${kind}): HTTP ${r.status}`);
  } else if (process.env.AGENTHUB_HOOK_DEBUG) console.error('agenthub attention: skipped (idle prompt or no session id)');
} catch (e) { if (process.env.AGENTHUB_HOOK_DEBUG) console.error('agenthub attention failed:', e.message); /* AgentHub not running: nothing to do */ }
process.exit(0);
