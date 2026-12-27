/**
 * Postcondition Verifier for Written Circuit Artifacts (FluidSIM-MCP v3, Level 6).
 *
 * Strictly imports Levels 0–5 (`core/`, `codec/`, `simulator/`, `safety/`).
 * Inspects on-disk `.ct` / `.fsim.json` bytes for lossless codec roundtrip invariants,
 * static engineering validation, FluidSIM 4.5 F6 visual/wire geometry invariants, and
 * F9 solver state-machine invariants (`CV_ID`, `VALUECLASS`, `POS`, `PILOT_L/R`, 3-gate junctions).
 */

import type { CircuitDocument } from '../core/circuit';
import { EngineeringError } from '../core/errors';
import type { StaticValidationFinding, StaticValidationReport } from '../core/simulation';
import { decodeCtContainer, isFluidSimCtBuffer } from '../codec/ctBinaryCodec';
import { verifyCtVisualLayoutInvariants } from '../codec/ctInvariants';
import { parseCircuitBuffer } from '../codec/ctParser';
import { verifyCodecRoundtrip } from '../codec/ctRoundtripGuard';
import type { WorkspaceGuard } from '../safety/workspaceGuard';
import { validateCircuitStatic } from '../simulator/validator';

export interface PostconditionResult {
  passed: boolean;
  roundtripPassed: boolean;
  visualLayoutOk: boolean;
  f9SolverOk: boolean;
  validation: StaticValidationReport;
  reparsedDocument: CircuitDocument;
  roundtripSummary?: string;
}

export function collectCtVisualFindings(
  diskBytes: Buffer,
  sheetWidthMm?: number,
  sheetHeightMm?: number,
): { ok: boolean; f9SolverOk: boolean; findings: StaticValidationFinding[] } {
  if (!isFluidSimCtBuffer(diskBytes)) {
    return { ok: true, f9SolverOk: true, findings: [] };
  }
  const dec = decodeCtContainer(diskBytes);
  const report = verifyCtVisualLayoutInvariants(dec.ctBody, dec.trailerText, {
    sheetWidthMm,
    sheetHeightMm,
  });
  const findings: StaticValidationFinding[] = [];
  const wg = report.wireGeometry;

  if (!report.f9Solver.ok) {
    for (const ve of report.f9Solver.valveErrors) {
      findings.push({
        severity: 'error',
        category: 'InvalidTopology',
        code: 'CT_F9_VALVE_SOLVER_DEFECT',
        message: `FluidSIM 4.5 F9 solver invariant violation on ${ve.cls}#O${ve.objId}: ${ve.reason}`,
        offendingIds: [`${ve.cls}#O${ve.objId}`],
        suggestedFix: 'Re-compile valve via v3 FluidSIM 4.5 valve compiler.',
      });
    }
    for (const je of report.f9Solver.junctionErrors) {
      findings.push({
        severity: 'error',
        category: 'InvalidTopology',
        code: 'CT_F9_JUNCTION_GATE_DEFECT',
        message: `FluidSIM 4.5 junction invariant violation on ${je.cls}#O${je.objId} (${je.gateCount} gates): ${je.reason}`,
        offendingIds: [`${je.cls}#O${je.objId}`],
        suggestedFix: 'Ensure PTriconnection/ETriconnection has 3 gates (or 4 genuinely wired gates) with zero hidden S state INT 4 gates.',
      });
    }
  }

  if (report.missingSymbols.length > 0 || report.missingDxfPrimList.length > 0) {
    findings.push({
      severity: 'error',
      category: 'InvalidTopology',
      code: 'CT_MISSING_DXF_SYMBOL',
      message: `${report.missingSymbols.length} dangling SYM references and ${report.missingDxfPrimList.length} components missing dxf_prim_list.`,
      offendingIds: [
        ...report.missingSymbols.map((m) => `${m.cls}#O${m.objId}`),
        ...report.missingDxfPrimList.map((m) => `${m.cls}#O${m.objId}`),
      ],
      suggestedFix: 'Re-serialize through CtSymbolAllocator to populate BEGINSYM blocks.',
    });
  }

  if (report.formatErrors.length > 0) {
    findings.push({
      severity: 'error',
      category: 'PostconditionFailed',
      code: 'CT_FORMAT_INVARIANT_FAILED',
      message: `FluidSIM 4.5 text format violation(s): ${report.formatErrors.slice(0, 3).join('; ')}`,
      offendingIds: [],
      suggestedFix: 'Ensure all emitted objects use verified FluidSIM 4.5 enum classes and positive coordinates.',
    });
  }

  if (wg.outOfBoundsObjects.length > 0 || wg.outOfBoundsSegments > 0) {
    findings.push({
      severity: 'warning',
      category: 'InvalidTopology',
      code: 'CT_OBJECTS_OUTSIDE_DRAWING_AREA',
      message: `${wg.outOfBoundsObjects.length} objects and ${wg.outOfBoundsSegments} wire segments lie outside the FluidSIM drawing area.`,
      offendingIds: wg.outOfBoundsObjects.map((o) => `${o.cls}#O${o.objId}`),
      suggestedFix: 'Run circuit_auto_layout to re-route cleanly inside sheet bounds.',
    });
  }
  if (wg.wireThroughBodyHits > 0) {
    findings.push({
      severity: 'warning',
      category: 'InvalidTopology',
      code: 'CT_LINES_THROUGH_COMPONENTS',
      message: `${wg.wireThroughBodyHits} wire segments pass through component bodies.`,
      offendingIds: wg.details.filter((d) => d.includes('intersects interior')),
      suggestedFix: 'Run circuit_auto_layout to re-route cleanly around component bodies.',
    });
  }
  if (wg.lineThroughPortHits > 0) {
    findings.push({
      severity: 'warning',
      category: 'InvalidTopology',
      code: 'CT_LINES_THROUGH_CONNECTIONS',
      message: `${wg.lineThroughPortHits} wire segments pass through non-endpoint connection ports.`,
      offendingIds: [],
      suggestedFix: 'Run circuit_auto_layout to re-route cleanly.',
    });
  }
  if (wg.wireOverlaps > 0) {
    findings.push({
      severity: 'warning',
      category: 'InvalidTopology',
      code: 'CT_SUPERIMPOSED_LINES',
      message: `${wg.wireOverlaps} pairs of wire segments are superimposed.`,
      offendingIds: [],
      suggestedFix: 'Run circuit_auto_layout to re-route cleanly on distinct tracks.',
    });
  }
  if (report.overlaps.length > 0) {
    findings.push({
      severity: 'warning',
      category: 'InvalidTopology',
      code: 'CT_OBJECT_OVERLAP',
      message: `${report.overlaps.length} non-port object bounding boxes overlap.`,
      offendingIds: report.overlaps.map((o) => `${o.a}<->${o.b}`),
      suggestedFix: 'Run circuit_auto_layout to resolve component overlaps.',
    });
  }

  return { ok: report.ok, f9SolverOk: report.f9Solver.ok, findings };
}

