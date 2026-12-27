// macOS command-line test of the protocol core (the files in AgentHub/Core) — no iOS, no UI.
//
//   coretest <pairing-uri file | -> <scratch dir> [crypto-vectors.json | -] [pairing-uri file of a second hub]
//
// Part 1 needs nothing but this Mac: the MQTT client against a small broker inside this process that cuts and glues
// packets in awkward places, the encryption against vectors produced by the computer side's own code.
// Part 2 runs the whole phone side against a throw-away development hub (scripts/dev-hub.ts: fake agents, seeded
// conversations, a public MQTT relay in between), the way scripts/relay-sim.ts does for the wire protocol.
//
// The pairing file holds a secret: it is read, never printed.
import Foundation
import Network

setvbuf(stdout, nil, _IOLBF, 0)
var fails = 0
var passes = 0
func check(_ name: String, _ ok: Bool, _ extra: String = "") {
    print("\(ok ? "PASS" : "FAIL")  \(name)\(extra.isEmpty ? "" : "  " + extra)")
    if ok { passes += 1 } else { fails += 1 }
}

@MainActor
func waitFor(_ timeout: Double = 15, _ cond: () -> Bool) async -> Bool {
    let end = Date().addingTimeInterval(timeout)
    while Date() < end {
        if cond() { return true }
        try? await Task.sleep(nanoseconds: 40_000_000)
    }
    return cond()
}

/** A lock around values that the broker's queue writes and the test reads. */
final class Box<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var v: T
    init(_ v: T) { self.v = v }
    var value: T { lock.lock(); defer { lock.unlock() }; return v }
    func update(_ f: (inout T) -> Void) { lock.lock(); f(&v); lock.unlock() }
}

// ---------------------------------------------------------------------------------------------------------------------
// A broker just good enough to exercise the client, with its own (independent) packet reader
// ---------------------------------------------------------------------------------------------------------------------
final class FakeBroker {
    struct Packet { let first: UInt8; let body: Data }
    let listener: NWListener
    let q = DispatchQueue(label: "fake.broker")
    let packets = Box<[Packet]>([])
    let connects = Box<Int>(0)
    private var conn: NWConnection?
    private var buf = [UInt8]()
    var bigPayload = Data()
    /** Swallow everything without answering: a connection that is dead although the socket still looks open. */
    let mute = Box(false)

    init() throws {
        listener = try NWListener(using: .tcp, on: .any)
        listener.newConnectionHandler = { [unowned self] c in
            self.conn?.cancel()
            self.conn = c
            self.buf.removeAll()
            c.start(queue: self.q)
            self.read(c)
        }
        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { if case .ready = $0 { ready.signal() } }
        listener.start(queue: q)
        _ = ready.wait(timeout: .now() + 5)
    }
    var port: UInt16 { listener.port?.rawValue ?? 0 }

    func dropClient() { q.async { self.conn?.cancel(); self.conn = nil } }
    func stop() { q.async { self.conn?.cancel(); self.listener.cancel() } }

    private func read(_ c: NWConnection) {
        c.receive(minimumIncompleteLength: 1, maximumLength: 1 << 16) { [weak self] data, _, done, err in
            guard let self, self.conn === c else { return }
            if let data { self.buf.append(contentsOf: data); self.parse(c) }
            if done || err != nil { return }
            self.read(c)
        }
    }

    private func parse(_ c: NWConnection) {
        while buf.count >= 2 {
            var len = 0, shift = 0, i = 1
            while true {
                guard i < buf.count else { return }
                len |= Int(buf[i] & 0x7f) << shift
                shift += 7
                i += 1
                if buf[i - 1] & 0x80 == 0 { break }
            }
            guard buf.count >= i + len else { return }
            let p = Packet(first: buf[0], body: Data(buf[i..<(i + len)]))
            buf.removeFirst(i + len)
            packets.update { $0.append(p) }
            react(c, p)
        }
    }

    private func send(_ c: NWConnection, _ bytes: [UInt8], after: Double = 0) {
        q.asyncAfter(deadline: .now() + after) { c.send(content: Data(bytes), completion: .contentProcessed { _ in }) }
    }
    private func str(_ s: String) -> [UInt8] { let u = Array(s.utf8); return [UInt8(u.count >> 8), UInt8(u.count & 0xff)] + u }
    private func varint(_ n: Int) -> [UInt8] { var n = n; var out = [UInt8](); repeat { var b = UInt8(n & 0x7f); n >>= 7; if n > 0 { b |= 0x80 }; out.append(b) } while n > 0; return out }
    private func publish(_ topic: String, _ payload: Data, id: UInt16) -> [UInt8] {
        let body = str(topic) + [UInt8(id >> 8), UInt8(id & 0xff)] + Array(payload)
        return [0x32] + varint(body.count) + body
    }

    private func react(_ c: NWConnection, _ p: Packet) {
        if mute.value && p.first >> 4 != 1 { return }
        switch p.first >> 4 {
        case 1: // CONNECT -> CONNACK, in two pieces
            connects.update { $0 += 1 }
            send(c, [0x20])
            send(c, [0x02, 0x00, 0x00], after: 0.08)
        case 8: // SUBSCRIBE -> SUBACK and a first PUBLISH glued into one write
            let id = [p.body[0], p.body[1]]
            var n = 0, i = 2
            while i < p.body.count { let l = Int(p.body[i]) << 8 | Int(p.body[i + 1]); i += 2 + l + 1; n += 1 }
            send(c, [0x90, UInt8(2 + n)] + id + Array(repeating: 0x01, count: n) + publish("t/hello", Data("glued".utf8), id: 7))
        case 3: // PUBLISH from the client -> PUBACK; some topics make the broker talk back
            let tl = Int(p.body[0]) << 8 | Int(p.body[1])
            let topic = String(decoding: p.body[2..<(2 + tl)], as: UTF8.self)
            send(c, [0x40, 0x02, p.body[2 + tl], p.body[3 + tl]])
            if topic == "t/big" {
                // a packet of about 1 MB, written in pieces of very different sizes (one byte at a time at first)
                let bytes = publish("t/big/reply", bigPayload, id: 9) + publish("t/after", Data("tail".utf8), id: 10)
                var at = 0, delay = 0.0
                let sizes = [1, 1, 1, 2, 5, 100, 1000, 70_000, 3, 250_000, 1, 400_000, 123_456]
                var k = 0
                while at < bytes.count {
                    let n = min(sizes[k % sizes.count], bytes.count - at)
                    send(c, Array(bytes[at..<(at + n)]), after: delay)
                    at += n; k += 1; delay += 0.004
                }
            }
        case 12: send(c, [0xD0, 0x00]) // PINGREQ -> PINGRESP
        default: break
        }
    }
}

