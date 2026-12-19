import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  compressCtPayload,
  decodeCtContainer,
  decompressCtPayload,
  encodeCtContainer,
  verifyCtPayloadLinearBounds,
} from '../codec/ctBinaryCodec';
import { parseCircuitBuffer } from '../codec/ctParser';
import { serializeCircuitDocument } from '../codec/ctSerializer';
import { applyCircuitPatch } from '../authoring/patchEngine';
import { EngineeringError } from '../contracts/errors';

/** Deterministic Mulberry32 PRNG for reproducible fuzzing. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildFuzzPayload(rng: () => number, kind: number): Buffer {
  const len = 1 + Math.floor(rng() * 4800);
  if (kind === 0) {
    // Circuit-like repetitive ASCII with CRLF, tabs, and numbers
    const tokens = [
      'ENDPREVIEW\n',
      'OBJECT 1 2 3 4 5\n',
      'L 0 0 120 0\n',
      'S MARKER S "a0"\n',
      'F P_NOM F 6.0\n',
      'CON 10 11 0\n',
      '       PREVIEW',
      '\r\n',
      '                ',
    ];
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < len) {
      const tok = tokens[Math.floor(rng() * tokens.length)];
      chunks.push(Buffer.from(tok, 'latin1'));
      total += tok.length;
    }
    return Buffer.concat(chunks).subarray(0, len);
  }
  if (kind === 1) {
    // Heavy RLE runs spanning boundary lengths (3, 4, 15, 16, 17, 255, 512, 2048)
    const parts: Buffer[] = [];
    const lens = [3, 4, 15, 16, 17, 64, 127, 128, 255, 512, 2047];
    let total = 0;
    while (total < len) {
      const rl = lens[Math.floor(rng() * lens.length)];
      const byte = Math.floor(rng() * 256);
      parts.push(Buffer.alloc(rl, byte));
      total += rl;
    }
    return Buffer.concat(parts).subarray(0, Math.max(len, 64));
  }
  // High-entropy arbitrary binary (tests literal chunking 127-byte split & accidental 0x0d 0x0a)
  const buf = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    buf[i] = Math.floor(rng() * 256);
  }
  return buf;
}

/** Empirical FluidSIM 4.5 BEGINSYM opcode arity table verified across golden fixtures. */
const EXPECTED_OPCODE_ARITY: Record<number, number> = {
  1: 5,
  3: 6,
  4: 9,
  5: 10,
};

function checkBeginsymOpcodes(trailerText: string, fileName: string): void {
  const start = trailerText.indexOf('BEGINSYM\n');
  if (start < 0) return;
  const end = trailerText.indexOf('\nENDSYM', start);
  const block = end >= 0 ? trailerText.slice(start, end) : trailerText.slice(start);
  const lines = block.split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line === 'BEGINSYM' || line === 'ENDSYM') continue;
    // Primitive instruction lines start with a single opcode integer followed by numeric args
    if (/^[1-5]\s+/.test(line)) {
      const parts = line.split(/\s+/);
      const op = Number(parts[0]);
      if (EXPECTED_OPCODE_ARITY[op] !== undefined) {
        assert.equal(
          parts.length,
          EXPECTED_OPCODE_ARITY[op],
          `${fileName}: BEGINSYM opcode ${op} expected ${EXPECTED_OPCODE_ARITY[op]} tokens, got ${parts.length} in "${line}"`,
        );
      }
    }
  }
}

