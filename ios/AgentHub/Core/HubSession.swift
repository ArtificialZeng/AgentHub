// One paired computer: its own relay connection, its own conversations. Talks to AgentHub on that computer through the
// relay (see RelayCrypto.swift for the encryption); neither side ever learns the other's address.
// A port of the Android app's HubSession (Hub.kt). All state lives on the main thread; decryption, JSON parsing and
// file work happen elsewhere and hand their results over in order.
import Foundation

extension String {
    var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
    var isBlank: Bool { trimmed.isEmpty }
}

/** A serial queue for small state files, so that writing them never holds up the main thread and keeps its order. */
enum Disk {
    private static let q = DispatchQueue(label: "agenthub.disk", qos: .utility)
    static func writeJson(_ o: Any, to url: URL) { q.async { if let d = Json.data(o) { try? d.write(to: url, options: .atomic) } } }
    static func flush() { q.sync {} }
}

/** What the computer answered when it could not do something; the text is meant for the user. */
struct RpcError: Error { let message: String }

/** How far the complete copy of all conversations on this phone is. */
struct Backup: Equatable { var running = false; var done = 0; var total = 0; var messages = 0; var at: Int64 = 0; var error = "" }

@MainActor
final class HubSession: Identifiable {
    nonisolated let id: String
    let pairing: Pairing
    private unowned let hub: Hub
    private let cache: MsgCache

    private(set) var conn: Conn = .off { didSet { if conn != oldValue { hub.changed() } } }
    private(set) var hubOnline = false { didSet { if hubOnline != oldValue { hub.changed() } } }
    private(set) var hubName: String { didSet { hub.changed() } }
    private(set) var agents: [AgentInfo] = [] { didSet { hub.changed() } }
    /** Pinned first, then by latest activity; agents whose sync is switched off are left out. */
    private(set) var threads: [ThreadInfo] = [] { didSet { hub.changed() } }
    private(set) var messages: [String: [Msg]] = [:] { didSet { hub.changed() } }
    private(set) var hasMore: [String: Bool] = [:] { didSet { hub.changed() } }
    private(set) var loading: Set<String> = [] { didSet { hub.changed() } }
    private(set) var unread: [String: Int] = [:] { didSet { hub.changed() } }
    private(set) var readTs: [String: Int64] = [:] { didSet { hub.changed() } }
    private(set) var readAllBefore: Int64 = 0 { didSet { hub.changed() } }
    private(set) var attn: [Attn] = [] { didSet { hub.changed() } }
    private(set) var typing: [String: String] = [:] { didSet { hub.changed() } }
    private(set) var lastSync: Int64 = 0 { didSet { hub.changed() } }
    /** Avatar of each agent: the icon (PNG) of its own app as installed on that computer. */
    private(set) var icons: [String: Data] = [:] { didSet { hub.changed() } }
    /** Per agent: the models and thinking efforts that can be picked for a conversation. */
    private(set) var options: [String: AgentOpts] = [:] { didSet { hub.changed() } }
    /** Everything syncs by default. These are the exceptions the user switched off in settings: single agents… */
    private(set) var syncOff: Set<String> = [] { didSet { hub.changed() } }
    /** …or this whole computer (the pairing stays, the connection is closed until it is switched on again). */
    private(set) var paused = false { didSet { hub.changed() } }
    /** Version of AgentHub running on that computer. */
    private(set) var hubVersion = "" { didSet { hub.changed() } }
    /** The computer's own account of how complete its copy of each agent's conversations is. */
    private(set) var syncReport: [SyncLine] = [] { didSet { hub.changed() } }
    /** Conversations whose newest messages are still being fetched in the background. */
    private(set) var preloadLeft = 0 { didSet { if preloadLeft != oldValue { hub.changed() } } }
    private(set) var openKey: String?
    /** Does AgentHub on that computer have the workbench (projects, tasks, review, terminals…)? */
    private(set) var workbench = false { didSet { if workbench != oldValue { hub.changed() } } }
    /** What the workbench tab shows: open questions, tasks, projects, agents. Kept from last time while offline. */
    private(set) var home: JObj? { didSet { hub.changed() } }
    /** Goes up whenever the computer says that something of this kind changed ("runs", "worktrees", "terminals"…). */
    private(set) var wbRev: [String: Int] = [:] { didSet { hub.changed() } }
    private(set) var backup = Backup() { didSet { hub.changed() } }
    private(set) var autoBackup = false { didSet { hub.changed() } }
    private var backupTask: Task<Void, Never>?
    private var backupResume = false // it was cut off: go on when the computer is back
    private struct Archived { var until: Int64; var count: Int }
    private var backed: [String: Archived] = [:] // conversations copied completely, up to this message
    private var homeTask: Task<Void, Never>?
    private static let homeTopics: Set<String> = ["runs", "gates", "projects", "agents", "automations", "settings"]

    /** Every live event as it arrives (diagnostics and tests). */
    var onEvent: ((JObj) -> Void)?
    /** How often the relay connection had to be established, and which kinds of conversation list arrived (diagnostics, tests). */
    var relaySessions: Int { client?.sessionCount ?? 0 }
    private(set) var statesFull = 0
    private(set) var statesPartial = 0
    private(set) var lastPartialCount = 0
    /** Why the relay connection was lost the last time (diagnostics; never contains anything secret). */
    private(set) var lastDisconnect = ""
    /** Cut the relay connection as a network failure would; it comes back by itself. */
    func dropConnection() { client?.reset() }

    private var rawThreads: [ThreadInfo] = [] // as sent by the computer, before the per-agent switch is applied
    // Which version of the conversation list we hold (from the last complete reply of this run of the computer's hub):
    // on reconnect only what changed since is asked for.
    private var epoch: Int64 = 0
    private var seq: Int64 = 0
    private var cachedHi: [String: Int64] = [:]          // newest item cached per conversation
    private var preloadQueue = KeyQueue()
    private var preloadRunning = false
    private var refreshing: Set<String> = []
    /** What a message of ours that is still on its way (or failed) was made of, so it can be sent again as it was. */
    private struct Draft { let body: String; let files: [Attachment]; let model: String; let effort: String; let onNewThread: (String) -> Void }
    private var localDraft: [Int64: Draft] = [:]

