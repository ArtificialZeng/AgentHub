// Terminals on this computer that a phone or the web page can look at and type into. They live in a tmux server of
// their own (nothing of yours in tmux is touched), so they survive a restart of the hub, and tmux does the terminal
// emulation: what is sent out is the finished screen, not a stream of control codes.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import os from 'node:os';
import { DATA_DIR } from '../lib/config.ts';
import { cli, WIN } from '../lib/platform.ts';
import { changed, newId } from './db.ts';

const KEYS = new Set(['Enter', 'Escape', 'Tab', 'BTab', 'Up', 'Down', 'Left', 'Right', 'BSpace', 'DC', 'Home', 'End', 'PageUp', 'PageDown', 'Space', ...'abcdefghijklmnopqrstuvwxyz'.split('').map((c) => `C-${c}`)]);

export class Terminals {
  private socket = `agenthub-${crypto.createHash('sha1').update(DATA_DIR).digest('hex').slice(0, 8)}`;
  private titles = new Map<string, string>();

  /** '' when terminals work here, otherwise why not. */
  unavailable() { return WIN ? '终端功能需要 tmux，Windows 上暂不支持' : cli('tmux').found ? '' : '终端功能需要 tmux：在电脑上运行 brew install tmux（或 apt install tmux）后即可使用'; }

  private tmux(args: string[], input?: string): Promise<string> {
    const why = this.unavailable(); if (why) return Promise.reject(new Error(why));
    const env: NodeJS.ProcessEnv = { ...process.env, LANG: process.env.LANG ?? 'en_US.UTF-8' }; delete env.TMUX; delete env.TMUX_PANE;
    return new Promise((res, rej) => { const c = execFile(cli('tmux').file, ['-L', this.socket, '-f', '/dev/null', ...args], { env, timeout: 10000, maxBuffer: 16e6 }, (e, so, se) => (e ? rej(new Error(/no server running|can't find|error connecting/.test(String(se)) ? '这个终端已经关闭' : String(se).trim() || e.message)) : res(String(so)))); if (input !== undefined) c.stdin!.end(input); });
  }
  private id(v: any) { const s = String(v ?? ''); if (!/^t[0-9a-f]{8}$/.test(s)) throw new Error('这个终端已经关闭'); return s; }

  async open(o: { cwd?: string; cmd?: string; title?: string; cols?: number; rows?: number }) {
    const id = `t${newId(4)}`;
    const size = (v: any, d: number, lo: number, hi: number) => String(Math.min(hi, Math.max(lo, Math.round(Number(v)) || d)));
    await this.tmux(['new-session', '-d', '-s', id, '-x', size(o.cols, 80, 20, 300), '-y', size(o.rows, 30, 8, 120), '-c', o.cwd ?? os.homedir(), ';', 'set-option', '-g', 'status', 'off', ';', 'set-option', '-g', 'history-limit', '5000', ';', 'set-option', '-g', 'default-terminal', 'screen-256color', ';', 'set-window-option', '-g', 'window-size', 'manual']);
    if (o.title) await this.tmux(['set-option', '-t', id, '@title', o.title.slice(0, 60)]).catch(() => {});
    if (o.cmd?.trim()) { await this.tmux(['send-keys', '-t', id, '-l', '--', o.cmd.trim()]); await this.tmux(['send-keys', '-t', id, 'Enter']); }
    changed('terminals');
    return { id };
  }
  async list() {
    if (this.unavailable()) return [];
    const o = await this.tmux(['list-sessions', '-F', '#{session_name}\t#{pane_current_command}\t#{pane_current_path}\t#{session_created}\t#{session_activity}\t#{@title}']).catch(() => '');
    return o.split('\n').filter(Boolean).map((l) => { const [id, cmd, cwd, at, act, title] = l.split('\t'); return { id, cmd, cwd, at: Number(at) * 1000, act: Number(act) * 1000, title: title ?? '' }; }).filter((t) => /^t[0-9a-f]{8}$/.test(t.id)).sort((a, b) => b.at - a.at);
  }
  /** The screen with `lines` lines of scrollback. Waits (up to `waitMs`) for a change when the caller already has version `have`. */
  async read(p: { id: string; have?: string; lines?: number; waitMs?: number }) {
    const id = this.id(p.id); const until = Date.now() + Math.min(Math.max(Number(p.waitMs) || 0, 0), 15000);
    const back = Math.min(Math.max(Number(p.lines) || 0, 0), 2000);
    for (;;) {
      const [text, info] = await Promise.all([this.tmux(['capture-pane', '-p', '-e', '-t', id, '-S', `-${back}`]), this.tmux(['display-message', '-p', '-t', id, '#{cursor_x}\t#{cursor_y}\t#{pane_width}\t#{pane_height}\t#{history_size}\t#{pane_current_command}\t#{pane_current_path}'])]);
      const [cx, cy, cols, rows, hist, cmd, cwd] = info.trim().split('\t');
      const v = crypto.createHash('sha1').update(text).update(info).digest('hex').slice(0, 12);
      if (v !== p.have || Date.now() >= until) return { v, same: v === p.have, text: v === p.have ? '' : text.replace(/\n$/, ''), cx: Number(cx), cy: Number(cy) + Math.min(back, Number(hist)), cols: Number(cols), rows: Number(rows), cmd, cwd };
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  /** Type text and/or press named keys. */
  async write(p: { id: string; text?: string; keys?: string[] }) {
    const id = this.id(p.id); const text = String(p.text ?? '').slice(0, 20000);
    if (text.includes('\n')) { await this.tmux(['load-buffer', '-b', id, '-'], text); await this.tmux(['paste-buffer', '-d', '-p', '-b', id, '-t', id]); }
    else if (text) await this.tmux(['send-keys', '-t', id, '-l', '--', text]);
    for (const k of (Array.isArray(p.keys) ? p.keys : []).slice(0, 50)) { if (!KEYS.has(k)) throw new Error(`不支持的按键：${String(k).slice(0, 20)}`); await this.tmux(['send-keys', '-t', id, k]); }
  }
  async resize(p: { id: string; cols: number; rows: number }) { await this.tmux(['resize-window', '-t', this.id(p.id), '-x', String(Math.min(300, Math.max(20, Math.round(p.cols) || 80))), '-y', String(Math.min(120, Math.max(8, Math.round(p.rows) || 30)))]); }
  async close(id: string) { await this.tmux(['kill-session', '-t', this.id(id)]); changed('terminals'); }
}
