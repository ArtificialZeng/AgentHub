// End-to-end encryption — mirrors AgentHub's src/lib/relay-crypto.ts (and the Android app's Core.kt), byte for byte.
// The relay in the middle only sees opaque bytes.
//   secret ─ HKDF("room") → topic names        secret ─ HKDF("key") → AES-256-GCM key
//   message = nonce(12) ‖ AES-GCM(deflateRaw(json), aad = "ah1|<direction>") ‖ tag(16)
// The direction ("h2d" hub→device, "d2h" device→hub) is bound into the AAD so a message cannot be reflected back.
import Foundation
import CryptoKit
import Compression

struct RelayKeys {
    /** 16 bytes as hex: the part of the topic names that only the two ends can compute. */
    let room: String
    let key: SymmetricKey
}

enum RelayError: Error {
    case badSecret, shortMessage, tooLarge, compression
}

enum RelayCrypto {
    /** Largest message accepted after decompression (same cap as the computer side). */
    static let maxInflated = 16 * 1024 * 1024

    static func base64url(_ s: String) -> Data? {
        var t = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while t.count % 4 != 0 { t += "=" }
        return Data(base64Encoded: t)
    }

    static func hex(_ d: Data) -> String { d.map { String(format: "%02x", $0) }.joined() }

    /** HKDF-SHA256, salt "agenthub-relay-v1": info "room" → 16 bytes (hex), info "key" → 32 bytes. */
    static func derive(_ secretB64Url: String) throws -> RelayKeys {
        guard let secret = base64url(secretB64Url.trimmingCharacters(in: .whitespacesAndNewlines)), secret.count >= 32 else { throw RelayError.badSecret }
        let ikm = SymmetricKey(data: secret)
        let salt = Data("agenthub-relay-v1".utf8)
        let room = HKDF<SHA256>.deriveKey(inputKeyMaterial: ikm, salt: salt, info: Data("room".utf8), outputByteCount: 16)
        let key = HKDF<SHA256>.deriveKey(inputKeyMaterial: ikm, salt: salt, info: Data("key".utf8), outputByteCount: 32)
        return RelayKeys(room: room.withUnsafeBytes { hex(Data($0)) }, key: key)
    }

    static func seal(_ k: RelayKeys, dir: String, json: Data) throws -> Data {
        let plain = try deflate(json)
        let box = try AES.GCM.seal(plain, using: k.key, nonce: AES.GCM.Nonce(), authenticating: Data("ah1|\(dir)".utf8))
        guard let combined = box.combined else { throw RelayError.compression }
        return combined // nonce(12) ‖ ciphertext ‖ tag(16)
    }

    /** Throws when the bytes were not produced with our key (someone else's traffic, tampering, wrong direction). */
    static func open(_ k: RelayKeys, dir: String, _ buf: Data) throws -> Data {
        guard buf.count > 28 else { throw RelayError.shortMessage }
        let box = try AES.GCM.SealedBox(combined: buf)
        let plain = try AES.GCM.open(box, using: k.key, authenticating: Data("ah1|\(dir)".utf8))
        return try inflate(plain, limit: maxInflated)
    }

    // Apple's COMPRESSION_ZLIB is raw DEFLATE (RFC 1951, no zlib header) — what Node's deflateRawSync / inflateRawSync speak.
    static func deflate(_ data: Data) throws -> Data { try run(data, COMPRESSION_STREAM_ENCODE, limit: Int.max) }

    /** The inflated size is not known in advance, so this streams; more than `limit` bytes of output is an error. */
    static func inflate(_ data: Data, limit: Int) throws -> Data { try run(data, COMPRESSION_STREAM_DECODE, limit: limit) }

    private static func run(_ input: Data, _ op: compression_stream_operation, limit: Int) throws -> Data {
        let stream = UnsafeMutablePointer<compression_stream>.allocate(capacity: 1)
        defer { stream.deallocate() }
        guard compression_stream_init(stream, op, COMPRESSION_ZLIB) == COMPRESSION_STATUS_OK else { throw RelayError.compression }
        defer { compression_stream_destroy(stream) }
        let chunk = 64 * 1024
        let dst = UnsafeMutablePointer<UInt8>.allocate(capacity: chunk)
        defer { dst.deallocate() }
        var out = Data()
        out.reserveCapacity(op == COMPRESSION_STREAM_ENCODE ? input.count / 2 + 64 : min(limit, max(input.count * 3, 1024)))
        try input.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
            stream.pointee.src_ptr = raw.bindMemory(to: UInt8.self).baseAddress ?? UnsafePointer(dst)
            stream.pointee.src_size = raw.count
            stream.pointee.dst_ptr = dst
            stream.pointee.dst_size = chunk
            while true {
                let before = stream.pointee.src_size
                let status = compression_stream_process(stream, Int32(COMPRESSION_STREAM_FINALIZE.rawValue))
                guard status == COMPRESSION_STATUS_OK || status == COMPRESSION_STATUS_END else { throw RelayError.compression }
                let n = chunk - stream.pointee.dst_size
                if n > 0 {
                    if out.count + n > limit { throw RelayError.tooLarge }
                    out.append(dst, count: n)
                    stream.pointee.dst_ptr = dst
                    stream.pointee.dst_size = chunk
                }
                if status == COMPRESSION_STATUS_END { return }
                if n == 0 && stream.pointee.src_size == before { throw RelayError.compression } // no progress: cut-off input
            }
        }
        return out
    }
}
