/**
 * Patch Application Workflow (FluidSIM-MCP v3, Level 6).
 *
 * Combines Level 2 `applyCircuitPatchPure` (IR-only mutations & preflight checks)
 * with Level 4 `autoLayoutCircuit` (incremental layout + routing).
 */

import type { CircuitDocument, CircuitPatchOp } from '../core/circuit';
import { applyCircuitPatchPure, type PatchApplySummary } from '../ir/patchEngine';
import { autoLayoutCircuit } from '../layout/layoutRouter';

export type CircuitPatchResult = PatchApplySummary;

export function applyCircuitPatch(
  doc: CircuitDocument,
  ops: CircuitPatchOp[],
  options?: { autoLayout?: boolean },
): CircuitPatchResult {
  const result = applyCircuitPatchPure(doc, ops);
  if (options?.autoLayout === false) {
    return result;
  }
  return {
    ...result,
    document: autoLayoutCircuit(result.document, { incremental: true, skipRouting: false }),
  };
}
