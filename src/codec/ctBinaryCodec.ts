import { EngineeringError } from '../core/errors';

/**
 * Empirically verified Festo FluidSIM Pneumatics 4.x/4.5 `.ct` binary container codec.
 * Verified across 473/473 official FluidSIM 4.5 `ct/` and `sym/` files.
 * See `/docs/CT_FORMAT_4_5.md` for full byte-level specification.
 */

export const FLUIDSIM_CT_MAGIC_PREFIX = Buffer.from(
  '3e6c75423f56daaf205628b0c36c08bbb4654292',
  'hex',
);

/**
 * All four empirically verified Festo FluidSIM 4.x/4.5 `.ct` container magic prefixes
 * observed across 473 official Didactic circuits & symbol files (all share `FLUIDSIM_CT_MARKER_LINE`).
 */
export const FLUIDSIM_CT_MAGIC_PREFIXES: readonly Buffer[] = [
  Buffer.from('3e6c75423f56daaf205628b0c36c08bb', 'hex'),
  Buffer.from('6e33c0a621ce30e820ce6fa953336de9', 'hex'),
  Buffer.from('7f8943f87a219c112021f2680b898bcf', 'hex'),
  Buffer.from('1b3dbf159fb19e3c20b19377613d51b2', 'hex'),
];

export const FLUIDSIM_CT_MARKER_LINE = Buffer.from('50c2e8b3557fcece', 'hex');

export const FLUIDSIM_CT_XOR_KEY = 0x9a;
export const MAX_DECOMPRESSED_CT_BYTES = 8 * 1024 * 1024;
const HEADER_SCAN_LIMIT_BYTES = 4096;

export interface CtCompressionProfile {
  extended: boolean;
  windowSize: number;
  maxLen: number;
  indexBits: number;
  initRpos: number;
  rawHeaderHex: string;
}

export interface DecodedCtContainer {
  headerLinesB64: string[];
  profile: CtCompressionProfile;
  /** Raw bytes from start of decompressed stream up to and including "ENDPREVIEW\n". */
  previewBlockB64: string;
  /** Optional "BEGIN_FSPREVIEW\n...END_FSPREVIEW\n" block preserved verbatim. */
  fsPreviewBlock?: string;
  /** Optional "COPREVIEW <N>\n...ENDCOPREVIEW\n" bitmap preview block preserved verbatim as base64. */
  coPreviewBlockB64?: string;
  /** Exact relative order of optional preview blocks ("fs" / "co") after ENDPREVIEW\n. */
  previewOrder?: Array<'fs' | 'co'>;
  /** Plain-text circuit body (between preview blocks and "\nENDCT\n"). */
  ctBody: string;
  /** Everything from "ENDCT\n" to the end of the decompressed stream (BEGINDSD..ENDSYM). */
  trailerText: string;
  decompressedByteLength: number;
}

// Default minimal FluidSIM 4.5 obfuscated header lines (DIN A4 sheet) derived from verified golden 01.ct.
const DEFAULT_CT_HEADER_LINES_HEX: readonly string[] = [
  '3e6c75423f56daaf205628b0c36c08bbb4654292342034e337e34a2cd94f204ad92b347a2b2cd9',
  '8282',
  'b3c2ce2082494d09201c49b8a82082f61c1c1c1c1c1c2082',
  '092049201c20a7',
  '1c201c205749a72057821c2082',
  '1c',
  '1c',
  'b3d1b37f55ddce305a7f2057201c2057821c205749a72082',
  '50c2e8b3557fcece',
];

// Default FluidSIM 4.5 DIN A3 landscape header lines (420 x 297 mm) derived from verified golden 02..05.ct.
const DEFAULT_CT_A3_HEADER_LINES_HEX: readonly string[] = [
  '3e6c75423f56daaf205628b0c36c08bbb4654292342034e337e34a2cd94f204ad92b347a2b2cd9',
  '8282',
  'b3c2ce2082caa8ca201c49a8822082f61c1c1c1c1c1c2082',
  '092049201c20a7',
  '1c201c20a8571c205749a72082',
  '1c',
  '1c',
  'b3d1b37f55ddce305a7f2009201c205749a720a8571c2082',
  '50c2e8b3557fcece',
];

const DEFAULT_CT_A4_HEADER_B64: readonly string[] = DEFAULT_CT_HEADER_LINES_HEX.map((hex) =>
  Buffer.from(hex, 'hex').toString('base64'),
);

export function isDefaultA4Header(headerLinesB64?: readonly string[]): boolean {
  if (!headerLinesB64 || headerLinesB64.length !== DEFAULT_CT_A4_HEADER_B64.length) {
    return false;
  }
  return DEFAULT_CT_A4_HEADER_B64.every((line, idx) => headerLinesB64[idx] === line);
}