test('Trust Pyramid Gate 2: LZ compression roundtrip & linear ring-buffer bounds fuzzing (extended + compact)', () => {
  const rng = mulberry32(0xf101d51a);

  // Edge cases: empty, 1 byte, exact literal chunk 127/128, long match > 255
  const edgeCases = [
    Buffer.alloc(0),
    Buffer.from([0x41]),
    Buffer.alloc(127, 0x20),
    Buffer.alloc(128, 0x20),
    Buffer.alloc(2047, 0x55),
    Buffer.alloc(4096, 0x0d),
    Buffer.from('       PREVIEW\r\n'.repeat(120), 'latin1'),
  ];

  for (const extended of [true, false]) {
    for (let i = 0; i < edgeCases.length; i++) {
      const plain = edgeCases[i];
      const compressed = compressCtPayload(plain, { extended });
      const bounds = verifyCtPayloadLinearBounds(compressed, `edge-${extended}-${i}`);
      assert.equal(bounds.ok, true, `Linear bounds violated on edge ${i} (extended=${extended}): ${JSON.stringify(bounds)}`);
      assert.equal(bounds.refWrapReads, 0);
      assert.equal(bounds.uninitializedReads, 0);
      const { decompressed } = decompressCtPayload(compressed, `edge-${extended}-${i}`);
      assert.ok(plain.equals(decompressed), `Byte mismatch on edge ${i} (extended=${extended})`);
    }
  }

  // 180 deterministic fuzz cases across both profiles
  for (let i = 0; i < 180; i++) {
    const extended = i % 2 === 0;
    const plain = buildFuzzPayload(rng, i % 3);
    const compressed = compressCtPayload(plain, { extended });
    const bounds = verifyCtPayloadLinearBounds(compressed, `fuzz-${i}`);
    assert.equal(bounds.ok, true, `Linear bounds violated on fuzz ${i}: ${JSON.stringify(bounds)}`);
    assert.equal(bounds.refWrapReads, 0);
    assert.equal(bounds.uninitializedReads, 0);
    const { decompressed } = decompressCtPayload(compressed, `fuzz-${i}`);
    assert.ok(plain.equals(decompressed), `Byte mismatch on fuzz ${i} (extended=${extended}, len=${plain.length})`);
  }
});

test('Trust Pyramid Gate 2: corrupted/truncated .ct payloads fail cleanly with EngineeringError', () => {
  const rng = mulberry32(0xc0ffee01);
  const sampleBody = 'ENDPREVIEW\nOBJECT 1\nENDCT\nBEGINDSD\nENDDSD\nBEGINSYM\nENDSYM\n';
  const validContainer = encodeCtContainer({ ctBody: sampleBody });
  const validCompressed = compressCtPayload(Buffer.from(sampleBody, 'latin1'));

  // Truncate compressed stream at 40 distinct offsets:
  // mid-token cuts MUST throw EngineeringError; exact token-boundary cuts MUST decode strictly shorter (never crash or corrupt).
  let midTokenThrows = 0;
  for (let i = 0; i < 40; i++) {
    const cut = Math.floor(rng() * (validCompressed.length - 1));
    const truncated = validCompressed.subarray(0, cut);
    try {
      const res = decompressCtPayload(truncated, `trunc-${cut}`);
      assert.ok(
        res.decompressed.length < sampleBody.length,
        `Truncation at ${cut}/${validCompressed.length} unexpectedly decoded full/overflow length ${res.decompressed.length}`,
      );
    } catch (err) {
      midTokenThrows++;
      assert.ok(err instanceof EngineeringError, `Expected EngineeringError on cut=${cut}, got ${err}`);
    }
  }
  assert.ok(midTokenThrows > 10, `Expected mid-token truncations to throw EngineeringError (saw ${midTokenThrows})`);

  // Flip magic header bytes -> must reject cleanly
  const badMagic = Buffer.from(validContainer);
  badMagic[0] ^= 0xff;
  assert.throws(() => decodeCtContainer(badMagic, 'bad-magic.ct'), EngineeringError);

  // Truncated container -> must reject cleanly
  assert.throws(() => decodeCtContainer(validContainer.subarray(0, 12), 'short.ct'), EngineeringError);

  // verifyCtPayloadLinearBounds MUST reject truncated tokens (not silently return ok:true)
  const truncLitHdr = Buffer.from('010000000e00000810000b009a003000', 'hex');
  const truncLit = Buffer.concat([truncLitHdr, Buffer.from([0x85, 0x41])]);
  for (let i = 0; i < truncLit.length; i++) truncLit[i] ^= 0x9a;
  assert.throws(
    () => verifyCtPayloadLinearBounds(truncLit, 'trunc-lit.ct'),
    (err: unknown) => err instanceof EngineeringError && err.code === 'CT_STREAM_TRUNCATED_LITERAL',
  );
  const truncRle = Buffer.concat([truncLitHdr, Buffer.from([0x00, 0x10])]);
  for (let i = 0; i < truncRle.length; i++) truncRle[i] ^= 0x9a;
  assert.throws(
    () => verifyCtPayloadLinearBounds(truncRle, 'trunc-rle.ct'),
    (err: unknown) => err instanceof EngineeringError && err.code === 'CT_STREAM_TRUNCATED_RLE',
  );

  // Crafted RLE zip bomb (15 KB -> >10 MB) MUST be rejected cleanly before OOM
  const bombTokens = Buffer.alloc(5000 * 3);
  for (let i = 0; i < 5000; i++) {
    bombTokens[i * 3] = 0x07;
    bombTokens[i * 3 + 1] = 0xff;
    bombTokens[i * 3 + 2] = 0x41;
  }
  const zipBomb = Buffer.concat([truncLitHdr, bombTokens]);
  for (let i = 0; i < zipBomb.length; i++) zipBomb[i] ^= 0x9a;
  assert.throws(
    () => decompressCtPayload(zipBomb, 'bomb.ct'),
    (err: unknown) => err instanceof EngineeringError && err.code === 'CT_DECOMPRESSED_SIZE_LIMIT',
  );
  assert.throws(
    () => verifyCtPayloadLinearBounds(zipBomb, 'bomb.ct'),
    (err: unknown) => err instanceof EngineeringError && err.code === 'CT_DECOMPRESSED_SIZE_LIMIT',
  );

  // Crafted small-window (W=64) header with oversized long-LZ len=200 MUST throw CT_RING_OVERFLOW
  const smallWinHdr = Buffer.from('01000000000040001000080000000000', 'hex');
  // With shift = indexBits - 8 = 0: rleMax=1, longMax=2 -> byte 0x01 is long-LZ
  const ringOverflow = Buffer.concat([smallWinHdr, Buffer.from([0x01, 0x00, 200])]);
  for (let i = 0; i < ringOverflow.length; i++) ringOverflow[i] ^= 0x9a;
  assert.throws(
    () => decompressCtPayload(ringOverflow, 'ring-overflow.ct'),
    (err: unknown) => err instanceof EngineeringError && err.code === 'CT_RING_OVERFLOW',
  );
  assert.throws(
    () => verifyCtPayloadLinearBounds(ringOverflow, 'ring-overflow.ct'),
    (err: unknown) => err instanceof EngineeringError && err.code === 'CT_RING_OVERFLOW',
  );
});