    private var client: MQTTClient?
    private var keys: RelayKeys?
    private var offset: Int64 = 0                         // computer clock − phone clock
    private var generation = 0
    private var pending: [String: (JObj?) -> Void] = [:]
    private var stateParts: [String: [JObj]] = [:]
    private var fullParts: [String: [String?]] = [:]
    private var fetched: Set<String> = []
    private var typingAt: [String: Int64] = [:]
    private var localId: Int64 = -1
    private var presenceSince: Int64 = 0
    private var lastClockRetry: Int64 = 0
    private var lastStateSave: Int64 = 0
    private var iconsAsked = false

    init(id: String, pairing: Pairing, hub: Hub) {
        self.id = id
        self.pairing = pairing
        self.hub = hub
        self.hubName = pairing.hubName
        self.cache = MsgCache(dir: hub.baseDir.appendingPathComponent("cache-\(id)", isDirectory: true))
    }

    private var prefs: Prefs { hub.prefs }
    private func pk(_ name: String) -> String { "\(id).\(name)" }
    private var stateFile: URL { hub.baseDir.appendingPathComponent("state-\(id).json") }
    private var homeFile: URL { hub.baseDir.appendingPathComponent("home-\(id).json") }
    private var backedFile: URL { hub.baseDir.appendingPathComponent("backup-\(id).json") }
    private var iconFile: URL { hub.baseDir.appendingPathComponent("icons-\(id).json") }

    func start() {
        readAllBefore = prefs.long(pk("readAllBefore"))
        let u = prefs.object(pk("unread")); unread = Dictionary(uniqueKeysWithValues: u.keys.map { ($0, u.int($0)) })
        let r = prefs.object(pk("readTs")); readTs = Dictionary(uniqueKeysWithValues: r.keys.map { ($0, r.long($0)) })
        syncOff = Set(prefs.strings(pk("syncOff")))
        paused = prefs.bool(pk("paused"), false)
        autoBackup = prefs.bool(pk("autoBackup"), false)
        if let d = try? Data(contentsOf: homeFile), let o = Json.parse(d) { home = o; workbench = true; learnNames() }
        if let d = try? Data(contentsOf: backedFile), let o = Json.parse(d) { for k in o.keys { if let e = o.obj(k) { backed[k] = Archived(until: e.long("u"), count: e.int("n")) } } }
        backup = Backup(done: backed.count, messages: backed.values.reduce(0) { $0 + $1.count }, at: prefs.long(pk("backupAt")))
        loadStateCache()
        cachedHi = cache.maxIds()
        if let d = try? Data(contentsOf: iconFile), let o = Json.parse(d) { setIcons(o) }
        connect()
    }

    /** Stop talking to this computer (the pairing and everything cached stay). */
    func close() {
        backupTask?.cancel()
        closeClient()
        conn = .off
    }

    /** Unpair: tell the computer, then wipe everything cached from it. */
    func forget() async {
        publish("bye")
        try? await Task.sleep(nanoseconds: 300_000_000)
        close()
        cache.clear()
        Disk.flush()
        try? FileManager.default.removeItem(at: stateFile)
        for f in [iconFile, homeFile, backedFile] { try? FileManager.default.removeItem(at: f) }
        prefs.remove(["unread", "readTs", "readAllBefore", "syncOff", "paused", "autoBackup", "backupAt"].map(pk))
    }

    /** The app is leaving the foreground: put what is only in memory on disk. */
    func flushToDisk() {
        saveStateCache(force: true)
        cache.flush()
    }

    // ---------------------------------------------------------------- connection
    private func topic(_ s: String) -> String { "ah1/\(keys?.room ?? "")/\(s)" }

    private func closeClient() {
        generation += 1
        client?.stop()
        client = nil
        failPending()
    }

    /**
     * The connection is gone, and with it every answer that was on its way (the relay keeps nothing for us): whoever
     * waits for one is told now instead of at its timeout. After the reconnect the list is asked for again anyway.
     */
    private func failPending() {
        let waiters = pending
        pending.removeAll()
        stateParts.removeAll()
        fullParts.removeAll()
        for (_, w) in waiters { w(nil) }
    }

    func connect() {
        if paused { return }
        closeClient()
        guard let k = try? RelayCrypto.derive(pairing.secret), let ep = MQTTClient.Endpoint.parse(pairing.broker) else { conn = .off; return }
        keys = k
        conn = .connecting
        let c = MQTTClient(endpoint: ep, clientId: "ah-dev-\(hub.devId)-\(nowMs() % 100000)")
        client = c
        let topics = [topic("d/\(hub.devId)"), topic("ev"), topic("hub")]
        // The three callbacks run on the client's own queue; the session's state is only touched on the main thread.
        c.onConnect = { [weak self, weak c] in
            // subscriptions first: the answer to our hello comes back on these topics
            c?.subscribe(topics) { ok in
                DispatchQueue.main.async {
                    guard let self, let c, self.client === c else { return }
                    if ok { self.onConnected() } else { c.reset() }
                }
            }
        }
        c.onDisconnect = { [weak self, weak c] why in
            DispatchQueue.main.async {
                guard let self, let c, self.client === c else { return }
                self.conn = .connecting // the client reconnects by itself
                self.lastDisconnect = why
                self.failPending()
            }
        }
        c.onMessage = { [weak self, weak c] _, payload in
            // decrypted and parsed here, off the main thread; not ours (another key, the other direction) -> ignored
            guard let json = try? RelayCrypto.open(k, dir: "h2d", payload), let o = Json.parse(json) else { return }
            DispatchQueue.main.async {
                guard let self, let c, self.client === c else { return }
                self.onMessage(o)
            }
        }
        c.start()
    }

    private func onConnected() {
        conn = .online
        hello()
    }

    @discardableResult
    private func publish(_ t: String, _ body: JObj = [:], id: String = Hub.newId()) -> Bool {
        guard let c = client, let k = keys, c.isConnected else { return false }
        var o = body
        o["t"] = t; o["id"] = id; o["dev"] = hub.devId; o["ts"] = nowMs() + offset
        guard let json = Json.data(o), let sealed = try? RelayCrypto.seal(k, dir: "d2h", json: json) else { return false }
        return c.publish(topic: topic("up"), payload: sealed)
    }

    private func request(_ t: String, _ body: JObj = [:], timeout: TimeInterval = 20) async -> JObj? {
        let id = Hub.newId()
        return await withCheckedContinuation { (c: CheckedContinuation<JObj?, Never>) in
            pending[id] = { c.resume(returning: $0) }
            guard publish(t, body, id: id) else {
                pending[id] = nil
                c.resume(returning: nil)
                return
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + timeout) {
                if let w = self.pending.removeValue(forKey: id) { w(nil) }
            }
        }
    }

