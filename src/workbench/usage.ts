// How much the agents were used: tokens per day, agent and model, counted from the records the agents keep on this
// computer (Claude Code and Codex) and from what command-line agents report after each turn. No account is contacted
// and no credentials are read; plan limits come from Codex itself.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { log } from '../adapters/base.ts';
import { bus, markGet, markSet, rawDb } from '../lib/store.ts';
import type { Router } from '../router.ts';
import { changed } from './db.ts';

const DAYS = 35, CHUNK = 4 * 1024 * 1024;
interface U { inp: number; outp: number; cr: number; cw: number }
const day = (ts: number) => { const d = new Date(ts); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const up = rawDb.prepare(`insert into wb_usage (day, agent, model, inp, outp, cr, cw, n) values (?, ?, ?, ?, ?, ?, ?, ?)
  on conflict(day, agent, model) do update set inp = inp + excluded.inp, outp = outp + excluded.outp, cr = cr + excluded.cr, cw = cw + excluded.cw, n = n + excluded.n`);

export class Usage {
  private router: Router; private busy = false; private scanned = 0;
  constructor(router: Router) { this.router = router; }
  start(records = true) {
    bus.on('usage', (u: any) => { this.add(Date.now(), u.agent, u.model, { inp: Number(u.input) || 0, outp: Number(u.output) || 0, cr: Number(u.cacheRead) || 0, cw: Number(u.cacheWrite) || 0 }, 1); });
    if (!records) return;
    setTimeout(() => this.scan(), 45000).unref();
    setInterval(() => this.scan(), 10 * 60000).unref();
  }
  private add(ts: number, agent: string, model: string, u: U, n: number) { if (u.inp || u.outp || u.cr || u.cw) up.run(day(ts), agent, model || '', u.inp, u.outp, u.cr, u.cw, n); }

  async scan(roots = { claude: path.join(os.homedir(), '.claude/projects'), codex: path.join(os.homedir(), '.codex/sessions') }) {
    if (this.busy) return; this.busy = true;
    try {
      const since = Date.now() - DAYS * 86400e3;
      for (const [agent, root] of Object.entries(roots)) for (const f of await this.walk(root, since)) await this.file(agent, f, since).catch(() => {});
      this.scanned = Date.now(); changed('usage');
    } catch (e) { log('usage', (e as Error).message); } finally { this.busy = false; }
  }
  private async walk(dir: string, since: number, depth = 0): Promise<string[]> {
    const out: string[] = [];
    let list: fs.Dirent[]; try { list = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return out; }
    for (const d of list) {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) { if (depth < 5) out.push(...await this.walk(p, since, depth + 1)); }
      else if (d.name.endsWith('.jsonl')) { try { if ((await fs.promises.stat(p)).mtimeMs > since) out.push(p); } catch {} }
    }
    return out;
  }
  /** Read what was added to a record since last time. State: position, the last messages counted, the current model. */
  private async file(agent: string, file: string, since: number) {
    const st: { o: number; m?: string; t?: number; seen: [string, U][] } = markGet('usage', file) ?? { o: 0, seen: [] };
    const fh = await fs.promises.open(file, 'r');
    try {
      const size = (await fh.stat()).size;
      if (size < st.o) { markSet('usage', file, { ...st, o: size }); return; } // rewritten: counted already, only follow from here
      if (size === st.o) return;
      const seen = new Map(st.seen);
      const buf = Buffer.alloc(CHUNK);
      let pos = st.o;
      while (pos < size) {
        const { bytesRead } = await fh.read(buf, 0, CHUNK, pos); if (!bytesRead) break;
        const nl = buf.subarray(0, bytesRead).lastIndexOf(10);
        if (nl < 0) { if (bytesRead < CHUNK) break; pos += bytesRead; continue; } // a single gigantic line: skipped
        for (const line of buf.subarray(0, nl).toString('utf8').split('\n')) {
          if (agent === 'claude') {
            if (!line.includes('"usage"') || !line.includes('"assistant"')) continue;
            let d: any; try { d = JSON.parse(line); } catch { continue; }
            const u = d.message?.usage, id = d.message?.id, ts = Date.parse(d.timestamp ?? ''); if (d.type !== 'assistant' || !u || !id || !(ts > since)) continue;
            // one answer is written as several lines with the same id, the later ones with the final numbers
            const now: U = { inp: u.input_tokens ?? 0, outp: u.output_tokens ?? 0, cr: u.cache_read_input_tokens ?? 0, cw: u.cache_creation_input_tokens ?? 0 };
            const was = seen.get(id); seen.delete(id); seen.set(id, now);
            if (seen.size > 40) seen.delete(seen.keys().next().value!);
            this.add(ts, 'claude', String(d.message.model ?? ''), { inp: Math.max(0, now.inp - (was?.inp ?? 0)), outp: Math.max(0, now.outp - (was?.outp ?? 0)), cr: Math.max(0, now.cr - (was?.cr ?? 0)), cw: Math.max(0, now.cw - (was?.cw ?? 0)) }, was ? 0 : 1);
          } else {
            const ctx = line.includes('"turn_context"'); if (!ctx && !line.includes('"token_count"')) continue;
            let d: any; try { d = JSON.parse(line); } catch { continue; }
            if (d.type === 'turn_context') { st.m = d.payload?.model ?? st.m; continue; }
            const i = d.payload?.info, l = i?.last_token_usage, total = i?.total_token_usage?.total_tokens, ts = Date.parse(d.timestamp ?? '');
            if (!l || total === st.t) continue; // the same numbers are repeated when only the limits changed
            st.t = total; if (!(ts > since)) continue;
            const cr = l.cached_input_tokens ?? 0;
            this.add(ts, 'codex', String(st.m ?? ''), { inp: Math.max(0, (l.input_tokens ?? 0) - cr), outp: l.output_tokens ?? 0, cr, cw: 0 }, 1);
          }
        }
        pos += nl + 1;
        st.o = pos; st.seen = [...seen].slice(-40); markSet('usage', file, st);
        await new Promise((r) => setTimeout(r, 5)); // other work goes first
      }
    } finally { await fh.close(); }
  }

  async report(days = 14) {
    const from = day(Date.now() - (Math.min(Math.max(days, 1), 90) - 1) * 86400e3);
    const rows = rawDb.prepare('select * from wb_usage where day >= ? order by day').all(from) as any[];
    const limits: any[] = [];
    const cx: any = this.router.get('codex');
    if (typeof cx?.limits === 'function') { try { for (const l of await cx.limits()) limits.push({ agent: 'codex', ...l }); } catch {} }
    return { from, rows: rows.map((r) => ({ d: r.day, a: r.agent, m: r.model, in: r.inp, out: r.outp, cr: r.cr, cw: r.cw, n: r.n })), limits, scanned: this.scanned };
  }
}
