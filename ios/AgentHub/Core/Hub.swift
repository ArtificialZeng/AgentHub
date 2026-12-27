// The app's single source of state: every paired computer, and which one is being looked at. All computers stay
// connected while the app runs, so their notifications still arrive. A port of the Android app's `Hub` object.
//
// Nothing in Core/ knows about SwiftUI or UIKit: the app layer sets `onChange` (state changed, redraw) and `notifier`
// (system notifications, sound), and the same files compile into a macOS command-line test.
import Foundation

/** What the app layer does for the core: system notifications and the in-app sound. Called on the main thread. */
@MainActor
protocol HubNotifier: AnyObject {
    /** An agent finished a reply while the app was not in front. */
    func notifyReply(tag: String, hubId: String, key: String, title: String, text: String)
    /** An agent on a computer is blocked on the human (permission prompt…). */
    func notifyAttention(tag: String, hubId: String, key: String?, title: String, text: String)
    func cancelNotification(tag: String)
    func ding()
}

/** Small settings store: one JSON file, written a moment after the last change. */
@MainActor
final class Prefs {
    private let url: URL
    private var data: JObj
    private var dirty = false

    init(url: URL) {
        self.url = url
        data = (try? Data(contentsOf: url)).flatMap(Json.parse) ?? [:]
    }
    func string(_ k: String) -> String? { data[k] as? String }
    func bool(_ k: String, _ fallback: Bool) -> Bool { (data[k] as? NSNumber)?.boolValue ?? fallback }
    func long(_ k: String) -> Int64 { data.long(k) }
    func strings(_ k: String) -> [String] { data.strs(k) }
    func objects(_ k: String) -> [JObj] { data.objs(k) ?? [] }
    func object(_ k: String) -> JObj { data.obj(k) ?? [:] }
    func set(_ k: String, _ v: Any?) { data[k] = v; schedule() }
    func remove(_ keys: [String]) { for k in keys { data[k] = nil }; schedule() }

    private func schedule() {
        if dirty { return }
        dirty = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { self.saveNow() }
    }
    func saveNow() {
        guard dirty else { return }
        dirty = false
        if let d = Json.data(data) { try? d.write(to: url, options: .atomic) }
    }
}

@MainActor
final class Hub {
    /** Where everything of this app is kept: pairings and settings, the conversation lists, the message cache. */
    let baseDir: URL
    let prefs: Prefs
    /** Build number of the app, sent to the computer (it decides what this app understands, e.g. deleted conversations). */
    let appBuild: Int
    /** How this phone is named in the computer's list of paired devices. */
    var deviceName: String
    private(set) var devId = ""

    private(set) var sessions: [HubSession] = [] { didSet { changed() } }
    private var currentId: String? { didSet { changed() } }
    /** The computer whose conversations are on screen. */
    var current: HubSession? { sessions.first { $0.id == currentId } ?? sessions.first }

    private(set) var showTools = true { didSet { changed() } }
    private(set) var sound = true { didSet { changed() } }
    /** The user's order of the agent chips above the conversation list. */
    private(set) var chipOrder: [String] = [] { didSet { changed() } }
    var banner: Banner? { didSet { changed() } }
    private(set) var foreground = false

    weak var notifier: HubNotifier?
    /** Something the UI shows has changed (at most once per turn of the main loop). */
    var onChange: (() -> Void)?
    private var changePending = false
    private var lastSound: Int64 = 0
    private var ticker: Task<Void, Never>?

