// Local message cache (so conversations open instantly and stay readable offline). The computer stays the source of truth.
// One small JSON file per conversation plus an index of the newest cached item of each; all file work happens on the
// cache's own queue, in the order it was asked for.
import Foundation
import CryptoKit

final class MsgCache: @unchecked Sendable {
    /** How much of one conversation is kept: its newest messages, within a size budget. */
    static let keepMessages = 400
    static let keepChars = 1_500_000

    private let dir: URL
    private let q = DispatchQueue(label: "agenthub.cache", qos: .utility)
    private var index: [String: Int64] = [:] // conversation -> newest cached item id   (on q)
    private var indexLoaded = false
    private var indexSave: DispatchWorkItem?

    init(dir: URL) {
        self.dir = dir
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }

    private func file(_ key: String) -> URL {
        let h = SHA256.hash(data: Data(key.utf8)).prefix(16).map { String(format: "%02x", $0) }.joined()
        return dir.appendingPathComponent("\(h).json")
    }
    /** The complete copy of a conversation made by the backup; the plain file only holds its newest messages. */
    private func archiveFile(_ key: String) -> URL { file(key).deletingPathExtension().appendingPathExtension("all.json") }
    private var indexFile: URL { dir.appendingPathComponent("index.json") }

    private func loadIndex() {
        guard !indexLoaded else { return }
        indexLoaded = true
        guard let d = try? Data(contentsOf: indexFile), let o = Json.parse(d) else { return }
        for k in o.keys { index[k] = o.long(k) }
    }

    private func scheduleIndexSave() {
        indexSave?.cancel()
        let w = DispatchWorkItem { [weak self] in self?.saveIndex() }
        indexSave = w
        q.asyncAfter(deadline: .now() + 1.5, execute: w)
    }
    private func saveIndex() {
        indexSave?.cancel(); indexSave = nil
        if let d = Json.data(index as JObj) { try? d.write(to: indexFile, options: .atomic) }
    }

    private func read(_ key: String) -> [Msg] { read(file(key)) }
    /** Everything there is of a conversation on this phone. */
    private func readAll(_ key: String) -> [Msg] {
        let old = read(archiveFile(key)), new = read(key)
        if old.isEmpty { return new }
        var byId: [Int64: Msg] = [:]
        for m in old { byId[m.id] = m }
        for m in new where m.fullLen == 0 || byId[m.id] == nil { byId[m.id] = m }
        return Array(byId.values)
    }
    private func read(_ url: URL) -> [Msg] {
        guard let d = try? Data(contentsOf: url), let arr = (try? JSONSerialization.jsonObject(with: d)) as? [Any] else { return [] }
        return arr.compactMap { ($0 as? JObj).map(Msg.from) }
    }

    private func write(_ key: String, _ msgs: [Msg]) {
        var keep = msgs.sorted(by: Msg.order)
        if keep.count > Self.keepMessages { keep.removeFirst(keep.count - Self.keepMessages) }
        var chars = 0, from = keep.count
        while from > 0 {
            let c = keep[from - 1].text.utf16.count
            if chars + c > Self.keepChars && keep.count - from >= 40 { break }
            chars += c
            from -= 1
        }
        if from > 0 { keep.removeFirst(from) }
        if let d = Json.data(keep.map { $0.toJson() }) { try? d.write(to: file(key), options: .atomic) }
        index[key] = keep.map { $0.id }.max() ?? 0
        scheduleIndexSave()
    }

    /** Newest cached item of every conversation (read once, at start). */
    func maxIds() -> [String: Int64] { q.sync { loadIndex(); return index } }

    /**
     * Store messages. `replace` false is the background preload: add what is not there yet, never replace a full
     * message by its shortened copy.
     */
    func put(_ key: String, _ msgs: [Msg], replace: Bool = true) {
        let real = msgs.filter { $0.id > 0 }
        guard !real.isEmpty else { return }
        q.async {
            self.loadIndex()
            var byId: [Int64: Msg] = [:]
            for m in self.read(key) { byId[m.id] = m }
            var changed = false
            for m in real where replace || byId[m.id] == nil {
                if byId[m.id] != m { byId[m.id] = m; changed = true }
            }
            if changed { self.write(key, Array(byId.values)) }
        }
    }

    /** The newest `n` cached messages of a conversation, oldest first. */
    func latest(_ key: String, _ n: Int) async -> [Msg] {
        await withCheckedContinuation { (c: CheckedContinuation<[Msg], Never>) in
            q.async { c.resume(returning: Array(self.read(key).sorted(by: Msg.order).suffix(n))) }
        }
    }

    /** The page before a message, from the copy on this phone (used while the computer cannot be reached). */
    func older(_ key: String, before m: Msg, _ n: Int) async -> [Msg] {
        await withCheckedContinuation { (c: CheckedContinuation<[Msg], Never>) in
            q.async { c.resume(returning: Array(self.readAll(key).filter { Msg.order($0, m) }.sorted(by: Msg.order).suffix(n))) }
        }
    }

    /** Messages containing `text` in the copy on this phone, newest first. */
    func search(_ text: String, _ n: Int) async -> [(String, Msg)] {
        await withCheckedContinuation { (c: CheckedContinuation<[(String, Msg)], Never>) in
            q.async {
                self.loadIndex()
                var out: [(String, Msg)] = []
                for key in self.index.keys { for m in self.readAll(key) where (m.role == "user" || m.role == "agent") && m.text.range(of: text, options: .caseInsensitive) != nil { out.append((key, m)) } }
                c.resume(returning: Array(out.sorted { $0.1.ts > $1.1.ts }.prefix(n)))
            }
        }
    }

    /** Add to the complete copy of a conversation; returns how many messages it has now. */
    func archive(_ key: String, _ msgs: [Msg]) async -> Int {
        await withCheckedContinuation { (c: CheckedContinuation<Int, Never>) in
            q.async {
                var byId: [Int64: Msg] = [:]
                for m in self.read(self.archiveFile(key)) { byId[m.id] = m }
                for m in msgs where m.id > 0 { byId[m.id] = m }
                if let d = Json.data(byId.values.sorted(by: Msg.order).map { $0.toJson() }) { try? d.write(to: self.archiveFile(key), options: .atomic) }
                c.resume(returning: byId.count)
            }
        }
    }

    func clearKey(_ key: String) {
        q.async {
            self.loadIndex()
            try? FileManager.default.removeItem(at: self.archiveFile(key))
            try? FileManager.default.removeItem(at: self.file(key))
            if self.index.removeValue(forKey: key) != nil { self.scheduleIndexSave() }
        }
    }

    /** Wipe everything cached from this computer. */
    func clear() {
        q.async {
            self.indexSave?.cancel(); self.indexSave = nil
            self.index.removeAll(); self.indexLoaded = true
            try? FileManager.default.removeItem(at: self.dir)
        }
    }

    /** Wait until everything asked for so far is on disk (app going to the background, tests). */
    func flush() { q.sync { if self.indexSave != nil { self.saveIndex() } } }
}