@MainActor
func mqttTests() async {
    print("— MQTT client against a local broker that splits and merges packets —")
    check("endpoint: mqtts://host:port, mqtt://host, defaults", MQTTClient.Endpoint.parse("mqtts://broker.example.org:8883") == MQTTClient.Endpoint(host: "broker.example.org", port: 8883, tls: true, user: nil, password: nil)
        && MQTTClient.Endpoint.parse("mqtt://10.0.0.5")?.port == 1883 && MQTTClient.Endpoint.parse("mqtts://h")?.port == 8883 && MQTTClient.Endpoint.parse("mqtt://h:1")?.tls == false
        && MQTTClient.Endpoint.parse("https://h") == nil && MQTTClient.Endpoint.parse("nonsense") == nil)
    check("packet header: remaining length as a varint", Array(MQTTClient.packet(0x30, Data(count: 0))) == [0x30, 0] && Array(MQTTClient.packet(0x30, Data(count: 127)).prefix(2)) == [0x30, 127]
        && Array(MQTTClient.packet(0x30, Data(count: 128)).prefix(3)) == [0x30, 0x80, 0x01] && Array(MQTTClient.packet(0x30, Data(count: 16384)).prefix(4)) == [0x30, 0x80, 0x80, 0x01]
        && Array(MQTTClient.packet(0x30, Data(count: 2_097_152)).prefix(5)) == [0x30, 0x80, 0x80, 0x80, 0x01])

    guard let broker = try? FakeBroker() else { check("local broker started", false); return }
    var big = Data(count: 1_000_003)
    big.withUnsafeMutableBytes { p in for i in 0..<p.count { p[i] = UInt8(truncatingIfNeeded: i &* 31 &+ (i >> 8)) } }
    broker.bigPayload = big

    let c = MQTTClient(endpoint: MQTTClient.Endpoint(host: "127.0.0.1", port: broker.port, tls: false, user: nil, password: nil), clientId: "ah-dev-test-1", keepAlive: 4)
    let connected = Box(0), lost = Box(0)
    let got = Box<[(String, Data)]>([])
    c.onConnect = { connected.update { $0 += 1 } }
    c.onDisconnect = { _ in lost.update { $0 += 1 } }
    c.onMessage = { t, p in got.update { $0.append((t, p)) } }
    c.start()
    check("CONNECT accepted (CONNACK arrived in two pieces)", await waitFor(5) { connected.value == 1 } && c.isConnected)
    if let p = broker.packets.value.first(where: { $0.first >> 4 == 1 }) {
        let b = Array(p.body)
        check("CONNECT: MQTT 3.1.1, clean session, keep-alive, client id", b.count > 12 && Array(b[0..<6]) == [0, 4, 0x4D, 0x51, 0x54, 0x54] && b[6] == 4 && b[7] == 0x02 && b[8] == 0 && b[9] == 4
            && String(decoding: b[12...], as: UTF8.self) == "ah-dev-test-1" && p.first == 0x10)
    } else { check("CONNECT seen by the broker", false) }

    let subOk = Box<Bool?>(nil)
    c.subscribe(["t/a", "t/b", "t/#"]) { ok in subOk.update { $0 = ok } }
    check("SUBSCRIBE QoS 1 to three topics, SUBACK", await waitFor(5) { subOk.value != nil } && subOk.value == true
        && broker.packets.value.contains { $0.first == 0x82 && Array($0.body.suffix(6)) == [0, 3, 0x74, 0x2F, 0x23, 0x01] })
    check("a PUBLISH glued to the SUBACK is delivered", await waitFor(5) { got.value.contains { $0.0 == "t/hello" && $0.1 == Data("glued".utf8) } })
    check("incoming QoS 1 PUBLISH is acknowledged (PUBACK with its id)", await waitFor(5) { broker.packets.value.contains { $0.first == 0x40 && Array($0.body) == [0, 7] } })

    var out = Data(count: 300_000)
    out.withUnsafeMutableBytes { p in for i in 0..<p.count { p[i] = UInt8(truncatingIfNeeded: i &* 7) } }
    check("publish while connected is accepted", c.publish(topic: "t/out", payload: out))
    check("outgoing 300 KB PUBLISH QoS 1 arrives whole", await waitFor(8) { broker.packets.value.contains { $0.first == 0x32 && $0.body.count == 2 + 5 + 2 + out.count && $0.body.suffix(out.count) == out } })

    c.publish(topic: "t/big", payload: Data("go".utf8))
    let bigOk = await waitFor(20) { got.value.contains { $0.0 == "t/after" } }
    let bigMsg = got.value.first { $0.0 == "t/big/reply" }
    check("a 1 MB packet cut into odd pieces is put together again", bigOk && bigMsg?.1 == big, "\(bigMsg?.1.count ?? 0) bytes")
    check("the packet right behind it is not lost", got.value.contains { $0.0 == "t/after" && $0.1 == Data("tail".utf8) }
        && broker.packets.value.contains { $0.first == 0x40 && Array($0.body) == [0, 9] } && broker.packets.value.contains { $0.first == 0x40 && Array($0.body) == [0, 10] })

    check("keep-alive: PINGREQ is sent on a quiet connection", await waitFor(14) { broker.packets.value.contains { $0.first == 0xC0 } } && c.isConnected)

    let before = Date()
    broker.dropClient()
    check("connection loss is noticed", await waitFor(5) { lost.value == 1 } && !c.isConnected && !c.publish(topic: "t/x", payload: Data([1])))
    let again = await waitFor(10) { connected.value == 2 }
    check("automatic reconnect (after a pause)", again && c.isConnected && broker.connects.value == 2, String(format: "%.1f s", Date().timeIntervalSince(before)))
    broker.dropClient()
    _ = await waitFor(10) { connected.value == 3 }
    c.kick()
    check("kick on a healthy connection keeps it", await waitFor(3) { broker.packets.value.filter { $0.first == 0xC0 }.count >= 2 } && c.isConnected)
    // the broker goes silent while the socket stays open — what an iPhone finds after the app was suspended for a while
    broker.mute.update { $0 = true }
    let silentAt = Date()
    c.kick()
    let probed = await waitFor(12) { connected.value == 4 }
    check("kick on a dead line: the unanswered ping is noticed within seconds, new connection", probed && lost.value == 3, String(format: "%.1f s", Date().timeIntervalSince(silentAt)))
    try? await Task.sleep(nanoseconds: 7_000_000_000) // longer than the broker would have kept us (1.5 x keep-alive)
    let staleAt = Date()
    let sessionsBefore = connected.value
    broker.mute.update { $0 = false }
    c.kick()
    let fresh = await waitFor(4) { connected.value > sessionsBefore }
    check("kick after a long silence: reconnects at once, without waiting for a ping", fresh && c.isConnected, String(format: "%.1f s", Date().timeIntervalSince(staleAt)))
    let total = broker.connects.value
    c.stop()
    check("stop: DISCONNECT sent, no reconnect", await waitFor(5) { broker.packets.value.contains { $0.first == 0xE0 } } && !c.isConnected)
    try? await Task.sleep(nanoseconds: 2_500_000_000)
    check("stopped client stays stopped", broker.connects.value == total)
    broker.stop()
}