// Minimal valid 2142-byte WMF blank preview prefix matching FluidSIM 4.5's fixed preview envelope.
function buildDefaultPreviewBlock(): Buffer {
  const wmf = Buffer.alloc(2142, 0);
  wmf.writeUInt16LE(1, 0);
  wmf.writeUInt16LE(9, 2);
  wmf.writeUInt16LE(0x0300, 4);
  wmf.writeUInt32LE(1071, 6);
  wmf.writeUInt16LE(0, 10);
  wmf.writeUInt32LE(3, 12);
  wmf.writeUInt16LE(0, 16);
  wmf.writeUInt32LE(3, 18);
  wmf.writeUInt16LE(0, 22);

  const lenAscii = Buffer.from(' 2142\n', 'latin1');
  const lenU32 = Buffer.alloc(4);
  lenU32.writeUInt32LE(2142, 0);
  const endMarker = Buffer.from('ENDPREVIEW\n', 'latin1');
  return Buffer.concat([lenAscii, lenU32, wmf, endMarker]);
}

/**
 * Forward CRLF header line scanner bounded to HEADER_SCAN_LIMIT_BYTES.
 * Stops at the FIRST line strictly equal to `FLUIDSIM_CT_MARKER_LINE` and slices
 * the binary payload verbatim from `markerLineEnd + 2`, preventing mid-payload
 * splitting or truncation of compressed payloads ending in `0x0D 0x0A`.
 */
function splitContainerHeaderAndPayload(
  buffer: Buffer,
  filePath = '',
): { headerLines: Buffer[]; maskedPayload: Buffer } | null {
  const scanLimit = Math.min(buffer.length, HEADER_SCAN_LIMIT_BYTES);
  const headerLines: Buffer[] = [];
  let start = 0;

  while (start < scanLimit) {
    let crlfIdx = -1;
    for (let i = start; i < scanLimit - 1; i++) {
      if (buffer[i] === 0x0d && buffer[i + 1] === 0x0a) {
        crlfIdx = i;
        break;
      }
    }
    if (crlfIdx < 0) break;
    const line = buffer.subarray(start, crlfIdx);
    headerLines.push(line);
    if (line.equals(FLUIDSIM_CT_MARKER_LINE)) {
      const payloadStart = crlfIdx + 2;
      if (payloadStart >= buffer.length) {
        throw new EngineeringError({
          category: 'ParseError',
          code: 'CT_MISSING_PAYLOAD_MARKER',
          message: `FluidSIM .ct file "${filePath || '<buffer>'}" has empty payload after marker line.`,
          offendingIds: filePath ? [filePath] : [],
          suggestedFix: 'Re-save the circuit from Festo FluidSIM Pneumatics 4.5.',
        });
      }
      return {
        headerLines,
        maskedPayload: buffer.subarray(payloadStart),
      };
    }
    start = crlfIdx + 2;
  }
  return null;
}

export function isFluidSimCtBuffer(buffer: Buffer): boolean {
  if (buffer.length < 32) return false;
  const prefix = buffer.subarray(0, 16);
  const magicMatched = FLUIDSIM_CT_MAGIC_PREFIXES.some((m) => prefix.equals(m));
  if (!magicMatched) return false;
  const scanWindow = buffer.subarray(16, Math.min(buffer.length, HEADER_SCAN_LIMIT_BYTES));
  return scanWindow.indexOf(FLUIDSIM_CT_MARKER_LINE) >= 0;
}

export function parseCompressionProfile(unmaskedHead: Buffer, filePath = ''): CtCompressionProfile {
  if (unmaskedHead.length < 8) {
    throw new EngineeringError({
      category: 'ParseError',
      code: 'CT_PAYLOAD_TOO_SHORT',
      message: `FluidSIM .ct payload in "${filePath || '<buffer>'}" is truncated (${unmaskedHead.length} bytes).`,
      offendingIds: filePath ? [filePath] : [],
      suggestedFix: 'Re-export the .ct file from Festo FluidSIM Pneumatics 4.5.',
    });
  }

  const versionFlag = unmaskedHead.readUInt16LE(0);
  if (versionFlag !== 1) {
    throw new EngineeringError({
      category: 'UnsupportedFormatVersion',
      code: 'CT_UNSUPPORTED_STREAM_VERSION',
      message: `Unsupported FluidSIM .ct compression stream flag ${versionFlag} in "${filePath || '<buffer>'}".`,
      offendingIds: filePath ? [filePath] : [],
      suggestedFix: 'Ensure the circuit was saved by Festo FluidSIM Pneumatics 4.5.',
    });
  }

  const field1 = unmaskedHead.readUInt16LE(2);
  let profile: CtCompressionProfile;
  if (field1 === 0) {
    if (unmaskedHead.length < 16) {
      throw new EngineeringError({
        category: 'ParseError',
        code: 'CT_EXTENDED_HEADER_TRUNCATED',
        message: `FluidSIM .ct extended compression header is truncated in "${filePath || '<buffer>'}".`,
        offendingIds: filePath ? [filePath] : [],
        suggestedFix: 'Re-export the .ct file from Festo FluidSIM Pneumatics 4.5.',
      });
    }
    const initRpos = unmaskedHead.readUInt16LE(4);
    const windowSize = unmaskedHead.readUInt16LE(6);
    const maxLen = unmaskedHead.readUInt16LE(8);
    const indexBits = unmaskedHead.readUInt16LE(10);
    profile = {
      extended: true,
      windowSize,
      maxLen,
      indexBits,
      initRpos,
      rawHeaderHex: unmaskedHead.subarray(0, 16).toString('hex'),
    };
  } else {
    const windowSize = field1;
    const maxLen = unmaskedHead.readUInt16LE(4);
    const rawInitRpos = unmaskedHead.readUInt16LE(6);
    const indexBits = Math.round(Math.log2(windowSize));
    profile = {
      extended: false,
      windowSize,
      maxLen,
      indexBits,
      // Empirically verified: compact FluidSIM streams (0100000240000c00) initialize ring after PREVIEW at rpos=14
      initRpos: rawInitRpos === 12 ? 14 : rawInitRpos,
      rawHeaderHex: unmaskedHead.subarray(0, 8).toString('hex'),
    };
  }

  const shift = profile.indexBits - 8;
  const W = profile.windowSize;
  if (
    shift < 0 ||
    shift > 6 ||
    W < 64 ||
    (W & (W - 1)) !== 0 ||
    W > 1 << profile.indexBits ||
    profile.maxLen < 1 ||
    profile.maxLen >= W
  ) {
    throw new EngineeringError({
      category: 'UnsupportedFormatVersion',
      code: 'CT_INVALID_COMPRESSION_PARAMS',
      message: `Invalid FluidSIM .ct compression parameters (W=${W}, indexBits=${profile.indexBits}, maxLen=${profile.maxLen}) in "${filePath || '<buffer>'}".`,
      offendingIds: filePath ? [filePath] : [],
      suggestedFix: 'Save the circuit using Festo FluidSIM Pneumatics 4.5.',
    });
  }

  return profile;
}

