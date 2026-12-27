import type { CircuitDocument, ComponentNode } from '../core/circuit';
import { EngineeringError } from '../core/errors';
import { normalizeCircuitTopology } from '../ir/lowerTopology';
import type { PreservedCtSections } from './ctAst';
import { parseCircuitBuffer } from './ctParser';

export interface RoundtripCheckResult {
  passed: boolean;
  componentCount: number;
  connectionCount: number;
  preservedRawAst: boolean;
  summary?: string;
}

function endpointPairKey(fromId: string, fromPort: string, toId: string, toPort: string): string {
  const a = `${fromId}:${fromPort}`;
  const b = `${toId}:${toPort}`;
  return a < b ? `${a}<->${b}` : `${b}<->${a}`;
}

function checkRawAstPreserved(expected: CircuitDocument, reparsed: CircuitDocument): boolean {
  if (expected.rawAst === undefined) {
    return true;
  }

  const expSec = expected.rawAst.preservedSections as Partial<PreservedCtSections> | undefined;
  const repSec = reparsed.rawAst?.preservedSections as Partial<PreservedCtSections> | undefined;

  if (expSec?.kind === 'fluidsim-4.5-ct') {
    if (!repSec || repSec.kind !== 'fluidsim-4.5-ct') {
      return false;
    }
    if (!Array.isArray(repSec.headerLinesB64) || repSec.headerLinesB64.length < 3) {
      return false;
    }
    if (expSec.previewBlockB64 && repSec.previewBlockB64 !== expSec.previewBlockB64) {
      return false;
    }
    if (expSec.fsPreviewBlock && repSec.fsPreviewBlock !== expSec.fsPreviewBlock) {
      return false;
    }
    if (expSec.coPreviewBlockB64 && repSec.coPreviewBlockB64 !== expSec.coPreviewBlockB64) {
      return false;
    }
    if (expSec.preservedDsdBlock && repSec.preservedDsdBlock !== expSec.preservedDsdBlock) {
      return false;
    }
    if (
      expSec.preservedDecorativeObjects &&
      expSec.preservedDecorativeObjects.length > 0 &&
      (!repSec.preservedDecorativeObjects ||
        repSec.preservedDecorativeObjects.length < expSec.preservedDecorativeObjects.length)
    ) {
      return false;
    }
    return true;
  }

  return reparsed.rawAst !== undefined;
}

function checkKeyParametersPreserved(
  expComp: ComponentNode,
  repComp: ComponentNode,
  filePath: string,
): void {
  if (expComp.type === 'valve_2_2' || expComp.type === 'valve_3_2') {
    const expNo = expComp.params.normallyOpen === true || expComp.params.normalState === 'NO';
    const repNo = repComp.params.normallyOpen === true || repComp.params.normalState === 'NO';
    if (expNo !== repNo) {
      throw new EngineeringError({
        category: 'PostconditionFailed',
        code: 'ROUNDTRIP_PARAM_MISMATCH',
        message: `Roundtrip changed NO/NC state on "${expComp.id}" (${expComp.type}) in "${filePath}" (${expNo} -> ${repNo}).`,
        offendingIds: [expComp.id],
        suggestedFix: 'Ensure ctImport and ctEmit preserve normallyOpen/normalState symmetry.',
      });
    }
  }

  if (expComp.type === 'valve_5_3') {
    const normCenter = (v: unknown): string => {
      const s = String(v ?? 'closed').toLowerCase();
      return s === 'exhausted' || s === 'open_exhaust' ? 'exhaust' : s;
    };
    const expC = normCenter(expComp.params.centerType);
    const repC = normCenter(repComp.params.centerType);
    if (expC !== repC) {
      throw new EngineeringError({
        category: 'PostconditionFailed',
        code: 'ROUNDTRIP_PARAM_MISMATCH',
        message: `Roundtrip changed valve_5_3 centerType on "${expComp.id}" in "${filePath}" (${expC} -> ${repC}).`,
        offendingIds: [expComp.id],
        suggestedFix: 'Preserve valve_5_3 centerType across .ct serialization.',
      });
    }
  }

  if (expComp.type === 'indicator_lamp') {
    const expCol = String(expComp.params.color ?? 'green').toLowerCase();
    const repCol = String(repComp.params.color ?? 'green').toLowerCase();
    if (expCol !== repCol) {
      throw new EngineeringError({
        category: 'PostconditionFailed',
        code: 'ROUNDTRIP_PARAM_MISMATCH',
        message: `Roundtrip altered indicator_lamp "${expComp.id}" color in "${filePath}" (${expCol} -> ${repCol}).`,
        offendingIds: [expComp.id],
        suggestedFix: 'Use symmetric Windows BGR sig_color mapping between ctEmit and ctImport.',
      });
    }
  }
}