    private func complete(_ re: String, _ o: JObj) { pending.removeValue(forKey: re)?(o) }

    /**
     * The relay (a public one by default) drops connections now and then, and the client is back within a second or
     * two: something the user asked for in that moment waits for it instead of failing at once.
     */
    private func waitOnline(_ seconds: Double) async -> Bool {
        let end = Date().addingTimeInterval(seconds)
        while conn != .online && client != nil && !paused && Date() < end { try? await Task.sleep(nanoseconds: 150_000_000) }
        return conn == .online
    }

    // ---------------------------------------------------------------- workbench
    /** Call a workbench method on the computer (see src/workbench/index.ts there). Throws RpcError with a text for the user. */
    @discardableResult
    func rpc(_ m: String, _ p: JObj = [:], timeout: TimeInterval = 45) async throws -> Any? {
        guard await waitOnline(6) else { throw RpcError(message: "未连接到中继，稍后重试") }
        guard let r = await request("rpc", ["m": m, "p": p], timeout: timeout) else { throw RpcError(message: hubOnline ? "电脑没有及时响应" : "电脑离线") }
        if r.str("t") != "rpc" {
            let e = r.str("error")
            throw RpcError(message: e.hasPrefix("unknown request") ? "电脑上的 AgentHub 版本较旧，升级到 1.0 后才能使用工作台" : e.isBlank ? "电脑没有响应" : e)
        }
        guard let o = Json.parse(Data(r.str("x").utf8)) else { throw RpcError(message: "收到的内容不完整") }
        if !o.bool("ok") { let e = o.str("error"); throw RpcError(message: e.isBlank ? "没有成功" : e) }
        return o["r"] is NSNull ? nil : o["r"]
    }

    private func learnNames() { for a in home?.objs("agents") ?? [] { agentNames[a.str("id")] = a.str("label") } }

