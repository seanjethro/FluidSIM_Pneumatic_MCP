import fs from 'node:fs';
import path from 'node:path';
import { EngineeringError } from '../core/errors';
import { isSupportedIrSchemaVersion } from '../ir/irJsonCodec';
import { isFluidSimCtBuffer } from './ctBinaryCodec';

export type DetectedFormat =
  | 'fluidsim-4.5-ct'
  | 'fsim-ir-json'
  | 'unknown';

export interface DetectionResult {
  format: DetectedFormat;
  detectedVersion: string;
  confidence: number;
  reason: string;
  byteLength: number;
  magicHex: string;
  isGoldenFixture: boolean;
}

export const REQUIRED_GOLDEN_FIXTURES = [
  '01_direct_indirect_cylinders.ct',
  '02_speed_control_throttle.ct',
  '03_pneumatic_abba_sequence.ct',
  '04_electro_pneumatic_abba.ct',
  '05_timer_counter_electro.ct',
  '06_electrical_latch_legacy.ct',
] as const;

export function getGoldenFixtureStatus(repoRoot = process.cwd()): {
  present: string[];
  missing: string[];
  readyForPhase1: boolean;
} {
  const goldenDir = path.resolve(repoRoot, 'fixtures', 'golden');
  const present: string[] = [];
  const missing: string[] = [];

  for (const name of REQUIRED_GOLDEN_FIXTURES) {
    const full = path.join(goldenDir, name);
    if (fs.existsSync(full) && fs.statSync(full).size > 0) {
      present.push(name);
    } else {
      missing.push(name);
    }
  }

  return {
    present,
    missing,
    readyForPhase1: missing.length === 0,
  };
}

export function detectCircuitFormat(buffer: Buffer, filePath = ''): DetectionResult {
  const byteLength = buffer.length;
  const magicHex = buffer.subarray(0, 16).toString('hex');

  if (byteLength === 0) {
    throw new EngineeringError({
      category: 'ParseError',
      code: 'EMPTY_FILE',
      message: `Circuit file "${filePath || '<buffer>'}" is empty (0 bytes).`,
      offendingIds: filePath ? [filePath] : [],
      suggestedFix: 'Create a valid circuit using circuit_create before validating or opening.',
    });
  }

  // Reject ZIP/OPC containers explicitly (e.g., newer FluidSIM 5/6 or corrupted exports)
  if (buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04) {
    throw new EngineeringError({
      category: 'UnsupportedFormatVersion',
      code: 'UNSUPPORTED_ZIP_CONTAINER',
      message: `File "${filePath || '<buffer>'}" appears to be a ZIP-based container rather than FluidSIM Pneumatics 4.5 .ct.`,
      offendingIds: filePath ? [filePath] : [],
      suggestedFix: 'Export or save the circuit as Festo FluidSIM Pneumatics 4.5 (.ct) or convert to canonical .fsim.json.',
    });
  }

  if (isFluidSimCtBuffer(buffer)) {
    const isGolden = REQUIRED_GOLDEN_FIXTURES.some((g) => filePath.endsWith(g));
    return {
      format: 'fluidsim-4.5-ct',
      detectedVersion: '4.5',
      confidence: 1.0,
      reason: 'Matched Festo FluidSIM 4.x/4.5 XOR-obfuscated container magic & stream marker.',
      byteLength,
      magicHex,
      isGoldenFixture: isGolden,
    };
  }

  const trimmed = buffer.toString('utf8').trimStart();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        schemaVersion?: unknown;
        fluidsimVersion?: unknown;
        components?: unknown;
      };
      if (parsed && isSupportedIrSchemaVersion(parsed.schemaVersion) && Array.isArray(parsed.components)) {
        return {
          format: 'fsim-ir-json',
          detectedVersion: typeof parsed.fluidsimVersion === 'string' ? parsed.fluidsimVersion : '4.5',
          confidence: 1.0,
          reason: `Matched FluidSIM-MCP Canonical IR v${String(parsed.schemaVersion)} JSON document.`,
          byteLength,
          magicHex,
          isGoldenFixture: false,
        };
      }
    } catch {
      throw new EngineeringError({
        category: 'ParseError',
        code: 'MALFORMED_JSON_IR',
        message: `File "${filePath || '<buffer>'}" starts with "{" but is not valid JSON.`,
        offendingIds: filePath ? [filePath] : [],
        suggestedFix: 'Repair JSON syntax or regenerate the file cleanly with circuit_create.',
      });
    }
  }

  if (trimmed.startsWith('<?xml') || trimmed.startsWith('<FluidSIM')) {
    throw new EngineeringError({
      category: 'UnsupportedFormatVersion',
      code: 'UNSUPPORTED_XML_FORMAT',
      message: `File "${filePath || '<buffer>'}" is an XML-based circuit format unsupported by FluidSIM Pneumatics 4.5.`,
      offendingIds: filePath ? [filePath] : [],
      suggestedFix: 'Use native FluidSIM Pneumatics 4.5 binary .ct or canonical .fsim.json.',
    });
  }

  throw new EngineeringError({
    category: 'UnsupportedFormatVersion',
    code: 'UNRECOGNIZED_CIRCUIT_FORMAT',
    message: `File "${filePath || '<buffer>'}" (magic: ${magicHex}) is not a recognized FluidSIM 4.5 .ct or .fsim.json circuit.`,
    offendingIds: filePath ? [filePath] : [],
    suggestedFix: 'Verify file integrity or open an authentic Festo FluidSIM Pneumatics 4.5 .ct circuit.',
  });
}
