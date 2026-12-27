// HTTP API + Server-Sent Events + static web UI. Binds 127.0.0.1 only; every /api call needs the bearer token.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { bus, currentThread, getThread, listItems, listThreads, searchItems } from './lib/store.ts';
import type { Config } from './lib/config.ts';
import type { Router } from './router.ts';
import type { Gateway } from './gateway.ts';
import type { Relay } from './relay.ts';
import type { Mirror } from './mirror.ts';
import type { AgentId } from './lib/types.ts';
import type { Rpc } from './rpc.ts';
import QRCode from 'qrcode';

const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), '../web');
const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

export function startServer(cfg: Config, router: Router, gateway: Gateway, relay: Relay, mirror?: Mirror, rpc?: Rpc) {
  const tokenOk = (req: http.IncomingMessage, url: URL) => {
    const given = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '') || url.searchParams.get('token') || '';
    const a = Buffer.from(given), b = Buffer.from(cfg.token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };
  const json = (res: http.ServerResponse, code: number, body: any) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const readBody = (req: http.IncomingMessage) => new Promise<any>((resolve, reject) => {
    let s = ''; req.setEncoding('utf8'); req.on('data', (c) => { s += c; if (s.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(e); } });
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    try {
      if (!url.pathname.startsWith('/api/')) {
        const f = path.join(WEB, url.pathname === '/' ? 'index.html' : path.normalize(url.pathname).replace(/^(\.\.[/\\])+/, ''));
        if (!f.startsWith(WEB) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end('not found'); return; }
        res.writeHead(200, { 'content-type': MIME[path.extname(f)] ?? 'application/octet-stream', 'cache-control': 'no-cache', 'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'", 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
        fs.createReadStream(f).pipe(res); return;
      }
      if (!tokenOk(req, url)) return json(res, 401, { error: 'unauthorized' });

      // Every workbench method (see workbench/index.ts). `agent` = the caller is an agent's MCP server, not the human.
      if (url.pathname === '/api/rpc' && req.method === 'POST') {
        const b = await readBody(req);
        if (!rpc) return json(res, 404, { error: 'no such endpoint' });
        try { return json(res, 200, { ok: true, r: await rpc.call(String(b.m ?? ''), b.p, b.agent ? { via: 'agent', who: String(b.agent) } : { via: 'local' }) }); }
        catch (e) { return json(res, 200, { ok: false, error: (e as Error).message }); }
      }
      if (url.pathname === '/api/state' && req.method === 'GET') {
        const agents = router.enabled().map((id) => router.get(id)!.info());
        const current = Object.fromEntries(router.enabled().map((id) => [id, currentThread.get(id) ?? null]));
        return json(res, 200, { agents, threads: listThreads(), current, master: cfg.master, gateway: { enabled: gateway.enabled, detail: gateway.detail } });
      }
      if (url.pathname === '/api/items' && req.method === 'GET') {
        const agent = url.searchParams.get('agent') as AgentId | null;
        const threadId = url.searchParams.get('thread') ?? undefined;
        // Only mirrored (app-owned) threads are loaded from the agent's own storage; hub threads are recorded live.
        if (agent && threadId && !url.searchParams.get('after') && getThread(agent, threadId)?.owner === 'app') await router.get(agent)?.hydrate(threadId).catch(() => {});
        return json(res, 200, listItems({ agent: agent ?? undefined, threadId, after: Number(url.searchParams.get('after') ?? 0) || undefined, limit: Number(url.searchParams.get('limit') ?? 300) }));
      }
      // How complete the mirror is: per agent, what there is on this computer and how much of it is stored here.
      if (url.pathname === '/api/sync' && req.method === 'GET') return json(res, 200, mirror ? mirror.report() : { agents: [] });
      // What can be picked when sending to each agent (models, thinking efforts), as the agents themselves report it.
      if (url.pathname === '/api/options' && req.method === 'GET') {
        const out: Record<string, any> = {};
        for (const id of router.enabled()) { try { out[id] = await router.get(id)!.options(); } catch (e) { out[id] = { error: (e as Error).message }; } }
        return json(res, 200, out);
      }
      if (url.pathname === '/api/search' && req.method === 'GET') {
        return json(res, 200, searchItems(url.searchParams.get('q') ?? '', 100));
      }
      if (url.pathname === '/api/send' && req.method === 'POST') {
        const b = await readBody(req);
        const origin = ['web', 'phone', 'api', 'agent'].includes(b.origin) ? b.origin : 'web';
        // Optional: wait (server-side) for each target's turn to finish and return the final replies.
        const waitMs = Math.min(Number(b.waitSec ?? 0), 900) * 1000;
        const done = new Map<string, any>();
        const onDone = (d: any) => done.set(`${d.agent}:${d.threadId}`, d);
        if (waitMs) bus.on('turnDone', onDone);
        try {
          const results: any[] = await router.dispatch(String(b.text ?? ''), origin, { agent: b.agent, threadId: b.threadId || undefined, newThread: !!b.newThread, model: b.model || undefined, effort: b.effort || undefined });
          if (waitMs) {
            const want = results.filter((r) => r.threadId).map((r) => `${r.agent}:${r.threadId}`);
            const t0 = Date.now();
            while (want.some((k) => !done.has(k)) && Date.now() - t0 < waitMs && !req.socket.destroyed) await new Promise((r) => setTimeout(r, 300));
            for (const r of results) {
              const d = done.get(`${r.agent}:${r.threadId}`);
              if (d) { r.reply = d.finalText; r.ok = d.ok; } else if (r.threadId) r.pending = true;
            }
          }
          return json(res, 200, { results });
        } finally { bus.off('turnDone', onDone); }
      }
      // Test harness: run phone-gateway logic for `text` without sending anything to WhatsApp.
      if (url.pathname === '/api/gateway/simulate' && req.method === 'POST') {
        const b = await readBody(req);
        return json(res, 200, { replies: await gateway.simulate(String(b.text ?? '')) });
      }
      if (url.pathname === '/api/gateway/sim-relays' && req.method === 'GET') {
        return json(res, 200, { relays: gateway.simRelays.splice(0) });
      }
      if (url.pathname === '/api/notify' && req.method === 'POST') {
        const b = await readBody(req);
        // The phone app (relay) and the WhatsApp gateway are both "the human's phone": use whichever is on.
        if (!gateway.enabled && !relay.enabled) return json(res, 400, { error: '手机通道没有开启：在「手机配对」页开启中继' });
        const sent = relay.enabled && relay.notify(String(b.from ?? 'hub'), String(b.text ?? ''));
        if (gateway.enabled) await gateway.notify(String(b.from ?? 'hub'), String(b.text ?? '')).catch((e) => { if (!sent) throw e; });
        return json(res, 200, { ok: true });
      }
      // Phone app relay: status + pairing QR (contains the pairing secret, so it is only ever returned to the token holder).
      if (url.pathname === '/api/relay' && req.method === 'GET') {
        const uri = relay.enabled ? relay.pairingUri() : '';
        return json(res, 200, {
          enabled: relay.enabled, connected: relay.connected, url: cfg.relay.url, hubName: cfg.relay.hubName, devices: relay.deviceList(),
          uri, qr: uri ? await QRCode.toString(uri, { type: 'svg', margin: 2, errorCorrectionLevel: 'M' }) : '',
        });
      }
      if (url.pathname === '/api/relay' && req.method === 'POST') {
        const b = await readBody(req);
        if (b.action === 'enable') relay.setEnabled(true, typeof b.url === 'string' && /^(mqtts?|wss?):\/\//.test(b.url) ? b.url : undefined);
        else if (b.action === 'disable') relay.setEnabled(false);
        else if (b.action === 'rotate') relay.rotate();
        else if (b.action === 'rename') relay.rename(String(b.hubName ?? ''));
        else return json(res, 400, { error: 'unknown action' });
        return json(res, 200, { ok: true });
      }
      // An agent is waiting for the human (permission prompt, question…): reported by hooks / adapters, pushed to the phone at once.
      if (url.pathname === '/api/attention' && req.method === 'POST') {
        const b = await readBody(req);
        if (!b.agent) return json(res, 400, { error: 'agent required' });
        bus.emit('attention', { agent: String(b.agent), threadId: b.threadId ? String(b.threadId) : undefined, kind: String(b.kind ?? 'permission'), text: String(b.text ?? '') });
        return json(res, 200, { ok: true });
      }
      if (url.pathname === '/api/current' && req.method === 'POST') {
        const b = await readBody(req);
        if (!router.get(b.agent)) return json(res, 400, { error: 'unknown agent' });
        currentThread.set(b.agent, String(b.threadId));
        return json(res, 200, { ok: true });
      }
      if (url.pathname === '/api/events' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        res.write(': connected\n\n');
        const send = (event: string) => (data: any) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        const handlers: [string, (d: any) => void][] = ['item', 'delta', 'status', 'thread', 'turnDone', 'threadGone', 'attention', 'wb', 'wbnotify'].map((e) => [e, send(e)]);
        for (const [e, h] of handlers) bus.on(e, h);
        const ping = setInterval(() => res.write(': ping\n\n'), 20000);
        req.on('close', () => { clearInterval(ping); for (const [e, h] of handlers) bus.off(e, h); });
        return;
      }
      json(res, 404, { error: 'no such endpoint' });
    } catch (e) {
      json(res, 500, { error: (e as Error).message });
    }
  });
  server.listen(cfg.port, '127.0.0.1');
  return server;
}
