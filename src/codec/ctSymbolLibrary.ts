/**
 * Lean FluidSIM 4.5 Symbol Allocator (v3, Level 5).
 */

import type { ComponentNode } from '../core/circuit';
import {
  encodeSymPrimitivesToFluidSimLines,
  FS_UNIT_PER_MM,
  type SymPrimitive,
} from '../core/d4Transform';
import { getFluidSim45Prototype } from '../registry/fluidsim45Registry';
import { buildValveSymPrimitives } from './ctValveCompiler';

const VALVE_TYPES = new Set(['valve_2_2', 'valve_3_2', 'valve_4_2', 'valve_5_2', 'valve_5_3']);

export function isDirectionalValveType(type: string): boolean {
  return VALVE_TYPES.has(type);
}

export class CtSymbolAllocator {
  private readonly blocks: string[] = [];
  private readonly keyToIndex = new Map<string, number>();

  registerLines(lines: readonly string[]): number {
    const body = lines.join('\n');
    const existing = this.keyToIndex.get(body);
    if (existing !== undefined) return existing;
    const idx = this.blocks.length;
    this.keyToIndex.set(body, idx);
    this.blocks.push(`SYM ${idx}\n${body}`);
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
  ): { dxf1?: number; dxf2?: number } {
    const proto = getFluidSim45Prototype(comp.type);
    if (!proto) return {};
    if (!proto.usesDxfSym && !isDirectionalValveType(comp.type)) {
      return {};
    }

    const prims1 = isDirectionalValveType(comp.type)
      ? buildValveSymPrimitives(comp)
      : proto.symPrimitives;

    const dxf1 = this.registerPrimitives(prims1, { unitPerMm });

    let dxf2: number | undefined;
    if (proto.usesDxfSym2 && proto.symPrimitives2 && proto.symPrimitives2.length > 0) {
      dxf2 = this.registerPrimitives(proto.symPrimitives2, { unitPerMm });
    }

    return { dxf1, dxf2 };
  }

  get count(): number {
    return this.blocks.length;
  }

  toTrailerSection(): string {
    if (this.blocks.length === 0) return '';
    return `BEGINSYM\n${this.blocks.join('\n')}\nENDSYM\n`;
  }
}