    func refreshHome(after seconds: Double = 0) {
        guard workbench else { return }
        homeTask?.cancel()
        homeTask = Task {
            if seconds > 0 { try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000)) }
            if Task.isCancelled { return }
            guard let o = (try? await rpc("home")) as? JObj else { return }
            home = o
            learnNames()
            Disk.writeJson(o, to: homeFile)
        }
    }

    // ---------------------------------------------------------------- complete copy of all conversations
    func setAutoBackup(_ on: Bool) { autoBackup = on; prefs.set(pk("autoBackup"), on); if on { startBackup() } }
    func stopBackup() { backupResume = false; backupTask?.cancel(); backupTask = nil; backup.running = false }

    private var archivedMessages: Int { backed.values.reduce(0) { $0 + $1.count } }

    /**
     * Copy every message of every conversation of this computer to the phone. What was copied completely before is only
     * continued from where it ended, so running it again is quick; when the connection breaks it goes on by itself later.
     */
    func startBackup() {
        if backup.running { return }
        backupResume = true
        let todo = threads.filter { $0.hi > (backed[$0.key]?.until ?? 0) }.sorted { !$0.isSub && $1.isSub }
        backup = Backup(running: true, done: 0, total: todo.count, messages: archivedMessages, at: backup.at)
        backupTask = Task {
            var next = 0, done = 0, cutOff = false
            // a few at a time: most of the time is spent waiting for the answers to travel
            await withTaskGroup(of: Void.self) { g in
                for _ in 0..<3 {
                    g.addTask { @MainActor in
                        while !Task.isCancelled && !cutOff && next < todo.count {
                            let t = todo[next]
                            next += 1
                            if await self.backupOne(t) {
                                done += 1
                                if !Task.isCancelled { self.backup.done = done; self.backup.messages = self.archivedMessages }
                            } else if self.conn != .online || !self.hubOnline { cutOff = true }
                        }
                    }
                }
            }
            if Task.isCancelled { return }
            if cutOff { backup.running = false; backup.error = "连接断了，恢复后会自动接着备份"; return }
            backupResume = false
            prefs.set(pk("backupAt"), nowMs())
            backup = Backup(running: false, done: backed.count, total: threads.count, messages: archivedMessages, at: nowMs(), error: done < todo.count ? "\(todo.count - done) 个对话没有取完，稍后可以再点一次" : "")
        }
    }

    /** One conversation, newest page first, back to where the copy on this phone is already complete. */
    private func backupOne(_ t: ThreadInfo) async -> Bool {
        let have = backed[t.key]
        var got: [Msg] = []
        var before: Int64 = 0, top: Int64 = 0, fails = 0
        while !Task.isCancelled {
            var b: JObj = ["agent": t.agent, "thread": t.threadId, "limit": 100, "copy": 1]
            if before > 0 { b["before"] = before }
            guard conn == .online && hubOnline, let r = await request("items", b, timeout: 30), r.str("t") == "items" else {
                fails += 1
                if fails >= 3 { return false }
                try? await Task.sleep(nanoseconds: UInt64(fails) * 2_000_000_000)
                continue
            }
            fails = 0
            let page = (r.objs("items") ?? []).map(Msg.from)
            got += page
            if top == 0 { top = r.long("hi") }
            guard let first = page.first, r.bool("more") else { break }
            // history the computer read in later sits below: only stop early when nothing is missing
            if let have, page.allSatisfy({ $0.id <= have.until }), have.count + got.filter({ $0.id > have.until }).count >= r.int("n") { break }
            before = first.id
        }
        if Task.isCancelled { return false }
        // long messages travel shortened: fetch the rest of those too
        for i in got.indices where got[i].fullLen > 0 && got[i].id > (have?.until ?? 0) {
            guard let r = await request("full", ["itemId": got[i].id], timeout: 60), r.str("t") == "full" else { return false }
            got[i].text = r.str("x")
            got[i].fullLen = 0
        }
        let count = await cache.archive(t.key, got.filter { $0.fullLen == 0 })
        backed[t.key] = Archived(until: max(top, have?.until ?? 0), count: count)
        Disk.writeJson(backed.mapValues { ["u": $0.until, "n": $0.count] as JObj } as JObj, to: backedFile)
        return true
    }

    /** Ask for the conversation list: everything, or — when we hold a list from this run of the computer's hub — what changed. */
    private func hello(full: Bool = false) {
        var o: JObj = ["name": hub.deviceName, "skip": Array(syncOff), "v": hub.appBuild]
        if !full && epoch != 0 && !rawThreads.isEmpty { o["have"] = ["e": epoch, "s": seq] as JObj }
        publish("hello", o)
    }

    /** Settings switch for one agent (default on). Off: its conversations are neither shown nor announced on this phone. */
    func setSync(_ agent: String, _ on: Bool) {
        if on { syncOff.remove(agent) } else { syncOff.insert(agent) }
        prefs.set(pk("syncOff"), Array(syncOff))
        if !on {
            unread = unread.filter { !$0.key.hasPrefix("\(agent):") }
            prefs.set(pk("unread"), unread)
            attn = attn.filter { $0.agent != agent }
        }
        setThreads(rawThreads)
        if on { hello(full: true) } // fetch what was left out while it was off
    }
    private func synced(_ key: String) -> Bool { !syncOff.contains(splitKey(key).agent) }

    /** Settings switch for this whole computer (default on). Off: the connection is closed; nothing arrives from it. */
    func setPaused(_ v: Bool) {
        if paused == v { return }
        paused = v
        prefs.set(pk("paused"), v)
        if v { closeClient(); conn = .off; hubOnline = false } else { connect() }
    }

    /**
     * Sync one agent again, right now: the computer re-reads that agent's list of conversations and their latest
     * messages and sends what changed. Returns a line to show the user.
     */
    func syncAgent(_ agent: String) async -> String {
        let r = await request("sync", ["agent": agent], timeout: 60)
        if let r, r.bool("ok") { return "\(agentLabel(agent)) 已同步：\(r.int("threads")) 个对话" }
        return "\(agentLabel(agent)) 没同步成功：\(failure(r))"
    }

    func resync() {
        if conn == .online { hello(full: true); Task { await fetchSyncInfo() } }
        else if let c = client { c.kick() }
        else { connect() }
    }

    /** Called every ~45 s while the app runs. */
    func tick(pingNow: Bool, front: Bool) {
        if conn == .online {
            if pingNow { publish("ping") } // the computer stops sending to phones it has not heard from
            if front, let k = openKey { sendFocus(k) }
        }
        let t = nowMs()
        let stale = typingAt.filter { t - $0.value > 20_000 }.map { $0.key }
        if !stale.isEmpty {
            for k in stale { typingAt[k] = nil }
            typing = typing.filter { !stale.contains($0.key) }
        }
    }

    /**
     * The app came to the front. iOS suspends an app shortly after it leaves the foreground, and the relay drops a
     * silent connection after about a minute — so: check the connection (or dial again) and catch up.
     */
    func onForeground(isCurrent: Bool) {
        if paused { return }
        if let c = client {
            c.kick()
            if conn == .online && nowMs() - lastSync > 30_000 { hello() }
        } else { connect() }
        if isCurrent, let k = openKey { markRead(k); sendFocus(k) }
    }

    // ---------------------------------------------------------------- incoming
    private func onMessage(_ o: JObj) {
        let hubTime = o.long("hubTime")
        if hubTime > 0 { offset = hubTime - nowMs() }
        switch o.str("t") {
        case "hub":
            let since = o.long("since"), online = o.bool("online")
            let name = o.str("name")
            if !name.isBlank && since >= presenceSince { setName(name) }
            if since > presenceSince {
                let wasOnline = hubOnline
                presenceSince = since
                hubOnline = online
                if online && !wasOnline && lastSync > 0 { hello() } // the computer came back: catch up
            } else if since == presenceSince && !online { hubOnline = false }
        case "ev": applyEvent(o)
        case "state": statePart(o)
        case "err":
            // our clock differs from the computer's: `offset` is corrected above, so just ask again
            if o.str("code") == "clock" && nowMs() - lastClockRetry > 10_000 { lastClockRetry = nowMs(); hello(full: true) }
            complete(o.str("re"), o)
        case "full", "rpc":
            let re = o.str("re"), n = max(o.int("n", 1), 1)
            var parts = fullParts[re] ?? Array(repeating: nil, count: n)
            let i = o.int("i")
            if parts.indices.contains(i) { parts[i] = o.str("x") }
            if parts.allSatisfy({ $0 != nil }) {
                fullParts[re] = nil
                complete(re, ["t": o.str("t"), "x": parts.compactMap { $0 }.joined()])
            } else { fullParts[re] = parts }
        default: complete(o.str("re"), o)
        }
    }

    private func setName(_ n: String) { if hubName != n { hubName = n; hub.saveHubs() } }

    /** Pinned conversations first, then by latest activity. */
    private func setThreads(_ list: [ThreadInfo]) {
        rawThreads = list
        threads = list.filter { !syncOff.contains($0.agent) }.sorted(by: ThreadInfo.listOrder)
    }

    private func byKey(_ list: [ThreadInfo]) -> [String: ThreadInfo] { Dictionary(list.map { ($0.key, $0) }, uniquingKeysWith: { _, b in b }) }

    /** `base` with every conversation of `changed` replaced or added, and the `gone` ones taken out. */
    private func merged(_ base: [ThreadInfo], _ changed: [ThreadInfo], gone: Set<String> = []) -> [ThreadInfo] {
        var out = base
        var at: [String: Int] = [:]
        for (i, t) in out.enumerated() { at[t.key] = i }
        for t in changed {
            if let i = at[t.key] { out[i] = t } else { at[t.key] = out.count; out.append(t) }
        }
        return gone.isEmpty ? out : out.filter { !gone.contains($0.key) }
    }

    /**
     * The computer corrected messages it had already sent (their time, or how they are worded): our copy of those
     * conversations is dropped and fetched again.
     */
    private func dropStale(_ incoming: [ThreadInfo], _ before: [String: ThreadInfo]) {
        for t in incoming {
            guard let old = before[t.key], old.rt != t.rt else { continue }
            cache.clearKey(t.key)
            backed[t.key] = nil
            cachedHi[t.key] = nil
            fetched.remove(t.key)
            if t.key == openKey { messages[t.key] = (messages[t.key] ?? []).filter { $0.id < 0 } }
            else if messages[t.key] != nil { messages[t.key] = nil }
        }
    }

    private func statePart(_ o: JObj) {
        let re = o.str("re"), n = o.int("n", 1)
        var list = stateParts[re] ?? []
        list.append(o)
        if list.count < n { stateParts[re] = list; return }
        stateParts[re] = nil
        var ts: [ThreadInfo] = []
        for p in list.sorted(by: { $0.int("i") < $1.int("i") }) { ts.append(contentsOf: (p.objs("threads") ?? []).map(ThreadInfo.from)) }
        let first = list.first { $0.int("i") == 0 } ?? o
        let partial = first.int("partial") == 1
        if partial { statesPartial += 1; lastPartialCount = ts.count } else { statesFull += 1 }
        if let a = first.objs("agents") { agents = a.map(AgentInfo.from) }
        let name = first.str("hubName")
        if !name.isBlank { setName(name) }
        let shown = (first.objs("attn") ?? []).map(Attn.from).filter { synced($0.key) }
        for a in shown where !attn.contains(where: { $0.id == a.id }) { hub.onAttention(self, a) }
        attn = shown
        dropStale(ts, byKey(rawThreads))
        if partial {
            // only what changed since the list we hold
            let gone = Set((first.objs("gone") ?? []).map { "\($0.str("a")):\($0.str("id"))" })
            for k in gone { forget(k) }
            setThreads(merged(rawThreads, ts, gone: gone))
        } else {
            let keep = Set(ts.map { $0.key })
            for old in rawThreads where !keep.contains(old.key) && !syncOff.contains(old.agent) { forget(old.key) } // gone from the computer
            setThreads(ts)
        }
        if first.has("e") { epoch = first.long("e"); seq = first.long("s") }
        let ver = first.str("ver")
        if !ver.isBlank { hubVersion = ver }
        hubOnline = true
        lastSync = nowMs()
        workbench = first.int("wb") == 1
        refreshHome()
        if autoBackup || backupResume { startBackup() }
        if readAllBefore == 0 { readAllBefore = nowMs(); prefs.set(pk("readAllBefore"), readAllBefore) }
        saveStateCache(force: true)
        if let k = openKey { Task { await refreshOpen(k) } }
        if !iconsAsked { iconsAsked = true; Task { await fetchIcons() } }
        if options.isEmpty { Task { await fetchOptions() } }
        schedulePreload()
        Task { await fetchSyncInfo() }
    }

    /** A conversation no longer exists on the computer: drop it and what was cached of it. */
    private func forget(_ key: String) {
        cache.clearKey(key)
        backed[key] = nil
        cachedHi[key] = nil
        preloadQueue.remove(key)
        if messages[key] != nil { messages[key] = nil }
        if (unread[key] ?? 0) > 0 { unread[key] = nil; prefs.set(pk("unread"), unread) }
    }

    func fetchSyncInfo() async {
        guard let r = await request("syncinfo"), let arr = r.objs("agents") else { return }
        let ver = r.str("ver")
        if !ver.isBlank { hubVersion = ver }
        syncReport = arr.map { SyncLine(agent: $0.str("a"), threads: $0.int("threads"), subs: $0.int("subs"), withItems: $0.int("withItems"), items: $0.int("items"), pending: $0.int("pending"), notes: $0.strs("notes")) }
    }

    // ---------------------------------------------------------------- background preload
    // Every conversation's newest messages are fetched ahead of time (short copies, one conversation after another),
    // so opening a conversation shows it at once instead of waiting for the computer. Whenever the computer says a
    // conversation has something newer than what is cached here, it goes back into the queue.
    private func behind(_ t: ThreadInfo) -> Bool { t.hi > (cachedHi[t.key] ?? 0) }

    private func schedulePreload() {
        // conversations before their sub-conversations, most recently active first
        let want = threads.filter { behind($0) && $0.key != openKey }
        for t in (want.filter { !$0.isSub } + want.filter { $0.isSub }).prefix(600) { preloadQueue.add(t.key) }
        preloadLeft = preloadQueue.count
        runPreload()
    }

    private func runPreload() {
        if preloadRunning { return }
        preloadRunning = true
        let gen = generation
        Task {
            var failures = 0
            while gen == generation && conn == .online && failures < 3 {
                guard let key = preloadQueue.popFirst() else { break }
                preloadLeft = preloadQueue.count
                guard let t = rawThreads.first(where: { $0.key == key }), behind(t), key != openKey, synced(key) else { continue }
                let (agent, thread) = splitKey(key)
                guard let r = await request("items", ["agent": agent, "thread": thread, "limit": 20, "light": 1], timeout: 15), r.str("t") == "items" else {
                    failures += 1
                    preloadQueue.add(key)
                    try? await Task.sleep(nanoseconds: 2_000_000_000)
                    continue
                }
                failures = 0
                let page = (r.objs("items") ?? []).map(Msg.from)
                cache.put(key, page, replace: false)
                cachedHi[key] = max(cachedHi[key] ?? 0, r.long("hi"), page.map { $0.id }.max() ?? 0)
                // already in memory (it was opened earlier): add what is new there too, without touching full messages
                if let cur = messages[key] {
                    let have = Set(cur.map { $0.id })
                    let fresh = page.filter { !have.contains($0.id) }
                    if !fresh.isEmpty { messages[key] = merge(cur, fresh) }
                }
                try? await Task.sleep(nanoseconds: 60_000_000)
            }
            preloadRunning = false
            preloadLeft = preloadQueue.count
        }
    }

    private func fetchOptions() async {
        guard let o = await request("options")?.obj("agents") else { return }
        var m: [String: AgentOpts] = [:]
        for k in o.keys { if let a = o.obj(k) { m[k] = AgentOpts.from(a) } }
        options = m
    }

    private func fetchIcons() async {
        guard let r = await request("icons") else { iconsAsked = false; return }
        guard let o = r.obj("icons") else { return }
        setIcons(o)
        Disk.writeJson(o, to: iconFile)
    }

    private func setIcons(_ o: JObj) {
        var m: [String: Data] = [:]
        for k in o.keys { if let d = Data(base64Encoded: o.str(k), options: .ignoreUnknownCharacters), !d.isEmpty { m[k] = d } }
        icons = m
    }

    /** Internal (not private) so tests can feed an event as the computer would send it. */
    func applyEvent(_ o: JObj) {
        onEvent?(o)
        if let arr = o.objs("threads") {
            let changed = arr.map(ThreadInfo.from)
            dropStale(changed, byKey(rawThreads))
            setThreads(merged(rawThreads, changed))
            saveStateCache(force: false)
            // the computer has something newer than our copy (history it just loaded, or messages we missed)
            for t in changed where behind(t) && synced(t.key) {
                if t.key == openKey {
                    if !refreshing.contains(t.key) { Task { await refreshOpen(t.key) } }
                } else {
                    preloadQueue.add(t.key)
                    preloadLeft = preloadQueue.count
                    runPreload()
                }
            }
        }
        if let arr = o.objs("gone") {
            let gone = Set(arr.map { "\($0.str("a")):\($0.str("id"))" })
            for k in gone { forget(k) }
            setThreads(merged(rawThreads, [], gone: gone))
            saveStateCache(force: true)
        }
        if let arr = o.objs("agents") { agents = arr.map(AgentInfo.from) }
        if let arr = o.objs("items") {
            var order: [String] = []
            var by: [String: [Msg]] = [:]
            for j in arr {
                let k = "\(j.str("a")):\(j.str("th"))"
                if by[k] == nil { order.append(k) }
                by[k, default: []].append(Msg.from(j))
            }
            for k in order where synced(k) { addLive(k, by[k] ?? []) }
        }
        if let arr = o.objs("done") {
            for d in arr {
                let k = "\(d.str("a")):\(d.str("th"))"
                // sub-agent conversations are an agent's own working notes: readable, but they do not ring
                if synced(k) && rawThreads.first(where: { $0.key == k })?.isSub != true { hub.onReply(self, k, d.str("x")) }
            }
        }
        if let arr = o.objs("attn") {
            var cur = attn
            for j in arr {
                let a = Attn.from(j)
                let known = cur.contains { $0.id == a.id }
                cur.removeAll { $0.id == a.id }
                if j.bool("open") && synced(a.key) {
                    cur.append(a)
                    if !known { hub.onAttention(self, a) }
                } else { hub.notifier?.cancelNotification(tag: "\(id)|attn:\(a.id)") }
            }
            attn = cur
        }
        let topics = o.strs("wb")
        if !topics.isEmpty {
            for t in topics { wbRev[t] = (wbRev[t] ?? 0) + 1 }
            if topics.contains(where: Self.homeTopics.contains) { refreshHome(after: 0.3) }
        }
        if let arr = o.objs("deltas") {
            var m = typing
            for d in arr {
                let k = "\(d.str("a")):\(d.str("th"))"
                m[k] = d.str("x")
                typingAt[k] = nowMs()
            }
            typing = m
        }
    }

    /** "Claude · 对话名" — the agent prefix is fixed, the rest is the (renamable) conversation name. */
    func displayName(_ key: String) -> String {
        let (agent, thread) = splitKey(key)
        guard !thread.isEmpty, let t = threads.first(where: { $0.key == key }) else { return agentLabel(agent) }
        return "\(agentLabel(agent)) · \(t.name)"
    }

    /** Just the conversation's name — for places where the agent's avatar is shown next to it. */
    func threadName(_ key: String) -> String {
        let (agent, thread) = splitKey(key)
        return threads.first { $0.key == key }?.name ?? (thread.isEmpty ? "新对话" : agentLabel(agent))
    }

    private func merge(_ existing: [Msg], _ incoming: [Msg]) -> [Msg] {
        var byId: [Int64: Msg] = [:]
        for m in existing where m.id > 0 { byId[m.id] = m }
        var pend = existing.filter { $0.id < 0 }
        for m in incoming {
            byId[m.id] = m
            // our own message coming back from the computer replaces the local "sending…" copy
            // (a very long one comes back cut for transport: then it is the beginning that has to match)
            if m.role == "user", let i = pend.firstIndex(where: { $0.failed == nil && ($0.text.trimmed == m.text.trimmed || (m.fullLen > 0 && $0.text.trimmed.hasPrefix(m.text.trimmed))) }) { pend.remove(at: i) }
        }
        return byId.values.sorted(by: Msg.order) + pend
    }

    private func onScreen(_ key: String) -> Bool { hub.foreground && hub.current === self && openKey == key }

    private func addLive(_ key: String, _ ms: [Msg]) {
        cache.put(key, ms)
        // contiguous with what we had (the usual case): our copy is still up to date
        if let top = ms.map({ $0.id }).max() { cachedHi[key] = max(cachedHi[key] ?? 0, top) }
        if let cur = messages[key] { messages[key] = merge(cur, ms) }
        if ms.contains(where: { $0.role == "agent" }) {
            typingAt[key] = nil
            if typing[key] != nil { typing[key] = nil }
        }
        let seen = onScreen(key)
        let n = ms.filter { $0.role == "agent" }.count
        if n > 0 && !seen && rawThreads.first(where: { $0.key == key })?.isSub != true {
            unread[key] = (unread[key] ?? 0) + n
            prefs.set(pk("unread"), unread)
        }
        if seen { markRead(key) }
    }

    // ---------------------------------------------------------------- conversations
    func markRead(_ key: String) {
        if (unread[key] ?? 0) > 0 { unread[key] = nil; prefs.set(pk("unread"), unread) }
        readTs[key] = nowMs()
        prefs.set(pk("readTs"), readTs)
        hub.notifier?.cancelNotification(tag: "\(id)|\(key)")
    }

    private func sendFocus(_ key: String?) {
        var o: JObj = [:]
        if let key {
            let (a, th) = splitKey(key)
            if !th.isEmpty { o["agent"] = a; o["thread"] = th }
        }
        publish("focus", o)
    }

    func open(_ key: String) {
        openKey = key
        markRead(key)
        Task {
            if messages[key] == nil {
                let cached = await cache.latest(key, 80)
                if messages[key] == nil { messages[key] = cached }
                if cached.count == 80 && (conn != .online || !hubOnline) { hasMore[key] = true }
            }
            guard openKey == key else { return }
            sendFocus(key)
            await refreshOpen(key)
        }
    }

    func closeConversation() {
        guard let k = openKey else { return }
        openKey = nil
        markRead(k)
        sendFocus(nil)
    }

    /**
     * Bring the open conversation up to date: always the newest page as the computer has it (in time order), laid over
     * what is already shown. The cached copy is on screen meanwhile, so this only shows a spinner when there is nothing yet.
     */
    private func refreshOpen(_ key: String) async {
        let (agent, thread) = splitKey(key)
        if thread.isEmpty || conn != .online || refreshing.contains(key) { return }
        refreshing.insert(key)
        if (messages[key] ?? []).isEmpty { loading.insert(key) }
        defer { refreshing.remove(key); if loading.contains(key) { loading.remove(key) } }
        let first = !fetched.contains(key)
        guard let r = await request("items", ["agent": agent, "thread": thread, "limit": 40]), r.str("t") == "items" else { return }
        let page = (r.objs("items") ?? []).map(Msg.from)
        cache.put(key, page)
        cachedHi[key] = max(cachedHi[key] ?? 0, r.long("hi"), page.map { $0.id }.max() ?? 0)
        let old = messages[key] ?? []
        var kept = old
        if let floor = page.first {
            // What is shown must be one unbroken stretch ending at the newest message. The first time, the cache may
            // have holes below this page; later, if the page does not touch what is shown, a hole lies between.
            let ids = Set(page.map { $0.id })
            let keepOlder = !first && old.contains { ids.contains($0.id) }
            kept = old.filter { $0.id < 0 || !Msg.order($0, floor) || keepOlder }
        }
        messages[key] = merge(kept, page)
        if first || hasMore[key] == nil { hasMore[key] = r.bool("more") }
        fetched.insert(key)
        // the computer is still reading this conversation from the agent's own storage: the rest follows by itself
        if page.isEmpty && r.int("pend") == 1 {
            try? await Task.sleep(nanoseconds: 4_000_000_000)
            refreshing.remove(key)
            if openKey == key { await refreshOpen(key) }
        }
        if onScreen(key) { markRead(key) }
    }

    func loadOlder(_ key: String) {
        if loading.contains(key) || hasMore[key] != true { return }
        guard let oldest = (messages[key] ?? []).first(where: { $0.id > 0 }) else { return }
        let min = oldest.id
        if conn != .online || !hubOnline { // the computer cannot be asked: go on in the copy on this phone
            loading.insert(key)
            Task {
                let page = await cache.older(key, before: oldest, 60)
                loading.remove(key)
                if !page.isEmpty { messages[key] = merge(messages[key] ?? [], page) }
                hasMore[key] = page.count == 60
            }
            return
        }
        let (agent, thread) = splitKey(key)
        loading.insert(key)
        Task {
            let r = await request("items", ["agent": agent, "thread": thread, "before": min, "limit": 40])
            loading.remove(key)
            guard let r, r.str("t") == "items" else { return }
            let page = (r.objs("items") ?? []).map(Msg.from)
            cache.put(key, page)
            messages[key] = merge(messages[key] ?? [], page)
            hasMore[key] = r.bool("more") && !page.isEmpty
        }
    }

    private func failure(_ r: JObj?) -> String {
        if let e = r?.str("error"), !e.isBlank { return e }
        return conn != .online ? "未连接到中继，稍后重试" : "电脑没有响应（可能离线）"
    }

    /**
     * Send a message into a conversation; an empty thread id starts a new conversation with that agent. Files go to the
     * computer first (encrypted, in pieces, through the relay); the agent is then told where they are.
     */
    func send(agent: String, thread: String, text: String, model: String = "", effort: String = "", files: [Attachment] = [], onNewThread: @escaping (String) -> Void = { _ in }) {
        let body = text.trimmed
        if body.isEmpty && files.isEmpty { return }
        let key = "\(agent):\(thread)"
        let shown = [body, files.map { "📎 \($0.name) (\(fmtSize($0.size)))" }.joined(separator: "\n")].filter { !$0.isEmpty }.joined(separator: "\n\n")
        let local = Msg(id: localId, role: "user", text: shown, ts: nowMs(), origin: "phone", pending: true)
        localId -= 1
        localDraft[local.id] = Draft(body: body, files: files, model: model, effort: effort, onNewThread: onNewThread)
        messages[key] = (messages[key] ?? []) + [local]
        let mine = local.id
        Task {
            _ = await waitOnline(8)
            var uids: [String] = []
            for f in files {
                let (uid, err) = await uploadFile(f) { sent in self.change(key, mine) { $0.note = "正在上传 \(f.name)　\(sent * 100 / f.size)%" } }
                guard let uid else {
                    change(key, mine) { $0.pending = false; $0.failed = err ?? "上传失败"; $0.note = nil }
                    return
                }
                uids.append(uid)
            }
            if !files.isEmpty { change(key, mine) { $0.note = nil } }
            // model / effort only travel with the first message of a new conversation; later ones use what is stored for it
            var req: JObj = ["agent": agent, "thread": thread, "text": body, "newThread": thread.isEmpty, "model": model, "effort": effort]
            if !uids.isEmpty { req["files"] = uids.map { ["uid": $0] } }
            let r = await request("send", req, timeout: 40)
            guard let r, r.bool("ok") else {
                let why = failure(r)
                change(key, mine) { $0.pending = false; $0.failed = why; $0.note = nil }
                return
            }
            localDraft[local.id] = nil
            for f in files where f.temporary { try? FileManager.default.removeItem(atPath: f.path) }
            // with files the computer words the message (it adds where the files are): take its wording, so that the
            // copy coming back from the computer replaces this one
            let full = r.str("text")
            if !full.isBlank, var l = messages[key] {
                // …or is already here, when it overtook this reply
                if l.contains(where: { $0.id > 0 && $0.role == "user" && $0.text.trimmed == full.trimmed }) { l.removeAll { $0.id == local.id } }
                else if let i = l.firstIndex(where: { $0.id == local.id }) { l[i].text = full }
                messages[key] = l
            }
            if thread.isEmpty {
                messages[key] = nil
                onNewThread(r.str("threadId"))
            } else if r.int("queued") == 1 {
                // accepted, but that conversation is busy on the computer right now: it goes in when the current turn ends
                change(key, mine) { $0.note = "电脑上这个对话正在运行，这一轮结束后送达" }
            }
        }
    }

    /** Change one message of a conversation in place (the local copy of something being sent). */
    private func change(_ key: String, _ msgId: Int64, _ f: (inout Msg) -> Void) {
        guard var l = messages[key], let i = l.firstIndex(where: { $0.id == msgId }) else { return }
        f(&l[i])
        messages[key] = l
    }

    /** Send one file to the computer, piece by piece (each piece is acknowledged). Returns (upload id, nil) or (nil, why not). */
    private func uploadFile(_ f: Attachment, progress: (Int64) -> Void) async -> (String?, String?) {
        if f.size <= 0 { return (nil, "读不到这个文件的大小") }
        if f.size > 64 * 1024 * 1024 { return (nil, "文件太大（\(fmtSize(f.size))），上限 64 MB") }
        if conn != .online { return (nil, failure(nil)) }
        let uid = Hub.newId()
        let piece = 120 * 1024
        let n = Int((f.size + Int64(piece) - 1) / Int64(piece))
        guard let input = FileHandle(forReadingAtPath: f.path) else { return (nil, "打不开这个文件") }
        defer { try? input.close() }
        var i = 0
        var sent: Int64 = 0
        while i < n {
            var chunk = Data()
            do {
                while chunk.count < piece {
                    guard let more = try input.read(upToCount: piece - chunk.count), !more.isEmpty else { break }
                    chunk.append(more)
                }
            } catch { return (nil, "读取文件失败：\(error.localizedDescription)") }
            if chunk.isEmpty { break }
            let data = chunk.base64EncodedString()
            var done = false
            for attempt in 0..<4 {
                let r = await request("upload", ["uid": uid, "i": i, "n": n, "name": f.name, "size": f.size, "data": data], timeout: 30)
                if let r, r.bool("ok") { done = true; break }
                if let r { return (nil, failure(r)) } // the computer refused it: repeating will not help
                try? await Task.sleep(nanoseconds: UInt64(1500 * (attempt + 1)) * 1_000_000)
            }
            if !done { return (nil, "上传中断：\(failure(nil))") }
            sent += Int64(chunk.count)
            i += 1
            progress(sent)
        }
        return sent != f.size ? (nil, "文件没有读完整（读到 \(fmtSize(sent))）") : (uid, nil)
    }

    /** Same as `send` for callers that need the outcome (forwarding to this computer from another one). */
    func sendAwait(agent: String, thread: String, text: String) async -> String? {
        _ = await waitOnline(8)
        let r = await request("send", ["agent": agent, "thread": thread, "text": text, "newThread": thread.isEmpty], timeout: 40)
        return r?.bool("ok") == true ? nil : failure(r)
    }

    func retry(_ key: String, _ m: Msg) {
        messages[key] = (messages[key] ?? []).filter { $0.id != m.id }
        let (a, th) = splitKey(key)
        let d = localDraft.removeValue(forKey: m.id)
        send(agent: a, thread: th, text: d?.body ?? m.text, model: d?.model ?? "", effort: d?.effort ?? "", files: d?.files ?? [], onNewThread: d?.onNewThread ?? { _ in })
    }

    private func patchThread(_ key: String, _ f: (inout ThreadInfo) -> Void) {
        var list = rawThreads
        guard let i = list.firstIndex(where: { $0.key == key }) else { return }
        f(&list[i])
        setThreads(list)
    }

    func rename(_ key: String, _ alias: String) async -> String? {
        let (a, th) = splitKey(key)
        let r = await request("rename", ["agent": a, "thread": th, "alias": alias.trimmed])
        guard r?.bool("ok") == true else { return failure(r) }
        patchThread(key) { $0.alias = alias.trimmed }
        return nil
    }

    /** Model / thinking effort for an existing conversation ("" = whatever it uses on the computer). */
    func setOptions(_ key: String, model: String, effort: String) async -> String? {
        let (a, th) = splitKey(key)
        let r = await request("setopts", ["agent": a, "thread": th, "model": model, "effort": effort])
        guard r?.bool("ok") == true else { return failure(r) }
        patchThread(key) { $0.model = model; $0.effort = effort }
        return nil
    }

    /** Give this computer a name; it is stored there, so every paired phone shows the same one. */
    func renameHub(_ name: String) async -> String? {
        let r = await request("hubname", ["name": name.trimmed])
        guard r?.bool("ok") == true else { return failure(r) }
        setName(name.trimmed)
        return nil
    }

    /** Pin / unpin; stored on the computer, so it holds on every device. */
    func pin(_ key: String, _ on: Bool) {
        patchThread(key) { $0.pin = on ? nowMs() : 0 }
        let (a, th) = splitKey(key)
        Task { _ = await request("pin", ["agent": a, "thread": th, "on": on]) }
    }

    private func forwardBody(_ srcKey: String, _ ids: [Int64]?, _ note: String) -> JObj {
        let (a, th) = splitKey(srcKey)
        var body: JObj = ["src": ["agent": a, "thread": th], "note": note.trimmed]
        if let ids { body["ids"] = ids } else { body["all"] = true }
        return body
    }

    /** Forward to conversations on this same computer (it has the full text, and saves long histories as a file). */
    func forwardLocal(_ srcKey: String, _ ids: [Int64]?, _ targets: [ForwardTarget], _ note: String) async -> String? {
        var body = forwardBody(srcKey, ids, note)
        body["dst"] = targets.map { ["agent": $0.agent, "thread": $0.thread] }
        let r = await request("forward", body, timeout: 60)
        return r?.bool("ok") == true ? nil : failure(r)
    }

    /** The text of a forward, for carrying it to another computer. */
    func compose(_ srcKey: String, _ ids: [Int64]?, _ note: String) async -> String? {
        guard let r = await request("compose", forwardBody(srcKey, ids, note), timeout: 60), r.str("t") == "composed" else { return nil }
        let text = r.str("text")
        return text.isBlank ? nil : text
    }

    func search(_ q: String) async -> [SearchHit]? {
        guard hubOnline, let r = await request("search", ["q": q]) else {
            return await cache.search(q, 100).map { let (a, t) = splitKey($0.0); return SearchHit(agent: a, thread: t, msg: $0.1) } // the copy on this phone
        }
        return (r.objs("items") ?? []).map { SearchHit(agent: $0.str("a"), thread: $0.str("th"), msg: Msg.from($0)) }
    }

    /** Fetch the rest of a message that was cut for transport. */
    func loadFull(_ key: String, _ m: Msg) {
        Task {
            guard let r = await request("full", ["itemId": m.id], timeout: 60), r.str("t") == "full" else { return }
            var full = m
            full.text = r.str("x")
            full.fullLen = 0
            cache.put(key, [full])
            if var l = messages[key], let i = l.firstIndex(where: { $0.id == m.id }) { l[i] = full; messages[key] = l }
        }
    }

    func dismissAttn(_ a: Attn) {
        attn = attn.filter { $0.id != a.id }
        hub.notifier?.cancelNotification(tag: "\(id)|attn:\(a.id)")
        publish("attn", ["attnId": a.id])
    }

    // ---------------------------------------------------------------- state cache (instant start, offline reading)
    private func saveStateCache(force: Bool) {
        if !force && nowMs() - lastStateSave < 5000 { return }
        lastStateSave = nowMs()
        let o: JObj = ["threads": rawThreads.map { $0.toJson() }, "e": epoch, "s": seq, "ver": hubVersion, "agents": agents.map { $0.toJson() }]
        Disk.writeJson(o, to: stateFile)
    }

    private func loadStateCache() {
        guard let d = try? Data(contentsOf: stateFile), let o = Json.parse(d) else { return }
        let arr = o.objs("threads") ?? []
        setThreads(arr.map(ThreadInfo.from))
        if let a = o.objs("agents") { agents = a.map(AgentInfo.from) }
        if o.has("e"), let first = arr.first, first.has("hi") { epoch = o.long("e"); seq = o.long("s") }
        hubVersion = o.str("ver")
    }
}