test('Trust Pyramid Gate 2: golden .ct fixtures pass linear bounds, BEGINSYM opcode arity, and preserve previews on patch', () => {
  const goldenDir = path.join(process.cwd(), 'fixtures', 'golden');
  const files = fs.readdirSync(goldenDir).filter((f) => f.endsWith('.ct')).sort();
  assert.ok(files.length >= 6, `Expected >=6 golden .ct fixtures, found ${files.length}`);

  for (const file of files) {
    const raw = fs.readFileSync(path.join(goldenDir, file));
    const decoded = decodeCtContainer(raw, file);
    const bounds = verifyCtPayloadLinearBounds(raw, file);
    // Real Festo FluidSIM 4.5 golden files strictly obey linear ring bounds (refWrapReads === 0).
    // Note: Festo's original C++ encoder pre-zeros the ring buffer (1..5 zero-ref reads before wrap),
    // while our encoder enforces the stricter invariant uninitializedReads === 0 on re-encoded output below.
    assert.equal(bounds.refWrapReads, 0, `${file} had refWrapReads=${bounds.refWrapReads}`);
    assert.ok(bounds.maxRefEnd <= bounds.ringLimit, `${file} exceeded ringLimit`);
    checkBeginsymOpcodes(decoded.trailerText, file);

    // Parse -> patch benign label/note -> re-serialize -> verify preview blocks preserved verbatim
    const parsed = parseCircuitBuffer(raw, file);
    const target = parsed.document.components.find((c) => c.type === 'air_source') ?? parsed.document.components[0];
    if (target) {
      const patched = applyCircuitPatch(parsed.document, [
        { op: 'set_label', componentId: target.id, label: target.label ?? 'FUZZ_CHK' },
      ]).document;
      const reencoded = serializeCircuitDocument(patched, { format: 'fluidsim-4.5-ct' });
      const redecoded = decodeCtContainer(reencoded, `patched-${file}`);
      assert.equal(
        redecoded.previewBlockB64,
        decoded.previewBlockB64,
        `${file}: WMF previewBlockB64 mutated after patching`,
      );
      if (decoded.fsPreviewBlock !== undefined) {
        assert.equal(
          redecoded.fsPreviewBlock,
          decoded.fsPreviewBlock,
          `${file}: BEGIN_FSPREVIEW block mutated after patching`,
        );
      }
      const reBounds = verifyCtPayloadLinearBounds(reencoded, `patched-${file}`);
      assert.equal(reBounds.ok, true, `${file}: patched output failed linear LZ bounds`);
    }
  }
});
