/**
 * Response-body helpers shared by `fetch`, `read`, and the HTTP client:
 *
 *   - Charset-aware text decoding (Content-Type `charset=` parameter, then an
 *     HTML `<meta charset>` / `<meta http-equiv="content-type">` sniff in the
 *     first bytes, then a byte-order mark, then UTF-8).
 *   - Binary detection (magic bytes first, then Content-Type) so text
 *     consumers can refuse a PDF, office document, image, or archive instead
 *     of printing it as garbage.
 *
 * No heavy imports: `read` registers eagerly and loads this at CLI startup.
 */

/** How many leading bytes the `<meta charset>` sniff inspects (WHATWG uses 1024). */
const META_SNIFF_BYTES = 2048;

/** Parse the `charset=` parameter from a Content-Type header value. */
export function charsetFromContentType(contentType: string | undefined): string | null {
  if (!contentType) return null;
  const match = /;\s*charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\s]+))/i.exec(contentType);
  const label = (match?.[1] ?? match?.[2] ?? match?.[3] ?? "").trim();
  return label || null;
}

/**
 * Sniff a charset declaration from the first ~2 KB of an HTML document:
 * `<meta charset="...">` or `<meta http-equiv="content-type" content="...; charset=...">`.
 */
export function sniffHtmlCharset(bytes: Uint8Array): string | null {
  // latin1 maps every byte to one code unit, so ASCII markup survives any
  // source encoding (UTF-16 documents are caught by the BOM check instead).
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, META_SNIFF_BYTES));
  for (const tag of head.match(/<meta\b[^>]*>/gi) ?? []) {
    const direct = /\bcharset\s*=\s*["']?\s*([A-Za-z0-9_.:-]+)/i.exec(tag);
    if (direct?.[1]) return direct[1];
  }
  return null;
}

function bomCharset(bytes: Uint8Array): string | null {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return "utf-8";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  return null;
}

function decoderFor(label: string | null): TextDecoder | null {
  if (!label) return null;
  try {
    return new TextDecoder(label);
  } catch {
    return null;
  }
}

export interface DecodedText {
  text: string;
  /** The encoding actually used, as TextDecoder names it (e.g. `windows-1252`). */
  encoding: string;
  /** Where the encoding came from. */
  source: "bom" | "header" | "meta" | "default";
}

/**
 * Decode a response body to text. Order: byte-order mark, Content-Type
 * `charset=`, HTML meta sniff (only when the body is or may be HTML), UTF-8.
 * An unknown or unsupported label falls through to the next source.
 */
export function decodeTextBody(bytes: Uint8Array, contentType?: string): DecodedText {
  const candidates: Array<[string | null, DecodedText["source"]]> = [
    [bomCharset(bytes), "bom"],
    [charsetFromContentType(contentType), "header"],
  ];
  const ct = (contentType ?? "").toLowerCase();
  if (!ct || ct.includes("html") || ct.includes("xml")) {
    candidates.push([sniffHtmlCharset(bytes), "meta"]);
  }
  for (const [label, source] of candidates) {
    const decoder = decoderFor(label);
    if (decoder) return { text: decoder.decode(bytes), encoding: decoder.encoding, source };
  }
  return { text: new TextDecoder().decode(bytes), encoding: "utf-8", source: "default" };
}

export interface BinaryDetection {
  /** Short human name, e.g. "PDF document", "ZIP archive (or DOCX/XLSX/PPTX)". */
  kind: string;
  /** Suggested file extension for `fetch -o`, without the dot. */
  extension: string;
  /** What decided it. */
  evidence: "magic" | "content-type";
}

const MAGIC: Array<{ bytes: number[]; kind: string; extension: string }> = [
  { bytes: [0x25, 0x50, 0x44, 0x46, 0x2d], kind: "PDF document", extension: "pdf" },
  {
    bytes: [0x50, 0x4b, 0x03, 0x04],
    kind: "ZIP archive (or DOCX/XLSX/PPTX)",
    extension: "zip",
  },
  {
    bytes: [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1],
    kind: "legacy Office document (DOC/XLS/PPT)",
    extension: "doc",
  },
  { bytes: [0x1f, 0x8b], kind: "gzip-compressed data", extension: "gz" },
  { bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], kind: "PNG image", extension: "png" },
  { bytes: [0xff, 0xd8, 0xff], kind: "JPEG image", extension: "jpg" },
  { bytes: [0x47, 0x49, 0x46, 0x38], kind: "GIF image", extension: "gif" },
  { bytes: [0x42, 0x4d], kind: "BMP image", extension: "bmp" },
  { bytes: [0x00, 0x00, 0x01, 0x00], kind: "ICO image", extension: "ico" },
  { bytes: [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], kind: "7-Zip archive", extension: "7z" },
  { bytes: [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07], kind: "RAR archive", extension: "rar" },
];

