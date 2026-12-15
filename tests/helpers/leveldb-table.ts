/** Builds LevelDB table files for tests, laid out the way LevelDB writes them. */

function varint(value: number): Buffer {
  const bytes: number[] = [];
  let rest = value;
  while (rest >= 0x80) {
    bytes.push((rest % 0x80) | 0x80);
    rest = Math.floor(rest / 0x80);
  }
  bytes.push(rest);
  return Buffer.from(bytes);
}

/** Valid Snappy that stores the bytes as literals. */
export function snappyLiteral(data: Buffer): Buffer {
  const parts = [varint(data.length)];
  for (let at = 0; at < data.length; at += 256) {
    const piece = data.subarray(at, at + 256);
    parts.push(
      piece.length <= 60
        ? Buffer.from([(piece.length - 1) << 2])
        : Buffer.from([60 << 2, piece.length - 1]),
      piece,
    );
  }
  return Buffer.concat(parts);
}

export function internalKey(key: string, sequence: number, live = true): Buffer {
  const trailer = Buffer.alloc(8);
  trailer.writeBigUInt64LE((BigInt(sequence) << 8n) | (live ? 1n : 0n));
  return Buffer.concat([Buffer.from(key, "latin1"), trailer]);
}

interface Entry {
  key: Buffer;
  value: Buffer;
}

function block(entries: Entry[]): Buffer {
  const parts: Buffer[] = [];
  let last: Buffer = Buffer.alloc(0);
  for (const { key, value } of entries) {
    let shared = 0;
    while (shared < Math.min(last.length, key.length) && last[shared] === key[shared]) shared++;
    const added = key.subarray(shared);
    parts.push(varint(shared), varint(added.length), varint(value.length), added, value);
    last = key;
  }
  const restarts = Buffer.alloc(8);
  restarts.writeUInt32LE(1, 4);
  return Buffer.concat([...parts, restarts]);
}

/** A table file holding `entries`, already in LevelDB's order. */
export function table(
  entries: Entry[],
  { compress = true, perBlock = 2 }: { compress?: boolean; perBlock?: number } = {},
): Buffer {
  const parts: Buffer[] = [];
  let offset = 0;
  const add = (raw: Buffer): Buffer => {
    const body = compress ? snappyLiteral(raw) : raw;
    const handle = Buffer.concat([varint(offset), varint(body.length)]);
    // One compression byte and four checksum bytes follow each block.
    parts.push(body, Buffer.from([compress ? 1 : 0, 0, 0, 0, 0]));
    offset += body.length + 5;
    return handle;
  };
  const index: Entry[] = [];
  for (let at = 0; at < entries.length; at += perBlock) {
    const group = entries.slice(at, at + perBlock);
    index.push({ key: (group.at(-1) as Entry).key, value: add(block(group)) });
  }
  const handles = Buffer.concat([add(block([])), add(block(index))]);
  const footer = Buffer.alloc(48);
  handles.copy(footer);
  Buffer.from("57fb808b247547db", "hex").copy(footer, 40);
  return Buffer.concat([...parts, footer]);
}
