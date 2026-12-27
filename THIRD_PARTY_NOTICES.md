# Third-party notices

AgentHub is released under the MIT license (see [LICENSE](LICENSE)). It builds on the work below.

## Orca

The workbench of AgentHub 1.0 (parallel worktrees, races, review notes on a diff, orchestration with approval,
schedules, the catalogue of command-line agents in `src/agents/catalog.ts`) follows ideas and names from
[Orca](https://github.com/stablyai/orca). AgentHub is an independent project; it is not affiliated with or endorsed by
Orca's authors.

> MIT License
>
> Copyright (c) 2026 Lovecast Inc.
>
> Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
> documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
> rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit
> persons to whom the Software is furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all copies or substantial portions of the
> Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
> WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
> COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
> OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## Packages

| Where | Package | License |
|---|---|---|
| Hub | [MQTT.js](https://github.com/mqttjs/MQTT.js) | MIT |
| Hub | [node-qrcode](https://github.com/soldair/node-qrcode) | MIT |
| Hub | [Playwright (playwright-core)](https://github.com/microsoft/playwright) | Apache-2.0 |
| Android | Jetpack Compose, AndroidX | Apache-2.0 |
| Android | [Eclipse Paho MQTT client](https://github.com/eclipse-paho/paho.mqtt.java) | EPL-2.0 |
| Android | [ZXing Android Embedded](https://github.com/journeyapps/zxing-android-embedded) | Apache-2.0 |
| Windows package | [Node.js](https://nodejs.org) (`node.exe`) | see `node/LICENSE` in the package |

The iOS app uses only Apple's frameworks.

## Names

Claude, Codex, Antigravity, Gemini, Cursor, OpenCode, Muse, DeepSeek and the other product names belong to their owners
and are used here only to say what AgentHub works with. Their icons are not part of this repository: the hub takes an
app's icon from the app installed on your own computer, and falls back to a letter.
