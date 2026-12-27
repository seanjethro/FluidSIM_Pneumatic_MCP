/**
 * High-Speed Bitmap A* Orthogonal Wire & Hose Router (FluidSIM-MCP v3, Level 3).
 *
 * Operates strictly in pure geometry (imports only Level 0 `core/` & Level 1 `registry/`).
 * Eliminates the Level-3 <-> Level-5 cycle by NOT importing `codec/ctAst`.
 *
 * Performance & quality upgrades over v2:
 * - Precomputed 2D obstacle & port-halo bitmaps (O(1) per A* neighbor expansion)
 * - Spatial coordinate buckets for routed horizontal/vertical segments (O(1..k) crossing checks)
 * - Fast L-path / Z-channel pathfinder before falling back to A*
 * - DIN_A4_PORTRAIT (210x297) & dynamically expanded sheet bounds support
 */

import type { CircuitDocument, Point2D } from '../core/circuit';
import {
  FS_UNIT_PER_MM,
  mirrorToFlippedCode,
  transformNormal,
} from '../core/d4Transform';
import { symbolPort, symbolRotation } from './schematicGeometry';
import { getFluidSim45Prototype } from '../registry/fluidsim45Registry';

export interface RawPoint {
  x: number;
  y: number;
}

export interface CtRoutingObstacle {
  ownerId?: number | string;
  cls?: string;
  id?: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface CtRoutingPort {
  objId?: number;
  parentId?: number | string;
  cls?: string;
  cx: number;
  cy: number;
  hidden?: boolean;
  railTap?: boolean;
  exitNormal?: 'N' | 'S' | 'E' | 'W';
}

export interface CtRoutingEdge {
  key: string;
  fromPortId: number | string;
  toPortId: number | string;
  isManifoldBridge?: boolean;
}

export interface CtSheetBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface CtWireGeometryReport {
  ok: boolean;
  outOfBoundsObjects: Array<{ cls: string; objId: number; x1: number; y1: number; x2: number; y2: number }>;
  outOfBoundsSegments: number;
  wireThroughBodyHits: number;
  lineThroughPortHits: number;
  wireOverlaps: number;
  wireCrossings: number;
  nonOrthogonalSegments: number;
  details: string[];
}

export function getFluidSimPrintableBounds(sheetWidthMm: number, sheetHeightMm: number): CtSheetBounds {
  const wMm = Number.isFinite(sheetWidthMm) && sheetWidthMm > 40 ? sheetWidthMm : 297;
  const hMm = Number.isFinite(sheetHeightMm) && sheetHeightMm > 40 ? sheetHeightMm : 210;

  if (wMm <= 225 && hMm >= 280) {
    // DIN_A4_PORTRAIT (210 x 297 mm)
    return {
      minX: 6144,
      minY: 57344,
      maxX: Math.round((wMm - 18) * FS_UNIT_PER_MM),
      maxY: Math.round((hMm - 20) * FS_UNIT_PER_MM),
    };
  }

  if (wMm > 300 || (wMm > 225 && hMm > 225)) {
    // DIN_A3_LANDSCAPE (420 x 297 mm) or dynamically expanded sheet
    const maxX = wMm <= 425 ? 1105920 : Math.round((wMm - 24) * FS_UNIT_PER_MM);
    const maxY = hMm <= 305 ? 778240 : Math.round((hMm - 24) * FS_UNIT_PER_MM);
    return {
      minX: 6144,
      minY: 57344,
      maxX,
      maxY,
    };
  }

  // DIN_A4_LANDSCAPE (297 x 210 mm)
  return {
    minX: 6144,
    minY: 57344,
    maxX: 819200,
    maxY: 565248,
  };
}

export function simplifyOrthogonalPath(rawPts: readonly RawPoint[]): RawPoint[] {
  if (rawPts.length <= 2) {
    return rawPts.map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) }));
  }

  // Dedup consecutive coincident points
  const pts: RawPoint[] = [];
  for (const raw of rawPts) {
    const p = { x: Math.round(raw.x), y: Math.round(raw.y) };
    const last = pts[pts.length - 1];
    if (!last || Math.abs(p.x - last.x) > 1 || Math.abs(p.y - last.y) > 1) {
      pts.push(p);
    }
  }

  // Repair any accidental diagonal hop cleanly to orthogonal L
  const ortho: RawPoint[] = [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (ortho.length === 0) {
      ortho.push(p);
      continue;
    }
    const prev = ortho[ortho.length - 1];
    if (prev.x !== p.x && prev.y !== p.y) {
      ortho.push({ x: p.x, y: prev.y });
    }
    ortho.push(p);
  }

  // Collapse collinear intermediates
  const out: RawPoint[] = [];
  for (const p of ortho) {
    out.push(p);
    while (out.length >= 3) {
      const a = out[out.length - 3];
      const b = out[out.length - 2];
      const c = out[out.length - 1];
      const sameX = a.x === b.x && b.x === c.x;
      const sameY = a.y === b.y && b.y === c.y;
      if (sameX || sameY) {
        out.splice(out.length - 2, 1);
      } else {
        break;
      }
    }
  }
  return out;
}

