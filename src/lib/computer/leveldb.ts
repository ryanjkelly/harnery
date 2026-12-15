/**
 * A read-only lookup of one key in a LevelDB table file (`.ldb`).
 *
 * A browser keeps Local Storage in LevelDB. Once a record is compacted out of
 * the `.log` file into a table, the bytes of its key and value are no longer
 * contiguous: each key drops the prefix it shares with the key before it, and
 * most blocks are Snappy-compressed. A plain byte search then finds nothing,
 * so the table has to be read as a table.
 */

const FOOTER_BYTES = 48;
const MAGIC = Buffer.from("57fb808b247547db", "hex");
/** Compression marker after each block. */
const RAW = 0;
const SNAPPY = 1;
/** Far above any block Chrome writes; a larger claim means a corrupt file. */
const MAX_BLOCK_BYTES = 64 * 1024 * 1024;

export interface TableRecord {
  /** LevelDB's write counter: the higher of two records for a key is newer. */
  sequence: bigint;
  /** Undefined when the record marks the key as deleted. */
  value?: Buffer;
}

function readVarint(bytes: Buffer, offset: number): [value: number, next: number] {
  let value = 0;
  let scale = 1;
  for (let i = offset; i < offset + 8; i++) {
    const byte = bytes[i];
    if (byte === undefined) break;
    value += (byte & 0x7f) * scale;
    if ((byte & 0x80) === 0) return [value, i + 1];
    scale *= 128;
  }
  throw new Error("LevelDB: bad varint");
}

/** Decompress one raw Snappy block. Throws on anything malformed. */
export function snappyDecompress(input: Buffer): Buffer {
  const [size, start] = readVarint(input, 0);
  if (size > MAX_BLOCK_BYTES) throw new Error("Snappy: block too large");
  const out = Buffer.alloc(size);
  let at = start;
  let end = 0;
  while (at < input.length) {
    const tag = input[at++] as number;
    const kind = tag & 3;
    let length = (tag >> 2) + 1;
    if (kind === 0) {
      if (length > 60) {
        const extra = length - 60;
        length = input.readUIntLE(at, extra) + 1;
        at += extra;
      }
      if (at + length > input.length || end + length > size) throw new Error("Snappy: bad literal");
      input.copy(out, end, at, at + length);
      at += length;
      end += length;
      continue;
    }
    let distance: number;
    if (kind === 1) {
      length = ((tag >> 2) & 7) + 4;
      distance = ((tag >> 5) << 8) | input.readUInt8(at);
      at += 1;
    } else if (kind === 2) {
      distance = input.readUInt16LE(at);
      at += 2;
    } else {
      distance = input.readUInt32LE(at);
      at += 4;
    }
    if (distance === 0 || distance > end || end + length > size)
      throw new Error("Snappy: bad copy");
    // Byte by byte: a copy may overlap the bytes it is writing.
    for (let i = 0; i < length; i++, end++) out[end] = out[end - distance] as number;
  }
  if (end !== size) throw new Error("Snappy: wrong length");
  return out;
}

function readBlock(file: Buffer, offset: number, size: number): Buffer {
  if (offset + size + 1 > file.length) throw new Error("LevelDB: block outside the file");
  const body = file.subarray(offset, offset + size);
  const compression = file[offset + size];
  if (compression === RAW) return body;
  if (compression === SNAPPY) return snappyDecompress(body);
  throw new Error(`LevelDB: unknown compression ${compression}`);
}

/** Each entry of a block with its full key, the shared prefix put back. */
function* blockEntries(block: Buffer): Generator<{ key: Buffer; value: Buffer }> {
  const restarts = block.readUInt32LE(block.length - 4);
  const end = block.length - 4 - restarts * 4;
  if (end < 0) throw new Error("LevelDB: bad block");
  let key: Buffer = Buffer.alloc(0);
  let at = 0;
  while (at < end) {
    let shared: number;
    let added: number;
    let length: number;
    [shared, at] = readVarint(block, at);
    [added, at] = readVarint(block, at);
    [length, at] = readVarint(block, at);
    if (shared > key.length || at + added + length > end) throw new Error("LevelDB: bad entry");
    key = Buffer.concat([key.subarray(0, shared), block.subarray(at, at + added)]);
    at += added;
    yield { key, value: block.subarray(at, at + length) };
    at += length;
  }
}

/**
 * The newest record for `key` in one table file, or undefined when the table
 * does not hold it. Throws when the file is not a readable table.
 */
export function findInTable(file: Buffer, key: Buffer): TableRecord | undefined {
  const footer = file.subarray(-FOOTER_BYTES);
  if (footer.length < FOOTER_BYTES || !footer.subarray(-MAGIC.length).equals(MAGIC))
    throw new Error("LevelDB: not a table file");
  // The footer holds two block handles (offset, size): metaindex, then index.
  let at = 0;
  [, at] = readVarint(footer, at);
  [, at] = readVarint(footer, at);
  const [indexOffset, indexNext] = readVarint(footer, at);
  const [indexSize] = readVarint(footer, indexNext);

  let newest: TableRecord | undefined;
  for (const index of blockEntries(readBlock(file, indexOffset, indexSize))) {
    // An index key is at or after the last key of its block.
    if (userKey(index.key).compare(key) < 0) continue;
    const [offset, next] = readVarint(index.value, 0);
    const [size] = readVarint(index.value, next);
    for (const entry of blockEntries(readBlock(file, offset, size))) {
      const order = userKey(entry.key).compare(key);
      if (order < 0) continue;
      if (order > 0) return newest;
      // The last 8 bytes: one type byte (1 live, 0 deleted), then the sequence.
      const trailer = entry.key.readBigUInt64LE(entry.key.length - 8);
      const sequence = trailer >> 8n;
      if (newest && newest.sequence >= sequence) continue;
      newest =
        (trailer & 0xffn) === 1n ? { sequence, value: Buffer.from(entry.value) } : { sequence };
    }
  }
  return newest;
}

function userKey(internal: Buffer): Buffer {
  if (internal.length < 8) throw new Error("LevelDB: bad key");
  return internal.subarray(0, -8);
}
