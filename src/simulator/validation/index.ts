import type { CircuitDocument } from '../../core/circuit';
import type { StaticValidationFinding, StaticValidationReport } from '../../core/simulation';
import { normalizeCircuitTopology } from '../../ir/lowerTopology';
import {
  validateComponentsAndParameters,
  validateConnectionsAndGraph,
  validateCrossReferencesAndElectrical,
  validatePneumaticRules,
} from './rules';

export function validateCircuitStatic(
  rawDoc: CircuitDocument,
  options?: { allowExternalElectricalSheet?: boolean },
): StaticValidationReport {
  const { document: doc } = normalizeCircuitTopology(rawDoc);
  const findings: StaticValidationFinding[] = [];
  const allowExternalElectricalSheet =
    options?.allowExternalElectricalSheet ??
    Boolean(
      doc.metadata.allowExternalElectricalSheet || doc.metadata.sheetDomain === 'pneumatic-only',
    );

  const { compById } = validateComponentsAndParameters(doc, findings);
  const { validEdges, connectedPorts, portAdjacency } = validateConnectionsAndGraph(
    doc,
    compById,
    findings,
  );
  validatePneumaticRules(doc, compById, validEdges, connectedPorts, portAdjacency, findings);
  validateCrossReferencesAndElectrical(
    doc,
    validEdges,
    connectedPorts,
    findings,
    allowExternalElectricalSheet,
  );

  const errorCount = findings.filter((f) => f.severity === 'error').length;
  const warningCount = findings.filter((f) => f.severity === 'warning').length;

  return {
    valid: errorCount === 0,
    errorCount,
    warningCount,
    findings,
  };
}