export function allocateChannelTracks(
  intervals: ReadonlyArray<{ id: string; start: number; end: number }>,
  minGap = 6144,
): Map<string, number> {
  const sorted = [...intervals]
    .map((iv) => ({
      id: iv.id,
      lo: Math.min(iv.start, iv.end),
      hi: Math.max(iv.start, iv.end),
    }))
    .sort((a, b) => a.lo - b.lo || a.hi - b.hi || a.id.localeCompare(b.id));

  const laneEnds: number[] = [];
  const laneById = new Map<string, number>();

  for (const iv of sorted) {
    let assigned = -1;
    for (let l = 0; l < laneEnds.length; l++) {
      if (iv.lo >= laneEnds[l] + minGap) {
        assigned = l;
        laneEnds[l] = iv.hi;
        break;
      }
    }
    if (assigned < 0) {
      assigned = laneEnds.length;
      laneEnds.push(iv.hi);
    }
    laneById.set(iv.id, assigned);
  }

  return laneById;
}

class MinHeap<T> {
  private readonly data: Array<{ key: number; val: T }> = [];

  public get size(): number {
    return this.data.length;
  }

  public push(key: number, val: T): void {
    const arr = this.data;
    arr.push({ key, val });
    let i = arr.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (arr[p].key <= arr[i].key) break;
      const tmp = arr[p];
      arr[p] = arr[i];
      arr[i] = tmp;
      i = p;
    }
  }

  public pop(): T | undefined {
    const arr = this.data;
    if (arr.length === 0) return undefined;
    const top = arr[0].val;
    const last = arr.pop()!;
    if (arr.length > 0) {
      arr[0] = last;
      let i = 0;
      const n = arr.length;
      while (true) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < n && arr[l].key < arr[m].key) m = l;
        if (r < n && arr[r].key < arr[m].key) m = r;
        if (m === i) break;
        const tmp = arr[i];
        arr[i] = arr[m];
        arr[m] = tmp;
        i = m;
      }
    }
    return top;
  }
}

function buildTrackCoords(
  mandatory: Iterable<number>,
  candidates: Iterable<number>,
  minV: number,
  maxV: number,
  maxTracks = 240,
): number[] {
  const mandatorySet = new Set<number>();
  for (const v of mandatory) {
    if (Number.isFinite(v)) mandatorySet.add(Math.round(v));
  }

  const allSet = new Set<number>(mandatorySet);
  for (const v of candidates) {
    if (Number.isFinite(v)) {
      const rv = Math.round(v);
      if (rv >= minV && rv <= maxV) allSet.add(rv);
    }
  }

  const sorted = Array.from(allSet).sort((a, b) => a - b);
  if (sorted.length <= maxTracks) return sorted;

  // Coalesce non-mandatory helper candidates that sit closer than minGap when graph is dense
  const mandatorySorted = Array.from(mandatorySet).sort((a, b) => a - b);
  const helpers = sorted.filter((v) => !mandatorySet.has(v));
  const keepBudget = Math.max(20, maxTracks - mandatorySorted.length);
  const stride = Math.max(1, Math.ceil(helpers.length / keepBudget));
  const thinnedHelpers: number[] = [];
  for (let i = 0; i < helpers.length; i += stride) {
    thinnedHelpers.push(helpers[i]);
  }
  return Array.from(new Set([...mandatorySorted, ...thinnedHelpers])).sort((a, b) => a - b);
}

interface RoutedHorizSeg {
  y: number;
  minX: number;
  maxX: number;
  edgeKey: string;
  portAKey: string;
  portBKey: string;
}

interface RoutedVertSeg {
  x: number;
  minY: number;
  maxY: number;
  edgeKey: string;
  portAKey: string;
  portBKey: string;
}

