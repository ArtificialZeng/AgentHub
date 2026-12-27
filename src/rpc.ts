// One table of methods, three ways in. Every workbench feature is registered here once and is then reachable
//   - from the phone          relay request   { t: 'rpc', m: 'worktree.list', p: {…} }
//   - from the desktop web UI POST /api/rpc   { m, p }
//   - from the agents         MCP tools (src/mcp.ts), which call the same HTTP endpoint
// so a feature never has to be written twice, and what a caller may do is decided in one place.

/** Who is calling: the desktop web UI on this computer, a paired phone, or an agent through MCP. */
export type Via = 'local' | 'phone' | 'agent';
export interface CallContext { via: Via; /** agent id (via = agent) or device name (via = phone) */ who?: string }
export type Handler = (p: any, ctx: CallContext) => any | Promise<any>;
export interface MethodOptions {
  /** Callers that may use it (default: all). Settings that widen what a phone may do are `['local']`. */
  only?: Via[];
}

export class Rpc {
  private methods = new Map<string, { fn: Handler; opt: MethodOptions }>();

  add(name: string, fn: Handler, opt: MethodOptions = {}) {
    if (this.methods.has(name)) throw new Error(`method registered twice: ${name}`);
    this.methods.set(name, { fn, opt });
  }
  names() { return [...this.methods.keys()].sort(); }

  async call(name: string, params: any, ctx: CallContext): Promise<any> {
    const m = this.methods.get(String(name));
    if (!m) throw new Error(`没有这个功能：${name}（电脑端 AgentHub 可能需要升级）`);
    if (m.opt.only && !m.opt.only.includes(ctx.via)) throw new Error(ctx.via === 'phone' ? '这项设置只能在电脑上改' : `${name} is not available to ${ctx.via} callers`);
    return (await m.fn(params && typeof params === 'object' ? params : {}, ctx)) ?? null;
  }
}

/** Parameter checks with messages a person can act on. */
export const need = (v: any, what: string): string => { const s = typeof v === 'string' ? v.trim() : ''; if (!s) throw new Error(`缺少${what}`); return s; };
