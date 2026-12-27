// Newline-delimited JSON-RPC over a child process's stdio (Codex app-server, ZCode Protocol, …).
import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';

export interface RpcClient {
  child: ChildProcess;
  request(method: string, params?: any, timeoutMs?: number): Promise<any>;
  notify(method: string, params?: any): void;
  respond(id: any, result: any): void;
  onMessage(fn: (m: any) => void): () => void;
  onExit(fn: (code: number | null) => void): void;
  stderrTail(): string;
  close(): void;
}

export function spawnRpc(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; bare?: boolean } = {}): RpcClient {
  const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const wrap = (o: any) => (opts.bare ? o : { jsonrpc: '2.0', ...o });
  let nextId = 1;
  const pending = new Map<any, { resolve: (v: any) => void; reject: (e: any) => void; t: NodeJS.Timeout }>();
  const listeners = new Set<(m: any) => void>();
  let stderr = '';
  child.stderr!.on('data', (b) => { stderr = (stderr + b.toString()).slice(-4000); });
  createInterface({ input: child.stdout! }).on('line', (line) => {
    if (!line.trim()) return;
    let m: any;
    try { m = JSON.parse(line); } catch { return; }
    if (m.id !== undefined && !m.method && pending.has(m.id)) {
      const p = pending.get(m.id)!; pending.delete(m.id); clearTimeout(p.t);
      m.error ? p.reject(Object.assign(new Error(m.error.message ?? 'rpc error'), { rpc: m.error })) : p.resolve(m.result);
      return;
    }
    for (const l of listeners) { try { l(m); } catch (e) { console.error('[rpc listener]', e); } }
  });
  child.on('exit', () => { for (const [, p] of pending) { clearTimeout(p.t); p.reject(new Error('process exited')); } pending.clear(); });
  // could not be started at all (not installed, not on PATH): same as having exited
  child.on('error', (e) => { stderr = (stderr + `\n${e.message}`).slice(-4000); for (const [, p] of pending) { clearTimeout(p.t); p.reject(new Error(`could not start ${cmd}: ${e.message}`)); } pending.clear(); child.emit('exit', -1); });
  const write = (o: any) => { if (child.stdin!.writable) child.stdin!.write(JSON.stringify(wrap(o)) + '\n'); };
  return {
    child,
    request(method, params, timeoutMs = 60000) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => { pending.delete(id); reject(new Error(`timeout: ${method}`)); }, timeoutMs);
        pending.set(id, { resolve, reject, t });
        write({ id, method, params });
      });
    },
    notify: (method, params) => write({ method, params }),
    respond: (id, result) => write({ id, result }),
    onMessage(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    onExit(fn) { child.on('exit', fn); },
    stderrTail: () => stderr,
    close() { try { child.stdin!.end(); } catch {} child.kill(); },
  };
}
