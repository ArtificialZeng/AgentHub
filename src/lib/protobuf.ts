// Minimal schemaless protobuf reader: decode to a tree and read fields by dotted path (e.g. "20.1").

type Node = Map<number, Array<Buffer | bigint>>;

function varint(b: Buffer, i: number): [bigint, number] {
  let r = 0n, s = 0n;
  for (;;) { const c = b[i++]; if (c === undefined) throw new Error('eof'); r |= BigInt(c & 0x7f) << s; s += 7n; if (c < 0x80) return [r, i]; }
}

export function decode(b: Buffer): Node | null {
  const out: Node = new Map();
  let i = 0;
  try {
    while (i < b.length) {
      const [key, j] = varint(b, i); i = j;
      const f = Number(key >> 3n), wt = Number(key & 7n);
      if (f === 0) return null;
      let v: Buffer | bigint;
      if (wt === 0) { [v, i] = varint(b, i); }
      else if (wt === 1) { v = b.subarray(i, i + 8); i += 8; }
      else if (wt === 5) { v = b.subarray(i, i + 4); i += 4; }
      else if (wt === 2) { const [len, k] = varint(b, i); i = k; v = b.subarray(i, i + Number(len)); i += Number(len); if (i > b.length) return null; }
      else return null;
      if (!out.has(f)) out.set(f, []);
      out.get(f)!.push(v);
    }
  } catch { return null; }
  return out;
}

/** All values at a dotted path, descending into nested messages. */
export function getAll(b: Buffer, path: string): Array<Buffer | bigint> {
  let cur: Array<Buffer | bigint> = [b];
  for (const part of path.split('.').map(Number)) {
    const next: Array<Buffer | bigint> = [];
    for (const v of cur) {
      if (typeof v === 'bigint') continue;
      const n = decode(v); if (!n) continue;
      next.push(...(n.get(part) ?? []));
    }
    cur = next;
  }
  return cur;
}

export function getString(b: Buffer, path: string): string | undefined {
  for (const v of getAll(b, path)) if (Buffer.isBuffer(v)) { const s = v.toString('utf8'); if (!s.includes('�')) return s; }
  return undefined;
}
export function getInt(b: Buffer, path: string): number | undefined {
  const v = getAll(b, path).find((x) => typeof x === 'bigint');
  return v === undefined ? undefined : Number(v);
}
