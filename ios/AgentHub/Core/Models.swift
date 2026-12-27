// What travels between the phone and the computer, as the phone sees it. Mirrors the models of the Android app (Core.kt).
import Foundation

// ---------------------------------------------------------------------------------------------------------------------
// JSON as it comes off the wire: dictionaries read leniently (a missing or mistyped field is "" / 0 / false)
// ---------------------------------------------------------------------------------------------------------------------
typealias JObj = [String: Any]

extension Dictionary where Key == String, Value == Any {
    func str(_ k: String) -> String {
        switch self[k] {
        case let s as String: return s
        case let n as NSNumber: return n.stringValue
        default: return ""
        }
    }
    func long(_ k: String) -> Int64 {
        switch self[k] {
        case let n as NSNumber: return n.int64Value
        case let s as String: return Int64(s) ?? Int64(Double(s) ?? 0)
        default: return 0
        }
    }
    func int(_ k: String, _ fallback: Int = 0) -> Int {
        switch self[k] {
        case let n as NSNumber: return n.intValue
        case let s as String: return Int(s) ?? fallback
        default: return fallback
        }
    }
    func bool(_ k: String) -> Bool {
        switch self[k] {
        case let n as NSNumber: return n.boolValue
        case let s as String: return s == "true"
        default: return false
        }
    }
    func has(_ k: String) -> Bool { self[k] != nil && !(self[k] is NSNull) }
    func obj(_ k: String) -> JObj? { self[k] as? JObj }
    func objs(_ k: String) -> [JObj]? { (self[k] as? [Any])?.compactMap { $0 as? JObj } }
    func strs(_ k: String) -> [String] { (self[k] as? [Any])?.compactMap { $0 as? String } ?? [] }
}

enum Json {
    static func parse(_ data: Data) -> JObj? { (try? JSONSerialization.jsonObject(with: data)) as? JObj }
    static func data(_ o: Any) -> Data? {
        guard JSONSerialization.isValidJSONObject(o) else { return nil }
        return try? JSONSerialization.data(withJSONObject: o, options: [.withoutEscapingSlashes])
    }
}

func nowMs() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }

/** "agent:thread" -> (agent, thread). A key with an empty thread is a conversation that has not been started yet. */
func splitKey(_ key: String) -> (agent: String, thread: String) {
    guard let i = key.firstIndex(of: ":") else { return (key, "") }
    return (String(key[..<i]), String(key[key.index(after: i)...]))
}

// ---------------------------------------------------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------------------------------------------------
/** What the QR code on the computer carries: where to meet (the relay) and the shared secret. Never an IP address. */
struct Pairing: Equatable {
    let broker: String
    let secret: String
    let hubName: String

    /** agenthub://pair?v=1&b=<relay url>&k=<secret>&n=<computer name> */
    static func parse(_ text: String) -> Pairing? {
        let s = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let q = s.firstIndex(of: "?") else { return nil }
        var head = s[..<q].lowercased()
        if head.hasSuffix("/") { head.removeLast() }
        guard head == "agenthub://pair" else { return nil }
        var params: [String: String] = [:]
        var query = s[s.index(after: q)...]
        if let hash = query.firstIndex(of: "#") { query = query[..<hash] }
        for part in query.split(separator: "&") {
            let kv = part.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard let name = String(kv[0]).removingPercentEncoding, params[name] == nil else { continue }
            let raw = kv.count > 1 ? String(kv[1]).replacingOccurrences(of: "+", with: " ") : ""
            params[name] = raw.removingPercentEncoding ?? raw
        }
        guard let b = params["b"], !b.trimmingCharacters(in: .whitespaces).isEmpty, let k = params["k"], !k.trimmingCharacters(in: .whitespaces).isEmpty else { return nil }
        guard (try? RelayCrypto.derive(k)) != nil else { return nil }
        return Pairing(broker: b, secret: k, hubName: params["n"] ?? "我的电脑")
    }
}

enum Conn { case off, connecting, online }

struct AgentInfo: Equatable, Identifiable {
    let id: String
    let label: String
    let status: String
    let detail: String
    /** Can be given a folder to work in, so it can take tasks in a project. */
    var folder = false
    static func from(_ o: JObj) -> AgentInfo {
        agentNames[o.str("id")] = o.str("label")
        return AgentInfo(id: o.str("id"), label: o.str("label"), status: o.str("st"), detail: o.str("detail"), folder: o.int("folder") == 1)
    }
    func toJson() -> JObj { ["id": id, "label": label, "st": status, "detail": detail, "folder": folder ? 1 : 0] }
}