    init(baseDir: URL, deviceName: String, appBuild: Int = 7) {
        self.baseDir = baseDir
        self.deviceName = deviceName
        self.appBuild = appBuild
        try? FileManager.default.createDirectory(at: baseDir, withIntermediateDirectories: true)
        // pairing secrets and conversations stay on this device: not in iCloud / computer backups
        var dir = baseDir
        var noBackup = URLResourceValues()
        noBackup.isExcludedFromBackup = true
        try? dir.setResourceValues(noBackup)
        prefs = Prefs(url: baseDir.appendingPathComponent("prefs.json"))
        if let d = prefs.string("dev") { devId = d } else { devId = Hub.newId(); prefs.set("dev", devId) }
        showTools = prefs.bool("showTools", true)
        sound = prefs.bool("sound", true)
        chipOrder = prefs.strings("chipOrder")
        var list: [HubSession] = []
        for o in prefs.objects("hubs") {
            let id = o.str("id"), broker = o.str("broker"), secret = o.str("secret")
            guard !id.isEmpty, !broker.isEmpty, !secret.isEmpty else { continue }
            list.append(HubSession(id: id, pairing: Pairing(broker: broker, secret: secret, hubName: o.str("name")), hub: self))
        }
        sessions = list
        currentId = prefs.string("current")
        for s in list { s.start() }
        ticker = Task { [weak self] in
            var tick = 0
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                guard let self else { return }
                tick += 1
                if tick % 15 == 0 { for s in self.sessions { s.tick(pingNow: tick % 75 == 0, front: self.foreground && self.current === s) } }
            }
        }
    }

    deinit { ticker?.cancel() }

    func changed() {
        if changePending { return }
        changePending = true
        DispatchQueue.main.async {
            self.changePending = false
            self.onChange?()
        }
    }

    nonisolated static func newId() -> String { (0..<8).map { _ in String(format: "%02x", UInt8.random(in: 0...255)) }.joined() }

    func saveHubs() {
        prefs.set("hubs", sessions.map { ["id": $0.id, "broker": $0.pairing.broker, "secret": $0.pairing.secret, "name": $0.hubName] })
    }

    // ---------------------------------------------------------------- computers
    /** Add (or refresh) a computer from the text of the QR code its AgentHub shows. Returns false if the text is not one. */
    @discardableResult
    func pair(_ text: String) -> Bool {
        guard let p = Pairing.parse(text), let room = (try? RelayCrypto.derive(p.secret))?.room else { return false }
        let id = String(room.prefix(12))
        if let old = sessions.first(where: { $0.id == id }) {
            old.close()
            sessions.removeAll { $0 === old }
        }
        let s = HubSession(id: id, pairing: p, hub: self)
        sessions.append(s)
        saveHubs()
        select(id)
        s.start()
        return true
    }

    func unpair(_ id: String) {
        guard let s = session(id) else { return }
        sessions.removeAll { $0 === s }
        saveHubs()
        Task { await s.forget() }
    }

    func select(_ id: String) { currentId = id; prefs.set("current", id) }

    func session(_ id: String) -> HubSession? { sessions.first { $0.id == id } }

    /** The app came to the front / left it. In front: check every connection and catch up. Leaving: put state on disk. */
    func setForeground(_ fg: Bool) {
        foreground = fg
        if fg { for s in sessions { s.onForeground(isCurrent: current === s) } }
        else {
            prefs.saveNow()
            for s in sessions { s.flushToDisk() }
        }
    }

    // ---------------------------------------------------------------- notifications, pop-ups, sound
    private func label(_ s: HubSession, _ key: String) -> String { s.displayName(key) + (sessions.count > 1 ? "（\(s.hubName)）" : "") }

    private func ding() {
        if !sound || nowMs() - lastSound < 1500 { return }
        lastSound = nowMs()
        notifier?.ding()
    }

    /** An agent finished a reply. On screen already -> nothing; app in front -> pop-up + sound; otherwise a notification. */
    func onReply(_ s: HubSession, _ key: String, _ text: String) {
        if foreground && current === s && s.openKey == key { return }
        let plain = plainText(text, oneLine: false)
        // the pop-up shows the agent's avatar, so its title is the conversation name alone
        if foreground {
            banner = Banner(hub: s.id, key: key, title: s.threadName(key) + (sessions.count > 1 ? "（\(s.hubName)）" : ""), text: plain, attention: false, at: nowMs())
            ding()
        } else { notifier?.notifyReply(tag: "\(s.id)|\(key)", hubId: s.id, key: key, title: label(s, key), text: plain) }
    }

    /** An agent is blocked on the human: always a notification, plus the pop-up when the app is in front. */
    func onAttention(_ s: HubSession, _ a: Attn) {
        let what = (a.kind == "permission" ? "正在等待你授权" : "需要你回应") + (a.text.isBlank ? "" : "：\(a.text)")
        notifier?.notifyAttention(tag: "\(s.id)|attn:\(a.id)", hubId: s.id, key: a.thread.isEmpty ? nil : a.key, title: label(s, a.key), text: what)
        if foreground {
            banner = Banner(hub: s.id, key: a.key, title: label(s, a.key), text: what, attention: true, at: nowMs())
            ding()
        }
    }

    // ---------------------------------------------------------------- the selected computer
    func displayName(_ key: String) -> String { current?.displayName(key) ?? agentLabel(splitKey(key).agent) }
    func threadName(_ key: String) -> String { current?.threadName(key) ?? agentLabel(splitKey(key).agent) }
    func open(_ key: String) { current?.open(key) }
    /** Open a conversation on a specific computer (from a notification or pop-up). */
    func openOn(_ hubId: String, _ key: String) -> Bool {
        guard let s = session(hubId) else { return false }
        if current !== s { current?.closeConversation(); select(hubId) }
        s.open(key)
        return true
    }
    func closeConversation() { current?.closeConversation() }
    func resync() { for s in sessions { s.resync() } }

    static func unreadOf(_ t: ThreadInfo, _ counts: [String: Int], _ read: [String: Int64], _ allBefore: Int64) -> Int {
        if t.isSub { return 0 } // an agent's sub-agent conversations do not count as unread
        let c = counts[t.key] ?? 0
        if c > 0 { return c }
        return allBefore > 0 && t.lastAgentTs > max(allBefore, read[t.key] ?? 0) ? 1 : 0
    }
    func unreadOf(_ t: ThreadInfo, in s: HubSession) -> Int { Hub.unreadOf(t, s.unread, s.readTs, s.readAllBefore) }
    /** Unread conversations on one computer (for the list of computers). */
    func unreadTotal(_ s: HubSession) -> Int { s.threads.reduce(0) { $0 + unreadOf($1, in: s) } }

    /**
     * Forward selected messages (ids) or a whole conversation (ids = nil) of the selected computer to conversations on
     * any paired computer. Other computers get the text carried over by the phone.
     */
    func forward(_ srcKey: String, _ ids: [Int64]?, _ targets: [ForwardTarget], _ note: String) async -> String? {
        guard let src = current else { return "未连接" }
        var errors: [String] = []
        let here = targets.filter { $0.hub == src.id }
        if !here.isEmpty, let e = await src.forwardLocal(srcKey, ids, here, note) { errors.append(e) }
        let elsewhere = targets.filter { $0.hub != src.id }
        if !elsewhere.isEmpty {
            if let text = await src.compose(srcKey, ids, note) {
                for t in elsewhere {
                    guard let dst = session(t.hub) else { continue }
                    if let e = await dst.sendAwait(agent: t.agent, thread: t.thread, text: text) { errors.append("\(dst.hubName)：\(e)") }
                }
            } else { errors.append("没能从 \(src.hubName) 取到要转发的内容") }
        }
        return errors.isEmpty ? nil : errors.joined(separator: "；")
    }

    func setShowTools(_ v: Bool) { showTools = v; prefs.set("showTools", v) }
    func setSound(_ v: Bool) { sound = v; prefs.set("sound", v) }
    func setChipOrder(_ order: [String]) { chipOrder = order; prefs.set("chipOrder", order) }
}