export function routeCtConnections(input: {
  bounds: CtSheetBounds;
  obstacles: readonly CtRoutingObstacle[];
  ports: ReadonlyMap<number | string, CtRoutingPort>;
  edges: readonly CtRoutingEdge[];
}): Map<string, RawPoint[]> {
  const { bounds, ports, edges } = input;
  const result = new Map<string, RawPoint[]>();
  if (edges.length === 0) return result;

  const portEntries = Array.from(ports.entries());
  const portIndexByKey = new Map<string, number>();
  const portList: Array<{ key: string; port: CtRoutingPort; parentKey: string }> = [];
  for (const [k, p] of portEntries) {
    const ks = String(k);
    portIndexByKey.set(ks, portList.length);
    portList.push({
      key: ks,
      port: p,
      parentKey: p.parentId !== undefined ? String(p.parentId) : '',
    });
  }

  const obstacles = [...input.obstacles];
  // A hose can approach a port from outside the symbol, but must not run through
  // its own device. Keep an unowned interior for symbols with perimeter ports.
  const interiorOwners = new Set<number | string>();
  const byOwner = new Map(obstacles.map(o => [o.ownerId, o]));
  for (const p of ports.values()) {
    const o = byOwner.get(p.parentId);
    if (o && p.parentId !== undefined && !p.hidden &&
        p.cx > o.x1 + 512 && p.cx < o.x2 - 512 && p.cy > o.y1 + 512 && p.cy < o.y2 - 512) {
      interiorOwners.add(p.parentId);
    }
  }
  for (const o of [...obstacles]) {
    if (o.ownerId === undefined || interiorOwners.has(o.ownerId)) continue;
    const inset = 1536;
    if (o.x2 - o.x1 > 2 * inset && o.y2 - o.y1 > 2 * inset) {
      obstacles.push({ x1: o.x1 + inset, x2: o.x2 - inset, y1: o.y1 + inset, y2: o.y2 - inset });
    }
  }
  const normalizedObs = obstacles.map((o) => ({
    x1: Math.min(o.x1, o.x2),
    y1: Math.min(o.y1, o.y2),
    x2: Math.max(o.x1, o.x2),
    y2: Math.max(o.y1, o.y2),
    ownerKey: o.ownerId !== undefined ? String(o.ownerId) : o.id !== undefined ? String(o.id) : '',
  }));

  // 1. Collect mandatory port coords + obstacle halo tracks
  const PORT_STUB = 6144;
  const OBS_GAP = 5120;
  const PORT_HALO = 3600;
  const OVERLAP_GAP = 4608;

  const mandatoryX: number[] = [];
  const mandatoryY: number[] = [];
  const candidateX: number[] = [bounds.minX, bounds.maxX];
  const candidateY: number[] = [bounds.minY, bounds.maxY];

  for (const e of edges) {
    const pa = ports.get(e.fromPortId);
    const pb = ports.get(e.toPortId);
    if (!pa || !pb) continue;
    const ax = Math.round(pa.cx);
    const ay = Math.round(pa.cy);
    const bx = Math.round(pb.cx);
    const by = Math.round(pb.cy);
    mandatoryX.push(ax, bx);
    mandatoryY.push(ay, by);

    const nA = pa.exitNormal;
    if (nA === 'E') candidateX.push(ax + PORT_STUB);
    if (nA === 'W') candidateX.push(ax - PORT_STUB);
    if (nA === 'S') candidateY.push(ay + PORT_STUB);
    if (nA === 'N') candidateY.push(ay - PORT_STUB);

    const nB = pb.exitNormal;
    if (nB === 'E') candidateX.push(bx + PORT_STUB);
    if (nB === 'W') candidateX.push(bx - PORT_STUB);
    if (nB === 'S') candidateY.push(by + PORT_STUB);
    if (nB === 'N') candidateY.push(by - PORT_STUB);

    candidateX.push(Math.round((ax + bx) / 2));
    candidateY.push(Math.round((ay + by) / 2));
  }

  for (const obs of normalizedObs) {
    candidateX.push(obs.x1 - OBS_GAP, obs.x1 - 2048, obs.x2 + 2048, obs.x2 + OBS_GAP);
    candidateY.push(obs.y1 - OBS_GAP, obs.y1 - 2048, obs.y2 + 2048, obs.y2 + OBS_GAP);
  }

  // Add outer perimeter lanes when bounds allow
  for (let lane = 1; lane <= 4; lane++) {
    candidateX.push(bounds.minX + lane * 4096, bounds.maxX - lane * 4096);
    candidateY.push(bounds.minY + lane * 4096, bounds.maxY - lane * 4096);
  }

  const xs = buildTrackCoords(mandatoryX, candidateX, bounds.minX, bounds.maxX, 260);
  const ys = buildTrackCoords(mandatoryY, candidateY, bounds.minY, bounds.maxY, 260);
  const nx = xs.length;
  const ny = ys.length;

  const xIdxMap = new Map<number, number>();
  const yIdxMap = new Map<number, number>();
  for (let i = 0; i < nx; i++) xIdxMap.set(xs[i], i);
  for (let i = 0; i < ny; i++) yIdxMap.set(ys[i], i);

  // 2. Precompute dense 2D obstacle bitmaps for horizontal & vertical grid edges
  // Value: -1 = clear, >=0 = unique obstacle index owning the hit, -2 = multiple obstacles hit
  const obsLen = normalizedObs.length;
  const hObsTag = new Int32Array(Math.max(1, ny * Math.max(1, nx - 1))).fill(-1);
  const vObsTag = new Int32Array(Math.max(1, nx * Math.max(1, ny - 1))).fill(-1);
  const nodeObsTag = new Int32Array(nx * ny).fill(-1);

  const OBS_BODY_PAD = 900;
  for (let oi = 0; oi < obsLen; oi++) {
    const o = normalizedObs[oi];
    const ox1 = o.x1 - OBS_BODY_PAD;
    const ox2 = o.x2 + OBS_BODY_PAD;
    const oy1 = o.y1 - OBS_BODY_PAD;
    const oy2 = o.y2 + OBS_BODY_PAD;

    // Find overlapping track spans by binary search / scan
    let ixStart = 0;
    while (ixStart < nx && xs[ixStart] < ox1) ixStart++;
    let ixEnd = ixStart;
    while (ixEnd < nx && xs[ixEnd] <= ox2) ixEnd++;

    let iyStart = 0;
    while (iyStart < ny && ys[iyStart] < oy1) iyStart++;
    let iyEnd = iyStart;
    while (iyEnd < ny && ys[iyEnd] <= oy2) iyEnd++;

    for (let iy = iyStart; iy < iyEnd; iy++) {
      const rowBase = iy * nx;
      for (let ix = ixStart; ix < ixEnd; ix++) {
        const idx = rowBase + ix;
        nodeObsTag[idx] = nodeObsTag[idx] === -1 || nodeObsTag[idx] === oi ? oi : -2;
      }
    }

    // Horizontal segments intersecting [ox1, ox2] at y in [oy1, oy2]
    const hLeft = Math.max(0, ixStart - 1);
    const hRight = Math.min(nx - 2, ixEnd);
    for (let iy = iyStart; iy < iyEnd; iy++) {
      const rowBase = iy * Math.max(1, nx - 1);
      for (let ix = hLeft; ix <= hRight; ix++) {
        if (xs[ix + 1] > ox1 && xs[ix] < ox2) {
          const idx = rowBase + ix;
          hObsTag[idx] = hObsTag[idx] === -1 || hObsTag[idx] === oi ? oi : -2;
        }
      }
    }

    // Vertical segments intersecting [oy1, oy2] at x in [ox1, ox2]
    const vBot = Math.max(0, iyStart - 1);
    const vTop = Math.min(ny - 2, iyEnd);
    for (let iy = vBot; iy <= vTop; iy++) {
      if (ys[iy + 1] <= oy1 || ys[iy] >= oy2) continue;
      for (let ix = ixStart; ix < ixEnd; ix++) {
        const idx = iy * nx + ix;
        vObsTag[idx] = vObsTag[idx] === -1 || vObsTag[idx] === oi ? oi : -2;
      }
    }
  }

  // Precompute port halo bitmaps
  const hPortTag = new Int32Array(Math.max(1, ny * Math.max(1, nx - 1))).fill(-1);
  const vPortTag = new Int32Array(Math.max(1, nx * Math.max(1, ny - 1))).fill(-1);

  for (let pi = 0; pi < portList.length; pi++) {
    const p = portList[pi].port;
    if (p.hidden) continue;
    const px1 = p.cx - PORT_HALO;
    const px2 = p.cx + PORT_HALO;
    const py1 = p.cy - PORT_HALO;
    const py2 = p.cy + PORT_HALO;

    for (let iy = 0; iy < ny; iy++) {
      if (ys[iy] < py1 || ys[iy] > py2) continue;
      const rowBase = iy * Math.max(1, nx - 1);
      for (let ix = 0; ix < nx - 1; ix++) {
        if (xs[ix + 1] >= px1 && xs[ix] <= px2) {
          const idx = rowBase + ix;
          hPortTag[idx] = hPortTag[idx] === -1 || hPortTag[idx] === pi ? pi : -2;
        }
      }
    }

    for (let iy = 0; iy < ny - 1; iy++) {
      if (ys[iy + 1] < py1 || ys[iy] > py2) continue;
      for (let ix = 0; ix < nx; ix++) {
        if (xs[ix] < px1 || xs[ix] > px2) continue;
        const idx = iy * nx + ix;
        vPortTag[idx] = vPortTag[idx] === -1 || vPortTag[idx] === pi ? pi : -2;
      }
    }
  }

  // Spatial buckets for already-routed segments (enables O(1..k) crossing & overlap queries!)
  const vertByXIdx = new Map<number, RoutedVertSeg[]>();
  const horizByYIdx = new Map<number, RoutedHorizSeg[]>();
  const extraHoriz: RoutedHorizSeg[] = [];
  const extraVert: RoutedVertSeg[] = [];

  const recordPathSegments = (pts: readonly RawPoint[], edgeKey: string, portAKey: string, portBKey: string): void => {
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      if (Math.abs(a.y - b.y) <= 1 && Math.abs(a.x - b.x) > 1) {
        const seg: RoutedHorizSeg = {
          y: Math.round(a.y),
          minX: Math.min(a.x, b.x),
          maxX: Math.max(a.x, b.x),
          edgeKey,
          portAKey,
          portBKey,
        };
        const yi = yIdxMap.get(seg.y);
        if (yi !== undefined) {
          const arr = horizByYIdx.get(yi) ?? [];
          arr.push(seg);
          horizByYIdx.set(yi, arr);
        } else {
          extraHoriz.push(seg);
        }
      } else if (Math.abs(a.x - b.x) <= 1 && Math.abs(a.y - b.y) > 1) {
        const seg: RoutedVertSeg = {
          x: Math.round(a.x),
          minY: Math.min(a.y, b.y),
          maxY: Math.max(a.y, b.y),
          edgeKey,
          portAKey,
          portBKey,
        };
        const xi = xIdxMap.get(seg.x);
        if (xi !== undefined) {
          const arr = vertByXIdx.get(xi) ?? [];
          arr.push(seg);
          vertByXIdx.set(xi, arr);
        } else {
          extraVert.push(seg);
        }
      }
    }
  };

  // Sort edges: manifold bridges & shortest Manhattan span first -> shortest wires take clean straight lanes
  const orderedEdges = [...edges]
    .map((e, origIdx) => {
      const pa = ports.get(e.fromPortId);
      const pb = ports.get(e.toPortId);
      const dist = pa && pb ? Math.abs(pa.cx - pb.cx) + Math.abs(pa.cy - pb.cy) : Number.MAX_SAFE_INTEGER;
      return { e, origIdx, dist };
    })
    .sort((a, b) => {
      const br = (a.e.isManifoldBridge ? 0 : 1) - (b.e.isManifoldBridge ? 0 : 1);
      if (br !== 0) return br;
      return a.dist - b.dist || a.origIdx - b.origIdx;
    });

  // Reusable typed buffers for Dijkstra / A* (avoids allocations per edge)
  const dirCount = 2; // 0 = horiz, 1 = vert
  const stateCount = nx * ny * dirCount;
  const gScore = new Float64Array(stateCount);
  const parentState = new Int32Array(stateCount);
  const closedSet = new Uint8Array(stateCount);

  for (const item of orderedEdges) {
    const { e } = item;
    const pA = ports.get(e.fromPortId);
    const pB = ports.get(e.toPortId);
    if (!pA || !pB) continue;

    const pAKey = String(e.fromPortId);
    const pBKey = String(e.toPortId);
    const portIdxA = portIndexByKey.get(pAKey) ?? -1;
    const portIdxB = portIndexByKey.get(pBKey) ?? -1;
    const parentA = pA.parentId !== undefined ? String(pA.parentId) : '';
    const parentB = pB.parentId !== undefined ? String(pB.parentId) : '';

    const sx = Math.round(pA.cx);
    const sy = Math.round(pA.cy);
    const tx = Math.round(pB.cx);
    const ty = Math.round(pB.cy);

    if (Math.abs(sx - tx) <= 2 && Math.abs(sy - ty) <= 2) {
      const triv = [{ x: sx, y: sy }, { x: tx, y: ty }];
      result.set(e.key, triv);
      recordPathSegments(triv, e.key, pAKey, pBKey);
      continue;
    }

    const sIx = xIdxMap.get(sx);
    const sIy = yIdxMap.get(sy);
    const tIx = xIdxMap.get(tx);
    const tIy = yIdxMap.get(ty);

    if (sIx === undefined || sIy === undefined || tIx === undefined || tIy === undefined) {
      const fallback = simplifyOrthogonalPath([{ x: sx, y: sy }, { x: tx, y: sy }, { x: tx, y: ty }]);
      result.set(e.key, fallback);
      recordPathSegments(fallback, e.key, pAKey, pBKey);
      continue;
    }

    const isOwnObs = (obsIdx: number): boolean => {
      const owner = normalizedObs[obsIdx].ownerKey;
      return owner !== '' && (owner === parentA || owner === parentB);
    };

    const isCoincidentWithEndpoint = (q: CtRoutingPort): boolean =>
      (Math.abs(q.cx - sx) <= 2 && Math.abs(q.cy - sy) <= 2) ||
      (Math.abs(q.cx - tx) <= 2 && Math.abs(q.cy - ty) <= 2);

    const hEdgeStepClean = (ixLeft: number, iy: number): boolean => {
      const hIdx = iy * Math.max(1, nx - 1) + ixLeft;
      const ot = hObsTag[hIdx];
      const segX1 = xs[ixLeft];
      const segX2 = xs[ixLeft + 1];
      const y = ys[iy];
      if (ot !== -1) {
        if (ot >= 0) {
          if (!isOwnObs(ot)) return false;
        } else {
          // Multiple overlapping padded obstacles: allow step if every intersecting obstacle is parentA or parentB
          for (let oi = 0; oi < obsLen; oi++) {
            const o = normalizedObs[oi];
            if (isOwnObs(oi)) continue;
            if (y >= o.y1 - 512 && y <= o.y2 + 512 && segX2 > o.x1 - 512 && segX1 < o.x2 + 512) {
              return false;
            }
          }
        }
      }
      const pt = hPortTag[hIdx];
      if (pt !== -1 && pt !== portIdxA && pt !== portIdxB) {
        if (pt >= 0) {
          if (!isCoincidentWithEndpoint(portList[pt].port)) return false;
        } else {
          // Mixed ports: allow if any hit port is endpoint itself or coincident sibling junction gate
          for (let k = 0; k < portList.length; k++) {
            if (k === portIdxA || k === portIdxB) continue;
            const q = portList[k].port;
            if (q.hidden || isCoincidentWithEndpoint(q)) continue;
            if (y >= q.cy - PORT_HALO && y <= q.cy + PORT_HALO && segX2 >= q.cx - PORT_HALO && segX1 <= q.cx + PORT_HALO) {
              return false;
            }
          }
        }
      }
      return true;
    };

    const vEdgeStepClean = (ix: number, iyBot: number): boolean => {
      const vIdx = iyBot * nx + ix;
      const ot = vObsTag[vIdx];
      const segY1 = ys[iyBot];
      const segY2 = ys[iyBot + 1];
      const x = xs[ix];
      if (ot !== -1) {
        if (ot >= 0) {
          if (!isOwnObs(ot)) return false;
        } else {
          for (let oi = 0; oi < obsLen; oi++) {
            const o = normalizedObs[oi];
            if (isOwnObs(oi)) continue;
            if (x >= o.x1 - 512 && x <= o.x2 + 512 && segY2 > o.y1 - 512 && segY1 < o.y2 + 512) {
              return false;
            }
          }
        }
      }
      const pt = vPortTag[vIdx];
      if (pt !== -1 && pt !== portIdxA && pt !== portIdxB) {
        if (pt >= 0) {
          if (!isCoincidentWithEndpoint(portList[pt].port)) return false;
        } else {
          for (let k = 0; k < portList.length; k++) {
            if (k === portIdxA || k === portIdxB) continue;
            const q = portList[k].port;
            if (q.hidden || isCoincidentWithEndpoint(q)) continue;
            if (x >= q.cx - PORT_HALO && x <= q.cx + PORT_HALO && segY2 >= q.cy - PORT_HALO && segY1 <= q.cy + PORT_HALO) {
              return false;
            }
          }
        }
      }
      return true;
    };

    const sharesEndpoint = (seg: { portAKey: string; portBKey: string }): boolean =>
      seg.portAKey === pAKey ||
      seg.portBKey === pAKey ||
      seg.portAKey === pBKey ||
      seg.portBKey === pBKey;

    const crossAtNodeCost = (ixNode: number, iyNode: number, isContinuingStraightHoriz: boolean, isContinuingStraightVert: boolean): number => {
      let cost = 0;
      const x = xs[ixNode];
      const y = ys[iyNode];
      if (isContinuingStraightHoriz) {
        const vList = vertByXIdx.get(ixNode);
        if (vList) {
          for (const v of vList) {
            if (y > v.minY && y < v.maxY && !sharesEndpoint(v)) {
              cost += 25_000;
            }
          }
        }
      }
      if (isContinuingStraightVert) {
        const hList = horizByYIdx.get(iyNode);
        if (hList) {
          for (const h of hList) {
            if (x > h.minX && x < h.maxX && !sharesEndpoint(h)) {
              cost += 25_000;
            }
          }
        }
      }
      return cost;
    };

    const hStepCrossOverlapCost = (ixLeft: number, iy: number): number => {
      const ax = xs[ixLeft];
      const bx = xs[ixLeft + 1];
      const ay = ys[iy];
      let cost = 0;
      const hList = horizByYIdx.get(iy);
      if (hList) {
        for (const h of hList) {
          if (Math.min(bx, h.maxX) > Math.max(ax, h.minX)) {
            cost += sharesEndpoint(h) ? 500 : 600_000;
          }
        }
      }
      for (let d = 1; d <= 2; d++) {
        if (iy - d >= 0 && ys[iy] - ys[iy - d] < OVERLAP_GAP) {
          const adj = horizByYIdx.get(iy - d);
          if (adj) {
            for (const h of adj) {
              if (Math.min(bx, h.maxX) > Math.max(ax, h.minX) && !sharesEndpoint(h)) cost += 80_000;
            }
          }
        }
        if (iy + d < ny && ys[iy + d] - ys[iy] < OVERLAP_GAP) {
          const adj = horizByYIdx.get(iy + d);
          if (adj) {
            for (const h of adj) {
              if (Math.min(bx, h.maxX) > Math.max(ax, h.minX) && !sharesEndpoint(h)) cost += 80_000;
            }
          }
        }
      }
      for (const h of extraHoriz) {
        if (Math.abs(ay - h.y) < OVERLAP_GAP && Math.min(bx, h.maxX) > Math.max(ax, h.minX)) {
          cost += sharesEndpoint(h) ? 500 : 600_000;
        }
      }
      for (const v of extraVert) {
        if (v.x > ax && v.x < bx && ay > v.minY && ay < v.maxY && !sharesEndpoint(v)) cost += 25_000;
      }
      return cost;
    };

    const vStepCrossOverlapCost = (ix: number, iyBot: number): number => {
      const ay = ys[iyBot];
      const by = ys[iyBot + 1];
      const ax = xs[ix];
      let cost = 0;
      const vList = vertByXIdx.get(ix);
      if (vList) {
        for (const v of vList) {
          if (Math.min(by, v.maxY) > Math.max(ay, v.minY)) {
            cost += sharesEndpoint(v) ? 500 : 600_000;
          }
        }
      }
      for (let d = 1; d <= 2; d++) {
        if (ix - d >= 0 && xs[ix] - xs[ix - d] < OVERLAP_GAP) {
          const adj = vertByXIdx.get(ix - d);
          if (adj) {
            for (const v of adj) {
              if (Math.min(by, v.maxY) > Math.max(ay, v.minY) && !sharesEndpoint(v)) cost += 80_000;
            }
          }
        }
        if (ix + d < nx && xs[ix + d] - xs[ix] < OVERLAP_GAP) {
          const adj = vertByXIdx.get(ix + d);
          if (adj) {
            for (const v of adj) {
              if (Math.min(by, v.maxY) > Math.max(ay, v.minY) && !sharesEndpoint(v)) cost += 80_000;
            }
          }
        }
      }
      for (const v of extraVert) {
        if (Math.abs(ax - v.x) < OVERLAP_GAP && Math.min(by, v.maxY) > Math.max(ay, v.minY)) {
          cost += sharesEndpoint(v) ? 500 : 600_000;
        }
      }
      for (const h of extraHoriz) {
        if (ax > h.minX && ax < h.maxX && h.y > ay && h.y < by && !sharesEndpoint(h)) cost += 25_000;
      }
      return cost;
    };

    // Fast path: check straight / 1-bend L paths if zero obstacle, zero port, zero crossing, zero overlap
    const checkOrthogonalZeroCost = (ix0: number, iy0: number, ix1: number, iy1: number, directTap = false): boolean => {
      if (ix0 === ix1) {
        const lo = Math.min(iy0, iy1);
        const hi = Math.max(iy0, iy1);
        for (let k = lo; k < hi; k++) {
          if (!vEdgeStepClean(ix0, k) || vStepCrossOverlapCost(ix0, k) > 1000) return false;
          if (!directTap && k > lo && crossAtNodeCost(ix0, k, false, true) > 1000) return false;
        }
        return true;
      }
      if (iy0 === iy1) {
        const lo = Math.min(ix0, ix1);
        const hi = Math.max(ix0, ix1);
        for (let k = lo; k < hi; k++) {
          if (!hEdgeStepClean(k, iy0) || hStepCrossOverlapCost(k, iy0) > 1000) return false;
          if (k > lo && crossAtNodeCost(k, iy0, true, false) > 1000) return false;
        }
        return true;
      }
      return false;
    };

    let fastPath: RawPoint[] | null = null;
    if (sIx === tIx || sIy === tIy) {
      if (checkOrthogonalZeroCost(sIx, sIy, tIx, tIy, pA.railTap || pB.railTap)) {
        fastPath = [{ x: sx, y: sy }, { x: tx, y: ty }];
      }
    } else {
      const preferHorizFirst = pA.exitNormal === 'E' || pA.exitNormal === 'W';
      const tryHV = (): RawPoint[] | null =>
        checkOrthogonalZeroCost(sIx, sIy, tIx, sIy) && checkOrthogonalZeroCost(tIx, sIy, tIx, tIy)
          ? [{ x: sx, y: sy }, { x: tx, y: sy }, { x: tx, y: ty }]
          : null;
      const tryVH = (): RawPoint[] | null =>
        checkOrthogonalZeroCost(sIx, sIy, sIx, tIy) && checkOrthogonalZeroCost(sIx, tIy, tIx, tIy)
          ? [{ x: sx, y: sy }, { x: sx, y: ty }, { x: tx, y: ty }]
          : null;
      // Facing ports should leave both symbols normally, with the jog midway in the gap.
      const mx = xIdxMap.get(Math.round((sx + tx) / 2));
      const my = yIdxMap.get(Math.round((sy + ty) / 2));
      if (my !== undefined && Math.abs(sy - ty) >= 2 * PORT_STUB &&
          pA.exitNormal === (sy < ty ? 'S' : 'N') && pB.exitNormal === (sy < ty ? 'N' : 'S') &&
          checkOrthogonalZeroCost(sIx, sIy, sIx, my) && checkOrthogonalZeroCost(sIx, my, tIx, my) &&
          checkOrthogonalZeroCost(tIx, my, tIx, tIy)) {
        fastPath = [{ x: sx, y: sy }, { x: sx, y: ys[my] }, { x: tx, y: ys[my] }, { x: tx, y: ty }];
      } else if (mx !== undefined && Math.abs(sx - tx) >= 2 * PORT_STUB &&
          pA.exitNormal === (sx < tx ? 'E' : 'W') && pB.exitNormal === (sx < tx ? 'W' : 'E') &&
          checkOrthogonalZeroCost(sIx, sIy, mx, sIy) && checkOrthogonalZeroCost(mx, sIy, mx, tIy) &&
          checkOrthogonalZeroCost(mx, tIy, tIx, tIy)) {
        fastPath = [{ x: sx, y: sy }, { x: xs[mx], y: sy }, { x: xs[mx], y: ty }, { x: tx, y: ty }];
      }
      fastPath ??= preferHorizFirst ? tryHV() ?? tryVH() : tryVH() ?? tryHV();
    }

    if (fastPath) {
      const clean = simplifyOrthogonalPath(fastPath);
      result.set(e.key, clean);
      recordPathSegments(clean, e.key, pAKey, pBKey);
      continue;
    }

    // 3. Full Bitmap A* over grid with soft penalty for crossings/bends
    gScore.fill(Number.POSITIVE_INFINITY);
    parentState.fill(-1);
    closedSet.fill(0);

    const pq = new MinHeap<number>();
    const startH = (sIy * nx + sIx) * 2;
    const startV = startH + 1;
    const h0 = Math.abs(tx - sx) + Math.abs(ty - sy);

    const initDirBias = (dir: 0 | 1): number => {
      if (!pA.exitNormal) return 0;
      const wantsH = pA.exitNormal === 'E' || pA.exitNormal === 'W';
      return (wantsH ? dir === 0 : dir === 1) ? 0 : 12_000;
    };

    const goalDirBias = (entryDir: 0 | 1): number => {
      if (!pB.exitNormal) return 0;
      const wantsH = pB.exitNormal === 'E' || pB.exitNormal === 'W';
      return (wantsH ? entryDir === 0 : entryDir === 1) ? 0 : 12_000;
    };

    gScore[startH] = initDirBias(0);
    gScore[startV] = initDirBias(1);
    pq.push(gScore[startH] + h0, startH);
    pq.push(gScore[startV] + h0, startV);

    let bestGoalState = -1;
    let bestGoalCost = Number.POSITIVE_INFINITY;
    let expansions = 0;
    const MAX_EXPANSIONS = 35_000;

    while (pq.size > 0 && expansions < MAX_EXPANSIONS) {
      const state = pq.pop()!;
      if (closedSet[state] === 1) continue;
      closedSet[state] = 1;
      expansions++;

      const curCost = gScore[state];
      if (curCost >= bestGoalCost) break;

      const dir = state & 1;
      const cell = state >> 1;
      const ix = cell % nx;
      const iy = (cell - ix) / nx;

      if (ix === tIx && iy === tIy) {
        const totalGoalCost = curCost + goalDirBias(dir as 0 | 1);
        if (totalGoalCost < bestGoalCost) {
          bestGoalState = state;
          bestGoalCost = totalGoalCost;
        }
        continue;
      }

      // Expand 4 orthogonal neighbors (weighted A* guides cleanly across large A3/expanded sheets)
      const tryStep = (nIx: number, nIy: number, nDir: 0 | 1, stepLen: number, blockedPenalty: number): void => {
        const nState = (nIy * nx + nIx) * 2 + nDir;
        if (closedSet[nState] === 1) return;
        const bendCost = dir !== nDir ? 8_000 : 0;
        const isStraightThruOrigin = !(ix === sIx && iy === sIy);
        const nodeCross =
          isStraightThruOrigin && dir === nDir
            ? crossAtNodeCost(ix, iy, nDir === 0, nDir === 1)
            : 0;
        const nextG = curCost + stepLen + bendCost + blockedPenalty + nodeCross;
        if (nextG < gScore[nState]) {
          gScore[nState] = nextG;
          parentState[nState] = state;
          const h = Math.abs(tx - xs[nIx]) + Math.abs(ty - ys[nIy]);
          pq.push(nextG + h * 1.35, nState);
        }
      };

      // Left / Right (dir = 0)
      if (ix > 0) {
        const clean = hEdgeStepClean(ix - 1, iy);
        const pen = clean ? hStepCrossOverlapCost(ix - 1, iy) : 12_000_000;
        tryStep(ix - 1, iy, 0, xs[ix] - xs[ix - 1], pen);
      }
      if (ix + 1 < nx) {
        const clean = hEdgeStepClean(ix, iy);
        const pen = clean ? hStepCrossOverlapCost(ix, iy) : 12_000_000;
        tryStep(ix + 1, iy, 0, xs[ix + 1] - xs[ix], pen);
      }
      // Up / Down (dir = 1)
      if (iy > 0) {
        const clean = vEdgeStepClean(ix, iy - 1);
        const pen = clean ? vStepCrossOverlapCost(ix, iy - 1) : 12_000_000;
        tryStep(ix, iy - 1, 1, ys[iy] - ys[iy - 1], pen);
      }
      if (iy + 1 < ny) {
        const clean = vEdgeStepClean(ix, iy);
        const pen = clean ? vStepCrossOverlapCost(ix, iy) : 12_000_000;
        tryStep(ix, iy + 1, 1, ys[iy + 1] - ys[iy], pen);
      }
    }

    let pts: RawPoint[];
    if (bestGoalState >= 0) {
      const rev: RawPoint[] = [];
      let cur = bestGoalState;
      while (cur >= 0) {
        const cell = cur >> 1;
        const cx = xs[cell % nx];
        const cy = ys[Math.floor(cell / nx)];
        rev.push({ x: cx, y: cy });
        cur = parentState[cur];
      }
      rev.reverse();
      pts = simplifyOrthogonalPath(rev);
    } else {
      const midX = Math.round((sx + tx) / 2);
      pts = simplifyOrthogonalPath([
        { x: sx, y: sy },
        { x: midX, y: sy },
        { x: midX, y: ty },
        { x: tx, y: ty },
      ]);
    }

    result.set(e.key, pts);
    recordPathSegments(pts, e.key, pAKey, pBKey);
  }

  return result;
}