struct ThreadInfo: Equatable, Identifiable {
    var agent: String
    var threadId: String
    var title: String
    var alias: String
    var owner: String
    var status: String
    var updatedAt: Int64
    var writable: Bool
    var cwd: String
    var lastRole: String
    var lastText: String
    var lastTs: Int64
    var lastAgentText: String
    var lastAgentTs: Int64
    /** When it was pinned to the top (0 = not pinned). Stored on the computer. */
    var pin: Int64 = 0
    /** Model / thinking effort chosen for this conversation from a phone ("" = not chosen)… */
    var model = ""
    var effort = ""
    /** …and what the conversation is set to on the computer, where known. */
    var ownModel = ""
    var ownEffort = ""
    /** A sub-conversation (an agent's sub-agent): id of the conversation that started it, and its role name. */
    var parent = ""
    var sub = ""
    /** Newest item the computer has for this conversation, and how many: tells the phone when its copy is behind. */
    var hi: Int64 = 0
    var count = 0
    /** When the computer last corrected messages of this conversation it had already sent (0 = never). */
    var rt: Int64 = 0

    var key: String { "\(agent):\(threadId)" }
    var id: String { key }
    var isSub: Bool { !parent.isEmpty }
    var parentKey: String { "\(agent):\(parent)" }
    /** The part of the name the user can change; the agent's avatar is added by the UI and is fixed. */
    var name: String { alias.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? title : alias }
    /** Where it sorts in the list: the time of its newest real message; with none read yet, the agent app's own time. */
    var activity: Int64 { lastTs > 0 ? lastTs : updatedAt }
    var running: Bool { status == "running" }

    func toJson() -> JObj {
        var o: JObj = [
            "a": agent, "id": threadId, "title": title, "alias": alias, "owner": owner, "st": status,
            "u": updatedAt, "w": writable ? 1 : 0, "cwd": cwd, "pin": pin, "m": model, "e": effort, "dm": ownModel, "de": ownEffort,
            "p": parent, "sub": sub, "hi": hi, "n": count, "rt": rt,
        ]
        if lastTs > 0 { o["l"] = ["r": lastRole, "x": lastText, "ts": lastTs] as JObj }
        if lastAgentTs > 0 { o["la"] = ["x": lastAgentText, "ts": lastAgentTs] as JObj }
        return o
    }

    static func from(_ o: JObj) -> ThreadInfo {
        let l = o.obj("l"), la = o.obj("la")
        return ThreadInfo(
            agent: o.str("a"), threadId: o.str("id"), title: o.str("title"), alias: o.str("alias"), owner: o.str("owner"), status: o.str("st"),
            updatedAt: o.long("u"), writable: o.int("w") == 1, cwd: o.str("cwd"),
            lastRole: l?.str("r") ?? "", lastText: l?.str("x") ?? "", lastTs: l?.long("ts") ?? 0,
            lastAgentText: la?.str("x") ?? "", lastAgentTs: la?.long("ts") ?? 0, pin: o.long("pin"),
            model: o.str("m"), effort: o.str("e"), ownModel: o.str("dm"), ownEffort: o.str("de"),
            parent: o.str("p"), sub: o.str("sub"), hi: o.long("hi"), count: o.int("n"), rt: o.long("rt")
        )
    }

    /** Pinned conversations first, then by latest activity. */
    static func listOrder(_ a: ThreadInfo, _ b: ThreadInfo) -> Bool {
        if (a.pin > 0) != (b.pin > 0) { return a.pin > 0 }
        return a.activity > b.activity
    }
}

struct Msg: Equatable, Identifiable {
    var id: Int64
    var role: String
    var text: String
    var ts: Int64
    var origin = ""
    var final = false
    /** Full length when the text was cut for transport (0 = complete). */
    var fullLen = 0
    /** Sent from this phone, not yet confirmed by the computer. */
    var pending = false
    var failed: String?
    /** Shown under a message of ours that was accepted but is still waiting to be delivered. */
    var note: String?

