/**
 * Unified FluidSIM 4.5 Wire Geometry, Format, Visual Layout & Solver Invariants (Level 5).
 *
 * Consolidates `verifyCtWireGeometryInvariants`, `verifyCtTextInvariants`, and
 * `verifyCtVisualLayoutInvariants` using 0-based object array indexing and dynamic
 * sheet bound scaling from Level 3 `wireRouter.getFluidSimPrintableBounds`.
 */

import { DXF_SYMBOL_REQUIRED_CLASSES } from '../registry/fluidsim45Registry';
import {
  getFluidSimPrintableBounds,
  type CtRoutingObstacle,
  type CtRoutingPort,
  type CtWireGeometryReport,
} from '../routing/wireRouter';
import { getNumberProp, getScalarProp, parseCtBodyAst, type RawCtObject } from './ctAst';
import { verifyCtValveSolverInvariants, type ValveSolverInvariantReport } from './ctValveCompiler';

const PORT_CLASSES = new Set([
  'PConnection',
  'EConnection',
  'UEConnection',
  'UMConnection',
  'UPEConnection',
  'DConnection',
  'GConnection',
]);

const SKIP_OVERLAP_CLASSES = new Set([
  'CAD_RECT',
  'CAD_ELLIPSE',
  'group',
  'R_SCHALT',
  'text',
  'DXF',
  'DIAGRAM',
  'PART_LIST',
  'TERM_DIAG',
  'BITMAP',
]);

const FORBIDDEN_ENUM_CLASSES = new Set([
  'PPE1',
  'PPE2',
  'Wartungseinheit2',
  'PTriconnection',
  'ETriconnection',
  'PAV1',
  'PAV1S',
  'PAR1b',
  'PSW1',
  'PEW',
  'pol1',
  'pol2',
  'lampe',
  'text',
  'R_SCHALT',
]);

export interface CtTextInvariantReport {
  ok: boolean;
  badJunctions: Array<{ cls: string; objId: number; gateCount: number; reason?: string }>;
  f9Solver: ValveSolverInvariantReport;
}

export interface CtVisualLayoutInvariantReport {
  ok: boolean;
  symCount: number;
  missingSymbols: Array<{ cls: string; objId: number; prop: string; symIdx: number }>;
  missingDxfPrimList: Array<{ cls: string; objId: number }>;
  negativeCoordObjects: Array<{ cls: string; objId: number; x1: number; y1: number }>;
  titleCollisions: Array<{ cls: string; objId: number; y1: number; titleY2: number }>;
  overlaps: Array<{ a: string; b: string }>;
  formatErrors: string[];
  wireGeometry: CtWireGeometryReport;
  f9Solver: ValveSolverInvariantReport;
}

function segmentsProperlyCross(
  a: { ax: number; ay: number; bx: number; by: number },
  b: { ax: number; ay: number; bx: number; by: number },
): boolean {
  const aHoriz = Math.abs(a.ay - a.by) <= 2;
  const bHoriz = Math.abs(b.ay - b.by) <= 2;
  const aVert = Math.abs(a.ax - a.bx) <= 2;
  const bVert = Math.abs(b.ax - b.bx) <= 2;
  if (aHoriz && bVert) {
    const ax1 = Math.min(a.ax, a.bx);
    const ax2 = Math.max(a.ax, a.bx);
    const by1 = Math.min(b.ay, b.by);
    const by2 = Math.max(b.ay, b.by);
    return b.ax > ax1 + 1024 && b.ax < ax2 - 1024 && a.ay > by1 + 1024 && a.ay < by2 - 1024;
  }
  if (aVert && bHoriz) {
    return segmentsProperlyCross(b, a);
  }
  return false;
}

function segmentIntersectsRectInterior(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  rx1: number,
  ry1: number,
  rx2: number,
  ry2: number,
): boolean {
  const minX = Math.min(ax, bx);
  const maxX = Math.max(ax, bx);
  const minY = Math.min(ay, by);
  const maxY = Math.max(ay, by);
  return maxX > rx1 && minX < rx2 && maxY > ry1 && minY < ry2;
}