function assertDecompressedBudget(
  currentLen: number,
  addLen: number,
  filePath: string,
): void {
  if (addLen < 0 || currentLen + addLen > MAX_DECOMPRESSED_CT_BYTES) {
    throw new EngineeringError({
      category: 'ParseError',
      code: 'CT_DECOMPRESSED_SIZE_LIMIT',
      message: `FluidSIM .ct payload in "${filePath || '<buffer>'}" exceeds the ${MAX_DECOMPRESSED_CT_BYTES}-byte decompression safety limit.`,
      offendingIds: filePath ? [filePath] : [],
      suggestedFix: 'Verify the .ct file is a genuine circuit and not a malformed or oversized archive.',
    });
  }
}

export function decompressCtPayload(maskedPayload: Buffer, filePath = ''): {
  profile: CtCompressionProfile;
  decompressed: Buffer;
} {
  // Validate header from the first <= 16 bytes BEFORE allocating full buffer / output
  const headLen = Math.min(16, maskedPayload.length);
  const head = Buffer.allocUnsafe(headLen);
  for (let i = 0; i < headLen; i++) {
    head[i] = maskedPayload[i] ^ FLUIDSIM_CT_XOR_KEY;
  }
  const profile = parseCompressionProfile(head, filePath);
  const hdrLen = profile.extended ? 16 : 8;
  if (maskedPayload.length < hdrLen) {
    throw new EngineeringError({
      category: 'ParseError',
      code: 'CT_PAYLOAD_TOO_SHORT',
      message: `FluidSIM .ct payload in "${filePath || '<buffer>'}" is shorter than its ${hdrLen}-byte header.`,
      offendingIds: filePath ? [filePath] : [],
      suggestedFix: 'Re-export the .ct file from Festo FluidSIM Pneumatics 4.5.',
    });
  }

  const data = Buffer.allocUnsafe(maskedPayload.length);
  for (let i = 0; i < maskedPayload.length; i++) {
    data[i] = maskedPayload[i] ^ FLUIDSIM_CT_XOR_KEY;
  }

  const W = profile.windowSize;
  const maxLen = profile.maxLen;
  const shift = profile.indexBits - 8;
  const ringLimit = W - 1;
  const mask = (1 << shift) - 1;
  const rleMax = 1 << shift;
  const longMax = profile.extended ? 2 << shift : rleMax;

  const ring = Buffer.alloc(W, 0);
  if (profile.extended && profile.initRpos >= 14 && ringLimit > 14) {
    Buffer.from('       PREVIEW', 'latin1').copy(ring, 0);
  } else if (!profile.extended && ringLimit > 7) {
    Buffer.from('PREVIEW', 'latin1').copy(ring, 0);
  }
  let rpos = profile.initRpos % ringLimit;

  let capacity = Math.min(MAX_DECOMPRESSED_CT_BYTES, Math.max(4096, data.length * 4));
  let outBuf = new Uint8Array(capacity);
  let outLen = 0;

  const ensureCapacity = (need: number): void => {
    const target = outLen + need;
    if (target <= capacity) return;
    let nextCap = capacity;
    while (nextCap < target) {
      nextCap = Math.min(MAX_DECOMPRESSED_CT_BYTES, nextCap * 2);
    }
    const grown = new Uint8Array(nextCap);
    grown.set(outBuf.subarray(0, outLen));
    outBuf = grown;
    capacity = nextCap;
  };

  const tmp = Buffer.allocUnsafe(256);
  let p = hdrLen;

  while (p < data.length) {
    const b = data[p];
    if (b >= 0x80) {
      const n = b - 0x80;
      if (p + 1 + n > data.length) {
        throw new EngineeringError({
          category: 'ParseError',
          code: 'CT_STREAM_TRUNCATED_LITERAL',
          message: `Truncated literal run at offset ${p} in "${filePath || '<buffer>'}".`,
          offendingIds: filePath ? [filePath] : [],
          suggestedFix: 'Verify the .ct file is not corrupted or truncated.',
        });
      }
      assertDecompressedBudget(outLen, n, filePath);
      ensureCapacity(n);
      for (let j = 0; j < n; j++) {
        const c = data[p + 1 + j];
        outBuf[outLen++] = c;
        if (rpos >= ringLimit) rpos = 0;
        ring[rpos++] = c;
      }
      p += 1 + n;
    } else if (b < rleMax) {
      if (p + 3 > data.length) {
        throw new EngineeringError({
          category: 'ParseError',
          code: 'CT_STREAM_TRUNCATED_RLE',
          message: `Truncated RLE token at offset ${p} in "${filePath || '<buffer>'}".`,
          offendingIds: filePath ? [filePath] : [],
          suggestedFix: 'Verify the .ct file is not corrupted or truncated.',
        });
      }
      const count = ((b & mask) << 8) | data[p + 1];
      const val = data[p + 2];
      assertDecompressedBudget(outLen, count, filePath);
      ensureCapacity(count);
      outBuf.fill(val, outLen, outLen + count);
      outLen += count;
      if (count <= maxLen && rpos + count <= ringLimit) {
        for (let j = 0; j < count; j++) {
          ring[rpos++] = val;
        }
      }
      p += 3;
    } else if (b < longMax) {
      if (p + 3 > data.length) {
        throw new EngineeringError({
          category: 'ParseError',
          code: 'CT_STREAM_TRUNCATED_LONG_LZ',
          message: `Truncated long-LZ token at offset ${p} in "${filePath || '<buffer>'}".`,
          offendingIds: filePath ? [filePath] : [],
          suggestedFix: 'Verify the .ct file is not corrupted or truncated.',
        });
      }
      const ref = ((b & mask) << 8) | data[p + 1];
      const len = data[p + 2];
      if (len >= ringLimit) {
        throw new EngineeringError({
          category: 'ParseError',
          code: 'CT_RING_OVERFLOW',
          message: `Long-LZ match length ${len} exceeds ring buffer limit ${ringLimit} at offset ${p} in "${filePath || '<buffer>'}".`,
          offendingIds: filePath ? [filePath] : [],
          suggestedFix: 'Verify the .ct file header and stream are not corrupted.',
        });
      }
      assertDecompressedBudget(outLen, len, filePath);
      ensureCapacity(len);
      for (let j = 0; j < len; j++) {
        tmp[j] = ring[(ref + j) % ringLimit];
      }
      if (rpos + len >= ringLimit) rpos = 0;
      for (let j = 0; j < len; j++) {
        const c = tmp[j];
        outBuf[outLen++] = c;
        ring[rpos++] = c;
      }
      p += 3;
    } else {
      if (p + 2 > data.length) {
        throw new EngineeringError({
          category: 'ParseError',
          code: 'CT_STREAM_TRUNCATED_SHORT_LZ',
          message: `Truncated short-LZ token at offset ${p} in "${filePath || '<buffer>'}".`,
          offendingIds: filePath ? [filePath] : [],
          suggestedFix: 'Verify the .ct file is not corrupted or truncated.',
        });
      }
      const len = (b >> shift) + 1;
      const ref = ((b & mask) << 8) | data[p + 1];
      if (len >= ringLimit) {
        throw new EngineeringError({
          category: 'ParseError',
          code: 'CT_RING_OVERFLOW',
          message: `Short-LZ match length ${len} exceeds ring buffer limit ${ringLimit} at offset ${p} in "${filePath || '<buffer>'}".`,
          offendingIds: filePath ? [filePath] : [],
          suggestedFix: 'Verify the .ct file header and stream are not corrupted.',
        });
      }
      assertDecompressedBudget(outLen, len, filePath);
      ensureCapacity(len);
      for (let j = 0; j < len; j++) {
        tmp[j] = ring[(ref + j) % ringLimit];
      }
      if (rpos + len >= ringLimit) rpos = 0;
      for (let j = 0; j < len; j++) {
        const c = tmp[j];
        outBuf[outLen++] = c;
        ring[rpos++] = c;
      }
      p += 2;
    }
  }

  return {
    profile,
    decompressed: Buffer.from(outBuf.buffer, outBuf.byteOffset, outLen),
  };
}

