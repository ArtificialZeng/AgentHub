// A small MQTT 3.1.1 client on Network.framework — just what the relay needs, no third-party code:
// CONNECT (clean session, keep-alive), SUBSCRIBE QoS 1, PUBLISH QoS 1 both ways with PUBACK, PINGREQ/PINGRESP,
// packets split or merged across reads, packets up to a few MB, automatic reconnect with backoff.
// mqtts:// = TLS (default port 8883), mqtt:// = plain TCP (default port 1883).
//
// All state lives on the client's own serial queue; the three callbacks are invoked on that queue too.
// Nothing here is ever logged: topics and payloads are the relay's (encrypted) traffic.
import Foundation
import Network

final class MQTTClient: @unchecked Sendable {
    struct Endpoint: Equatable {
        let host: String
        let port: UInt16
        let tls: Bool
        let user: String?
        let password: String?

        /** "mqtts://host[:port]" / "mqtt://host[:port]" (also "ssl://", "tcp://", as other MQTT libraries write them). */
        static func parse(_ url: String) -> Endpoint? {
            let s = url.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let r = s.range(of: "://") else { return nil }
            let tls: Bool
            switch s[..<r.lowerBound].lowercased() {
            case "mqtts", "ssl", "tls": tls = true
            case "mqtt", "tcp": tls = false
            default: return nil
            }
            var rest = String(s[r.upperBound...])
            if let slash = rest.firstIndex(of: "/") { rest = String(rest[..<slash]) }
            var user: String?, password: String?
            if let at = rest.lastIndex(of: "@") {
                let cred = rest[..<at].split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
                rest = String(rest[rest.index(after: at)...])
                user = cred.first.flatMap { String($0).removingPercentEncoding }
                if cred.count > 1 { password = String(cred[1]).removingPercentEncoding }
            }
            var host = rest
            var port: UInt16 = tls ? 8883 : 1883
            if rest.hasPrefix("[") { // IPv6 literal
                guard let close = rest.firstIndex(of: "]") else { return nil }
                host = String(rest[rest.index(after: rest.startIndex)..<close])
                let tail = rest[rest.index(after: close)...]
                if tail.hasPrefix(":") { guard let p = UInt16(tail.dropFirst()) else { return nil }; port = p }
            } else if let colon = rest.lastIndex(of: ":") {
                host = String(rest[..<colon])
                guard let p = UInt16(rest[rest.index(after: colon)...]) else { return nil }
                port = p
            }
            guard !host.isEmpty, port > 0 else { return nil }
            return Endpoint(host: host, port: port, tls: tls, user: user, password: password)
        }
    }

    /** Largest packet accepted from the broker (the computer never sends more than ~0.9 MB in one). */
    static let maxPacket = 4 * 1024 * 1024

    /** CONNACK accepted — after the first connect and after every reconnect (subscriptions are gone: clean session). */
    var onConnect: (() -> Void)?
    /** An established session was lost; the client is already trying again. */
    var onDisconnect: ((String) -> Void)?
    /** PUBLISH from the broker: topic, payload. */
    var onMessage: ((String, Data) -> Void)?

    private let endpoint: Endpoint
    private let clientId: String
    private let keepAlive: UInt16
    private let queue = DispatchQueue(label: "agenthub.mqtt")
    private let lock = NSLock()
    private var _connected = false

    // --- everything below is touched on `queue` only
    private var conn: NWConnection?
    private var serial = 0              // bumps whenever the connection is replaced: callbacks of an old one are ignored
    private var stopped = true
    private var inbuf = Data()
    private var nextId: UInt16 = 0
    private var subWaiters: [UInt16: (Bool) -> Void] = [:]
    private var backoff: TimeInterval = 1
    private var retry: DispatchWorkItem?
    private var timer: DispatchSourceTimer?
    private var monitor: NWPathMonitor?
    private var connectDeadline: TimeInterval = 0
    private var lastSent: TimeInterval = 0
    private var lastReceived: TimeInterval = 0
    private var pingDeadline: TimeInterval = 0 // 0 = no PINGREQ waiting for its answer
    private var _sessions = 0

    init(endpoint: Endpoint, clientId: String, keepAlive: UInt16 = 40) {
        self.endpoint = endpoint
        self.clientId = clientId
        self.keepAlive = keepAlive
    }

