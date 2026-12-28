/**
 * Lightweight Digital Technique Logic Evaluator & Native-Library Coverage Notice (Level 7).
 *
 * Evaluates pure Boolean digital gates (`SourceTrueD`, `SourceFalseD`, `AndD1`, `NotD1`,
 * `OrD1`, `NandD1`, `NorD1`, `XorD1`, `BufferD`) wired over `digital` edges / `DTriconnection`,
 * and emits honest `SIMULATION_PARTIAL_NATIVE_COMPONENT` diagnostics for FluidSIM 4.5 library
 * blocks that rely on FluidSIM's internal native C++ solvers (DDE/EasyPort/OPC, GRAFCET,
 * proportional valves, PID/loop controllers, composite macros, valve groups, etc.).
 */

import type { CircuitDocument, ComponentNode } from '../core/circuit';
import type { SimDiagnostic } from '../core/simulation';
import { getFluidSim45Prototype } from '../registry/fluidsim45Registry';

const DIGITAL_EVAL_CLASSES = new Set([
  'SourceTrueD',
  'SourceFalseD',
  'AndD1',
  'NotD1',
  'OrD1',
  'NandD1',
  'NorD1',
  'XorD1',
  'BufferD',
  'DTriconnection',
  // Electrical switches/converters fully simulated by electricalSolver.ts
  'E_S031',
  'E_S032',
  'E_S033',
  'E_S013',
  'ELW',
]);

export function collectNativePartialDiagnostics(doc: CircuitDocument): SimDiagnostic[] {
  const unmodeled: string[] = [];
  for (const c of doc.components) {
    const proto = getFluidSim45Prototype(c.type);
    if (!proto?.nativeVerbatim || proto.isAnnotation) continue;
    if (DIGITAL_EVAL_CLASSES.has(proto.fluidsimClass)) continue;
    unmodeled.push(`${c.id}(${proto.fluidsimClass})`);
  }
  if (unmodeled.length === 0) return [];
  const sample = unmodeled.slice(0, 8).join(', ');
  const more = unmodeled.length > 8 ? ` (+${unmodeled.length - 8} more)` : '';
  return [
    {
      severity: 'warning',
      category: 'InvalidTopology',
      code: 'SIMULATION_PARTIAL_NATIVE_COMPONENT',
      tick: 0,
      timeMs: 0,
      message: `Headless MCP simulator preserves native FluidSIM 4.5 binary/symbol semantics for ${unmodeled.length} library component(s) [${sample}${more}], but their internal physical/DDE/GRAFCET runtime must be simulated in FluidSIM-P 4.5 (F9 Play).`,
      offendingIds: doc.components
        .filter((c) => {
          const p = getFluidSim45Prototype(c.type);
          return Boolean(p?.nativeVerbatim && !p.isAnnotation && !DIGITAL_EVAL_CLASSES.has(p.fluidsimClass));
        })
        .map((c) => c.id),
      suggestedFix: 'Open the exported .ct file in Festo FluidSIM-P 4.5 and press F9 (Play) to simulate native library blocks.',
    },
  ];
}

export interface DigitalLogicEvaluation {
  outputsByCompId: Map<string, boolean>;
  hasDigitalGates: boolean;
}

/**
 * Evaluates pure combinational FluidSIM Digital Technique gates to a fixed point
 * (up to 16 iterations). Port convention from official `sym/Digital/*.ct`:
 *   - 1-gate SourceTrueD/SourceFalseD: gate 1 = output
 *   - 2-gate NotD1/BufferD: gate 1 = input, gate 2 = output (highest index = output)
 *   - 3/4-gate AndD1/OrD1/NandD1/NorD1/XorD1: gates 1..N-1 = inputs, gate N = output
 */
