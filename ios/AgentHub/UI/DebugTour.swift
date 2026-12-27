// Verification aid, not part of the iPhone app: this file compiles to nothing except in debug builds for the iOS
// Simulator and for Mac Catalyst (a Mac without a simulator runtime can still run the app's screens that way).
//
// Started with the environment variables below, such a build walks through the app by itself against a development
// hub (scripts/dev-hub.ts) and writes a picture of every screen, then quits — see Tests/run-simulator-tour.sh and
// Tests/run-catalyst-tour.sh. Without the variables it does nothing.
//   AGENTHUB_TOUR_OUT      folder for the pictures
//   AGENTHUB_TOUR_PAIRING  file with the development hub's pairing text (read, never shown outside the app window)
//   AGENTHUB_TOUR_BASE     folder for the app's own data during the tour (so nothing is kept in the user's Library)
//   AGENTHUB_TOUR_HOLD     set: at a few screens wait until the runner has taken a picture of the whole device
#if (targetEnvironment(macCatalyst) || targetEnvironment(simulator)) && DEBUG
import SwiftUI
import UIKit

@MainActor
enum DebugTour {
    static let env = ProcessInfo.processInfo.environment
    static var out: String? { env["AGENTHUB_TOUR_OUT"] }
    static var active: Bool { out != nil }
    static var baseDir: URL? { env["AGENTHUB_TOUR_BASE"].map { URL(fileURLWithPath: $0, isDirectory: true) } }
    private static var started = false
    private static var n = 0
    /** Messages a conversation shows as selected when it opens (multi-select cannot be reached from outside the screen). */
    static var selectOnOpen: Set<Int64>?

    private static var scene: UIWindowScene? { UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first }
    private static var window: UIWindow? { scene?.windows.first { $0.isKeyWindow } ?? scene?.windows.first }