export function verifyWrittenCircuitPostcondition(
  guard: WorkspaceGuard,
  relativePath: string,
  expectedDoc: CircuitDocument,
): PostconditionResult {
  const diskBytes = guard.readFileBuffer(relativePath);
  const roundtrip = verifyCodecRoundtrip(expectedDoc, diskBytes, relativePath);
  const { document: reparsedDocument } = parseCircuitBuffer(diskBytes, relativePath);
  const baseValidation = validateCircuitStatic(reparsedDocument);
  const visual = collectCtVisualFindings(
    diskBytes,
    reparsedDocument.metadata.sheetWidthMm,
    reparsedDocument.metadata.sheetHeightMm,
  );
  const findings = [...baseValidation.findings, ...visual.findings];
  const errorCount = findings.filter((f) => f.severity === 'error').length;
  const validation: StaticValidationReport = {
    valid: errorCount === 0,
    errorCount,
    warningCount: findings.filter((f) => f.severity === 'warning').length,
    findings,
  };

  return {
    passed: roundtrip.passed && visual.ok && visual.f9SolverOk,
    roundtripPassed: roundtrip.passed,
    visualLayoutOk: visual.ok,
    f9SolverOk: visual.f9SolverOk,
    validation,
    reparsedDocument,
    roundtripSummary: roundtrip.summary,
  };
}

export function assertPostconditionPassed(
  result: PostconditionResult,
  relativePath: string,
): void {
  if (result.passed) return;

  const visualCodes = new Set([
    'CT_F9_VALVE_SOLVER_DEFECT',
    'CT_F9_JUNCTION_GATE_DEFECT',
    'CT_MISSING_DXF_SYMBOL',
    'CT_FORMAT_INVARIANT_FAILED',
    'CT_OBJECTS_OUTSIDE_DRAWING_AREA',
    'CT_LINES_THROUGH_COMPONENTS',
    'CT_LINES_THROUGH_CONNECTIONS',
    'CT_SUPERIMPOSED_LINES',
    'CT_OBJECT_OVERLAP',
  ]);
  const failedFindings = result.validation.findings.filter(
    (f) => f.severity === 'error' || visualCodes.has(f.code),
  );
  const reasons: string[] = [];
  if (!result.roundtripPassed && result.roundtripSummary) {
    reasons.push(result.roundtripSummary);
  }
  if (!result.f9SolverOk) reasons.push('F9 solver invariants failed');
  if (!result.visualLayoutOk) reasons.push('F6 visual/wire geometry invariants failed');
  for (const f of failedFindings.slice(0, 4)) {
    reasons.push(`[${f.code}] ${f.message}`);
  }

  throw new EngineeringError({
    category: 'PostconditionFailed',
    code: 'POSTCONDITION_FAILED',
    message: `Write postcondition verification failed on "${relativePath}" (changes rolled back): ${reasons.join(' | ')}`,
    offendingIds: failedFindings.flatMap((f) => f.offendingIds).slice(0, 16),
    suggestedFix:
      'Fix overlapping layout, out-of-bounds placement, or FluidSIM 4.5 F6/F9 defects (or run circuit_auto_layout) and retry.',
  });
}