    static func from(_ o: JObj) -> Msg {
        Msg(id: o.long("id"), role: o.str("r"), text: o.str("x"), ts: o.long("ts"), origin: o.str("o"), final: o.int("f") == 1, fullLen: o.int("xl"))
    }
    func toJson() -> JObj {
        var o: JObj = ["id": id, "r": role, "x": text, "ts": ts]
        if !origin.isEmpty { o["o"] = origin }
        if final { o["f"] = 1 }
        if fullLen > 0 { o["xl"] = fullLen }
        return o
    }

    /** A conversation is shown in the order things happened; the id only breaks ties (history is often learned later). */
    static func order(_ a: Msg, _ b: Msg) -> Bool { a.ts != b.ts ? a.ts < b.ts : a.id < b.id }
}

/** A file picked on the phone to go with a message. */
struct Attachment: Equatable {
    /** Where the bytes are on this device. */
    let path: String
    let name: String
    let size: Int64
    /** A private copy made for sending: removed once the message is on its way. */
    var temporary = false
}

/** A file named in a message: "📎 <path or name> (<size>)" on a line of its own. */
struct FileRef: Equatable {
    let path: String
    let size: String
    /** File name as the sender had it (the computer stores uploads as "<6 hex>-<name>"). */
    var name: String {
        let last = path.split(separator: "/", omittingEmptySubsequences: false).last.map(String.init) ?? path
        return last.replacingOccurrences(of: "^[0-9a-f]{6}-", with: "", options: .regularExpression)
    }
}

private let fileLine = try! NSRegularExpression(pattern: "^📎 (.+) \\(([0-9][^()]*)\\)$")

/** Split a message into its text and the files sent with it (the line that introduces the files is dropped). */
func splitAttachments(_ text: String) -> (body: String, files: [FileRef]) {
    guard text.contains("📎") else { return (text, []) }
    var files: [FileRef] = [], body: [String] = []
    for line in text.components(separatedBy: "\n") {
        let t = line.trimmingCharacters(in: .whitespacesAndNewlines)
        let ns = t as NSString
        if let m = fileLine.firstMatch(in: t, range: NSRange(location: 0, length: ns.length)) {
            files.append(FileRef(path: ns.substring(with: m.range(at: 1)), size: ns.substring(with: m.range(at: 2))))
        } else if t.hasPrefix("📎 用户从手机发来") {
            continue
        } else {
            body.append(line)
        }
    }
    return files.isEmpty ? (text, []) : (body.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines), files)
}

/** One-line preview of a message for the conversation list: files are named as "[文件]", not by their path. */
func previewText(_ text: String) -> String {
    guard let r = text.range(of: "📎 用户从手机发来") else { return text }
    return (text[..<r.lowerBound].trimmingCharacters(in: .whitespacesAndNewlines) + " [文件]").trimmingCharacters(in: .whitespacesAndNewlines)
}

func fmtSize(_ n: Int64) -> String {
    if n >= 10 << 20 { return "\(n >> 20) MB" }
    if n >= 1 << 20 { return String(format: "%.1f MB", Double(n) / 1048576.0) }
    if n >= 1024 { return "\((n + 512) / 1024) KB" }
    return "\(n) B"
}

/** Markdown markers removed, for one-line previews, the feed and notifications. */
func plainText(_ s: String, oneLine: Bool = true) -> String {
    func re(_ t: String, _ pattern: String, _ with: String) -> String { t.replacingOccurrences(of: pattern, with: with, options: .regularExpression) }
    var t = re(s, "(?m)^\\s*```.*$", "")
    t = t.replacingOccurrences(of: "**", with: "").replacingOccurrences(of: "`", with: "")
    t = re(t, "(?m)^#{1,4}\\s+", "")
    t = re(t, "(?m)^\\s*[-*]\\s+", "· ")
    t = oneLine ? re(t, "\\s+", " ") : re(t, "\n{3,}", "\n\n")
    return t.trimmingCharacters(in: .whitespacesAndNewlines)
}

/** One line of the computer's report on how complete its copy of an agent's conversations is. */
struct SyncLine: Equatable {
    let agent: String
    let threads: Int
    let subs: Int
    let withItems: Int
    let items: Int
    let pending: Int
    let notes: [String]
}

/** An agent on the computer is waiting for the human (permission prompt, question…). */
struct Attn: Equatable, Identifiable {
    let id: String
    let agent: String
    let thread: String
    let kind: String
    let text: String
    let ts: Int64
    var key: String { "\(agent):\(thread)" }
    static func from(_ o: JObj) -> Attn { Attn(id: o.str("id"), agent: o.str("a"), thread: o.str("th"), kind: o.str("kind"), text: o.str("x"), ts: o.long("ts")) }
}

