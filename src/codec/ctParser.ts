import type { CircuitDocument } from '../core/circuit';
import { EngineeringError } from '../core/errors';
import { parseIrJsonDocument } from '../ir/irJsonCodec';
import { decodeCtContainer } from './ctBinaryCodec';
import { detectCircuitFormat } from './ctDetector';
import { parseCtContainerToDocument } from './ctImport';

export interface ParseCircuitResult {
  document: CircuitDocument;
  format: 'fluidsim-4.5-ct' | 'fsim-ir-json';
}

export function parseCircuitBuffer(buffer: Buffer, filePath = ''): ParseCircuitResult {
  const detection = detectCircuitFormat(buffer, filePath);

  if (detection.format === 'fluidsim-4.5-ct') {
    const container = decodeCtContainer(buffer, filePath);
    const document = parseCtContainerToDocument(container, filePath);
    return { document, format: 'fluidsim-4.5-ct' };
  }

  if (detection.format === 'fsim-ir-json') {
    const raw = JSON.parse(buffer.toString('utf8')) as unknown;
    const document = parseIrJsonDocument(raw, filePath);
    return { document, format: 'fsim-ir-json' };
  }

  throw new EngineeringError({
    category: 'UnsupportedFormatVersion',
    code: 'UNSUPPORTED_FORMAT',
    message: `Unsupported circuit format in "${filePath || '<buffer>'}".`,
    offendingIds: filePath ? [filePath] : [],
    suggestedFix: 'Pass a valid Festo FluidSIM 4.5 .ct file or canonical .fsim.json circuit document.',
  });
}