    /** True between CONNACK and the loss of that connection. Safe from any thread. */
    var isConnected: Bool { lock.lock(); defer { lock.unlock() }; return _connected }
    /** How many times a session was established (1 = never had to reconnect). Safe from any thread. */
    var sessionCount: Int { lock.lock(); defer { lock.unlock() }; return _sessions }
    private func setConnected(_ v: Bool) { lock.lock(); _connected = v; if v { _sessions += 1 }; lock.unlock() }
    // Wall clock on purpose: the broker's keep-alive runs on while an iOS app is suspended.
    private func now() -> TimeInterval { Date().timeIntervalSince1970 }

    // ------------------------------------------------------------------------------------------------ public
    func start() {
        queue.async {
            guard self.stopped else { return }
            self.stopped = false
            self.backoff = 1
            self.startTimer()
            self.startMonitor()
            self.open()
        }
    }

    /** Close for good (sends DISCONNECT when a session is up). The client is not reused afterwards. */
    func stop() {
        queue.async {
            self.stopped = true
            self.retry?.cancel(); self.retry = nil
            self.timer?.cancel(); self.timer = nil
            self.monitor?.cancel(); self.monitor = nil
            let c = self.conn
            let was = self.isConnected
            self.drop()
            guard let c else { return }
            if was {
                c.send(content: Data([0xE0, 0x00]), completion: .contentProcessed { _ in c.cancel() })
                self.queue.asyncAfter(deadline: .now() + 1) { c.cancel() }
            } else { c.cancel() }
        }
    }

    /**
     * "Is this connection still good?" — asked when the app comes back to the front or the network changes.
     * Waiting to retry -> retry now. Silent for longer than the broker tolerates -> reconnect now. Otherwise a ping
     * that must be answered within a few seconds.
     */
    func kick() { queue.async { self.kickNow() } }

    /** Give up the current connection as if the network had failed, and let the client recover by itself. */
    func reset() { queue.async { if self.conn != nil { self.lost("reset") } } }

    /** QoS 1 publish. False when there is no session to send it on (nothing is queued for later). */
    @discardableResult
    func publish(topic: String, payload: Data) -> Bool {
        guard isConnected else { return false }
        queue.async {
            guard self.isConnected else { return }
            var body = Self.str(topic)
            let id = self.packetId()
            body.append(UInt8(id >> 8)); body.append(UInt8(id & 0xff))
            body.append(payload)
            self.send(Self.packet(0x32, body)) // PUBLISH, QoS 1
        }
        return true
    }

    /** SUBSCRIBE QoS 1 to all topics; `done` (on the client's queue) says whether the broker granted every one. */
    func subscribe(_ topics: [String], done: @escaping (Bool) -> Void) {
        queue.async {
            guard self.isConnected else { done(false); return }
            let id = self.packetId()
            var body = Data([UInt8(id >> 8), UInt8(id & 0xff)])
            for t in topics { body.append(Self.str(t)); body.append(0x01) }
            self.subWaiters[id] = done
            self.send(Self.packet(0x82, body))
            self.queue.asyncAfter(deadline: .now() + 10) { [weak self] in
                if let w = self?.subWaiters.removeValue(forKey: id) { w(false) }
            }
        }
    }

    // ------------------------------------------------------------------------------------------------ connection
    private func open() {
        retry?.cancel(); retry = nil
        serial += 1
        let s = serial
        inbuf.removeAll()
        pingDeadline = 0
        guard let port = NWEndpoint.Port(rawValue: endpoint.port) else { return }
        let tcp = NWProtocolTCP.Options()
        tcp.noDelay = true
        tcp.connectionTimeout = 15
        tcp.enableKeepalive = true
        tcp.keepaliveIdle = 30
        let params = NWParameters(tls: endpoint.tls ? NWProtocolTLS.Options() : nil, tcp: tcp)
        let c = NWConnection(host: NWEndpoint.Host(endpoint.host), port: port, using: params)
        conn = c
        connectDeadline = now() + 20
        c.stateUpdateHandler = { [weak self] st in
            guard let self, self.serial == s else { return }
            switch st {
            case .ready:
                self.sendConnect()
                self.receive(c, s)
            case .failed(let e): self.lost("\(e)")
            case .waiting(let e): self.lost("\(e)") // no route / refused: our own backoff decides when to try again
            default: break
            }
        }
        c.start(queue: queue)
    }