function startsWith(bytes: Uint8Array, prefix: number[], offset = 0): boolean {
  if (bytes.length < offset + prefix.length) return false;
  return prefix.every((b, i) => bytes[offset + i] === b);
}

function detectMagic(bytes: Uint8Array): BinaryDetection | null {
  for (const m of MAGIC) {
    if (startsWith(bytes, m.bytes)) {
      return { kind: m.kind, extension: m.extension, evidence: "magic" };
    }
  }
  // RIFF....WEBP
  if (
    startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) &&
    startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)
  ) {
    return { kind: "WebP image", extension: "webp", evidence: "magic" };
  }
  // ....ftyp (MP4/MOV/HEIC/AVIF)
  if (startsWith(bytes, [0x66, 0x74, 0x79, 0x70], 4)) {
    return { kind: "ISO media file (MP4/MOV/HEIC/AVIF)", extension: "mp4", evidence: "magic" };
  }
  return null;
}

const BINARY_TYPES: Array<{ test: RegExp; kind: string; extension: string }> = [
  { test: /^application\/pdf\b/, kind: "PDF document", extension: "pdf" },
  { test: /^application\/msword\b/, kind: "Word document", extension: "doc" },
  {
    test: /^application\/vnd\.openxmlformats-officedocument\.wordprocessingml/,
    kind: "Word document (DOCX)",
    extension: "docx",
  },
  {
    test: /^application\/vnd\.openxmlformats-officedocument\.spreadsheetml/,
    kind: "Excel workbook (XLSX)",
    extension: "xlsx",
  },
  {
    test: /^application\/vnd\.openxmlformats-officedocument\.presentationml/,
    kind: "PowerPoint deck (PPTX)",
    extension: "pptx",
  },
  {
    test: /^application\/vnd\.ms-(excel|powerpoint)\b/,
    kind: "legacy Office document",
    extension: "xls",
  },
  { test: /^application\/vnd\.oasis\.opendocument\./, kind: "OpenDocument file", extension: "odt" },
  { test: /^application\/(zip|x-zip-compressed)\b/, kind: "ZIP archive", extension: "zip" },
  { test: /^application\/(gzip|x-gzip)\b/, kind: "gzip-compressed data", extension: "gz" },
  {
    test: /^application\/octet-stream\b/,
    kind: "binary data (application/octet-stream)",
    extension: "bin",
  },
  { test: /^image\/(?!svg)/, kind: "image", extension: "img" },
  { test: /^(audio|video)\//, kind: "audio/video file", extension: "bin" },
  { test: /^font\//, kind: "font file", extension: "bin" },
];

/** True when the decoded-as-latin1 head of the body looks like markup or plain text. */
function looksTextual(bytes: Uint8Array): boolean {
  const head = bytes.subarray(0, 1024);
  if (head.length === 0) return true;
  let control = 0;
  for (const b of head) {
    if (b === 0) return false;
    if (b < 0x09 || (b > 0x0d && b < 0x20)) control++;
  }
  return control / head.length < 0.05;
}

/**
 * Detect a binary body that a text/markdown consumer should refuse.
 *
 * Magic bytes win: a PDF served as `text/html` is still a PDF. Content-Type
 * alone only refuses when the body does not look textual, so a mislabeled
 * `application/octet-stream` HTML page still reads. SVG, JSON, XML,
 * markdown, and plain text are never treated as binary.
 */
export function detectBinaryContent(
  bytes: Uint8Array,
  contentType?: string,
): BinaryDetection | null {
  const magic = detectMagic(bytes);
  if (magic) return magic;
  const ct = (contentType ?? "").toLowerCase().trim();
  if (!ct) return null;
  for (const t of BINARY_TYPES) {
    if (t.test.test(ct) && !looksTextual(bytes)) {
      return { kind: t.kind, extension: t.extension, evidence: "content-type" };
    }
  }
  return null;
}