export function evaluateDigitalLogic(
  doc: CircuitDocument,
  heldInputs: ReadonlySet<string>,
): DigitalLogicEvaluation {
  const digitalComps = doc.components.filter((c) => {
    const proto = getFluidSim45Prototype(c.type);
    return proto && DIGITAL_EVAL_CLASSES.has(proto.fluidsimClass);
  });
  const outputs = new Map<string, boolean>();
  if (digitalComps.length === 0) {
    return { outputsByCompId: outputs, hasDigitalGates: false };
  }

  // Build undirected adjacency over digital edges
  const adj = new Map<string, string[]>();
  const link = (a: string, b: string): void => {
    const la = adj.get(a) ?? [];
    la.push(b);
    adj.set(a, la);
    const lb = adj.get(b) ?? [];
    lb.push(a);
    adj.set(b, lb);
  };
  for (const e of doc.connections) {
    if (e.domain !== 'digital') continue;
    link(`${e.from.componentId}::${e.from.port}`, `${e.to.componentId}::${e.to.port}`);
  }
  for (const c of digitalComps) {
    const proto = getFluidSim45Prototype(c.type)!;
    if (proto.fluidsimClass === 'DTriconnection') {
      link(`${c.id}::1`, `${c.id}::2`);
      link(`${c.id}::1`, `${c.id}::3`);
    }
  }

  // Determine output port name for each gate (highest-numbered port)
  const getOutputPort = (c: ComponentNode): string | undefined => {
    const proto = getFluidSim45Prototype(c.type);
    if (!proto || proto.fluidsimClass === 'DTriconnection') return undefined;
    const named = proto.gates.filter((g) => g.portName);
    if (named.length === 0) return undefined;
    return named[named.length - 1].portName;
  };

  // BFS from an input port to find all driving gate outputs on the same digital net
  const readInput = (compId: string, portName: string): boolean | undefined => {
    const start = `${compId}::${portName}`;
    const seen = new Set<string>([start]);
    const q = [start];
    let sawDriver = false;
    let val = false;
    while (q.length > 0) {
      const cur = q.shift()!;
      for (const next of adj.get(cur) ?? []) {
        if (seen.has(next)) continue;
        seen.add(next);
        const sep = next.indexOf('::');
        const nid = next.slice(0, sep);
        const nport = next.slice(sep + 2);
        if (nid !== compId) {
          const nc = digitalComps.find((x) => x.id === nid);
          if (nc && nport === getOutputPort(nc) && outputs.has(nid)) {
            sawDriver = true;
            if (outputs.get(nid)) val = true;
          }
        }
        q.push(next);
      }
    }
    return sawDriver ? val : undefined;
  };

  for (let iter = 0; iter < 16; iter++) {
    let changed = false;
    for (const c of digitalComps) {
      const proto = getFluidSim45Prototype(c.type)!;
      const cls = proto.fluidsimClass;
      if (cls === 'DTriconnection') continue;

      let nextVal = false;
      if (cls === 'SourceTrueD') {
        nextVal = true;
      } else if (cls === 'SourceFalseD') {
        nextVal = Boolean(c.label && heldInputs.has(c.label));
      } else {
        const named = proto.gates.filter((g) => g.portName);
        const inPorts = named.slice(0, -1).map((g) => g.portName!);
        const driven = inPorts.map((p) => readInput(c.id, p));
        const connectedInputs = driven.filter((v): v is boolean => v !== undefined);
        if (cls === 'NotD1') {
          nextVal = !(driven[0] ?? false);
        } else if (cls === 'BufferD') {
          nextVal = driven[0] ?? false;
        } else if (cls === 'AndD1') {
          nextVal = connectedInputs.length > 0 && connectedInputs.every(Boolean);
        } else if (cls === 'NandD1') {
          nextVal = !(connectedInputs.length > 0 && connectedInputs.every(Boolean));
        } else if (cls === 'OrD1') {
          nextVal = connectedInputs.some(Boolean);
        } else if (cls === 'NorD1') {
          nextVal = !connectedInputs.some(Boolean);
        } else if (cls === 'XorD1') {
          nextVal = connectedInputs.filter(Boolean).length % 2 === 1;
        }
      }

      if (outputs.get(c.id) !== nextVal) {
        outputs.set(c.id, nextVal);
        changed = true;
      }
    }
    if (!changed) break;
  }

  return { outputsByCompId: outputs, hasDigitalGates: true };
}