/**
 * Millimeter-domain wrapper over `routeCtConnections` for `layoutRouter` & `svgRenderer`.
 */
export function routeDocumentConnectionsMm(doc: CircuitDocument): Map<string, Point2D[]> {
  const sheetW = doc.metadata.sheetWidthMm || 297;
  const sheetH = doc.metadata.sheetHeightMm || 210;
  const mmToRaw = (mm: number): number => Math.round(mm * FS_UNIT_PER_MM);

  const bounds: CtSheetBounds = {
    minX: mmToRaw(4),
    minY: mmToRaw(4),
    maxX: mmToRaw(Math.max(40, sheetW - 4)),
    maxY: mmToRaw(Math.max(40, sheetH - 4)),
  };

  const obstacles: CtRoutingObstacle[] = [];
  const ports = new Map<string, CtRoutingPort>();

  // A single-port cap or silencer is drawn directly on its host. Routing it as a
  // separate device forces real hoses around invisible obstacles.
  const degree = new Map<string, number>();
  for (const e of doc.connections) for (const p of [e.from, e.to]) {
    degree.set(p.componentId, (degree.get(p.componentId) ?? 0) + 1);
  }
  for (const comp of doc.components) {
    if (!comp.layout) continue;
    if ((comp.type === 'blind_plug' || comp.type === 'exhaust_silencer') && degree.get(comp.id) === 1) continue;
    const proto = getFluidSim45Prototype(comp.type);
    const baseW = proto?.sizeMm.width ?? 20;
    const baseH = proto?.sizeMm.height ?? 12;
    const rot = symbolRotation(comp);
    const flip = mirrorToFlippedCode(
      comp.mirror ?? comp.layout.mirror,
      comp.flipped ?? comp.layout.flipped,
    );
    const boxW = rot === 90 || rot === 270 ? baseH : baseW;
    const boxH = rot === 90 || rot === 270 ? baseW : baseH;
    const ox = comp.layout.x;
    const oy = comp.layout.y;

    const taps = comp.type === 'pneumatic_manifold' ? comp.layout.tapOffsetsMm : undefined;
    if (!taps) obstacles.push({
      ownerId: comp.id,
      id: comp.id,
      x1: mmToRaw(ox),
      y1: mmToRaw(oy),
      x2: mmToRaw(ox + boxW),
      y2: mmToRaw(oy + boxH),
    });

    for (const g of proto?.gates ?? []) {
      if (!g.portName) continue;
      if (taps && !Object.hasOwn(taps, g.portName)) continue;
      const tPos = symbolPort(comp, g.portName);
      ports.set(`${comp.id}::${g.portName}`, {
        parentId: comp.id,
        cx: mmToRaw(ox + tPos.x),
        cy: mmToRaw(oy + tPos.y),
        exitNormal: transformNormal(g.normal, rot, flip),
        railTap: !!taps,
      });
    }
  }

  const edges: CtRoutingEdge[] = [];
  for (const edge of doc.connections) {
    const kFrom = `${edge.from.componentId}::${edge.from.port}`;
    const kTo = `${edge.to.componentId}::${edge.to.port}`;
    if (!ports.has(kFrom) || !ports.has(kTo)) continue;
    edges.push({ key: edge.id, fromPortId: kFrom, toPortId: kTo });
  }

  const rawPaths = routeCtConnections({ bounds, obstacles, ports, edges });
  const out = new Map<string, Point2D[]>();
  for (const [k, rawPts] of rawPaths.entries()) {
    out.set(
      k,
      rawPts.map((p) => ({
        x: Number((p.x / FS_UNIT_PER_MM).toFixed(2)),
        y: Number((p.y / FS_UNIT_PER_MM).toFixed(2)),
      })),
    );
  }
  return out;
}