/**
 * Deterministic FluidSIM 4.5 LZ + RLE encoder (Profile A: W=2048, maxLen=16, indexBits=11, initRpos=14
 * or compact Profile B: W=512, maxLen=64, indexBits=9, initRpos=14).
 * Produces valid FluidSIM 4.5 `.ct` compressed payloads guaranteed to roundtrip bit-for-bit identically.
 */
export function compressCtPayload(
  plainBytes: Buffer,
  profile?: Partial<CtCompressionProfile>,
): Buffer {
  const extended = profile?.extended ?? true;
  const W = extended ? 2048 : 512;
  const maxLen = extended ? 16 : 64;
  const indexBits = extended ? 11 : 9;
  const initRpos = 14;
  const shift = indexBits - 8;
  const ringLimit = W - 1;
  const maxShortLen = extended ? 16 : 64;
  const maxLongLen = extended ? 255 : 0;

  const header = profile?.rawHeaderHex
    ? Buffer.from(profile.rawHeaderHex, 'hex')
    : extended
      ? Buffer.from('010000000e00000810000b009a003000', 'hex')
      : Buffer.from('0100000240000c00', 'hex');

  const ring = Buffer.alloc(W, 0);
  if (extended) {
    Buffer.from('       PREVIEW', 'latin1').copy(ring, 0);
  } else {
    Buffer.from('PREVIEW', 'latin1').copy(ring, 0);
  }
  let rpos = initRpos % ringLimit;
  let maxFilled = initRpos;
  let wrapped = false;
  const out: number[] = [...header];

  let litBuf: number[] = [];
  const flushLiterals = () => {
    let idx = 0;
    while (idx < litBuf.length) {
      const chunk = Math.min(127, litBuf.length - idx);
      out.push(0x80 + chunk);
      for (let k = 0; k < chunk; k++) {
        out.push(litBuf[idx + k]);
      }
      idx += chunk;
    }
    litBuf = [];
  };

  let i = 0;
  const n = plainBytes.length;

  while (i < n) {
    let rleLen = 1;
    // Cap RLE runs at (1 << indexBits) - 2 (2046 for 11-bit windows) matching all 263 official FluidSIM 4.5 ct/*.ct files.
    const maxRle = Math.min((1 << indexBits) - 2, n - i);
    while (rleLen < maxRle && plainBytes[i + rleLen] === plainBytes[i]) {
      rleLen++;
    }

    if (rleLen >= 4) {
      flushLiterals();
      const val = plainBytes[i];
      out.push((rleLen >> 8) & ((1 << shift) - 1));
      out.push(rleLen & 0xff);
      out.push(val);
      if (rleLen <= maxLen && rpos + rleLen <= ringLimit) {
        for (let j = 0; j < rleLen; j++) {
          ring[rpos++] = val;
        }
        if (rpos > maxFilled) maxFilled = rpos;
      }
      i += rleLen;
      continue;
    }

    let bestLen = 0;
    let bestRef = 0;
    const maxAllowedMatch = Math.min(
      extended ? maxLongLen : maxShortLen,
      n - i,
      ringLimit - 1,
    );
    const searchLimit = wrapped ? ringLimit : maxFilled;

    if (maxAllowedMatch >= 3 && searchLimit >= 3) {
      const b0 = plainBytes[i];
      const b1 = plainBytes[i + 1];
      const b2 = plainBytes[i + 2];
      for (let ref = 0; ref <= searchLimit - 3; ref++) {
        if (ring[ref] === b0 && ring[ref + 1] === b1 && ring[ref + 2] === b2) {
          const avail = Math.min(maxAllowedMatch, searchLimit - ref);
          let mlen = 3;
          while (mlen < avail && ring[ref + mlen] === plainBytes[i + mlen]) {
            mlen++;
          }
          if (mlen > bestLen) {
            bestLen = mlen;
            bestRef = ref;
            if (bestLen === maxAllowedMatch) break;
          }
        }
      }
    }

    if (bestLen >= 3) {
      flushLiterals();
      const snap = Buffer.allocUnsafe(bestLen);
      for (let j = 0; j < bestLen; j++) {
        snap[j] = ring[bestRef + j];
      }
      if (rpos + bestLen >= ringLimit) {
        rpos = 0;
        wrapped = true;
        maxFilled = ringLimit;
      }
      for (let j = 0; j < bestLen; j++) {
        ring[rpos++] = snap[j];
      }
      if (rpos > maxFilled) maxFilled = rpos;

      if (bestLen <= maxShortLen) {
        const b0 = ((bestLen - 1) << shift) | ((bestRef >> 8) & ((1 << shift) - 1));
        const b1 = bestRef & 0xff;
        out.push(b0, b1);
      } else {
        const b0 = (1 << shift) | ((bestRef >> 8) & ((1 << shift) - 1));
        const b1 = bestRef & 0xff;
        out.push(b0, b1, bestLen);
      }
      i += bestLen;
      continue;
    }

    const c = plainBytes[i++];
    litBuf.push(c);
    if (rpos >= ringLimit) {
      rpos = 0;
      wrapped = true;
      maxFilled = ringLimit;
    }
    ring[rpos++] = c;
    if (rpos > maxFilled) maxFilled = rpos;
  }

  flushLiterals();

  const masked = Buffer.allocUnsafe(out.length);
  for (let k = 0; k < out.length; k++) {
    masked[k] = out[k] ^ FLUIDSIM_CT_XOR_KEY;
  }
  return masked;
}

