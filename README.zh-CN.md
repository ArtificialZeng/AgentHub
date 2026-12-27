<div align="center">

# AgentHub

**装在手机里的多 Agent 中心**<br>
Claude Code、Codex、OpenCode、Antigravity、DeepSeek……都在你的电脑上干活，你用手机指挥它们。

[English](README.md) · **简体中文** · [下载](https://github.com/ArtificialZeng/AgentHub/releases/latest) · [使用说明](使用说明.md) · [架构](docs/ARCHITECTURE.md)

<img src="docs/images/phone-work.png" width="23%" alt="手机上的工作台"> <img src="docs/images/phone-race.png" width="23%" alt="竞赛：几个 agent 做同一件事"> <img src="docs/images/phone-review.png" width="23%" alt="在手机上审阅改动并写批注"> <img src="docs/images/phone-chats.png" width="23%" alt="所有 agent 的对话在一个列表里">

</div>

AgentHub 是一个多 Agent 集成工具：把你电脑上的各个编程 agent 接到一起。基本上就是电脑上的
[Orca](https://github.com/stablyai/orca) 做的事：并行工作区、多个 agent 协作、审阅改动、终端、定时任务。
区别在于 **AgentHub 以手机为主**，电脑上另有一个网页版。

## 为什么用手机也顺手

- **你的电脑就是服务器。** 手机上聊的、电脑上聊的、各个 agent 自己的桌面 App 里聊的，全部对话都存在你自己的电脑里。不用注册账号，也没有云端副本。
- **不同网络也能用。** 手机和电脑不需要在同一个 Wi-Fi 或同一个网关下。两边都只是主动连到一个中继，不用开端口，不用设置路由器。
- **手机不用全局翻墙。** 手机从不直接访问 AI 服务，访问它们的是你的电脑，用的是电脑上已经登录好的账号。
- **手机里也有备份。** 全部对话可以完整存一份在手机里，电脑关机时照样能翻看、能搜索。
- **端到端加密。** 密钥在你扫的二维码里（AES-256-GCM）。中继只转发它看不懂的密文，也可以换成你自己的中继。

## 在手机上能做什么

| | |
|---|---|
| **和所有 agent 聊** | 所有 agent 的所有对话在一个列表里，实时同步。发消息、发文件和图片，选模型和思考强度，随时停止，把一个 agent 的回答转给另一个。 |
| **竞赛** | 同一件事交给几个 agent，各自在独立的 git 工作区里做。比较结果，可以让另一个 agent 当评审，采用最好的一份。 |
| **先出计划** | 一个 agent 把大目标拆成几步，你修改、确认之后再开始。没有依赖的步骤由不同的 agent 并行完成。 |
| **回答它们的问题** | agent 拿不定主意时会问到你手机上，选项就是按钮，点一下答案就送回去。 |
| **审阅代码** | 看改动，点某一行写批注，攒在一起发给 agent。提交、推送、建 PR、合并都可以。 |
| **用终端** | 电脑上真正的终端，补齐了手机键盘没有的按键。默认关闭，要在电脑上打开。 |
| **定时任务** | “工作日早上 9 点，总结昨天的提交。” |
| **看用量** | 按天、按 agent、按模型统计 token，数据来自本地日志；agent 有记录额度的，也会显示用了多少。 |

agent 之间也能协作：通过 MCP，它们可以读彼此的对话、互相派任务、查看对方改了什么。

<div align="center"><img src="docs/images/desktop.png" width="92%" alt="电脑浏览器里的同一个工作台"></div>

## 支持的 agent

| | Agent | 能做什么 |
|---|---|---|
| **深度集成** | Claude Code、Codex、DeepSeek（codewhale）、Antigravity、Muse（仅 macOS） | 实时同步它们自己 App 里的对话，发消息，选模型 |
| **完整跑通过** | OpenCode、Antigravity CLI | 在 AgentHub 里开的任务和对话 |
| **按官方文档接入，还没有实测** | Gemini、Cursor、Qwen Code、GitHub Copilot、Amp、Droid、Grok、Kimi、Goose、Aider、Crush、Auggie、Pi、Kiro、Kilo Code | 同上。有问题请[反馈](https://github.com/ArtificialZeng/AgentHub/issues) |
| **你自己的** | 任何能接收一句话的命令行程序 | 在 `config.json` 的 `agents.cli` 里添加 |

电脑上装了哪些，AgentHub 会自己找到。

## 开始使用

**电脑**（macOS；Linux 上自动测试能通过，还没有人日常用过）需要 [Node.js](https://nodejs.org) 23.6 或更新版本、git，以及至少一个已经登录的 agent。
想用终端就装 `brew install tmux`，想建 PR 就装 `brew install gh`。

```bash
git clone https://github.com/ArtificialZeng/AgentHub.git && cd AgentHub && npm install
```

```bash
npm start -- --pair
```

浏览器会打开配对页面，开启中继后出现二维码。想在 macOS 登录时自动启动：`sh scripts/install-launchd.sh`。

**Windows**：在[发布页](https://github.com/ArtificialZeng/AgentHub/releases/latest)下载 `AgentHub-Windows-….zip`，解压后双击以 `1` 开头的文件。已自带 Node。

**手机**

- **安卓 8 或更新：** 从[发布页](https://github.com/ArtificialZeng/AgentHub/releases/latest)安装 `AgentHub-….apk`，打开后扫二维码。
- **iPhone，iOS 16 或更新：** 用 Xcode 自己编译：打开 `ios/AgentHub.xcodeproj`，选好你的开发者账号，点运行。没有上架 App Store。

一部手机可以配多台电脑，一台电脑也可以配多部手机。

> **二维码就是钥匙。** 拿到它的人能和你的 agent 对话，不要把截图发给别人。在配对页点「更换密钥」，之前配对的手机会全部失效。

## 需要知道的

- 默认中继是 EMQX 的免费公共服务器，试用没问题，但不保证稳定。长期使用建议自己跑一个 MQTT 服务器（例如 mosquitto），在配对页填它的地址。
- iPhone 版只在打开时接收消息，打开后会自动补上；安卓版会在后台保持连接。
- Windows 上没有终端（需要 tmux），也没有 Muse。工作台是在 macOS 上开发和测试的。
- Muse 没有给其他程序用的接口，AgentHub 是通过 macOS 的辅助功能操作它的窗口。
- 电脑要开着。

## 和 Orca 怎么选

Orca 是完整的桌面环境，有内置浏览器、电脑操控、远程机器、机器人和插件，也有配套的手机 App。整天坐在电脑前，用 Orca。
AgentHub 更小，从另一头出发：主要在手机上用，不需要账号，还会把各个 agent 桌面 App 里的对话都收进来，并在手机里存一份。
两者可以同时用。[详细对照](docs/ARCHITECTURE.md#orca-and-agenthub)

AgentHub 是独立项目，工作台的很多想法来自 Orca（MIT 许可），在此致谢。[许可声明](THIRD_PARTY_NOTICES.md)

## 开发

```bash
npm run typecheck && npm test
```

`AGENTHUB_DATA=$(mktemp -d) node scripts/dev-hub.ts` 会在 7799 端口启动一个带假 agent 和演示仓库的 AgentHub，不碰你真实的 agent。
安卓版用 `cd android && ./gradlew :app:assembleRelease` 编译（JDK 17、Android SDK 36）。[架构文档](docs/ARCHITECTURE.md)

## 许可

[MIT](LICENSE)
