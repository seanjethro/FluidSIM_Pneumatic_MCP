import type { CircuitDocument } from '../core/circuit';
import { serializeIrJsonDocument } from '../ir/irJsonCodec';
import { encodeCtContainer } from './ctBinaryCodec';
import { serializeDocumentToCtContainer } from './ctEmit';

export interface SerializeOptions {
  format?: 'fluidsim-4.5-ct' | 'fsim-ir-json';
  targetPath?: string;
}

export function serializeCircuitDocument(
  doc: CircuitDocument,
  options?: SerializeOptions,
): Buffer {
  const targetPath = options?.targetPath?.toLowerCase() ?? '';
  const targetFormat =
    options?.format ??
    (targetPath.endsWith('.ct')
      ? 'fluidsim-4.5-ct'
      : targetPath.endsWith('.fsim.json') || targetPath.endsWith('.json')
        ? 'fsim-ir-json'
        : doc.metadata.format);

  if (targetFormat === 'fsim-ir-json') {
    return serializeIrJsonDocument(doc);
  }

  const ctData = serializeDocumentToCtContainer(doc);
  return encodeCtContainer({
    headerLinesB64: ctData.headerLinesB64,
    profile: ctData.profile,
    previewBlockB64: ctData.previewBlockB64,
    fsPreviewBlock: ctData.fsPreviewBlock,
    coPreviewBlockB64: ctData.coPreviewBlockB64,
    previewOrder: ctData.previewOrder,
    ctBody: ctData.ctBody,
    trailerText: ctData.trailerText,
    sheetWidthMm: doc.metadata.sheetWidthMm,
    sheetHeightMm: doc.metadata.sheetHeightMm,
  });
}