/**
 * Audits a compressed FluidSIM `.ct` payload (XOR-masked bytes or full `.ct` container)
 * to verify that every emitted LZ back-reference strictly satisfies FluidSIM 4.5's
 * linear C++ ring-buffer bounds: `ref + len <= ringLimit` and (before first wrap)
 * `ref + len <= maxFilled`.
 */
export function verifyCtPayloadLinearBounds(maskedOrContainerBytes: Buffer, filePath = ''): {
  ok: boolean;
  refWrapReads: number;
  uninitializedReads: number;
  maxRefEnd: number;
  ringLimit: number;
  lzTokenCount: number;
} {
  let maskedBytes = maskedOrContainerBytes;
  if (isFluidSimCtBuffer(maskedOrContainerBytes)) {
    const split = splitContainerHeaderAndPayload(maskedOrContainerBytes, filePath);
    if (split) {
      maskedBytes = split.maskedPayload;
    }
  }

  const headLen = Math.min(16, maskedBytes.length);
  const head = Buffer.allocUnsafe(headLen);
  for (let i = 0; i < headLen; i++) {
    head[i] = maskedBytes[i] ^ FLUIDSIM_CT_XOR_KEY;
  }
  const profile = parseCompressionProfile(head, filePath);
  const headerLen = profile.extended ? 16 : 8;
  if (maskedBytes.length < headerLen) {
    throw new EngineeringError({
      category: 'ParseError',
      code: 'CT_PAYLOAD_TOO_SHORT',
      message: `FluidSIM .ct payload in "${filePath || '<buffer>'}" is shorter than its ${headerLen}-byte header.`,
      offendingIds: filePath ? [filePath] : [],
      suggestedFix: 'Re-export the .ct file from Festo FluidSIM Pneumatics 4.5.',
    });
  }

  const unmasked = Buffer.allocUnsafe(maskedBytes.length);
  for (let i = 0; i < maskedBytes.length; i++) {
    unmasked[i] = maskedBytes[i] ^ FLUIDSIM_CT_XOR_KEY;
  }
  const data = unmasked.subarray(headerLen);

  const shift = profile.indexBits - 8;
  const W = profile.windowSize;
  const mask = (1 << shift) - 1;
  const rleMax = 1 << shift;
  const longMax = profile.extended ? 2 << shift : rleMax;
  const ringLimit = W - 1;

  let rpos = profile.initRpos % ringLimit;
  let maxFilled = profile.initRpos;
  let wrapped = false;
  let p = 0;
  let refWrapReads = 0;
  let uninitializedReads = 0;
  let maxRefEnd = 0;
  let lzTokenCount = 0;
  let totalOutBytes = 0;

  while (p < data.length) {
    const b = data[p];
    if (b >= 0x80) {
      const n = b - 0x80;
      if (p + 1 + n > data.length) {
        throw new EngineeringError({
          category: 'ParseError',
          code: 'CT_STREAM_TRUNCATED_LITERAL',
          message: `Truncated literal run at offset ${p} in "${filePath || '<buffer>'}".`,
          offendingIds: filePath ? [filePath] : [],
          suggestedFix: 'Verify the .ct file is not corrupted or truncated.',
        });
      }
      assertDecompressedBudget(totalOutBytes, n, filePath);
      totalOutBytes += n;
      for (let j = 0; j < n; j++) {
        if (rpos >= ringLimit) {
          rpos = 0;
          wrapped = true;
          maxFilled = ringLimit;
        }
        rpos++;
        if (rpos > maxFilled) maxFilled = rpos;
      }
      p += 1 + n;
    } else if (b < rleMax) {
      if (p + 3 > data.length) {
        throw new EngineeringError({
          category: 'ParseError',
          code: 'CT_STREAM_TRUNCATED_RLE',
          message: `Truncated RLE token at offset ${p} in "${filePath || '<buffer>'}".`,
          offendingIds: filePath ? [filePath] : [],
          suggestedFix: 'Verify the .ct file is not corrupted or truncated.',
        });
      }
      const count = ((b & mask) << 8) | data[p + 1];
      assertDecompressedBudget(totalOutBytes, count, filePath);
      totalOutBytes += count;
      if (count <= profile.maxLen && rpos + count <= ringLimit) {
        rpos += count;
        if (rpos > maxFilled) maxFilled = rpos;
      }
      p += 3;
    } else if (b < longMax) {
      if (p + 3 > data.length) {
        throw new EngineeringError({
          category: 'ParseError',
          code: 'CT_STREAM_TRUNCATED_LONG_LZ',
          message: `Truncated long-LZ token at offset ${p} in "${filePath || '<buffer>'}".`,
          offendingIds: filePath ? [filePath] : [],
          suggestedFix: 'Verify the .ct file is not corrupted or truncated.',
        });
      }
      const ref = ((b & mask) << 8) | data[p + 1];
      const len = data[p + 2];
      if (len >= ringLimit) {
        throw new EngineeringError({
          category: 'ParseError',
          code: 'CT_RING_OVERFLOW',
          message: `Long-LZ match length ${len} exceeds ring buffer limit ${ringLimit} at offset ${p} in "${filePath || '<buffer>'}".`,
          offendingIds: filePath ? [filePath] : [],
          suggestedFix: 'Verify the .ct file header and stream are not corrupted.',
        });
      }
      assertDecompressedBudget(totalOutBytes, len, filePath);
      totalOutBytes += len;
      lzTokenCount++;
      const refEnd = ref + len;
      if (refEnd > maxRefEnd) maxRefEnd = refEnd;
      if (refEnd > ringLimit) refWrapReads++;
      if (!wrapped && refEnd > maxFilled) uninitializedReads++;
      if (rpos + len >= ringLimit) {
        rpos = 0;
        wrapped = true;
        maxFilled = ringLimit;
      }
      rpos += len;
      if (rpos > maxFilled) maxFilled = rpos;
      p += 3;
    } else {
      if (p + 2 > data.length) {
        throw new EngineeringError({
          category: 'ParseError',
          code: 'CT_STREAM_TRUNCATED_SHORT_LZ',
          message: `Truncated short-LZ token at offset ${p} in "${filePath || '<buffer>'}".`,
          offendingIds: filePath ? [filePath] : [],
          suggestedFix: 'Verify the .ct file is not corrupted or truncated.',
        });
      }
      const len = (b >> shift) + 1;
      const ref = ((b & mask) << 8) | data[p + 1];
      if (len >= ringLimit) {
        throw new EngineeringError({
          category: 'ParseError',
          code: 'CT_RING_OVERFLOW',
          message: `Short-LZ match length ${len} exceeds ring buffer limit ${ringLimit} at offset ${p} in "${filePath || '<buffer>'}".`,
          offendingIds: filePath ? [filePath] : [],
          suggestedFix: 'Verify the .ct file header and stream are not corrupted.',
        });
      }
      assertDecompressedBudget(totalOutBytes, len, filePath);
      totalOutBytes += len;
      lzTokenCount++;
      const refEnd = ref + len;
      if (refEnd > maxRefEnd) maxRefEnd = refEnd;
      if (refEnd > ringLimit) refWrapReads++;
      if (!wrapped && refEnd > maxFilled) uninitializedReads++;
      if (rpos + len >= ringLimit) {
        rpos = 0;
        wrapped = true;
        maxFilled = ringLimit;
      }
      rpos += len;
      if (rpos > maxFilled) maxFilled = rpos;
      p += 2;
    }
  }

  return {
    ok: refWrapReads === 0 && uninitializedReads === 0,
    refWrapReads,
    uninitializedReads,
    maxRefEnd,
    ringLimit,
    lzTokenCount,
  };
}

