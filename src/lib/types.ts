// Shared types. Only erasable TypeScript syntax (Node runs .ts files directly via type stripping).

/** The agents with an integration of their own; any other id is a command-line agent from agents/catalog.ts or config.json. */
export type BuiltinAgentId = 'codex' | 'claude' | 'deepseek' | 'antigravity' | 'muse' | 'zcode';
export type AgentId = BuiltinAgentId | (string & {});
export type AgentStatus = 'starting' | 'idle' | 'running' | 'error' | 'disabled';
export type Role = 'user' | 'agent' | 'reasoning' | 'tool' | 'system' | 'error';
/** hub = started/owned by AgentHub (read+write); app = owned by the agent's own desktop app (mirrored read-only). */
export type ThreadOwner = 'hub' | 'app';
/** Where a user message came from. */
export type Origin = 'web' | 'phone' | 'api' | 'agent' | 'app';

export interface Item {
  id?: number;
  agent: AgentId;
  threadId: string;
  role: Role;
  text: string;
  ts: number; // ms epoch
  origin?: Origin;
  /** Last agent message of a turn. */
  final?: boolean;
  /** Adapter-specific dedupe key (e.g. native item id) — unique per agent. */
  nativeId?: string;
}

export interface Thread {
  agent: AgentId;
  id: string;
  title: string;
  /** Display name chosen by the human (phone app / web UI); the agent's own title stays in `title`. */
  alias?: string;
  /** Pinned to the top of the conversation list (ms epoch of when it was pinned). */
  pinned?: number;
  owner: ThreadOwner;
  status?: AgentStatus;
  updatedAt: number;
  cwd?: string;
  /** Sub-conversation (an agent's sub-agent): id of the conversation, of the same agent, that started it. */
  parent?: string;
  /** Role name of a sub-conversation's agent (e.g. "Researcher"). */
  sub?: string;
  /** Gone from the agent's own app: kept in the store, not listed. */
  hidden?: boolean;
}

export interface SendRequest {
  text: string;
  /** Model and thinking effort chosen by the sender (phone / web). Empty = the agent's or the conversation's own default. */
  model?: string;
  effort?: string;
  threadId?: string; // omit -> agent's current hub thread (created if needed)
  newThread?: boolean;
  origin: Origin;
  /** Folder a new conversation works in (a project or one of its worktrees). Omitted = the hub's own workspace. */
  cwd?: string;
  /** Name for a new conversation. */
  title?: string;
  /** Started by a task or a schedule: does not become the agent's "current" conversation. */
  background?: boolean;
}

export interface SendResult {
  threadId: string;
  /** Accepted but not delivered yet (the agent's own app is mid-turn in that conversation); it is sent when the turn ends. */
  queued?: boolean;
}

export interface TurnDone {
  agent: AgentId;
  threadId: string;
  finalText: string;
  ok: boolean;
}
