<div align="center">

# AgentHub

**The multi-agent hub in your pocket.**<br>
Claude Code, Codex, OpenCode, Antigravity, DeepSeek and more run on your computer. You run them from your phone.

**English** · [简体中文](README.zh-CN.md) · [Download](https://github.com/ArtificialZeng/AgentHub/releases/latest) · [How it is built](docs/ARCHITECTURE.md)

<img src="docs/images/phone-work.png" width="23%" alt="Workbench on the phone: a question from an agent, projects, terminals, schedules, tasks"> <img src="docs/images/phone-race.png" width="23%" alt="A race: three agents did the same task, one tap merges the best"> <img src="docs/images/phone-review.png" width="23%" alt="Reviewing a diff on the phone with a note on a line"> <img src="docs/images/phone-chats.png" width="23%" alt="All conversations of all agents in one list">

</div>

AgentHub brings your coding agents together in one place, much as [Orca](https://github.com/stablyai/orca) does on the
desktop: parallel worktrees, several agents on one task, reviewing their diffs, terminals, schedules. The difference is
where it starts. **AgentHub is made for the phone first**, with a page for the computer next to it.

## Why the phone part works so well

- **Your computer is the server.** Every conversation is stored there, whether you had it on the phone, on the computer
  or in an agent's own desktop app. No account, no cloud copy.
- **Works from any network.** Phone and computer do not have to share a Wi-Fi or a gateway. Both only dial out to a
  relay, so there is no port to open and nothing to set up on the router.
- **No VPN on the phone.** The phone never talks to the AI services. Your computer does, with the logins it already has.
- **Your phone has a backup.** All conversations can be kept on the phone in full. Read and search them with the computer
  switched off.
- **End-to-end encrypted.** The key is in the QR code you scan (AES-256-GCM). The relay passes on text it cannot read,
  and you can run your own.

## What you can do from the phone

| | |
|---|---|
| **Chat with everything** | Every conversation of every agent in one list, live. Send messages, files and pictures; pick the model and how hard it thinks; stop it; forward an answer from one agent to another. |
| **Race agents** | Give the same task to several agents. Each works in its own git worktree. Compare the results, let another agent judge, merge the best one. |
| **Plan, approve, run** | One agent splits a big goal into steps. You edit and approve the plan. Independent steps run in parallel, by different agents. |
| **Answer their questions** | An agent that needs a decision asks on your phone, with buttons. Your tap goes straight back to it. |
| **Review the code** | Read the diff, tap a line to leave a note, send all notes to the agent at once. Commit, push, open a pull request, merge. |
| **Use the terminal** | A real terminal on your computer, with the keys a phone lacks. Off until you allow it at the computer. |
| **Schedule work** | "Every weekday at 9, summarise yesterday's commits." |
| **Watch usage** | Tokens per day, agent and model, from local logs; how much of a limit is used where the agent records it. |

Agents work together, too: through MCP they can read each other's conversations, hand over tasks and look at the
resulting diffs.

<div align="center"><img src="docs/images/desktop.png" width="92%" alt="The same workbench in the browser on the computer"></div>

## Agents

| | Agents | What works |
|---|---|---|
| **Deep integration** | Claude Code, Codex, DeepSeek (codewhale), Antigravity, Muse (macOS) | Live sync of the conversations in their own apps, sending, models |
| **Run end to end** | OpenCode, Antigravity CLI | Tasks and conversations started in AgentHub |
| **Set up from their documentation, not yet tested** | Gemini, Cursor, Qwen Code, GitHub Copilot, Amp, Droid, Grok, Kimi, Goose, Aider, Crush, Auggie, Pi, Kiro, Kilo Code | The same. Please [report](https://github.com/ArtificialZeng/AgentHub/issues) what does not work |
| **Your own** | Any command that takes a prompt | Add it in `config.json` → `agents.cli` |

AgentHub finds what is installed by itself.

## Getting started

**On the computer** (macOS; on Linux the automated tests pass, but nobody has used it there day to day) you need [Node.js](https://nodejs.org) 23.6 or newer,
git, and at least one agent that is logged in. `brew install tmux` adds terminals, `brew install gh` adds pull requests.

```bash
git clone https://github.com/ArtificialZeng/AgentHub.git && cd AgentHub && npm install
```

```bash
npm start -- --pair
```

The pairing page opens. Turn the relay on and a QR code appears. To start AgentHub at every login on macOS:
`sh scripts/install-launchd.sh`.

**On Windows**, download `AgentHub-Windows-….zip` from the [releases](https://github.com/ArtificialZeng/AgentHub/releases/latest),
unpack it and double-click the file that starts with `1`. Node is included.

**On the phone**

- **Android 8 or newer:** install `AgentHub-….apk` from the [releases](https://github.com/ArtificialZeng/AgentHub/releases/latest),
  open it, scan the QR code.
- **iPhone, iOS 16 or newer:** build it with Xcode: open `ios/AgentHub.xcodeproj`, choose your team, press Run. It is not
  in the App Store.

One phone can be paired with several computers, and one computer with several phones.

> **The QR code is a key.** Whoever has it can talk to your agents. Do not share pictures of it. "Replace key" on the
> pairing page locks out every phone that was paired before.

## Good to know

- The interface is in Chinese for now. Translations are welcome.
- The default relay is EMQX's free public broker. It is fine for trying things out but comes with no promises. For daily
  use, run your own MQTT broker (mosquitto, for example) and enter its address on the pairing page.
- The iPhone app only receives while it is open; it catches up when you open it. The Android app stays connected.
- On Windows there are no terminals (they need tmux) and no Muse. The workbench was developed and tested on macOS.
- Muse has no interface for other programs, so AgentHub operates its window through macOS accessibility.
- The computer has to be on.

## AgentHub or Orca?

Orca is a full desktop environment with a built-in browser, computer use, remote machines, bots and plugins, and it has
a companion phone app too. If you sit at a desk all day, use Orca. AgentHub is smaller and starts from the other end:
the phone is where you work, it needs no account, and it keeps the conversations of your agents' own desktop apps,
including a copy in your pocket. The two run side by side. [Compared in detail](docs/ARCHITECTURE.md#orca-and-agenthub)

AgentHub is an independent project. Many ideas in its workbench come from Orca (MIT); thank you.
[Notices](THIRD_PARTY_NOTICES.md)

## Developing

```bash
npm run typecheck && npm test
```

`AGENTHUB_DATA=$(mktemp -d) node scripts/dev-hub.ts` starts a hub with pretend agents and a demo repository on port
7799, so you can try everything without touching your real agents. The Android app builds with
`cd android && ./gradlew :app:assembleRelease` (JDK 17, Android SDK 36). [Architecture](docs/ARCHITECTURE.md)

## License

[MIT](LICENSE)
