// End-to-end encryption for the phone relay. The MQTT broker in the middle only ever sees opaque bytes on a random topic.
//   secret (32 random bytes, shown once to the phone as a QR code)
//     ├─ HKDF("room") -> 16-byte room id  (topic names)
//     └─ HKDF("key")  -> AES-256-GCM key
//   message = nonce(12) ‖ AES-256-GCM(deflateRaw(JSON), aad = "ah1|<direction>") ‖ tag(16)
// The direction ("h2d" hub→device, "d2h" device→hub) is bound into the AAD so a message cannot be reflected back.
import crypto from 'node:crypto';
import zlib from 'node:zlib';

export type Dir = 'h2d' | 'd2h';
export interface RelayKeys { room: string; key: Buffer }

export const newSecret = () => crypto.randomBytes(32).toString('base64url');

export function deriveKeys(secretB64: string): RelayKeys {
  const secret = Buffer.from(secretB64, 'base64url');
  if (secret.length < 32) throw new Error('relay secret must be 32 bytes');
  const hk = (info: string, len: number) => Buffer.from(crypto.hkdfSync('sha256', secret, Buffer.from('agenthub-relay-v1'), Buffer.from(info), len));
  return { room: hk('room', 16).toString('hex'), key: hk('key', 32) };
}

export function seal(k: RelayKeys, dir: Dir, obj: unknown): Buffer {
  const plain = zlib.deflateRawSync(Buffer.from(JSON.stringify(obj), 'utf8'));
  const nonce = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', k.key, nonce);
  c.setAAD(Buffer.from(`ah1|${dir}`));
  return Buffer.concat([nonce, c.update(plain), c.final(), c.getAuthTag()]);
}

/** Throws if the message was not produced with our key (or was tampered with / sent in the other direction). */
export function open(k: RelayKeys, dir: Dir, buf: Buffer): any {
  if (buf.length < 12 + 16 + 1) throw new Error('short message');
  const d = crypto.createDecipheriv('aes-256-gcm', k.key, buf.subarray(0, 12));
  d.setAAD(Buffer.from(`ah1|${dir}`));
  d.setAuthTag(buf.subarray(buf.length - 16));
  const plain = Buffer.concat([d.update(buf.subarray(12, buf.length - 16)), d.final()]);
  return JSON.parse(zlib.inflateRawSync(plain, { maxOutputLength: 16 * 1024 * 1024 }).toString('utf8'));
}