    /** Forget the current connection (its callbacks are ignored from here on). */
    private func drop() {
        serial += 1
        conn?.stateUpdateHandler = nil
        conn = nil
        setConnected(false)
        pingDeadline = 0
        connectDeadline = 0
        inbuf.removeAll()
        let waiters = subWaiters
        subWaiters.removeAll()
        for (_, w) in waiters { w(false) }
    }

    /** The connection failed or could not be made: tell the owner (if a session was up) and try again after a pause. */
    private func lost(_ why: String) {
        let was = isConnected
        let c = conn
        drop()
        c?.cancel()
        if was { onDisconnect?(why) }
        guard !stopped else { return }
        let wait = backoff
        backoff = min(backoff * 2, 20) // 1 s, 2 s, 4 s … 20 s
        let w = DispatchWorkItem { [weak self] in
            guard let self, !self.stopped, self.conn == nil else { return }
            self.open()
        }
        retry = w
        queue.asyncAfter(deadline: .now() + wait, execute: w)
    }

    private func kickNow() {
        guard !stopped else { return }
        if conn == nil { backoff = 1; open(); return }
        guard isConnected else { return } // an attempt is under way
        if now() - lastReceived > Double(keepAlive) * 1.5 {
            // the broker has given up on this session long ago (the app was suspended): do not wait for the socket to notice
            let c = conn
            drop()
            c?.cancel()
            onDisconnect?("stale")
            backoff = 1
            open()
            return
        }
        sendPing(timeout: 6)
        queue.asyncAfter(deadline: .now() + 6.2) { [weak self] in self?.tick() }
    }

