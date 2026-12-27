// Adapter contract: every agent integration implements this.
import type { AgentId, AgentStatus, SendRequest, SendResult, Thread, TurnDone } from '../lib/types.ts';
import { bus, emitStatus } from '../lib/store.ts';

export interface AdapterInfo {
  id: AgentId;
  label: string;
  /** How the integration reads / writes (shown in the UI). */
  read: string;
  write: string;
  status: AgentStatus;
  detail?: string;
}

/** What a sender may choose for this agent: models (some with their own effort levels) and thinking-effort levels. */
export interface AgentOptions { models: { id: string; label: string; efforts?: string[] }[]; efforts: string[]; /** the choice can only be made when a conversation is started (the agent offers no way to change it afterwards from outside) */ newOnly?: boolean }

export abstract class Adapter {
  abstract readonly id: AgentId;
  abstract readonly label: string;
  abstract readonly readVia: string;
  abstract readonly writeVia: string;
  status: AgentStatus = 'starting';
  detail?: string;

  abstract start(): Promise<void>;
  abstract send(req: SendRequest): Promise<SendResult>;
  async stop(): Promise<void> {}
  /** True when hydrate() visibly changes what the agent's own app shows (so it is only done on request, never in the background). */
  readonly intrusiveHydrate: boolean = false;
  /** Load a (mirrored) thread's history into the store on demand. */
  async hydrate(_threadId: string): Promise<void> {}
  /** Models and thinking efforts that can be picked when sending to this agent (empty lists = nothing to pick). */
  async options(): Promise<AgentOptions> { return { models: [], efforts: [] }; }
  /** Re-read this agent's list of conversations from its own app right now (normally done on a timer). */
  async refresh(): Promise<void> {}
  /** Can a new conversation be started in a folder of the caller's choice? (Needed to work in a project's worktree.) */
  readonly takesFolder: boolean = false;
  /** Stop what the agent is doing in this conversation. False = nothing was running, or the agent offers no way to stop it. */
  async interrupt(_threadId: string): Promise<boolean> { return false; }
  /** Can a message be sent into this conversation? (Some desktop-app sessions are mirrored read-only.) */
  writable(_t: Thread): boolean { return true; }

  info(): AdapterInfo {
    return { id: this.id, label: this.label, read: this.readVia, write: this.writeVia, status: this.status, detail: this.detail };
  }
  protected setStatus(s: AgentStatus, detail?: string) {
    this.status = s; this.detail = detail;
    emitStatus(this.id, s, detail);
  }
  protected turnDone(d: Omit<TurnDone, 'agent'>) {
    bus.emit('turnDone', { agent: this.id, ...d });
  }
}

export const log = (agent: string, ...a: any[]) => console.log(new Date().toISOString().slice(11, 19), `[${agent}]`, ...a);
