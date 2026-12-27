# How AgentHub is built

```
   phone (Android / iOS)                                   your computer
 ┌──────────────────────┐                        ┌──────────────────────────────────────┐
 │ chats · workbench    │   both sides dial OUT  │  hub (Node, one process)             │
 │ full offline backup  │                        │                                      │
 │ (SQLite / files)     │ ──TLS──► MQTT ◄──TLS── │  relay ─┐                            │
 └──────────────────────┘        broker          │         │   one table of methods     │
        AES-256-GCM, key only in the QR code     │  HTTP ──┼─► (src/rpc.ts)             │
                                                 │         │      │                     │
   browser on the computer ── 127.0.0.1:7788 ──► │  MCP  ──┘      ├─ conversations     │
   other agents ── stdio MCP (hub_* tools) ────► │                └─ workbench          │
                                                 │  hub.sqlite: every conversation      │
                                                 └──┬───────┬───────┬────────┬──────────┘
                                                  Claude   Codex  OpenCode  … (adapters)
```

## The three decisions everything else follows from

1. **The computer is the server.** The hub reads every agent's conversations into one SQLite database, including those
   you started in the agents' own desktop apps, and keeps running agents alive. Phones and browsers are views of it.
2. **Nobody has to reach anybody.** The phone and the computer both open an outgoing TLS connection to an MQTT broker.
   No port is opened, no VPN is needed, and they can sit in different networks. The broker sees only ciphertext: the key
   is made on the computer and travels in the QR code.
3. **One table of methods, three ways in.** A feature is written once (`src/workbench/*`), registered in `src/rpc.ts`,
   and is then available to the web page (`POST /api/rpc`), to phones (relay message `rpc`) and, where it makes sense, to
   other agents (MCP). Each method says who may call it: `local`, `phone`, `agent`.

## Source map

| Path | What it does |
|---|---|
| `src/main.ts` | Starts everything |
| `src/adapters/` | One file per integrated agent (Claude Code, Codex, DeepSeek/codewhale, Antigravity, Muse) and `cli-agent.ts` for every other command-line agent |
| `src/agents/` | The catalogue of command-line agents and which of them are installed |
| `src/mirror.ts` | Reads the desktop apps' conversations in the background |
| `src/lib/store.ts` | The database: conversations, messages, full-text search |
| `src/router.ts` | `@agent` addressing, queueing, forwarding |
| `src/rpc.ts`, `src/server.ts`, `src/relay.ts`, `src/mcp.ts` | The method table and its three ways in |
| `src/workbench/` | Projects and worktrees, review, orchestration, terminals, schedules, usage |
| `web/` | The page for the computer: plain ES modules, no build step |
| `android/` | Kotlin + Jetpack Compose |
| `ios/` | SwiftUI, no dependencies |
| `scripts/dev-hub.ts` | A hub with pretend agents and a demo repository, for developing and testing without touching real ones |

## The relay

Topics are `ah1/<room>/up` (phone → hub), `ah1/<room>/d/<device>` (hub → one phone), `ah1/<room>/ev` (hub → all) and
`ah1/<room>/hub` (presence; retained where the broker keeps such messages, and not required). The room and the AES key are derived from the pairing secret with HKDF. A message
is JSON, deflated, encrypted with AES-256-GCM; large answers are split into parts. "Replace key" on the pairing page
makes a new secret, after which old phones can neither read nor write.

What the broker's operator can see: that two clients talk, when, and how much. What it cannot see: anything they say.
Any MQTT broker works; run your own if the default public one is not good enough for you.

## Workbench

- **Worktrees** (`worktrees.ts`, `git.ts`). Every task gets its own branch in its own folder under
  `~/AgentHub-data/worktrees`. Git is called as a program with an argument list, never through a shell. A merge that
  would conflict is aborted and leaves everything as it was. Removing a worktree with uncommitted work needs a second
  confirmation; a branch that was not merged is kept.
- **Orchestration** (`orchestrator.ts`). A *run* holds one or more *tasks*. `single`: one agent. `race`: several agents,
  same goal, separate worktrees; another agent can judge; you merge one. `plan`: one agent proposes steps with
  dependencies, you edit and approve, independent steps run in parallel. State is in the database, so a restart of the
  hub carries on.
- **Questions** (`hub_ask_human`). An agent can stop and ask. The question appears on the phone with buttons; the answer
  goes back to the agent.
- **Review** (`review.ts`). The diff against the base branch, notes on lines, notes sent back to an agent as one message;
  commit, push and pull requests through `git` and `gh`.
- **Terminals** (`terminals.ts`). Real terminals in tmux, so they survive the phone, the browser and the hub.
- **Schedules** (`automations.ts`) and **usage** (`usage.ts`, read from the agents' local logs only).

## Safety

- The hub listens on `127.0.0.1` only and every request needs the token.
- **A terminal from the phone is off until you turn it on at the computer.** So are a project's setup command and quick
  commands: they can only be edited at the computer. Agents cannot open terminals through the hub.
- Holding the pairing code means being able to talk to your agents. Treat it like a password.
- Agents keep the permissions you gave them. "Act without asking" is per agent, off by default, and can only be switched
  on at the computer.
- Other apps' databases are opened read-only; credential files are not read.

## Orca and AgentHub

[Orca](https://github.com/stablyai/orca) is a desktop IDE for fleets of coding agents, with a companion app. AgentHub
takes the same ideas and starts from the phone.

| Orca | AgentHub 1.0 | On the phone |
|---|---|---|
| Parallel worktrees | Projects → worktrees, one per task | ✓ |
| Fan one prompt out, compare, merge the winner | Race, with an optional judge | ✓ |
| Orchestration: one agent splits work over others | Plan → approve → parallel steps; `hub_delegate` between agents | ✓ |
| Agent needs you | Question cards with buttons, notifications | ✓ |
| Annotate AI diffs | Notes on lines, sent to the agent together | ✓ |
| Commit, push, pull request, checks | ✓ (through `git` and `gh`) | ✓ |
| Terminal, splits | Terminals in tmux; panes side by side in the browser | ✓ (one at a time) |
| File explorer | Read only | ✓ |
| Automations | Schedules with cron | ✓ |
| Usage tracking | From local logs; limits where the agent records them | ✓ |
| Any CLI agent | Catalogue of 17 plus your own; 5 deep integrations | ✓ |
| Chats of the vendors' desktop apps | Mirrored completely | ✓, with an offline backup |
| Browser with Design Mode, computer use, emulators, cloud VMs, SSH hosts, Slack/Linear bots, plugins, account switching, editing files | Not in AgentHub | — |

If you work at a desk all day, use Orca. If you want your agents in your pocket, use AgentHub. They can run side by side.