/** What can be picked when talking to an agent: its models (some with their own effort levels) and thinking efforts. */
struct ModelOpt: Equatable {
    let id: String
    let label: String
    let efforts: [String]
}

struct AgentOpts: Equatable {
    let models: [ModelOpt]
    let efforts: [String]
    /** can only be chosen when a conversation is started */
    var newOnly = false

    func effortsFor(_ model: String) -> [String] {
        if let own = models.first(where: { $0.id == model })?.efforts, !own.isEmpty { return own }
        return efforts
    }
    func modelLabel(_ id: String) -> String { models.first { $0.id == id }?.label ?? id }

    static func from(_ o: JObj) -> AgentOpts {
        AgentOpts(models: (o.objs("models") ?? []).map { ModelOpt(id: $0.str("id"), label: $0.str("label"), efforts: $0.strs("efforts")) },
                  efforts: o.strs("efforts"), newOnly: o.bool("newOnly"))
    }
}

func effortLabel(_ e: String) -> String {
    switch e {
    case "none", "off": return "关闭"
    case "auto": return "自动"
    case "minimal": return "极低"
    case "low": return "低"
    case "medium": return "中"
    case "high": return "高"
    case "xhigh": return "很高"
    case "max": return "最高"
    case "ultra": return "极限"
    default: return e
    }
}

/** Names of agents this app does not know by itself, as the computers call them (any command-line agent can be connected there). Main thread only. */
var agentNames: [String: String] = [:]

func agentLabel(_ id: String) -> String {
    switch id {
    case "claude": return "Claude"
    case "codex": return "Codex"
    case "antigravity": return "Antigravity"
    case "deepseek": return "DeepSeek"
    case "muse": return "Muse"
    case "zcode": return "ZCode"
    case "hub": return "AgentHub"
    default: return agentNames[id] ?? id.prefix(1).uppercased() + id.dropFirst()
    }
}

struct SearchHit: Equatable {
    let agent: String
    let thread: String
    let msg: Msg
}

/** Where a forward goes: a conversation (or, with an empty thread, a new one) with an agent on one of the computers. */
struct ForwardTarget: Hashable {
    let hub: String
    let agent: String
    let thread: String
}

/** Pop-up shown inside the app when something arrives for a conversation that is not on screen. */
struct Banner: Equatable {
    let hub: String
    let key: String
    let title: String
    let text: String
    let attention: Bool
    let at: Int64
}

/** Conversations and the sub-conversations hanging under them (an agent's sub-agents are folded under their parent). */
struct SubTree {
    private let kids: [String: [ThreadInfo]]
    /** What the conversation list shows: everything that is not somebody's sub-conversation. */
    let top: [ThreadInfo]

    init(_ threads: [ThreadInfo]) {
        let keys = Set(threads.map { $0.key })
        kids = Dictionary(grouping: threads.filter { $0.isSub && keys.contains($0.parentKey) }, by: { $0.parentKey })
        top = threads.filter { !$0.isSub || !keys.contains($0.parentKey) }
    }

    func count(_ key: String) -> Int { count(key, 0) }
    private func count(_ key: String, _ depth: Int) -> Int {
        guard depth < 32 else { return 0 } // a parent loop in bad data must not hang the list
        return (kids[key] ?? []).reduce(0) { $0 + 1 + count($1.key, depth + 1) }
    }

    /** All sub-conversations under a conversation, each with how deep it sits (1 = started by the conversation itself). */
    func below(_ key: String, depth: Int = 1) -> [(thread: ThreadInfo, depth: Int)] {
        guard depth < 32 else { return [] }
        return (kids[key] ?? []).sorted { $0.activity > $1.activity }.flatMap { [($0, depth)] + below($0.key, depth: depth + 1) }
    }
}

/** Insertion-ordered set of conversation keys (the queue of the background preload). */
struct KeyQueue {
    private var list: [String] = []
    private var set: Set<String> = []
    var count: Int { list.count }
    var first: String? { list.first }
    mutating func add(_ k: String) { if set.insert(k).inserted { list.append(k) } }
    mutating func remove(_ k: String) { if set.remove(k) != nil, let i = list.firstIndex(of: k) { list.remove(at: i) } }
    mutating func popFirst() -> String? { guard !list.isEmpty else { return nil }; let k = list.removeFirst(); set.remove(k); return k }
}
