import type { ComponentNode } from '../core/circuit';
import { mirrorToFlippedCode, normalizeRotationDeg, transformPoint } from '../core/d4Transform';
import { getFluidSim45Prototype } from '../registry/fluidsim45Registry';

/** PAR1b and PAV1 catalog primitives use a different zero angle from the logical device. */
export function symbolRotation(comp: ComponentNode) {
  const offset = comp.type === 'swivel_drive' ? 90 : comp.type === 'vacuum_suction_nozzle' ? 180 : 0;
  return normalizeRotationDeg((comp.rotationDeg ?? comp.layout?.rotationDeg ?? 0) + offset);
}

export function symbolPort(comp: ComponentNode, port: string) {
  const proto = getFluidSim45Prototype(comp.type);
  const w = proto?.sizeMm.width ?? 20;
  const h = proto?.sizeMm.height ?? 12;
  if (comp.type === 'pneumatic_junction') return { x: w / 2, y: h / 2 };
  const tap = comp.layout?.tapOffsetsMm?.[port];
  if (comp.type === 'pneumatic_manifold' && tap !== undefined) return { x: tap, y: h / 2 };
  const p = proto?.gates.find(g => g.portName === port)?.offsetMm ?? { x: w / 2, y: h / 2 };
  const flip = mirrorToFlippedCode(comp.mirror ?? comp.layout?.mirror, comp.flipped ?? comp.layout?.flipped);
  return transformPoint(p.x, p.y, w, h, symbolRotation(comp), flip);
}