export function decodeCtContainer(buffer: Buffer, filePath = ''): DecodedCtContainer {
  if (!isFluidSimCtBuffer(buffer)) {
    throw new EngineeringError({
      category: 'UnsupportedFormatVersion',
      code: 'CT_INVALID_MAGIC',
      message: `File "${filePath || '<buffer>'}" does not start with the Festo FluidSIM Pneumatics .ct signature.`,
      offendingIds: filePath ? [filePath] : [],
      suggestedFix: 'Ensure the file is a valid Festo FluidSIM Pneumatics 4.5 .ct circuit.',
    });
  }

  const split = splitContainerHeaderAndPayload(buffer, filePath);
  if (!split) {
    throw new EngineeringError({
      category: 'ParseError',
      code: 'CT_MISSING_PAYLOAD_MARKER',
      message: `FluidSIM .ct file "${filePath || '<buffer>'}" is missing the payload section boundary marker.`,
      offendingIds: filePath ? [filePath] : [],
      suggestedFix: 'Re-save the circuit from Festo FluidSIM Pneumatics 4.5.',
    });
  }

  const { headerLines, maskedPayload } = split;
  if (headerLines.length < 2) {
    throw new EngineeringError({
      category: 'ParseError',
      code: 'CT_MALFORMED_CONTAINER',
      message: `FluidSIM .ct file "${filePath || '<buffer>'}" has too few container header lines (${headerLines.length}).`,
      offendingIds: filePath ? [filePath] : [],
      suggestedFix: 'Verify the .ct file was not truncated.',
    });
  }

  const { profile, decompressed } = decompressCtPayload(maskedPayload, filePath);
  const fullText = decompressed.toString('latin1');

  const endPreviewMarker = 'ENDPREVIEW\n';
  const endPreviewIdx = fullText.indexOf(endPreviewMarker);
  let cursor = endPreviewIdx >= 0 ? endPreviewIdx + endPreviewMarker.length : 0;
  const previewBlock = decompressed.subarray(0, cursor);

  let fsPreviewBlock: string | undefined;
  let coPreviewBlockB64: string | undefined;
  const previewOrder: Array<'fs' | 'co'> = [];

  while (cursor < decompressed.length) {
    const rest = fullText.slice(cursor, Math.min(fullText.length, cursor + 64));
    if (rest.startsWith('BEGIN_FSPREVIEW\n')) {
      const endFsMarker = 'END_FSPREVIEW\n';
      const endFsIdx = fullText.indexOf(endFsMarker, cursor);
      if (endFsIdx < 0) break;
      const endPos = endFsIdx + endFsMarker.length;
      fsPreviewBlock = fullText.slice(cursor, endPos);
      previewOrder.push('fs');
      cursor = endPos;
      continue;
    }
    if (rest.startsWith('COPREVIEW ')) {
      const lineEnd = fullText.indexOf('\n', cursor);
      if (lineEnd < 0) break;
      const count = Number.parseInt(fullText.slice(cursor + 'COPREVIEW '.length, lineEnd).trim(), 10);
      const searchStart =
        Number.isFinite(count) && count >= 0
          ? Math.min(fullText.length, lineEnd + 1 + count)
          : lineEnd + 1;
      const endCoMarker = 'ENDCOPREVIEW\n';
      let endCoIdx = fullText.indexOf(endCoMarker, searchStart);
      if (endCoIdx < 0) {
        endCoIdx = fullText.indexOf(endCoMarker, lineEnd + 1);
      }
      if (endCoIdx < 0) break;
      const endPos = endCoIdx + endCoMarker.length;
      coPreviewBlockB64 = decompressed.subarray(cursor, endPos).toString('base64');
      previewOrder.push('co');
      cursor = endPos;
      continue;
    }
    break;
  }

  const afterPreview = fullText.slice(cursor);
  const endCtMarker = '\nENDCT\n';
  const endCtIdx = afterPreview.indexOf(endCtMarker);
  let ctBody: string;
  let trailerText: string;
  if (endCtIdx >= 0) {
    ctBody = afterPreview.slice(0, endCtIdx);
    trailerText = afterPreview.slice(endCtIdx + 1); // starts with "ENDCT\n"
  } else if (afterPreview.startsWith('ENDCT\n')) {
    ctBody = '';
    trailerText = afterPreview;
  } else {
    throw new EngineeringError({
      category: 'ParseError',
      code: 'CT_MISSING_ENDCT',
      message: `Decompressed FluidSIM .ct payload in "${filePath || '<buffer>'}" is missing ENDCT section terminator.`,
      offendingIds: filePath ? [filePath] : [],
      suggestedFix: 'Verify the file is a valid Festo FluidSIM Pneumatics 4.5 circuit.',
    });
  }

  return {
    headerLinesB64: headerLines.map((buf) => buf.toString('base64')),
    profile,
    previewBlockB64: previewBlock.toString('base64'),
    ...(fsPreviewBlock !== undefined ? { fsPreviewBlock } : {}),
    ...(coPreviewBlockB64 !== undefined ? { coPreviewBlockB64 } : {}),
    ...(previewOrder.length > 0 ? { previewOrder } : {}),
    ctBody,
    trailerText,
    decompressedByteLength: decompressed.length,
  };
}

