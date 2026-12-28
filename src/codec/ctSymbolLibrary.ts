/**
 * Lean FluidSIM 4.5 Symbol Allocator (v3, Level 5).
 */

import type { ComponentNode } from '../core/circuit';
import {
  encodeSymPrimitivesToFluidSimLines,
  FS_UNIT_PER_MM,
  mirrorToFlippedCode,
  scaleFluidSimSymLines,
  transformPoint,
  type RectMm,
  type SymPrimitive,
} from '../core/d4Transform';
import { getFluidSim45Prototype } from '../registry/fluidsim45Registry';
import { symbolRotation } from '../routing/schematicGeometry';
import { buildValveSymPrimitives } from './ctValveCompiler';

const VALVE_TYPES = new Set(['valve_2_2', 'valve_3_2', 'valve_4_2', 'valve_5_2', 'valve_5_3']);

export function isDirectionalValveType(type: string): boolean {
  return VALVE_TYPES.has(type);
}

/**
 * Returns the D4-transformed world bounding box (in mm) of the protruding piston rod
 * outside the cylinder barrel so label placement avoids colliding with the rod.
 */
export function computePistonRodBoxMm(
  comp: ComponentNode,
  originX: number,
  originY: number,
): RectMm | undefined {
  if (comp.type !== 'cylinder_double_acting' && comp.type !== 'cylinder_single_acting') {
    return undefined;
  }
  const proto = getFluidSim45Prototype(comp.type);
  const baseW = proto?.sizeMm.width ?? 18.67;
  const baseH = proto?.sizeMm.height ?? 10.67;
  const strokeRaw = Number(comp.params.strokeMm);
  const stroke =
    Number.isFinite(strokeRaw) && strokeRaw > 0
      ? strokeRaw
      : comp.type === 'cylinder_single_acting'
        ? 50
        : 100;
  const initRaw = Number(comp.params.initialPositionMm ?? 0);
  const fraction = Number.isFinite(initRaw) ? Math.max(0, Math.min(1, initRaw / stroke)) : 0;
  const mid = baseH / 2;
  const rot = symbolRotation(comp);
  const flip = mirrorToFlippedCode(
    comp.mirror ?? comp.layout?.mirror,
    comp.flipped ?? comp.layout?.flipped,
  );
  const c1 = transformPoint(baseW, mid - 2.2, baseW, baseH, rot, flip);
  const c2 = transformPoint(baseW + 12 + fraction * 12, mid + 2.2, baseW, baseH, rot, flip);
  return {
    x: originX + Math.min(c1.x, c2.x),
    y: originY + Math.min(c1.y, c2.y),
    width: Math.abs(c2.x - c1.x),
    height: Math.abs(c2.y - c1.y),
  };
}

export class CtSymbolAllocator {
  private readonly blocks: string[] = [];

  registerLines(lines: readonly string[]): number {
    const body = lines.join('\n');
    // Native FluidSIM binds a primitive list to an individual instance.
    const idx = this.blocks.length;
    this.blocks.push(body.length > 0 ? `SYM ${idx}\n${body}` : `SYM ${idx}`);
    return idx;
  }

  registerPrimitives(
    primitives: readonly SymPrimitive[],
    opts?: { unitPerMm?: number },
  ): number {
    const scale = opts?.unitPerMm ?? FS_UNIT_PER_MM;
    const lines = encodeSymPrimitivesToFluidSimLines(primitives, scale);
    return this.registerLines(lines.length > 0 ? lines : [`1 0 0 ${scale} ${scale}`]);
  }

  allocateForComponent(
    comp: ComponentNode,
    unitPerMm: number = FS_UNIT_PER_MM,
  ): { dxf1?: number; dxf2?: number; dxfIndices?: number[] } {
    const proto = getFluidSim45Prototype(comp.type);
    if (!proto) return {};
    if (!proto.usesDxfSym && !isDirectionalValveType(comp.type)) {
      return {};
    }

    const isValve = isDirectionalValveType(comp.type);
    if (!isValve && proto.nativeSymLists && proto.nativeSymLists.length > 0) {
      const dxfIndices = proto.nativeSymLists.map((list) =>
        this.registerLines(scaleFluidSimSymLines(list, unitPerMm)),
      );
      return {
        dxf1: dxfIndices[0],
        ...(dxfIndices[1] !== undefined ? { dxf2: dxfIndices[1] } : {}),
        dxfIndices,
      };
    }

    if (!isValve && proto.nativeSymLines1 && proto.nativeSymLines1.length > 0) {
      const dxf1 = this.registerLines(scaleFluidSimSymLines(proto.nativeSymLines1, unitPerMm));
      let dxf2: number | undefined;
      if (proto.usesDxfSym2 && Array.isArray(proto.nativeSymLines2)) {
        dxf2 = this.registerLines(scaleFluidSimSymLines(proto.nativeSymLines2, unitPerMm));
      }
      return {
        dxf1,
        dxf2,
        dxfIndices: dxf2 !== undefined ? [dxf1, dxf2] : [dxf1],
      };
    }

    const prims1 = isValve
      ? buildValveSymPrimitives(comp)
      : proto.symPrimitives;

    const dxf1 = this.registerPrimitives(prims1, { unitPerMm });

    let dxf2: number | undefined;
    if (proto.usesDxfSym2 && proto.symPrimitives2 && proto.symPrimitives2.length > 0) {
      dxf2 = this.registerPrimitives(proto.symPrimitives2, { unitPerMm });
    }

    return {
      dxf1,
      dxf2,
      dxfIndices: dxf2 !== undefined ? [dxf1, dxf2] : [dxf1],
    };
  }

  get count(): number {
    return this.blocks.length;
  }

  toTrailerSection(): string {
    if (this.blocks.length === 0) return '';
    return `BEGINSYM\n${this.blocks.join('\n')}\nENDSYM\n`;
  }
}