export function verifyCtWireGeometryInvariants(
  ctBody: string,
  options?: { sheetWidthMm?: number; sheetHeightMm?: number },
): CtWireGeometryReport {
  const ast = parseCtBodyAst(ctBody);

  let sheetW = options?.sheetWidthMm ?? 297;
  let sheetH = options?.sheetHeightMm ?? 210;
  for (const obj of ast.objects) {
    if (obj.cls === 'text' && !getScalarProp(obj.props, '_MCP_LABEL_FOR')) {
      const sw = getNumberProp(obj.props, '_MCP_SHEET_W', NaN);
      const sh = getNumberProp(obj.props, '_MCP_SHEET_H', NaN);
      if (Number.isFinite(sw)) sheetW = Math.max(sheetW, sw);
      if (Number.isFinite(sh)) sheetH = Math.max(sheetH, sh);
    }
  }

  const printable = getFluidSimPrintableBounds(sheetW, sheetH);
  // Generous outer drawable margin matching real A4 (912384x645120) and A3 (1290240x912384) / expanded sheets
  const isPortrait = sheetW <= 225 && sheetH >= 280;
  const maxX = isPortrait
    ? Math.max(printable.maxX + 16 * 1024, sheetW * 3072)
    : sheetW > 425
      ? Math.max(printable.maxX + 24 * 1024, sheetW * 3072)
      : sheetW > 300 || (sheetW > 225 && sheetH > 225)
        ? 1290240
        : Math.max(860160, sheetW * 3072);
  const maxY = isPortrait
    ? Math.max(printable.maxY + 16 * 1024, sheetH * 3072)
    : sheetH > 305
      ? Math.max(printable.maxY + 24 * 1024, sheetH * 3072)
      : sheetW > 300 || (sheetW > 225 && sheetH > 225)
        ? 912384
        : Math.max(614400, sheetH * 3072);

  const objByIdx = new Map<number, RawCtObject>();
  const parentByChild = new Map<number, number>();
  for (const g of ast.gates) {
    parentByChild.set(g.childId, g.parentId);
  }

  const obstacles: CtRoutingObstacle[] = [];
  const ports: CtRoutingPort[] = [];

  for (const obj of ast.objects) {
    objByIdx.set(obj.idx, obj);
    if (obj.cls === 'R_SCHALT' || obj.cls === 'text' || obj.cls === 'CAD_RECT') continue;
    if (PORT_CLASSES.has(obj.cls)) {
      if (
        obj.cls === 'PConnection' ||
        obj.cls === 'EConnection' ||
        obj.cls === 'DConnection' ||
        obj.cls === 'GConnection'
      ) {
        const hidden = obj.props.some((p) => p.includes('S state INT 4'));
        ports.push({
          objId: obj.idx,
          parentId: parentByChild.get(obj.idx) ?? -1,
          cls: obj.cls,
          cx: Math.round((obj.x1 + obj.x2) / 2),
          cy: Math.round((obj.y1 + obj.y2) / 2),
          hidden,
          exitNormal: 'N',
        });
      }
      continue;
    }
    if (
      SKIP_OVERLAP_CLASSES.has(obj.cls) ||
      obj.props.some((p) => p.includes('_MCP_MACRO_MEMBER'))
    ) {
      continue;
    }
    obstacles.push({ ownerId: obj.idx, cls: obj.cls, x1: obj.x1, y1: obj.y1, x2: obj.x2, y2: obj.y2 });
  }

  const outOfBoundsObjects: CtWireGeometryReport['outOfBoundsObjects'] = [];
  for (const obj of ast.objects) {
    if (PORT_CLASSES.has(obj.cls) || obj.cls === 'R_SCHALT' || obj.cls === 'text' || obj.cls === 'CAD_RECT') continue;
    if (obj.x1 < 0 || obj.y1 < 0 || obj.x2 > maxX || obj.y2 > maxY) {
      outOfBoundsObjects.push({
        cls: obj.cls,
        objId: obj.objId,
        x1: obj.x1,
        y1: obj.y1,
        x2: obj.x2,
        y2: obj.y2,
      });
    }
  }

  const allSegments: Array<{ ax: number; ay: number; bx: number; by: number; fromIdx: number; toIdx: number }> = [];
  for (const con of ast.connections) {
    const portA = objByIdx.get(con.portObjA);
    if (!portA) continue;
    const cx = Math.round((portA.x1 + portA.x2) / 2);
    const cy = Math.round((portA.y1 + portA.y2) / 2);
    const xBase = cx - 5120;
    const yBase = cy - 5120;
    for (const p of portA.props) {
      const m = p.match(/^\s*L\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)$/);
      if (!m) continue;
      allSegments.push({
        ax: xBase + Number(m[1]),
        ay: yBase + Number(m[2]),
        bx: cx + 5120 + Number(m[3]),
        by: cy + 5120 + Number(m[4]),
        fromIdx: con.portObjA,
        toIdx: con.portObjB,
      });
    }
  }

  let outOfBoundsSegments = 0;
  let wireThroughBodyHits = 0;
  let lineThroughPortHits = 0;
  let wireOverlaps = 0;
  let wireCrossings = 0;
  let nonOrthogonalSegments = 0;
  const details: string[] = [];

  const interiorParentIds = new Set<number>();
  for (const p of ports) {
    if (p.hidden || typeof p.parentId !== 'number' || p.parentId < 0) continue;
    const ownerObj = objByIdx.get(p.parentId);
    if (
      ownerObj &&
      p.cx > ownerObj.x1 + 512 &&
      p.cx < ownerObj.x2 - 512 &&
      p.cy > ownerObj.y1 + 512 &&
      p.cy < ownerObj.y2 - 512
    ) {
      interiorParentIds.add(p.parentId);
    }
  }

  const portByIdx = new Map<number, CtRoutingPort>();
  for (const p of ports) {
    if (typeof p.objId === 'number') portByIdx.set(p.objId, p);
  }

  for (const seg of allSegments) {
    const isHoriz = Math.abs(seg.ay - seg.by) <= 2;
    const isVert = Math.abs(seg.ax - seg.bx) <= 2;
    if (!isHoriz && !isVert) {
      nonOrthogonalSegments++;
    }
    const minX = Math.min(seg.ax, seg.bx);
    const maxSegX = Math.max(seg.ax, seg.bx);
    const minY = Math.min(seg.ay, seg.by);
    const maxSegY = Math.max(seg.ay, seg.by);
    if (minX < 0 || minY < 0 || maxSegX > maxX || maxSegY > maxY) {
      outOfBoundsSegments++;
    }

    const pFrom = parentByChild.get(seg.fromIdx);
    const pTo = parentByChild.get(seg.toIdx);
    for (const obs of obstacles) {
      const isOwnParent = obs.ownerId === pFrom || obs.ownerId === pTo;
      if (isOwnParent) {
        if (typeof obs.ownerId === 'number' && interiorParentIds.has(obs.ownerId)) continue;
        const attachedPortIdx = pFrom === obs.ownerId ? seg.fromIdx : pTo === obs.ownerId ? seg.toIdx : undefined;
        const ownPort = attachedPortIdx !== undefined ? portByIdx.get(attachedPortIdx) : undefined;
        if (ownPort) {
          const endsAtOwnPort =
            (Math.abs(seg.ax - ownPort.cx) <= 32 && Math.abs(seg.ay - ownPort.cy) <= 32) ||
            (Math.abs(seg.bx - ownPort.cx) <= 32 && Math.abs(seg.by - ownPort.cy) <= 32);
          const cleanOutwardExit =
            endsAtOwnPort &&
            ((obs.x2 - ownPort.cx <= 768 && isHoriz && minX >= ownPort.cx - 32) ||
              (ownPort.cx - obs.x1 <= 768 && isHoriz && maxSegX <= ownPort.cx + 32) ||
              (obs.y2 - ownPort.cy <= 768 && isVert && minY >= ownPort.cy - 32) ||
              (ownPort.cy - obs.y1 <= 768 && isVert && maxSegY <= ownPort.cy + 32));
          if (cleanOutwardExit) continue;
        }
        const ownHit = isHoriz
          ? seg.ay >= obs.y1 - 64 && seg.ay <= obs.y2 + 64 && maxSegX > obs.x1 + 64 && minX < obs.x2 - 64
          : isVert
            ? seg.ax >= obs.x1 - 64 && seg.ax <= obs.x2 + 64 && maxSegY > obs.y1 + 64 && minY < obs.y2 - 64
            : segmentIntersectsRectInterior(
                seg.ax,
                seg.ay,
                seg.bx,
                seg.by,
                obs.x1 + 64,
                obs.y1 + 64,
                obs.x2 - 64,
                obs.y2 - 64,
              );
        if (ownHit) {
          wireThroughBodyHits++;
          details.push(`Wire segment intersects own perimeter body ${obs.cls}#idx${String(obs.ownerId)}`);
          break;
        }
        continue;
      }
      if (
        segmentIntersectsRectInterior(
          seg.ax,
          seg.ay,
          seg.bx,
          seg.by,
          obs.x1 + 64,
          obs.y1 + 64,
          obs.x2 - 64,
          obs.y2 - 64,
        )
      ) {
        wireThroughBodyHits++;
        details.push(`Wire segment intersects interior of ${obs.cls}#idx${String(obs.ownerId)}`);
        break;
      }
    }

    const portAObj = objByIdx.get(seg.fromIdx);
    const portBObj = objByIdx.get(seg.toIdx);
    const axCenter = portAObj ? Math.round((portAObj.x1 + portAObj.x2) / 2) : seg.ax;
    const ayCenter = portAObj ? Math.round((portAObj.y1 + portAObj.y2) / 2) : seg.ay;
    const bxCenter = portBObj ? Math.round((portBObj.x1 + portBObj.x2) / 2) : seg.bx;
    const byCenter = portBObj ? Math.round((portBObj.y1 + portBObj.y2) / 2) : seg.by;

    for (const p of ports) {
      if (p.hidden) continue;
      if (p.objId === seg.fromIdx || p.objId === seg.toIdx) continue;
      // Exempt coincident sibling gates stacked at junction center
      if (
        (Math.abs(p.cx - axCenter) <= 64 && Math.abs(p.cy - ayCenter) <= 64) ||
        (Math.abs(p.cx - bxCenter) <= 64 && Math.abs(p.cy - byCenter) <= 64)
      ) {
        continue;
      }
      if (
        segmentIntersectsRectInterior(
          seg.ax,
          seg.ay,
          seg.bx,
          seg.by,
          p.cx - 1024,
          p.cy - 1024,
          p.cx + 1024,
          p.cy + 1024,
        )
      ) {
        lineThroughPortHits++;
        break;
      }
    }
  }

  for (let i = 0; i < allSegments.length; i++) {
    const a = allSegments[i];
    for (let j = i + 1; j < allSegments.length; j++) {
      const b = allSegments[j];
      const sameEdge =
        (a.fromIdx === b.fromIdx && a.toIdx === b.toIdx) ||
        (a.fromIdx === b.toIdx && a.toIdx === b.fromIdx);
      if (sameEdge) continue;

      if (Math.abs(a.ay - a.by) <= 2 && Math.abs(b.ay - b.by) <= 2 && Math.abs(a.ay - b.ay) <= 512) {
        const minX = Math.max(Math.min(a.ax, a.bx), Math.min(b.ax, b.bx));
        const maxSegX = Math.min(Math.max(a.ax, a.bx), Math.max(b.ax, b.bx));
        if (maxSegX - minX > 1024) wireOverlaps++;
      } else if (Math.abs(a.ax - a.bx) <= 2 && Math.abs(b.ax - b.bx) <= 2 && Math.abs(a.ax - b.ax) <= 512) {
        const minY = Math.max(Math.min(a.ay, a.by), Math.min(b.ay, b.by));
        const maxSegY = Math.min(Math.max(a.ay, a.by), Math.max(b.ay, b.by));
        if (maxSegY - minY > 1024) wireOverlaps++;
      } else if (segmentsProperlyCross(a, b)) {
        wireCrossings++;
      }
    }
  }

  return {
    ok:
      outOfBoundsObjects.length === 0 &&
      outOfBoundsSegments === 0 &&
      wireThroughBodyHits === 0 &&
      lineThroughPortHits === 0 &&
      wireOverlaps === 0 &&
      nonOrthogonalSegments === 0,
    outOfBoundsObjects,
    outOfBoundsSegments,
    wireThroughBodyHits,
    lineThroughPortHits,
    wireOverlaps,
    wireCrossings,
    nonOrthogonalSegments,
    details,
  };
}