export function encodeCtContainer(container: {
  headerLinesB64?: string[];
  profile?: Partial<CtCompressionProfile>;
  previewBlockB64?: string;
  fsPreviewBlock?: string;
  coPreviewBlockB64?: string;
  previewOrder?: Array<'fs' | 'co'>;
  ctBody: string;
  trailerText?: string;
  sheetWidthMm?: number;
  sheetHeightMm?: number;
}): Buffer {
  const sheetW = container.sheetWidthMm ?? 297;
  const sheetH = container.sheetHeightMm ?? 210;
  // DIN A4 Portrait (210x297) must NOT trigger A3 Landscape!
  const isA3 = sheetW > 300 || (sheetW > 220 && sheetH > 220);
  const defaultHexLines = isA3 ? DEFAULT_CT_A3_HEADER_LINES_HEX : DEFAULT_CT_HEADER_LINES_HEX;
  const headerLines =
    container.headerLinesB64 && container.headerLinesB64.length > 0
      ? container.headerLinesB64.map((b64) => Buffer.from(b64, 'base64'))
      : defaultHexLines.map((hex) => Buffer.from(hex, 'hex'));

  const previewBlock =
    container.previewBlockB64 && container.previewBlockB64.length > 0
      ? Buffer.from(container.previewBlockB64, 'base64')
      : buildDefaultPreviewBlock();

  const previewParts: Buffer[] = [previewBlock];
  const order = container.previewOrder ?? ['fs', 'co'];
  let emittedFs = false;
  let emittedCo = false;
  for (const kind of order) {
    if (kind === 'fs' && !emittedFs && container.fsPreviewBlock) {
      previewParts.push(Buffer.from(container.fsPreviewBlock, 'latin1'));
      emittedFs = true;
    } else if (kind === 'co' && !emittedCo && container.coPreviewBlockB64) {
      previewParts.push(Buffer.from(container.coPreviewBlockB64, 'base64'));
      emittedCo = true;
    }
  }
  if (!emittedFs && container.fsPreviewBlock) {
    previewParts.push(Buffer.from(container.fsPreviewBlock, 'latin1'));
  }
  if (!emittedCo && container.coPreviewBlockB64) {
    previewParts.push(Buffer.from(container.coPreviewBlockB64, 'base64'));
  }

  const trailer = container.trailerText ?? 'ENDCT\nBEGINDSD\nENDDSD\nBEGINSYM\nENDSYM\n';
  const bodyPart = container.ctBody.length > 0 ? `${container.ctBody}\n` : '';
  const textTail = Buffer.from(`${bodyPart}${trailer}`, 'latin1');
  const fullPlain = Buffer.concat([...previewParts, textTail]);

  const maskedPayload = compressCtPayload(fullPlain, container.profile);
  const crlf = Buffer.from([0x0d, 0x0a]);
  const parts: Buffer[] = [];
  for (const h of headerLines) {
    parts.push(h, crlf);
  }
  parts.push(maskedPayload);
  return Buffer.concat(parts);
}