export function verifyCodecRoundtrip(
  expected: CircuitDocument,
  serializedBytes: Buffer,
  filePath = '<memory>',
): RoundtripCheckResult {
  const { document: reparsed, format } = parseCircuitBuffer(serializedBytes, filePath);

  // `.ct` serialization flattens `nets[]` and expands `portTerminators`, whereas `.fsim.json` preserves them verbatim
  const comparisonExpected =
    format === 'fluidsim-4.5-ct'
      ? normalizeCircuitTopology(expected, { expandTerminators: true, expandNets: true, preserveNetsOnDocument: false }).document
      : expected;

  if (reparsed.components.length !== comparisonExpected.components.length) {
    throw new EngineeringError({
      category: 'PostconditionFailed',
      code: 'ROUNDTRIP_COMPONENT_COUNT_MISMATCH',
      message: `Roundtrip verification failed on "${filePath}": expected ${comparisonExpected.components.length} components, got ${reparsed.components.length}.`,
      offendingIds: [filePath],
      suggestedFix: 'Inspect parser/serializer normalization so no components are dropped or duplicated.',
    });
  }

  if (reparsed.connections.length !== comparisonExpected.connections.length) {
    throw new EngineeringError({
      category: 'PostconditionFailed',
      code: 'ROUNDTRIP_CONNECTION_COUNT_MISMATCH',
      message: `Roundtrip verification failed on "${filePath}": expected ${comparisonExpected.connections.length} connections, got ${reparsed.connections.length}.`,
      offendingIds: [filePath],
      suggestedFix: 'Ensure all connections and port mappings survive serialization intact.',
    });
  }

  const repCompById = new Map(reparsed.components.map((c) => [c.id, c]));
  for (const expComp of comparisonExpected.components) {
    const repComp = repCompById.get(expComp.id);
    if (!repComp) {
      throw new EngineeringError({
        category: 'PostconditionFailed',
        code: 'ROUNDTRIP_COMPONENT_ID_MISMATCH',
        message: `Roundtrip verification failed on "${filePath}": component ID "${expComp.id}" missing after re-parse.`,
        offendingIds: [expComp.id],
        suggestedFix: 'Preserve component IDs across serialization.',
      });
    }
    if (repComp.type !== expComp.type) {
      throw new EngineeringError({
        category: 'PostconditionFailed',
        code: 'ROUNDTRIP_COMPONENT_TYPE_MISMATCH',
        message: `Roundtrip verification failed on "${filePath}": component "${expComp.id}" mutated type from "${expComp.type}" to "${repComp.type}".`,
        offendingIds: [expComp.id],
        suggestedFix: 'Preserve canonical component type mapping on roundtrip.',
      });
    }
    if ((expComp.label ?? '') !== (repComp.label ?? '')) {
      throw new EngineeringError({
        category: 'PostconditionFailed',
        code: 'ROUNDTRIP_COMPONENT_LABEL_MISMATCH',
        message: `Roundtrip verification failed on "${filePath}": component "${expComp.id}" changed label "${expComp.label ?? ''}" -> "${repComp.label ?? ''}".`,
        offendingIds: [expComp.id],
        suggestedFix: 'Preserve component labels safely across .ct serialization.',
      });
    }
    checkKeyParametersPreserved(expComp, repComp, filePath);
  }

  const repPairs = new Set<string>(
    reparsed.connections.map((e) =>
      endpointPairKey(e.from.componentId, e.from.port, e.to.componentId, e.to.port),
    ),
  );
  for (const expEdge of comparisonExpected.connections) {
    const k = endpointPairKey(
      expEdge.from.componentId,
      expEdge.from.port,
      expEdge.to.componentId,
      expEdge.to.port,
    );
    if (!repPairs.has(k)) {
      throw new EngineeringError({
        category: 'PostconditionFailed',
        code: 'ROUNDTRIP_CONNECTION_ENDPOINT_MISMATCH',
        message: `Roundtrip verification failed on "${filePath}": logical connection ${k} (${expEdge.id}) lost or port-swapped.`,
        offendingIds: [expEdge.id],
        suggestedFix: 'Ensure ctImport and ctEmit share identical port/gate numbering.',
      });
    }
  }

  const preservedRawAst = checkRawAstPreserved(expected, reparsed);
  if (expected.rawAst !== undefined && !preservedRawAst) {
    throw new EngineeringError({
      category: 'PostconditionFailed',
      code: 'ROUNDTRIP_RAW_AST_LOST',
      message: `Roundtrip verification failed on "${filePath}": preserved raw FluidSIM sections/BEGINDSD/decorative objects were dropped.`,
      offendingIds: [filePath],
      suggestedFix: 'Preserve rawAst header, previews, BEGINDSD, and decorative objects on roundtrip.',
    });
  }

  return {
    passed: true,
    componentCount: reparsed.components.length,
    connectionCount: reparsed.connections.length,
    preservedRawAst,
    summary: 'OK',
  };
}