// ---------------------------------------------------------------------------------------------------------------------
// Encryption: same bytes as the computer side
// ---------------------------------------------------------------------------------------------------------------------
@MainActor
func cryptoTests(vectors: String?, scratch: URL) {
    print("— encryption —")
    // HKDF-SHA256 against RFC 5869 test case 1 is implied by CryptoKit; what matters here is our use of it.
    let secret = Data((0..<32).map { UInt8($0) }).base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    guard let k = try? RelayCrypto.derive(secret) else { check("derive", false); return }
    check("derive: 16-byte room id as hex", k.room.count == 32 && k.room.allSatisfy { $0.isHexDigit })
    check("derive: short secret refused", (try? RelayCrypto.derive("AAAA")) == nil)
    let json = Data(#"{"t":"hello","text":"你好，世界 🌏","n":[1,2,3]}"#.utf8)
    if let sealed = try? RelayCrypto.seal(k, dir: "d2h", json: json) {
        check("seal: nonce(12) + ciphertext + tag(16)", sealed.count > 28)
        check("open: round trip", (try? RelayCrypto.open(k, dir: "d2h", sealed)) == json)
        check("open: other direction refused (AAD)", (try? RelayCrypto.open(k, dir: "h2d", sealed)) == nil)
        var bad = sealed; bad[bad.count - 20] ^= 1
        check("open: tampered message refused", (try? RelayCrypto.open(k, dir: "d2h", bad)) == nil)
        let other = try? RelayCrypto.derive(String(secret.reversed()))
        check("open: other key refused", other == nil || (try? RelayCrypto.open(other!, dir: "d2h", sealed)) == nil)
    } else { check("seal", false) }
    let bigText = Data(String(repeating: "差不多的一行文字 the quick brown fox 0123456789\n", count: 40_000).utf8)
    if let z = try? RelayCrypto.deflate(bigText) {
        check("deflate/inflate: 2.6 MB of text", (try? RelayCrypto.inflate(z, limit: RelayCrypto.maxInflated)) == bigText, "\(bigText.count) -> \(z.count) bytes")
        check("inflate: output above the limit is refused", (try? RelayCrypto.inflate(z, limit: 1_000_000)) == nil)
        check("inflate: cut-off input is refused", (try? RelayCrypto.inflate(z.prefix(z.count / 2), limit: RelayCrypto.maxInflated)) == nil)
    } else { check("deflate", false) }
    check("deflate: empty input", (try? RelayCrypto.inflate((try? RelayCrypto.deflate(Data())) ?? Data([1]), limit: 10)) == Data())

    // vectors written by Tests/crypto-vectors.mjs with src/lib/relay-crypto.ts (a throw-away secret made for this run)
    guard let vectors, let d = FileManager.default.contents(atPath: vectors), let v = Json.parse(d) else { print("      (no vector file given: cross-check with relay-crypto.ts skipped)"); return }
    guard let vk = try? RelayCrypto.derive(v.str("secret")) else { check("vectors: derive", false); return }
    check("relay-crypto.ts: same room id", vk.room == v.str("room"))
    check("relay-crypto.ts: same AES key", vk.key.withUnsafeBytes { RelayCrypto.hex(Data($0)) } == v.str("key"))
    for (i, m) in (v.objs("sealed") ?? []).enumerated() {
        let opened = (try? RelayCrypto.open(vk, dir: m.str("dir"), Data(base64Encoded: m.str("b64")) ?? Data())).flatMap { String(data: $0, encoding: .utf8) }
        check("relay-crypto.ts: message \(i + 1) sealed by Node opens here (\(m.str("dir")))", opened != nil && opened == m.str("json"), "\(opened?.utf8.count ?? 0) bytes of JSON")
    }
    // and the other way round: sealed here, opened by Node (crypto-vectors.mjs check <file>)
    var mine: [JObj] = []
    for (dir, text) in [("d2h", #"{"t":"send","text":"从 Swift 发出 ✓","id":"0011223344556677"}"#), ("h2d", "[" + Array(repeating: #"{"k":"长一点的内容"}"#, count: 5000).joined(separator: ",") + "]")] {
        if let s = try? RelayCrypto.seal(vk, dir: dir, json: Data(text.utf8)) { mine.append(["dir": dir, "json": text, "b64": s.base64EncodedString()]) }
    }
    let outFile = scratch.appendingPathComponent("sealed-by-swift.json")
    let wrote = (try? Json.data(["secret": v.str("secret"), "sealed": mine])?.write(to: outFile)) != nil
    check("messages sealed here written for Node to open", wrote && mine.count == 2)
}

// ---------------------------------------------------------------------------------------------------------------------
// Models and the cache
// ---------------------------------------------------------------------------------------------------------------------
@MainActor
func modelTests(scratch: URL) async {
    print("— models, cache —")
    let secret = Data((0..<32).map { UInt8(255 - $0) }).base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    let p = Pairing.parse("  agenthub://pair?v=1&b=mqtts%3A%2F%2Fbroker.example.org%3A8883&k=\(secret)&n=%E5%8A%9E%E5%85%AC%E5%AE%A4%20Mac \n")
    check("pairing text: relay, secret, computer name", p?.broker == "mqtts://broker.example.org:8883" && p?.secret == secret && p?.hubName == "办公室 Mac")
    check("pairing text: other links and short secrets are refused", Pairing.parse("https://example.org/?b=x&k=\(secret)") == nil && Pairing.parse("agenthub://pair?b=mqtt%3A%2F%2Fh&k=abcd") == nil && Pairing.parse("agenthub://pair?k=\(secret)") == nil && Pairing.parse("hello") == nil)

    let (body, files) = splitAttachments("看一下这个文件\n\n📎 用户从手机发来 1 个文件，已保存在这台电脑上，请按路径直接读取：\n📎 /Users/dev/ws/uploads/20261128/ab12cd-报告 v2.pdf (300 KB)")
    check("file cards: \"📎 <path> (<size>)\" lines", body == "看一下这个文件" && files.count == 1 && files.first?.name == "报告 v2.pdf" && files.first?.size == "300 KB")
    check("file cards: ordinary text is left alone", splitAttachments("📎 不是文件行").files.isEmpty && splitAttachments("没有附件").body == "没有附件")
    check("preview text names files as [文件]", previewText("看一下\n\n📎 用户从手机发来 1 个文件，…\n📎 /x/y.pdf (1 KB)") == "看一下 [文件]")
    check("sizes", fmtSize(999) == "999 B" && fmtSize(307_323) == "300 KB" && fmtSize(5 << 20) == "5.0 MB" && fmtSize(64 << 20) == "64 MB")
    check("plain text for previews", plainText("## 标题\n- **粗体** 和 `代码`\n```swift\nlet a = 1\n```") == "标题 · 粗体 和 代码 let a = 1")

    func th(_ id: String, _ last: Int64, pin: Int64 = 0, updated: Int64 = 0, parent: String = "") -> ThreadInfo {
        ThreadInfo(agent: "a", threadId: id, title: id, alias: "", owner: "app", status: "", updatedAt: updated, writable: true, cwd: "", lastRole: "agent", lastText: "", lastTs: last, lastAgentText: "", lastAgentTs: last, pin: pin, parent: parent)
    }
    let sorted = [th("old", 100), th("new", 300), th("pinned", 50, pin: 9), th("unread-yet", 0, updated: 200), th("kid", 250, parent: "new"), th("grandkid", 260, parent: "kid")].sorted(by: ThreadInfo.listOrder)
    check("list order: pinned first, then by activity (newest message, else the agent app's time)", sorted.map { $0.threadId } == ["pinned", "new", "grandkid", "kid", "unread-yet", "old"])
    let tree = SubTree(sorted)
    check("sub-conversations fold under their parent", tree.top.map { $0.threadId } == ["pinned", "new", "unread-yet", "old"] && tree.count("a:new") == 2 && tree.below("a:new").map { "\($0.thread.threadId)@\($0.depth)" } == ["kid@1", "grandkid@2"])
    let t = ThreadInfo.from(["a": "codex", "id": "x1", "title": "T", "alias": "别名", "owner": "app", "st": "running", "u": 5, "w": 1, "cwd": "shop", "pin": 3, "m": "gpt", "e": "high", "p": "x0", "sub": "Worker", "hi": 77, "n": 12, "rt": 9,
                             "l": ["r": "user", "x": "问", "ts": 8] as JObj, "la": ["x": "答", "ts": 7, "id": 70] as JObj])
    check("thread: wire format round trip", ThreadInfo.from(t.toJson()) == t && t.name == "别名" && t.activity == 8 && t.running && t.isSub && t.parentKey == "codex:x0" && t.hi == 77 && t.count == 12 && t.rt == 9)
    check("unread: counted replies, or a newer reply than last read; sub-conversations never", Hub.unreadOf(th("x", 500), ["a:x": 3], [:], 100) == 3 && Hub.unreadOf(th("x", 500), [:], [:], 100) == 1 && Hub.unreadOf(th("x", 500), [:], ["a:x": 600], 100) == 0
        && Hub.unreadOf(th("x", 500), [:], [:], 0) == 0 && Hub.unreadOf(th("x", 500, parent: "p"), ["a:x": 3], [:], 100) == 0)

    let dir = scratch.appendingPathComponent("cache-test-\(Hub.newId())", isDirectory: true)
    let cache = MsgCache(dir: dir)
    let full = Msg(id: 5, role: "agent", text: "完整的长消息", ts: 1000)
    cache.put("a:x", [Msg(id: 3, role: "user", text: "问", ts: 3000, origin: "phone"), full, Msg(id: 4, role: "agent", text: "先到的历史", ts: 500, final: true), Msg(id: -1, role: "user", text: "本地未确认", ts: 9)])
    cache.put("a:x", [Msg(id: 5, role: "agent", text: "缩短的", ts: 1000, fullLen: 99), Msg(id: 6, role: "agent", text: "新的", ts: 4000)], replace: false)
    let got = await cache.latest("a:x", 10)
    check("cache: in time order, local copies not stored, preload never replaces a full message", got.map { $0.id } == [4, 5, 3, 6] && got[1] == full && got[0].final && got[2].origin == "phone")
    check("cache: newest id per conversation survives a restart", MsgCache(dir: dir).maxIds() == ["a:x": 6] || { cache.flush(); return MsgCache(dir: dir).maxIds() == ["a:x": 6] }())
    cache.clearKey("a:x")
    let gone = await cache.latest("a:x", 10)
    check("cache: a conversation can be dropped", gone.isEmpty)
    cache.clear(); cache.flush()
}

// ---------------------------------------------------------------------------------------------------------------------
// The whole phone side against the development hub
// ---------------------------------------------------------------------------------------------------------------------
@MainActor
final class Recorder: HubNotifier {
    var replies: [(tag: String, title: String, text: String)] = []
    var attentions: [(tag: String, title: String, text: String)] = []
    var cancelled: [String] = []
    var dings = 0
    func notifyReply(tag: String, hubId: String, key: String, title: String, text: String) { replies.append((tag, title, text)) }
    func notifyAttention(tag: String, hubId: String, key: String?, title: String, text: String) { attentions.append((tag, title, text)) }
    func cancelNotification(tag: String) { cancelled.append(tag) }
    func ding() { dings += 1 }
}

@MainActor
func hubTests(pairingFile: String, secondPairingFile: String?, scratch: URL) async {
    print("— the phone side against the development hub —")
    guard let uri = try? String(contentsOfFile: pairingFile, encoding: .utf8) else { check("pairing file readable", false); return }
    let dataDir = scratch.appendingPathComponent("phone-\(Hub.newId())", isDirectory: true)
    let hub = Hub(baseDir: dataDir, deviceName: "CoreTest macOS")
    let rec = Recorder()
    hub.notifier = rec
    var changes = 0
    hub.onChange = { changes += 1 }
    hub.setForeground(true)
    check("pair: the pairing text is accepted", hub.pair(uri) && hub.sessions.count == 1)
    guard let s = hub.current else { return }
    var events: [JObj] = []
    s.onEvent = { events.append($0) }
    func evItems(_ pred: (JObj) -> Bool) -> Bool { events.contains { ($0.objs("items") ?? []).contains(where: pred) } }
    func evThreads(_ pred: (JObj) -> Bool) -> Bool { events.contains { ($0.objs("threads") ?? []).contains(where: pred) } }
    func thread(_ key: String) -> ThreadInfo? { s.threads.first { $0.key == key } }

    // ---- pair + state
    let gotState = await waitFor(40) { s.lastSync > 0 }
    check("pair: relay reached over TLS, state received (agents, conversations)", gotState && s.conn == .online && s.agents.count >= 4 && s.threads.count >= 8, "\(s.agents.count) agents, \(s.threads.count) conversations, hub \(s.hubVersion)")
    guard gotState else { check("run can continue", false, "no state from the hub — is scripts/dev-hub.ts running and the relay reachable?"); return }
    check("state: computer online, its name and version known", s.hubOnline && s.hubName == "Dev Mac" && !s.hubVersion.isEmpty && hub.prefs.objects("hubs").count == 1)
    check("state: redraw requested", changes > 0)
    let desk = thread("claude:c-app-1")
    check("state: desktop conversation with preview, clean title", desk != nil && desk!.writable && desk!.lastAgentText.contains("偏差记录") && !desk!.title.hasPrefix("🖥") && desk!.hi > 0 && desk!.count == 5)
    let tree = SubTree(s.threads)
    check("state: sub-conversations folded under their parent", !tree.top.contains { $0.isSub } && tree.count("antigravity:a-app-1") == 2 && tree.below("antigravity:a-app-1").map { $0.depth } == [1, 2])
    check("state: list sorted by activity", zip(s.threads, s.threads.dropFirst()).allSatisfy { ($0.pin > 0 && $1.pin == 0) || (($0.pin > 0) == ($1.pin > 0) && $0.activity >= $1.activity) } && s.threads.filter { $0.lastTs > 0 }.allSatisfy { $0.updatedAt == $0.lastTs })
    _ = await waitFor(20) { !s.options.isEmpty && !s.syncReport.isEmpty }
    check("options: models and thinking efforts per agent", s.options["claude"]?.models.count == 4 && s.options["codex"]?.effortsFor("gpt-big") == ["low", "high", "ultra"] && s.options["codex"]?.effortsFor("") == ["low", "medium", "high", "ultra"] && s.options["deepseek"] == nil)
    check("sync report: one line per agent", s.syncReport.count >= 4 && s.syncReport.contains { $0.agent == "antigravity" && $0.subs == 2 && $0.threads >= 4 })
    check("background preload finishes", await waitFor(60) { s.preloadLeft == 0 })

    // ---- a page of items, and the one before it
    let long = "claude:c-app-2"
    s.open(long)
    check("open: shown at once from the preloaded cache", await waitFor(3) { !(s.messages[long] ?? []).isEmpty })
    _ = await waitFor(20) { s.hasMore[long] != nil }
    var m = s.messages[long] ?? []
    check("items: newest page of a long conversation", m.count == 40 && s.hasMore[long] == true && (m.last?.text.contains("第 59 条") ?? false) && !s.loading.contains(long), "\(m.count) messages")
    // (as on screen: while the top of the list is in view the page is asked for again if no answer came — the public
    // relay drops the computer's connection now and then, and a request sent in that moment is lost)
    for _ in 0..<3 where (s.messages[long]?.count ?? 0) < 60 {
        s.loadOlder(long)
        _ = await waitFor(22) { (s.messages[long]?.count ?? 0) >= 60 || !s.loading.contains(long) }
    }
    m = s.messages[long] ?? []
    check("items: older page joins on top, in time order", m.count == 60 && s.hasMore[long] == false && (m.first?.text.contains("第 0 个问题") ?? false) && zip(m, m.dropFirst()).allSatisfy { Msg.order($0, $1) })
    s.closeConversation()

    // ---- send into an existing conversation: echo and reply arrive as live events
    let k = "codex:x-hub-1"
    s.open(k)
    _ = await waitFor(20) { s.hasMore[k] != nil }
    events.removeAll()
    let text = "来自 iOS 核心测试的消息 \(Hub.newId())"
    s.send(agent: "codex", thread: "x-hub-1", text: text)
    check("send: shown at once as \"sending\"", s.messages[k]?.last?.pending == true && s.messages[k]?.last?.text == text)
    let echoed = await waitFor(25) { evItems { $0.str("th") == "x-hub-1" && $0.str("r") == "user" && $0.str("o") == "phone" && $0.str("x") == text } }
    check("send: the message's echo arrives as an event (origin phone)", echoed)
    let replied = await waitFor(25) { evItems { $0.str("th") == "x-hub-1" && $0.str("r") == "agent" && $0.str("x").contains(text) } }
    check("send: the agent's reply arrives as an event", replied)
    m = s.messages[k] ?? []
    check("send: conversation shows the confirmed message and the reply, no local copy left", m.contains { $0.id > 0 && $0.role == "user" && $0.text == text && !$0.pending } && m.contains { $0.role == "agent" && $0.final && $0.text.contains(text) } && !m.contains { $0.id < 0 })
    check("send: tool and reasoning lines came too", m.contains { $0.role == "tool" } && m.contains { $0.role == "reasoning" })
    check("reply to the conversation on screen: no pop-up, no unread", hub.banner == nil && (s.unread[k] ?? 0) == 0 && rec.replies.isEmpty)

    // ---- replies to a conversation that is not on screen: pop-up in front, notification in the background
    s.closeConversation()
    events.removeAll()
    s.send(agent: "claude", thread: "c-hub-1", text: "不在屏幕上的对话")
    let popped = await waitFor(25) { hub.banner?.key == "claude:c-hub-1" }
    check("reply elsewhere, app in front: pop-up + sound + unread", popped && hub.banner?.attention == false && rec.dings >= 1 && (s.unread["claude:c-hub-1"] ?? 0) >= 1 && thread("claude:c-hub-1").map { hub.unreadOf($0, in: s) > 0 } == true)
    hub.banner = nil
    hub.setForeground(false)
    s.send(agent: "claude", thread: "c-hub-1", text: "App 在后台时的回复")
    let notified = await waitFor(25) { rec.replies.contains { $0.tag == "\(s.id)|claude:c-hub-1" } }
    check("reply while in the background: a notification, titled with agent and conversation", notified && hub.banner == nil && (rec.replies.last?.title.hasPrefix("Claude · ") ?? false) && (rec.replies.last?.text.contains("App 在后台时的回复") ?? false))
    hub.setForeground(true)
    s.open("claude:c-hub-1")
    check("opening it clears unread and its notification", (s.unread["claude:c-hub-1"] ?? 0) == 0 && rec.cancelled.contains("\(s.id)|claude:c-hub-1") && thread("claude:c-hub-1").map { hub.unreadOf($0, in: s) } == 0)
    s.closeConversation()

    // ---- a new conversation, and one with model + thinking picked
    var newTid = ""
    s.send(agent: "deepseek", thread: "", text: "开一个新对话（iOS 核心测试）") { newTid = $0 }
    _ = await waitFor(25) { !newTid.isEmpty }
    let listed = await waitFor(15) { thread("deepseek:\(newTid)") != nil }
    check("new conversation: started, appears in the list", !newTid.isEmpty && newTid != "d-hub-1" && listed && s.messages["deepseek:"] == nil, thread("deepseek:\(newTid)")?.name ?? "")
    var pickTid = ""
    events.removeAll()
    s.send(agent: "claude", thread: "", text: "用指定模型开新对话", model: "opus", effort: "high") { pickTid = $0 }
    let picked = await waitFor(25) { !pickTid.isEmpty && evItems { $0.str("th") == pickTid && $0.str("r") == "agent" && $0.str("x").contains("模型 opus，思考 high") } }
    check("new conversation uses the model and thinking effort picked on the phone", picked)
    if !pickTid.isEmpty {
        let e = await s.setOptions("claude:\(pickTid)", model: "haiku", effort: "")
        events.removeAll()
        s.send(agent: "claude", thread: pickTid, text: "换了模型之后")
        let changed = await waitFor(25) { evItems { $0.str("th") == pickTid && $0.str("r") == "agent" && $0.str("x").contains("模型 haiku，思考 默认") } }
        check("模型与思考 for an existing conversation applies to the next message", e == nil && thread("claude:\(pickTid)")?.model == "haiku" && changed)
    }

    // ---- a file: sent in 120 KB pieces, stored on the computer, attached to a message
    var bytes = Data(count: 300 * 1024 + 123)
    bytes.withUnsafeMutableBytes { p in for i in 0..<p.count { p[i] = UInt8.random(in: 0...255) } }
    let src = dataDir.appendingPathComponent("picked-\(Hub.newId()).bin")
    try? bytes.write(to: src)
    s.open(k)
    _ = await waitFor(10) { s.hasMore[k] != nil }
    events.removeAll()
    s.send(agent: "codex", thread: "x-hub-1", text: "看一下这个文件", files: [Attachment(path: src.path, name: "报告 v2.pdf", size: Int64(bytes.count), temporary: true)])
    var notes = Set<String>()
    let fileEcho = await waitFor(60) {
        if let n = s.messages[k]?.last(where: { $0.id < 0 })?.note { notes.insert(n) }
        return evItems { $0.str("th") == "x-hub-1" && $0.str("r") == "user" && $0.str("x").contains("📎 /") }
    }
    _ = await waitFor(5) { !(s.messages[k] ?? []).contains { $0.id < 0 } }
    m = s.messages[k] ?? []
    let fileMsg = m.last { $0.id > 0 && $0.role == "user" && $0.text.contains("📎 /") }
    let parts = splitAttachments(fileMsg?.text ?? "")
    check("upload: progress was shown while the pieces went up", notes.contains { $0.hasPrefix("正在上传 报告 v2.pdf") }, notes.sorted().joined(separator: " | "))
    check("upload + send: the message comes back with a file card", fileEcho && parts.body == "看一下这个文件" && parts.files.count == 1 && parts.files.first?.name == "报告 v2.pdf" && parts.files.first?.size == "300 KB" && !m.contains { $0.id < 0 })
    let stored = parts.files.first.flatMap { FileManager.default.contents(atPath: $0.path) }
    check("upload: the file is on the computer's disk with identical bytes", stored == bytes, "\(stored?.count ?? 0) of \(bytes.count) bytes")
    check("upload: stored under the hub workspace with a safe name", parts.files.first?.path.range(of: #"/uploads/\d{8}/[0-9a-f]{6}-报告 v2\.pdf$"#, options: .regularExpression) != nil)
    check("upload: the phone's private copy is removed once sent", !FileManager.default.fileExists(atPath: src.path))
    _ = await waitFor(25) { evItems { $0.str("th") == "x-hub-1" && $0.str("r") == "agent" && $0.str("x").contains("看一下这个文件") } }

    // ---- 显示全文: a message longer than one transport cut
    let longText = "长消息 " + String(repeating: "数据块", count: 10_000)
    events.removeAll()
    s.send(agent: "codex", thread: "x-hub-1", text: longText)
    _ = await waitFor(30) { evItems { $0.str("th") == "x-hub-1" && $0.str("r") == "user" && $0.int("xl") == longText.utf16.count } }
    m = s.messages[k] ?? []
    if let cut = m.last(where: { $0.id > 0 && $0.fullLen > 0 }) {
        check("long message arrives cut, and replaces the local copy", cut.text.utf16.count == 24000 && cut.fullLen == longText.utf16.count && !m.contains { $0.id < 0 })
        s.loadFull(k, cut)
        let whole = await waitFor(20) { s.messages[k]?.first { $0.id == cut.id }?.fullLen == 0 }
        check("显示全文 fetches the rest", whole && s.messages[k]?.first { $0.id == cut.id }?.text == longText)
    } else { check("long message arrives cut", false) }
    _ = await waitFor(25) { evItems { $0.str("th") == "x-hub-1" && $0.str("r") == "agent" && $0.str("x").contains("长消息") } }
    s.closeConversation()

    // ---- rename, pin, search
    events.removeAll()
    let rn = await s.rename("codex:x-app-1", " 支付项目 01 ")
    check("rename: accepted, shown at once, title untouched", rn == nil && thread("codex:x-app-1")?.alias == "支付项目 01" && thread("codex:x-app-1")?.name == "支付项目 01" && thread("codex:x-app-1")?.title == "重构支付回调接口")
    check("rename: broadcast by the computer", await waitFor(15) { evThreads { $0.str("id") == "x-app-1" && $0.str("alias") == "支付项目 01" } } && s.displayName("codex:x-app-1") == "Codex · 支付项目 01")
    let back = await s.rename("codex:x-app-1", "")
    check("rename: 恢复原名", back == nil && thread("codex:x-app-1")?.name == "重构支付回调接口")

    events.removeAll()
    s.pin("deepseek:d-hub-1", true)
    check("pin: on top at once", s.threads.first?.key == "deepseek:d-hub-1")
    check("pin: stored and broadcast, still on top", await waitFor(15) { evThreads { $0.str("id") == "d-hub-1" && $0.long("pin") > 0 } } && s.threads.first?.key == "deepseek:d-hub-1")
    events.removeAll()
    s.pin("deepseek:d-hub-1", false)
    check("unpin: back in its place", await waitFor(15) { evThreads { $0.str("id") == "d-hub-1" && $0.long("pin") == 0 } } && s.threads.first?.key != "deepseek:d-hub-1" && s.threads.allSatisfy { $0.pin == 0 })

    let hits = await s.search("常量时间")
    check("search: message text across agents", hits?.contains { $0.thread == "x-app-1" && $0.agent == "codex" } == true, "\(hits?.count ?? -1) hits")
    let none = await s.search("这句话哪里都没有出现过qzx")
    check("search: nothing found is an empty list", none?.isEmpty == true)

    // ---- forward: selected messages to an existing and a new conversation; a whole conversation
    let two = (s.messages[long] ?? []).suffix(2).map { $0.id }
    let fw = await hub.forward(long, two, [ForwardTarget(hub: s.id, agent: "antigravity", thread: "a-app-2"), ForwardTarget(hub: s.id, agent: "codex", thread: "")], "请看这两条")
    s.open("antigravity:a-app-2")
    let fwSeen = await waitFor(20) { (s.messages["antigravity:a-app-2"] ?? []).contains { $0.role == "user" && $0.text.hasPrefix("【转发】") && $0.text.contains("附言：请看这两条") && $0.text.contains("第 59 条") } }
    check("forward: two selected messages to two targets (one a new conversation)", fw == nil && two.count == 2 && fwSeen, fw ?? "")
    s.closeConversation()
    let fwAll = await hub.forward(long, nil, [ForwardTarget(hub: s.id, agent: "codex", thread: "x-hub-1")], "")
    check("forward: a whole conversation", fwAll == nil, fwAll ?? "")

    // ---- a second computer: switcher, notifications that say which computer, forwarding across computers
    if let secondPairingFile, let uri2 = try? String(contentsOfFile: secondPairingFile, encoding: .utf8) {
        check("second computer: pairing accepted, becomes the one being looked at", hub.pair(uri2) && hub.sessions.count == 2 && hub.current !== s && hub.prefs.objects("hubs").count == 2)
        if let s2 = hub.sessions.last, s2 !== s {
            let up = await waitFor(40) { s2.lastSync > 0 && s2.hubName == "Dev Mac 2" }
            check("second computer: its own connection and conversation list", up && s2.conn == .online && s2.threads.count >= 8 && s.conn == .online && s2.id != s.id)
            hub.select(s.id)
            check("switching back: the first computer's conversations are on screen again", hub.current === s && hub.displayName("codex:x-app-1") == "Codex · 重构支付回调接口")
            // a reply on the computer that is not being looked at: pop-up names the computer, unread counted there
            hub.banner = nil
            s2.send(agent: "codex", thread: "x-hub-1", text: "另一台电脑上的消息")
            let named = await waitFor(25) { hub.banner?.hub == s2.id }
            check("reply on the other computer: pop-up says which computer, unread counted for it", named && (hub.banner?.title.hasSuffix("（Dev Mac 2）") ?? false) && hub.unreadTotal(s2) >= 1)
            hub.banner = nil
            // forward from the first computer into the second: the phone carries the text across
            let lastTwo = (s.messages[long] ?? []).suffix(2).map { $0.id }
            let cross = await hub.forward(long, lastTwo, [ForwardTarget(hub: s2.id, agent: "antigravity", thread: "a-app-2"), ForwardTarget(hub: s2.id, agent: "claude", thread: ""), ForwardTarget(hub: s.id, agent: "deepseek", thread: "d-hub-1")], "跨电脑转发")
            check("forward across computers: accepted by both", cross == nil && lastTwo.count == 2, cross ?? "")
            check("opening a conversation on the other computer switches to it", hub.openOn(s2.id, "antigravity:a-app-2") && hub.current === s2 && s2.openKey == "antigravity:a-app-2" && s.openKey == nil)
            let arrived = await waitFor(25) { (s2.messages["antigravity:a-app-2"] ?? []).contains { $0.role == "user" && $0.text.hasPrefix("【转发】来自 Dev Mac 上 Claude「") && $0.text.contains("附言：跨电脑转发") && $0.text.contains("第 59 条") } }
            check("forward across computers: the other computer received the text, naming where it came from", arrived)
            s2.closeConversation()
            let newOnes = await waitFor(15) { s2.threads.contains { $0.agent == "claude" && $0.name.hasPrefix("【转发】") } }
            check("forward across computers: a new conversation was started there too", newOnes)
            hub.unpair(s2.id)
            let gone = await waitFor(10) { !FileManager.default.fileExists(atPath: dataDir.appendingPathComponent("cache-\(s2.id)").path) }
            check("unpairing the second computer leaves the first untouched", gone && hub.sessions.count == 1 && hub.current === s && s.conn == .online && s.threads.count >= 8)
        }
    }

    // ---- attention: an agent on the computer waits for the human
    let cfgFile = (pairingFile as NSString).deletingLastPathComponent + "/config.json"
    if let cd = FileManager.default.contents(atPath: cfgFile), let cfg = Json.parse(cd), let url = URL(string: "http://127.0.0.1:\(cfg.int("port"))/api/attention") {
        var rq = URLRequest(url: url)
        rq.httpMethod = "POST"
        rq.setValue("Bearer \(cfg.str("token"))", forHTTPHeaderField: "authorization")
        rq.setValue("application/json", forHTTPHeaderField: "content-type")
        rq.httpBody = Json.data(["agent": "claude", "threadId": "c-app-1", "kind": "permission", "text": "Bash: rm -rf build"])
        let status = ((try? await URLSession.shared.data(for: rq))?.1 as? HTTPURLResponse)?.statusCode ?? 0
        let raised = await waitFor(15) { s.attn.contains { $0.key == "claude:c-app-1" } }
        check("attention: banner row, pop-up and notification", status == 200 && raised && hub.banner?.attention == true && hub.banner?.text == "正在等待你授权：Bash: rm -rf build" && rec.attentions.last?.title.hasPrefix("Claude · ") == true)
        if let a = s.attn.first {
            s.dismissAttn(a)
            check("attention: 知道了 removes it here and its notification", s.attn.isEmpty && rec.cancelled.contains("\(s.id)|attn:\(a.id)"))
        }
        hub.banner = nil
    } else { check("attention: dev hub config readable", false) }

    // ---- the rt rule: the computer corrected messages it had already sent -> our copy is dropped and fetched again
    s.flushToDisk()
    let cacheDir = dataDir.appendingPathComponent("cache-\(s.id)", isDirectory: true)
    let had = await MsgCache(dir: cacheDir).latest(long, 500).count
    if var t = thread(long) {
        t.rt = nowMs()
        s.applyEvent(["t": "ev", "threads": [t.toJson()]])
        check("rt changed: a conversation that is not open is dropped from memory", s.messages[long] == nil)
        _ = await waitFor(20) { s.preloadLeft == 0 }
        try? await Task.sleep(nanoseconds: 1_500_000_000)
        s.flushToDisk()
        let now = await MsgCache(dir: cacheDir).latest(long, 500).count
        check("rt changed: its cache was emptied and the newest messages fetched again", had == 60 && now == 20, "\(had) cached before, \(now) after")
        s.open(k)
        _ = await waitFor(10) { !(s.messages[k] ?? []).isEmpty }
        if var open = thread(k) {
            open.rt = nowMs()
            s.applyEvent(["t": "ev", "threads": [open.toJson()]])
            let emptied = (s.messages[k] ?? []).isEmpty
            let refilled = await waitFor(20) { (s.messages[k]?.count ?? 0) > 5 }
            check("rt changed: the open conversation is emptied and loaded again", emptied && refilled, "\(s.messages[k]?.count ?? 0) messages")
        }
        s.closeConversation()
    } else { check("rt rule: conversation present", false) }

    // ---- reconnect: the relay connection is cut; the session comes back and asks only for what changed
    let total = s.threads.count
    let fullBefore = s.statesFull, partialBefore = s.statesPartial
    s.dropConnection()
    let wentDown = await waitFor(5) { s.conn == .connecting }
    let cameBack = await waitFor(30) { s.conn == .online && s.statesPartial > partialBefore }
    check("reconnect: connection lost, re-established by itself", wentDown && cameBack && s.relaySessions >= 2 && s.lastDisconnect == "reset")
    check("reconnect: partial hello (have e/s) — only changes come back, the list stays whole", s.statesFull == fullBefore && s.statesPartial == partialBefore + 1 && s.threads.count == total && s.lastPartialCount < total, "\(s.lastPartialCount) of \(total) conversations sent")
    // a message sent in the very moment the connection is down waits for it to come back instead of failing
    events.removeAll()
    s.dropConnection()
    _ = await waitFor(5) { s.conn == .connecting }
    let during = "连接断开的那一刻发的消息 \(Hub.newId())"
    s.send(agent: "codex", thread: "x-hub-1", text: during)
    let survived = await waitFor(30) { evItems { $0.str("th") == "x-hub-1" && $0.str("r") == "user" && $0.str("x") == during } }
    check("send while the relay connection is being re-established: goes out once it is back", survived && !(s.messages[k] ?? []).contains { $0.failed != nil })

    // ---- per-agent switch
    s.setSync("deepseek", false)
    check("sync switch off: that agent's conversations disappear from the list", !s.threads.contains { $0.agent == "deepseek" } && hub.prefs.strings("\(s.id).syncOff") == ["deepseek"])
    let fullCount = s.statesFull
    s.setSync("deepseek", true)
    check("sync switch on: they come back (full hello)", await waitFor(15) { s.statesFull > fullCount } && s.threads.contains { $0.agent == "deepseek" })
    let line = await s.syncAgent("codex")
    check("立即同步 for one agent", line.hasPrefix("Codex 已同步："), line)

    // ---- restart: everything is there before any connection (local cache)
    s.setPaused(true)
    check("pause: connection closed, pairing kept", s.conn == .off && !s.hubOnline && hub.sessions.count == 1)
    hub.setForeground(false)
    Disk.flush()
    let hub2 = Hub(baseDir: dataDir, deviceName: "CoreTest macOS")
    if let s2 = hub2.current {
        check("restart: conversation list and agents shown from the local cache, no connection", s2.conn == .off && s2.paused && s2.threads.count == s.threads.count && s2.agents.count >= 4 && s2.hubName == "Dev Mac" && hub2.devId == hub.devId)
        s2.open(k)
        let cached = await waitFor(3) { !(s2.messages[k] ?? []).isEmpty }
        check("restart: a conversation opens instantly from the local cache", cached && s2.conn == .off, "\(s2.messages[k]?.count ?? 0) messages")
        s2.closeConversation()
        s2.setPaused(false)
        let online = await waitFor(30) { s2.conn == .online && s2.lastSync > 0 }
        check("resume: connects again, catches up with a partial hello", online && s2.statesPartial == 1 && s2.statesFull == 0)
        let renamed = await s2.renameHub("Dev Mac")
        check("computer rename request accepted", renamed == nil)
        hub2.unpair(s2.id)
        let wiped = await waitFor(10) { !FileManager.default.fileExists(atPath: dataDir.appendingPathComponent("state-\(s2.id).json").path) && !FileManager.default.fileExists(atPath: cacheDir.path) }
        hub2.prefs.saveNow()
        check("unpair: pairing and everything cached from that computer are gone", wiped && hub2.sessions.isEmpty && hub2.prefs.objects("hubs").isEmpty && hub2.current == nil)
    } else { check("restart: pairing restored", false) }
    try? FileManager.default.removeItem(at: dataDir)
}

// ---------------------------------------------------------------------------------------------------------------------
let args = CommandLine.arguments
guard args.count >= 3 else {
    print("usage: coretest <pairing-uri file | -> <scratch dir> [crypto-vectors.json]")
    exit(2)
}
let scratch = URL(fileURLWithPath: args[2], isDirectory: true)
try? FileManager.default.createDirectory(at: scratch, withIntermediateDirectories: true)
cryptoTests(vectors: args.count > 3 && args[3] != "-" ? args[3] : nil, scratch: scratch)
await modelTests(scratch: scratch)
await mqttTests()
if args[1] != "-" { await hubTests(pairingFile: args[1], secondPairingFile: args.count > 4 ? args[4] : nil, scratch: scratch) } else { print("— development hub part skipped (no pairing file) —") }
print(fails == 0 ? "\nALL PASSED (\(passes) checks)" : "\n\(fails) FAILED, \(passes) passed")
exit(fails == 0 ? 0 : 1)