export function verifyCtTextInvariants(ctBody: string): CtTextInvariantReport {
  const f9Solver = verifyCtValveSolverInvariants(ctBody);
  const badJunctions = f9Solver.junctionErrors.map((e) => ({
    cls: e.cls,
    objId: e.objId,
    gateCount: e.gateCount,
    reason: e.reason,
  }));
  return {
    ok: badJunctions.length === 0 && f9Solver.ok,
    badJunctions,
    f9Solver,
  };
}

export function verifyCtVisualLayoutInvariants(
  ctBody: string,
  trailerText: string,
  options?: { sheetWidthMm?: number; sheetHeightMm?: number },
): CtVisualLayoutInvariantReport {
  const ast = parseCtBodyAst(ctBody);

  const symIds = new Set<number>();
  const formatErrors: string[] = [];
  const records = ctBody.split(/\r?\n/);
  const endObjects = records.indexOf('0 0 0 # 0 0 0 0 0 0');
  const firstLink = records.findIndex((line) => /^(?:gate\d+ # |CON |line )/.test(line));
  if (endObjects < 0 || (firstLink >= 0 && endObjects > firstLink) ||
      records.lastIndexOf('0 0 0 # 0 0 0 0 0 0') !== endObjects ||
      records.slice(endObjects + 1).some((line) => /^\w+ O\d+ /.test(line))) {
    formatErrors.push('Missing, duplicated or misplaced FluidSIM object table terminator before gates.');
  }
  let inSymSection = false;
  let currentSymId: number | null = null;
  let currentSymHasNonZero = false;
  let currentSymPrimCount = 0;

  const flushSymCheck = (): void => {
    if (currentSymId !== null && currentSymPrimCount > 0 && !currentSymHasNonZero) {
      formatErrors.push(`BEGINSYM block SYM ${currentSymId} is degenerate (all coordinates are zero).`);
    }
    currentSymId = null;
    currentSymHasNonZero = false;
    currentSymPrimCount = 0;
  };

  for (const rawLine of trailerText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === 'BEGINSYM') {
      inSymSection = true;
      continue;
    }
    if (line === 'ENDSYM') {
      flushSymCheck();
      inSymSection = false;
      continue;
    }
    if (inSymSection && line.length > 0) {
      const m = line.match(/^SYM\s+(\d+)$/);
      if (m) {
        flushSymCheck();
        currentSymId = Number(m[1]);
        symIds.add(currentSymId);
        continue;
      }
      if (!/^[1-7]\s+-?\d+/.test(line)) {
        formatErrors.push(`Invalid non-numeric BEGINSYM primitive opcode: "${line.slice(0, 60)}"`);
      } else {
        currentSymPrimCount++;
        const parts = line.split(/\s+/);
        const op = Number(parts[0]);
        const numericSlice = op === 7 ? parts.slice(1, 3) : parts.slice(1);
        const nums = numericSlice.map((n) => Number(n));
        if (nums.some((n) => Number.isFinite(n) && n !== 0)) {
          currentSymHasNonZero = true;
        }
      }
    }
  }
  flushSymCheck();

  const missingSymbols: CtVisualLayoutInvariantReport['missingSymbols'] = [];
  const missingDxfPrimList: CtVisualLayoutInvariantReport['missingDxfPrimList'] = [];
  const negativeCoordObjects: CtVisualLayoutInvariantReport['negativeCoordObjects'] = [];
  const titleCollisions: CtVisualLayoutInvariantReport['titleCollisions'] = [];
  const overlaps: CtVisualLayoutInvariantReport['overlaps'] = [];

  const nonPortObjs: RawCtObject[] = [];
  let titleObj: RawCtObject | undefined;

  for (const obj of ast.objects) {
    let seenNonLProp = false;
    const seenScalar = new Set<string>();
    const seenField = new Set<string>();
    for (const p of obj.props) {
      if (p.startsWith('L ')) {
        if (seenNonLProp) {
          formatErrors.push(
            `${obj.cls}#O${obj.objId} emits polyline "L ..." AFTER scalar/field property.`,
          );
        }
        if (!/^L -?\d+ -?\d+ -?\d+ -?\d+$/.test(p.trim())) {
          formatErrors.push(`${obj.cls}#O${obj.objId} emits malformed polyline "${p.slice(0, 60)}".`);
        }
      } else if (p.startsWith(' S ') || p.startsWith(' F ')) {
        seenNonLProp = true;
        if (p.includes('F enum UNKNOWN')) {
          formatErrors.push(`${obj.cls}#O${obj.objId} emits invalid FluidSIM token "${p.trim()}".`);
        }
        if (FORBIDDEN_ENUM_CLASSES.has(obj.cls) && p.includes(' S state INT 4')) {
          formatErrors.push(`${obj.cls}#O${obj.objId} emits illegal hidden state on non-port class.`);
        }
        if (/^\s+S\s+\S+\s+I\s+-?\d+\.\d+/.test(p)) {
          formatErrors.push(
            `${obj.cls}#O${obj.objId} emits non-integer float value with integer type tag I: "${p.trim()}".`,
          );
        }
        if (obj.cls === 'text' && /^\s+S\s+font_size\s+/.test(p)) {
          formatErrors.push(
            `${obj.cls}#O${obj.objId} emits unsupported "font_size" property (FluidSIM 4.5 requires integer "height I <n>").`,
          );
        }
        if (/^\s+S\s+PILOT_[LR]_FEST\s+/.test(p)) {
          formatErrors.push(
            `${obj.cls}#O${obj.objId} emits unsupported "${p.trim().split(/\s+/)[1]}" property (official FluidSIM 4.5 uses PILOT_L/R B T only).`,
          );
        }
        const sm = p.match(/^\s+S\s+(\S+)\s+/);
        if (sm) {
          if (seenScalar.has(sm[1])) {
            formatErrors.push(`${obj.cls}#O${obj.objId} has duplicate scalar property "${sm[1]}".`);
          }
          seenScalar.add(sm[1]);
        }
        const fm = p.match(/^\s+F\s+(\S+)\s+(\S+)\s+/);
        if (fm) {
          const fk = `${fm[1]}::${fm[2]}`;
          if (seenField.has(fk)) {
            formatErrors.push(`${obj.cls}#O${obj.objId} has duplicate field property "${fk}".`);
          }
          seenField.add(fk);
        }
      }
    }

    const isNativeVerbatimObj =
      obj.props.some((p) => p.includes('S _MCP_NATIVE_VERBATIM B T')) ||
      obj.props.some((p) => p.includes('S _MCP_MACRO_HOST B T')) ||
      obj.props.some((p) => p.includes('S _MCP_MACRO_MEMBER S '));
    const isValveCls = obj.cls === 'WV_2' || obj.cls === 'WV_3' || obj.cls === 'WV_4' || obj.cls === 'WV_5';
    if (!isValveCls && !isNativeVerbatimObj && obj.flip !== 0) {
      formatErrors.push(
        `${obj.cls}#O${obj.objId} has non-zero header col7 (${obj.flip}); mirroring must use "S FLIPPED I <n>".`,
      );
    }

    if (obj.cls === 'PSW1') {
      const pswGates = ast.gates.filter((g) => g.parentId === obj.idx);
      if (pswGates.length !== 1) {
        formatErrors.push(
          `PSW1#O${obj.objId} emits ${pswGates.length} gates (official FluidSIM 4.5 PSW1 supports strictly 1 gate; use PEW for 2-port differential switches).`,
        );
      }
    }

    if (obj.cls === 'PAV1') {
      const pavGates = ast.gates.filter((g) => g.parentId === obj.idx);
      if (pavGates.length !== 2) {
        formatErrors.push(
          `PAV1#O${obj.objId} emits ${pavGates.length} gates (official FluidSIM 4.5 PAV1 supports strictly 2 gates: 1 and 1v).`,
        );
      }
    }

    if (obj.cls === 'PVS2' && !isNativeVerbatimObj) {
      const pvs2Gates = ast.gates.filter((g) => g.parentId === obj.idx);
      if (pvs2Gates.length !== 2) {
        formatErrors.push(
          `PVS2#O${obj.objId} emits ${pvs2Gates.length} gates (official FluidSIM 4.5 PVS2 supports strictly 2 gates; port 3 is internal exhaust).`,
        );
      }
    }

    if (obj.cls === 'TimerClosedP' && !isNativeVerbatimObj) {
      const tdvGates = ast.gates.filter((g) => g.parentId === obj.idx);
      if (tdvGates.length !== 3) {
        formatErrors.push(
          `TimerClosedP#O${obj.objId} emits ${tdvGates.length} gates (official FluidSIM 4.5 TimerClosedP supports strictly 3 gates).`,
        );
      }
    }

    if (obj.cls === 'PTriconnection' && !obj.props.some((p) => p.includes('S _MCP_MACRO_MEMBER S '))) {
      const ptriGates = ast.gates.filter((g) => g.parentId === obj.idx);
      const gateIdSet = new Set(ptriGates.map((g) => g.childId));
      const wiredGateIds = new Set<number>();
      let chainedToPTri = false;
      for (const con of ast.connections) {
        const aIn = gateIdSet.has(con.portObjA);
        const bIn = gateIdSet.has(con.portObjB);
        if (aIn) {
          wiredGateIds.add(con.portObjA);
          const peerParent = ast.gates.find((g) => g.childId === con.portObjB)?.parentId;
          if (peerParent !== undefined && ast.objects[peerParent]?.cls === 'PTriconnection') {
            chainedToPTri = true;
          }
        }
        if (bIn) {
          wiredGateIds.add(con.portObjB);
          const peerParent = ast.gates.find((g) => g.childId === con.portObjA)?.parentId;
          if (peerParent !== undefined && ast.objects[peerParent]?.cls === 'PTriconnection') {
            chainedToPTri = true;
          }
        }
      }
      if (chainedToPTri) {
        for (const g of ptriGates) {
          const go = ast.objects[g.childId];
          if (!go) continue;
          if (!wiredGateIds.has(g.childId)) {
            formatErrors.push(
              `PTriconnection#O${obj.objId} is chained to another PTriconnection with unwired gate O${go.objId} (crashes FluidSIM 4.5 parameter solver).`,
            );
          }
          if (go.props.some((p) => p.includes('S closed B T') || /ex_type S EX[13]/.test(p))) {
            formatErrors.push(
              `PTriconnection#O${obj.objId} is chained with forbidden EX1/EX3/closed terminator on gate O${go.objId} (0/544 official files).`,
            );
          }
        }
      }
    }

    if (PORT_CLASSES.has(obj.cls)) continue;

    if (obj.x1 <= 0 || obj.y1 <= 0) {
      negativeCoordObjects.push({ cls: obj.cls, objId: obj.objId, x1: obj.x1, y1: obj.y1 });
    }

    // Skip decorative frames, groups, and macro internal members from overlap checks
    if (
      obj.cls === 'CAD_RECT' ||
      obj.cls === 'group' ||
      obj.props.some((p) => p.includes('S _MCP_MACRO_MEMBER S '))
    ) {
      continue;
    }

    nonPortObjs.push(obj);

    if (obj.cls === 'text' && !getScalarProp(obj.props, '_MCP_LABEL_FOR') && !titleObj) {
      titleObj = obj;
    }

    if (DXF_SYMBOL_REQUIRED_CLASSES.has(obj.cls) && !isNativeVerbatimObj) {
      const hasDxf = obj.props.some((p) => /^\s+S dxf_prim_list V \d+/.test(p));
      if (!hasDxf) {
        missingDxfPrimList.push({ cls: obj.cls, objId: obj.objId });
      }
    }

    for (const p of obj.props) {
      const m = p.match(/^\s+S\s+(dxf_prim_list\d*)\s+V\s+(\d+)\s*$/);
      if (m) {
        const symIdx = Number(m[2]);
        if (!symIds.has(symIdx)) {
          missingSymbols.push({ cls: obj.cls, objId: obj.objId, prop: m[1], symIdx });
        }
      }
    }
  }

  for (const con of ast.connections) {
    if (con.props.some((p) => p.startsWith('L '))) {
      formatErrors.push(
        `CON ${con.kind} ${con.portObjA} ${con.portObjB} has invalid child "L" polyline (must live on PConnection/EConnection portObjA).`,
      );
    }
  }

  if (titleObj) {
    const minAllowedY = titleObj.y2 + 18 * 1024;
    for (const obj of nonPortObjs) {
      if (obj.idx === titleObj.idx) continue;
      if (obj.cls === 'R_SCHALT' || obj.cls === 'text') continue;
      if (obj.y1 < minAllowedY) {
        titleCollisions.push({ cls: obj.cls, objId: obj.objId, y1: obj.y1, titleY2: titleObj.y2 });
      }
    }
  }

  for (let i = 0; i < nonPortObjs.length; i++) {
    const a = nonPortObjs[i];
    for (let j = i + 1; j < nonPortObjs.length; j++) {
      const b = nonPortObjs[j];
      const ox = a.x1 < b.x2 && a.x2 > b.x1;
      const oy = a.y1 < b.y2 && a.y2 > b.y1;
      if (ox && oy) {
        overlaps.push({ a: `${a.cls}#O${a.objId}`, b: `${b.cls}#O${b.objId}` });
      }
    }
  }

  const wireGeometry = verifyCtWireGeometryInvariants(ctBody, options);
  const f9Solver = verifyCtValveSolverInvariants(ctBody);

  return {
    ok:
      missingSymbols.length === 0 &&
      missingDxfPrimList.length === 0 &&
      negativeCoordObjects.length === 0 &&
      titleCollisions.length === 0 &&
      overlaps.length === 0 &&
      formatErrors.length === 0 &&
      wireGeometry.ok &&
      f9Solver.ok,
    symCount: symIds.size,
    missingSymbols,
    missingDxfPrimList,
    negativeCoordObjects,
    titleCollisions,
    overlaps,
    formatErrors,
    wireGeometry,
    f9Solver,
  };
}