    private static func pause(_ seconds: Double) async { try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000)) }

    private static func wait(_ timeout: Double = 20, _ cond: () -> Bool) async {
        let end = Date().addingTimeInterval(timeout)
        while Date() < end && !cond() { await pause(0.1) }
    }

    /** The window as a phone (narrow) or as an iPad (wide), light or dark. */
    private static func size(_ w: CGFloat, _ h: CGFloat, dark: Bool = false) async {
        scene?.sizeRestrictions?.minimumSize = CGSize(width: w, height: h)
        scene?.sizeRestrictions?.maximumSize = CGSize(width: w, height: h)
        window?.overrideUserInterfaceStyle = dark ? .dark : .light
        await pause(0.8)
    }

    private static func snap(_ name: String, settle: Double = 0.7, hold: Bool = false) async {
        await pause(settle)
        guard let out, let window else { return }
        n += 1
        let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in window.drawHierarchy(in: window.bounds, afterScreenUpdates: true) }
        let file = URL(fileURLWithPath: out).appendingPathComponent(String(format: "%02d-%@.png", n, name))
        try? image.pngData()?.write(to: file)
        print("tour: \(file.lastPathComponent)  \(Int(window.bounds.width))x\(Int(window.bounds.height))")
        // the runner photographs the whole device (status bar, keyboard, home indicator) and removes the marker
        guard hold, env["AGENTHUB_TOUR_HOLD"] != nil else { return }
        let marker = URL(fileURLWithPath: out).appendingPathComponent(String(format: "hold-%02d-%@", n, name)).path
        FileManager.default.createFile(atPath: marker, contents: nil)
        await wait(8) { !FileManager.default.fileExists(atPath: marker) }
    }

    static func run(_ app: AppModel) async {
        guard active, !started else { return }
        started = true
        setvbuf(stdout, nil, _IOLBF, 0)
        if let out { try? FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true) }
        await pause(1.0)
        await size(390, 844)

        // ---- first run: pairing
        await snap("pair-screen", hold: true)
        guard let file = env["AGENTHUB_TOUR_PAIRING"], let link = try? String(contentsOfFile: file, encoding: .utf8) else { print("tour: no pairing file"); exit(2) }
        app.show(.paste)
        await snap("paste-dialog")
        app.dialog = nil
        app.pendingPair = "不是配对码"
        await snap("pair-not-a-code")
        app.pendingPair = link.trimmed
        await snap("pair-confirm", hold: true)
        app.confirmPairing(link.trimmed)
        await wait(40) { (app.hub.current?.lastSync ?? 0) > 0 }
        guard let s = app.hub.current, s.lastSync > 0 else { print("tour: no state from the hub"); exit(3) }
        await wait(30) { s.preloadLeft == 0 && !s.options.isEmpty && !s.syncReport.isEmpty }

        // ---- the conversation list
        await snap("chat-list", hold: true)
        s.pin("codex:x-app-1", true)
        app.filter = "claude"
        await snap("chat-list-filter-claude-pinned-elsewhere")
        app.filter = ""
        await snap("chat-list-pinned")
        s.pin("codex:x-app-1", false)

        // ---- conversations
        app.open("claude:c-app-1")
        await wait { s.hasMore["claude:c-app-1"] != nil }
        await snap("chat-desktop-conversation-table-tools", hold: true)
        app.hub.setShowTools(false)
        await snap("chat-tools-hidden")
        app.hub.setShowTools(true)
        app.close()

        app.open("codex:x-hub-1")
        await wait { s.hasMore["codex:x-hub-1"] != nil }
        s.send(agent: "codex", thread: "x-hub-1", text: "手机上发的一条消息，稍微长一点，看看气泡在窄屏上怎么换行，以及时间和状态那一行放在哪里。")
        await snap("chat-sending", settle: 0.15)
        await wait(25) { (s.messages["codex:x-hub-1"] ?? []).last?.role == "agent" }
        await snap("chat-reply-code-bullets")
        let picked = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("季度报告 v2.pdf")
        try? Data(count: 300 * 1024 + 123).write(to: picked)
        s.send(agent: "codex", thread: "x-hub-1", text: "看一下这个文件", files: [Attachment(path: picked.path, name: "季度报告 v2.pdf", size: 300 * 1024 + 123)])
        await snap("chat-uploading", settle: 0.25)
        await wait(40) { (s.messages["codex:x-hub-1"] ?? []).contains { $0.id > 0 && $0.text.contains("📎 /") } }
        await wait(25) { (s.messages["codex:x-hub-1"] ?? []).last?.role == "agent" }
        await snap("chat-file-card")
        if let t = s.threads.first(where: { $0.key == "codex:x-hub-1" }) {
            app.show(.rename(t))
            await snap("dialog-rename", settle: 1.5, hold: true)
            app.show(.fullName(t))
            await snap("dialog-full-name")
            if let o = s.options["codex"] {
                app.show(.threadOptions(t, o))
                await snap("dialog-model-and-thinking")
            }
            app.show(.forward(src: t.key, ids: [1, 2], done: { _ in }))
            await snap("dialog-forward")
            app.dialog = nil
        }
        app.close()

        app.open("claude:c-app-2")
        await wait { s.hasMore["claude:c-app-2"] != nil }
        await snap("chat-long-conversation")
        app.close()

        // ---- multi-select, a reply being written, a message that could not be sent
        await pause(0.6)
        selectOnOpen = Set((s.messages["claude:c-app-2"] ?? []).suffix(3).dropLast().map { $0.id })
        app.open("claude:c-app-2")
        await snap("chat-multi-select")
        selectOnOpen = nil
        app.close()
        app.open("codex:x-app-1")
        await wait { s.hasMore["codex:x-app-1"] != nil }
        s.applyEvent(["t": "ev", "deltas": [["a": "codex", "th": "x-app-1", "k": "tour", "r": "agent", "x": "正在写的回复，还没写完的那一段……"]]])
        await snap("chat-typing")
        s.setPaused(true)
        s.send(agent: "codex", thread: "x-app-1", text: "连接断开时发的消息")
        await snap("chat-send-failed")
        s.setPaused(false)
        await wait(30) { s.conn == .online }
        if let failed = (s.messages["codex:x-app-1"] ?? []).last(where: { $0.failed != nil }) { s.retry("codex:x-app-1", failed) }
        await wait(25) { (s.messages["codex:x-app-1"] ?? []).last?.role == "agent" && !(s.messages["codex:x-app-1"] ?? []).contains { $0.id < 0 } }
        await snap("chat-resent")
        app.close()

        // ---- a new conversation: model + thinking pickers
        app.show(.newChat)
        await snap("dialog-new-chat")
        app.dialog = nil
        app.open("claude:")
        await snap("chat-new-conversation", hold: true)
        app.close()

        // ---- something arrives for a conversation that is not on screen; an agent waits for the human
        s.send(agent: "claude", thread: "c-hub-1", text: "不在屏幕上的对话")
        await wait(25) { app.hub.banner != nil }
        await snap("banner-reply", settle: 0.4, hold: true)
        app.hub.banner = nil
        s.applyEvent(["t": "ev", "attn": [["id": "tour1", "a": "claude", "th": "c-app-1", "kind": "permission", "x": "Bash: rm -rf build", "ts": nowMs(), "open": true]]])
        await snap("attention-banner-and-row", settle: 0.4)
        app.hub.banner = nil
        app.open("claude:c-app-1")
        await snap("attention-in-conversation")
        app.close()
        s.applyEvent(["t": "ev", "attn": [["id": "tour1", "a": "claude", "th": "c-app-1", "kind": "permission", "x": "", "ts": nowMs(), "open": false]]])

        // ---- the workbench (the development hub brings a repository, a finished race and a plan that waits)
        app.tab = 1
        await wait(20) { s.workbench && !(s.home?.objs("runs") ?? []).isEmpty }
        await snap("work", hold: true)
        let runs = s.home?.objs("runs") ?? []
        if let race = runs.first(where: { $0.str("kind") == "race" }) {
            app.push(.run(race.str("id")))
            await snap("work-race", settle: 2.5, hold: true)
            if let wt = (race.objs("tasks") ?? []).first(where: { !$0.str("wt").isEmpty })?.str("wt") {
                _ = try? await s.rpc("note.add", ["wt": wt, "file": "src/cart.ts", "line": 16, "side": "new", "code": "", "text": "金额为 0 时也要能下单"])
                app.push(.tree(wt))
                await snap("work-review", settle: 3.5, hold: true)
                app.push(.files(wt, "src"))
                await snap("work-files", settle: 1.5)
                app.push(.file(wt, "src/cart.ts"))
                await snap("work-file", settle: 4)
            }
            app.work = []
        }
        if let plan = runs.first(where: { $0.str("kind") == "plan" }) {
            app.push(.run(plan.str("id")))
            await snap("work-plan", settle: 2.0, hold: true)
            app.work = []
        }
        app.push(.newTask(""))
        await snap("work-new-task", hold: true)
        app.replace(.projects)
        await snap("work-projects", settle: 2.0)
        app.replace(.autos)
        await snap("work-schedules", settle: 1.5)
        app.show(.automation([:]) { _ in })
        await snap("dialog-schedule")
        app.dialog = nil
        app.replace(.usage)
        await snap("work-usage", settle: 1.5, hold: true)
        if let t = (try? await s.rpc("terminal.open", ["cmd": "", "title": "演示"])) as? JObj {
            app.replace(.terminal(t.str("id")))
            await pause(2)
            _ = try? await s.rpc("terminal.write", ["id": t.str("id"), "text": "printf '\\e[32m✓ 3 tests passed\\e[0m  \\e[1;34msrc/\\e[0m 终端\\n'", "keys": ["Enter"]])
            await snap("work-terminal", settle: 3.0, hold: true)
            _ = try? await s.rpc("terminal.close", ["id": t.str("id")])
        }
        app.work = []
        s.startBackup()
        await wait(40) { !s.backup.running }
        print("tour: backup \(s.backup.done) conversations, \(s.backup.messages) messages \(s.backup.error)")

        // ---- sub-conversations, search, the other tabs
        app.showSubs("antigravity:a-app-1")
        await snap("sub-conversations")
        app.subsOf = nil
        app.searching = true
        app.searchQuery = "常量时间"
        await pause(2.5)
        await snap("search", hold: true)
        app.searching = false
        app.searchQuery = ""
        app.tab = 2
        await snap("moments")
        app.tab = 3
        await pause(1.5)
        await snap("me", hold: true)
        await size(390, 1900)
        await snap("me-whole")
        if let c = app.hub.sessions.first {
            app.show(.renameComputer(c))
            await snap("dialog-rename-computer", settle: 1.0)
            app.show(.unpair(c))
            await snap("dialog-unpair")
            app.dialog = nil
        }

        // ---- dark
        await size(390, 844, dark: true)
        app.tab = 0
        await snap("dark-chat-list")
        app.open("codex:x-hub-1")
        await snap("dark-chat", hold: true)
        app.close()

        // ---- iPad (or a wide window): list on the left, the conversation on the right
        await size(1100, 800)
        if (window?.bounds.width ?? 0) >= 720 {
            await snap("wide-nothing-open", hold: true)
            app.tab = 1
            if let race = (s.home?.objs("runs") ?? []).first(where: { $0.str("kind") == "race" }) { app.push(.run(race.str("id"))) }
            await snap("wide-work", settle: 2.0, hold: true)
            app.work = []
            app.tab = 0
            app.open("claude:c-app-1")
            await wait { s.hasMore["claude:c-app-1"] != nil }
            await snap("wide-conversation", hold: true)
            app.tab = 3
            await snap("wide-me")
            app.close()
        }

        // ---- leave nothing behind
        print("tour: relay connection established \(s.relaySessions) time(s)" + (s.lastDisconnect.isEmpty ? "" : ", last lost because: \(s.lastDisconnect)"))
        app.hub.unpair(s.id)
        await pause(1.5)
        print("tour: done, \(n) pictures")
        exit(0)
    }
}
#endif