    private func startTimer() {
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + 5, repeating: 5)
        t.setEventHandler { [weak self] in self?.tick() }
        t.resume()
        timer = t
    }

    private func tick() {
        guard !stopped, conn != nil else { return }
        let t = now()
        if !isConnected {
            if connectDeadline > 0 && t > connectDeadline { lost("connect timeout") }
            return
        }
        if pingDeadline > 0 {
            if t > pingDeadline { lost("ping timeout") }
            return
        }
        // keep-alive: something must go out well within the interval; a quiet line is also probed
        let limit = Double(keepAlive) * 0.75
        if t - lastSent >= limit || t - lastReceived >= limit { sendPing(timeout: 15) }
    }

    private func startMonitor() {
        let m = NWPathMonitor()
        var first = true
        m.pathUpdateHandler = { [weak self] path in
            if first { first = false; return } // the state at start, not a change
            if path.status == .satisfied { self?.kickNow() }
        }
        m.start(queue: queue)
        monitor = m
    }

    // ------------------------------------------------------------------------------------------------ sending
    private func packetId() -> UInt16 {
        nextId = nextId == 0xffff ? 1 : nextId + 1
        return nextId
    }

    private func send(_ data: Data) {
        guard let c = conn else { return }
        let s = serial
        lastSent = now()
        c.send(content: data, completion: .contentProcessed { [weak self] err in
            guard let self, err != nil, self.serial == s else { return }
            self.lost("send failed")
        })
    }

    private func sendConnect() {
        var flags: UInt8 = 0x02 // clean session
        var payload = Self.str(clientId)
        if let u = endpoint.user {
            flags |= 0x80
            payload.append(Self.str(u))
            if let p = endpoint.password { flags |= 0x40; payload.append(Self.str(p)) }
        }
        var body = Self.str("MQTT")
        body.append(contentsOf: [0x04, flags, UInt8(keepAlive >> 8), UInt8(keepAlive & 0xff)]) // protocol level 4 = 3.1.1
        body.append(payload)
        send(Self.packet(0x10, body))
    }

    private func sendPing(timeout: TimeInterval) {
        let d = now() + timeout
        if pingDeadline == 0 || d < pingDeadline { pingDeadline = d }
        send(Data([0xC0, 0x00]))
    }

    /** UTF-8 string with its two-byte length, as MQTT writes strings. */
    static func str(_ s: String) -> Data {
        let u = Array(s.utf8)
        var d = Data([UInt8((u.count >> 8) & 0xff), UInt8(u.count & 0xff)])
        d.append(contentsOf: u)
        return d
    }

    /** Fixed header (type/flags + "remaining length" as a 1–4 byte varint) followed by the body. */
    static func packet(_ first: UInt8, _ body: Data) -> Data {
        var d = Data(capacity: body.count + 5)
        d.append(first)
        var n = body.count
        repeat {
            var b = UInt8(n % 128)
            n /= 128
            if n > 0 { b |= 0x80 }
            d.append(b)
        } while n > 0
        d.append(body)
        return d
    }

    // ------------------------------------------------------------------------------------------------ receiving
    private func receive(_ c: NWConnection, _ s: Int) {
        c.receive(minimumIncompleteLength: 1, maximumLength: 256 * 1024) { [weak self] data, _, complete, error in
            guard let self, self.serial == s else { return }
            if let data, !data.isEmpty {
                self.lastReceived = self.now()
                self.pingDeadline = 0 // anything arriving proves the line is alive
                self.inbuf.append(data)
                self.drain(s)
                guard self.serial == s else { return }
            }
            if let error { self.lost("\(error)"); return }
            if complete { self.lost("closed by the broker"); return }
            self.receive(c, s)
        }
    }

    /** Take every complete packet out of the buffer; a packet may arrive in pieces, and several may arrive at once. */
    private func drain(_ s: Int) {
        var pos = 0
        while serial == s {
            let avail = inbuf.count - pos
            guard avail >= 2 else { break }
            var len = 0, mult = 1, i = 1, ended = false, short = false
            while i <= 4 {
                if avail < i + 1 { short = true; break }
                let d = Int(inbuf[pos + i])
                len += (d & 0x7f) * mult
                mult *= 128
                i += 1
                if d & 0x80 == 0 { ended = true; break }
            }
            if short { break }                                   // the length itself is not complete yet
            guard ended, len <= Self.maxPacket else { lost("malformed packet"); return }
            guard avail >= i + len else { break }                // the rest is still on its way
            let first = inbuf[pos]
            let body = inbuf.subdata(in: (pos + i)..<(pos + i + len))
            pos += i + len
            if !handle(first, body) { lost("malformed packet"); return }
        }
        guard serial == s else { return }
        if pos > 0 { inbuf.removeSubrange(0..<pos) }
    }

    private func handle(_ first: UInt8, _ body: Data) -> Bool {
        switch first >> 4 {
        case 2: // CONNACK
            guard body.count >= 2 else { return false }
            guard body[1] == 0 else { lost("refused by the broker (\(body[1]))"); return true }
            backoff = 1
            connectDeadline = 0
            lastReceived = now()
            setConnected(true)
            onConnect?()
        case 3: // PUBLISH
            let qos = (first >> 1) & 0x03
            guard body.count >= 2 else { return false }
            let tl = Int(body[0]) << 8 | Int(body[1])
            var p = 2 + tl
            guard body.count >= p, let topic = String(data: body.subdata(in: 2..<p), encoding: .utf8) else { return false }
            var id: UInt16 = 0
            if qos > 0 {
                guard body.count >= p + 2 else { return false }
                id = UInt16(body[p]) << 8 | UInt16(body[p + 1])
                p += 2
            }
            let payload = body.subdata(in: p..<body.count)
            if qos == 1 { send(Data([0x40, 0x02, UInt8(id >> 8), UInt8(id & 0xff)])) }      // PUBACK
            else if qos == 2 { send(Data([0x50, 0x02, UInt8(id >> 8), UInt8(id & 0xff)])) } // PUBREC (not expected: we subscribe at QoS 1)
            onMessage?(topic, payload)
        case 4: break // PUBACK for one of ours: nothing is kept for resending (clean sessions, the layer above retries)
        case 6: // PUBREL -> PUBCOMP
            guard body.count >= 2 else { return false }
            send(Data([0x70, 0x02, body[0], body[1]]))
        case 9: // SUBACK
            guard body.count >= 3 else { return false }
            let id = UInt16(body[0]) << 8 | UInt16(body[1])
            let granted = !body[2...].contains(0x80)
            subWaiters.removeValue(forKey: id)?(granted)
        case 13: pingDeadline = 0 // PINGRESP
        default: break
        }
        return true
    }
}
