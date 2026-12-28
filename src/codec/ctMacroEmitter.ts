/**
 * Composite Macro Expander for Official FluidSIM-P 4.5 Multi-Object Library Macros (Level 5).
 *
 * Emits `Digital/d_mod.ct` (LogoBox 8 I/O), `Digital/d_mod2.ct` (LogoBox2 16 I/O),
 * and `pneu/vgroup/twohand.ct` (two-hand safety control block) verbatim with
 * translated coordinates, remapped `O<id>` indices, remapped `G <id>` group refs,
 * remapped `gate`/`CON` indices, scaled `SYM` blocks, and `_MCP_MACRO_MEMBER`
 * markers so `.ct` re-import collapses each macro losslessly back to one ComponentNode.
 */

import type { ComponentNode } from '../core/circuit';
import { FS_UNIT_PER_MM, scaleFluidSimSymLines } from '../core/d4Transform';
import { GENERATED_MACRO_BY_TYPE, type FluidSimMacroTemplate } from '../registry/generatedMacros';
import { sanitizeCtTextScalar } from './ctAst';
import type { CtSymbolAllocator } from './ctSymbolLibrary';

export interface MacroEmittedObj {
  cls: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  rot: number;
  flip: number;
  flags: number;
  props: string[];
}

export interface MacroEmittedGate {
  gateNum: number;
  parentId: number;
  childId: number;
}

export interface MacroEmittedCon {
  kind: 'PLine' | 'ELine' | 'DLine' | 'GLine';
  portObjA: number;
  portObjB: number;
  props: string[];
}

export function isMacroCatalogType(catalogType: string): boolean {
  return GENERATED_MACRO_BY_TYPE.has(catalogType);
}

export function getMacroTemplate(catalogType: string): FluidSimMacroTemplate | undefined {
  return GENERATED_MACRO_BY_TYPE.get(catalogType);
}

export function emitMacroInstance(params: {
  comp: ComponentNode;
  originX: number;
  originY: number;
  baseObjId: number;
  unitPerMm: number;
  symAlloc: CtSymbolAllocator;
}): {
  objects: MacroEmittedObj[];
  gates: MacroEmittedGate[];
  connections: MacroEmittedCon[];
  widthRaw: number;
  heightRaw: number;
} | null {
  const tmpl = GENERATED_MACRO_BY_TYPE.get(params.comp.type);
  if (!tmpl) return null;

  const scaleRatio = params.unitPerMm / FS_UNIT_PER_MM;
  const scaleCoord = (d: number): number => Math.round(d * scaleRatio);

  // Register macro SYM blocks verbatim (scaled to unitPerMm)
  const symRemap = tmpl.syms.map((lines) =>
    params.symAlloc.registerLines(scaleFluidSimSymLines(lines, params.unitPerMm)),
  );

  const objIdRemap = new Map<number, number>();
  for (let i = 0; i < tmpl.objects.length; i++) {
    objIdRemap.set(tmpl.objects[i].idx, params.baseObjId + i);
  }

  let maxW = 0;
  let maxH = 0;
  const objects: MacroEmittedObj[] = tmpl.objects.map((o, i) => {
    const x1 = params.originX + scaleCoord(o.dx1);
    const y1 = params.originY + scaleCoord(o.dy1);
    const x2 = params.originX + scaleCoord(o.dx2);
    const y2 = params.originY + scaleCoord(o.dy2);
    maxW = Math.max(maxW, x2 - params.originX);
    maxH = Math.max(maxH, y2 - params.originY);

    const lLines: string[] = [];
    const otherProps: string[] = [];
    for (const p of o.props) {
      if (p.startsWith('L ')) {
        const m = p.match(/^L\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)$/);
        if (m) {
          lLines.push(
            `L ${scaleCoord(Number(m[1]))} ${scaleCoord(Number(m[2]))} ${scaleCoord(Number(m[3]))} ${scaleCoord(Number(m[4]))}`,
          );
        } else {
          lLines.push(p);
        }
        continue;
      }
      const dm = p.match(/^(\s*S\s+dxf_prim_list\d*\s+V\s+)(\d+)\s*$/);
      if (dm) {
        const newSym = symRemap[Number(dm[2])] ?? Number(dm[2]);
        otherProps.push(`${dm[1]}${newSym}`);
        continue;
      }
      const gm = p.match(/^(\s*G\s+)(\d+)\s*$/);
      if (gm && o.cls === 'group') {
        const newMember = objIdRemap.get(Number(gm[2]));
        if (newMember !== undefined) {
          otherProps.push(`${gm[1]}${newMember}`);
        }
        continue;
      }
      otherProps.push(p);
    }

    const mcpTags: string[] =
      i === 0
        ? [
            ` S _MCP_ID S ${sanitizeCtTextScalar(params.comp.id)}`,
            ` S _MCP_CATALOG_TYPE S ${sanitizeCtTextScalar(params.comp.type)}`,
            ` S _MCP_MACRO_HOST B T`,
            ...(params.comp.label ? [` S _MCP_DESIGNATION S ${sanitizeCtTextScalar(params.comp.label)}`] : []),
            ...(params.comp.group ? [` S _MCP_GROUP S ${sanitizeCtTextScalar(params.comp.group)}`] : []),
            ...(params.comp.sectionLabel
              ? [` S _MCP_SECTION_LABEL S ${sanitizeCtTextScalar(params.comp.sectionLabel)}`]
              : []),
          ]
        : [` S _MCP_MACRO_MEMBER S ${sanitizeCtTextScalar(params.comp.id)}`];

    // Keep L lines strictly BEFORE S/F/D/G lines (FluidSIM 4.5 rule)
    return {
      cls: o.cls,
      x1,
      y1,
      x2,
      y2,
      rot: o.rot,
      flip: o.flip,
      flags: o.flags,
      props: [...lLines, ...mcpTags, ...otherProps],
    };
  });

  const gates: MacroEmittedGate[] = tmpl.gates
    .map((g) => {
      const parentId = objIdRemap.get(g.parentIdx);
      const childId = objIdRemap.get(g.childIdx);
      if (parentId === undefined || childId === undefined) return null;
      return { gateNum: g.gateNum, parentId, childId };
    })
    .filter((x): x is MacroEmittedGate => x !== null);

  const connections: MacroEmittedCon[] = tmpl.connections
    .map((c) => {
      const portObjA = objIdRemap.get(c.portObjA);
      const portObjB = objIdRemap.get(c.portObjB);
      if (portObjA === undefined || portObjB === undefined) return null;
      return {
        kind: c.kind,
        portObjA,
        portObjB,
        props: [...c.props, ' S _MCP_MACRO_LINK B T'],
      };
    })
    .filter((x): x is MacroEmittedCon => x !== null);

  return {
    objects,
    gates,
    connections,
    widthRaw: maxW,
    heightRaw: maxH,
  };
}
