/**
 * General Topological Schematic Layout Engine (FluidSIM-MCP v3, Level 4).
 *
 * Strictly imports ONLY Level 0 (`core/`), Level 1 (`registry/`), Level 2 (`ir/`),
 * and Level 3 (`routing/`) — ZERO imports from `codec/` or `simulator/`.
 *
 * Enhancements over v2:
 * - Preserves `doc.nets[]` via `{ preserveNetsOnDocument: true }`
 * - Supports `{ skipRouting: true }` so `.ct` emission runs wire routing strictly once
 * - Preserves `DIN_A4_PORTRAIT` (210x297) cleanly without misclassifying as A3
 * - Wraps large electrical rung banks & scales sheet bounds dynamically at N~100 (0 OOB)
 */

import type { CircuitDocument, ComponentNode, FluidSimFlippedCode } from '../core/circuit';
import {
  mirrorToFlippedCode,
  normalizeRotationDeg,
  transformBox,
  transformPoint,
  type RotationDeg,
} from '../core/d4Transform';
import { normalizeCircuitTopology } from '../ir/lowerTopology';
import { getCatalogComponent, getFluidSim45Prototype } from '../registry/fluidsim45Registry';
import { routeDocumentConnectionsMm } from '../routing/wireRouter';
import { symbolPort, symbolRotation, symbolSize } from '../routing/schematicGeometry';
import { alignBranches } from './alignBranches';

const GRID_MM = 5;
const MIN_CLEARANCE_MM = 9;
const MARGIN_X_MM = 16;
const MARGIN_Y_MM = 16;
const HEADER_SAFE_Y_MM = 36;

function snap(v: number): number {
  return Math.round(v / GRID_MM) * GRID_MM;
}

function naturalCompare(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

export function getEffectiveRotationDeg(comp: ComponentNode): RotationDeg {
  return normalizeRotationDeg(comp.rotationDeg ?? comp.layout?.rotationDeg);
}

export function getEffectiveOrientation(comp: ComponentNode): {
  rotationDeg: RotationDeg;
  flipped: FluidSimFlippedCode;
} {
  return {
    rotationDeg: getEffectiveRotationDeg(comp),
    flipped: mirrorToFlippedCode(
      comp.mirror ?? comp.layout?.mirror,
      comp.mirror !== undefined ? undefined : (comp.flipped ?? comp.layout?.flipped),
    ),
  };
}

export function getBaseDimensionsMm(comp: ComponentNode): { w: number; h: number } {
  const s = symbolSize(comp);
  return { w: s.width, h: s.height };
}

export function getRotatedDimensions(comp: ComponentNode): { w: number; h: number } {
  const base = getBaseDimensionsMm(comp);
  return transformBox(base.w, base.h, symbolRotation(comp), getEffectiveOrientation(comp).flipped);
}

export function getVisualPaddingRightMm(comp: ComponentNode): number {
  if (comp.type === 'pressure_switch_differential') return 8;
  if (comp.type === 'pressure_converter_pe') return 11;
  if (comp.type === 'valve_solenoid') return 2;
  if (comp.type === 'limit_switch_no' || comp.type === 'limit_switch_nc') return 6;
  if (comp.type === 'cylinder_double_acting' || comp.type === 'cylinder_single_acting') return 14;
  return 0;
}

export function rotatePortOffset(
  offset: { x: number; y: number },
  baseW: number,
  baseH: number,
  rot: RotationDeg,
): { x: number; y: number } {
  return transformPoint(offset.x, offset.y, baseW, baseH, rot, 0);
}

export function getEffectivePortOffset(comp: ComponentNode, portName: string): { x: number; y: number } {
  return symbolPort(comp, portName);
}

const BACKBONE_TYPES = new Set(['air_source', 'air_service_unit', 'pneumatic_manifold']);
const TERMINATOR_TYPES = new Set(['exhaust_silencer', 'blind_plug']);
const ACTUATOR_TYPES = new Set([
  'cylinder_single_acting',
  'cylinder_double_acting',
  'cylinder_rodless',
  'swivel_drive',
  'air_motor',
  'vacuum_sucker',
]);

function semanticBaseRank(
  comp: ComponentNode,
  doc: CircuitDocument,
  compById: Map<string, ComponentNode>,
): number {
  if (ACTUATOR_TYPES.has(comp.type)) return 0;
  if (
    comp.type === 'flow_control_one_way' ||
    comp.type === 'throttle_valve' ||
    comp.type === 'check_valve' ||
    comp.type === 'check_valve_spring' ||
    comp.type === 'check_valve_pilot_open' ||
    comp.type === 'quick_exhaust_valve' ||
    comp.type === 'air_filter' ||
    comp.type === 'nozzle' ||
    comp.type === 'orifice' ||
    comp.type === 'pressure_gauge' ||
    comp.type === 'pressure_switch_differential' ||
    comp.type === 'pressure_switch_pew'
  ) {
    return 1;
  }
  if (
    comp.type === 'vacuum_suction_nozzle' ||
    comp.type === 'shuttle_valve_or' ||
    comp.type === 'dual_pressure_valve_and' ||
    comp.type === 'air_reservoir' ||
    comp.type === 'pressure_regulator' ||
    comp.type === 'pressure_relief_valve'
  ) {
    return 2;
  }
  if (
    comp.type === 'valve_5_2' ||
    comp.type === 'valve_4_2' ||
    comp.type === 'valve_5_3' ||
    comp.type === 'valve_2_2'
  ) {
    return 3;
  }
  if (comp.type === 'valve_3_2') {
    const drivesWorkElement = doc.connections.some((e) => {
      const otherId =
        e.from.componentId === comp.id && e.from.port === '2'
          ? e.to.componentId
          : e.to.componentId === comp.id && e.to.port === '2'
            ? e.from.componentId
            : null;
      if (!otherId) return false;
      const other = compById.get(otherId);
      if (!other) return false;
      return (
        ACTUATOR_TYPES.has(other.type) ||
        other.type === 'flow_control_one_way' ||
        other.type === 'throttle_valve' ||
        other.type === 'quick_exhaust_valve' ||
        other.type === 'vacuum_suction_nozzle' ||
        other.type === 'nozzle' ||
        other.type === 'orifice'
      );
    });
    return drivesWorkElement ? 3 : 4;
  }
  if (comp.type === 'time_delay_valve' || comp.type === 'pressure_sequence_valve') {
    return 4;
  }
  return 2;
}

export function autoLayoutCircuit(
  rawDoc: CircuitDocument,
  options?: { incremental?: boolean; skipRouting?: boolean; strategy?: 'layered' | 'aligned' | 'spaced' },
): CircuitDocument {
  const incremental = options?.incremental ?? false;
  const spaced = options?.strategy === 'spaced';
  const skipRouting = options?.skipRouting ?? false;

  const { document: normalizedDoc } = normalizeCircuitTopology(rawDoc, {
    preserveNetsOnDocument: true,
  });

  const isExplicitPortrait = normalizedDoc.metadata.sheetSize === 'DIN_A4_PORTRAIT';
  let targetSheetWidthMm = Math.max(normalizedDoc.metadata.sheetWidthMm || (isExplicitPortrait ? 210 : 297), 210);
  let targetSheetHeightMm = Math.max(normalizedDoc.metadata.sheetHeightMm || (isExplicitPortrait ? 297 : 210), 148);
  let targetSheetSize = normalizedDoc.metadata.sheetSize;

  const components: ComponentNode[] = normalizedDoc.components.map((c) => {
    const orient = getEffectiveOrientation(c);
    return {
      ...c,
      rotationDeg: orient.rotationDeg !== 0 ? orient.rotationDeg : c.rotationDeg,
      flipped: orient.flipped !== 0 ? orient.flipped : c.flipped,
      // A full redraw must not depend on stale coordinates from a previous run.
      layout: incremental && c.layout ? { ...c.layout, rotationDeg: orient.rotationDeg } : undefined,
    };
  });

  const compById = new Map<string, ComponentNode>(components.map((c) => [c.id, c]));

  const neighborIds = new Map<string, Set<string>>();
  for (const e of normalizedDoc.connections) {
    const a = neighborIds.get(e.from.componentId) ?? new Set<string>();
    a.add(e.to.componentId);
    neighborIds.set(e.from.componentId, a);
    const b = neighborIds.get(e.to.componentId) ?? new Set<string>();
    b.add(e.from.componentId);
    neighborIds.set(e.to.componentId, b);
  }

  const pneuUnplaced: ComponentNode[] = [];
  const elecLayers = new Map<number, ComponentNode[]>();
  const extraLibUnplaced: ComponentNode[] = [];
  let hasElectricalComponents = false;

  for (const comp of components) {
    const def = getCatalogComponent(comp.type);
    const layer = def?.layoutLayer ?? 3;
    if (layer >= 10 && layer < 20) hasElectricalComponents = true;
    if (incremental && comp.layout) continue;
    if (layer >= 20) {
      extraLibUnplaced.push(comp);
    } else if (layer >= 10) {
      const list = elecLayers.get(layer) ?? [];
      list.push(comp);
      elecLayers.set(layer, list);
    } else {
      pneuUnplaced.push(comp);
    }
  }

  const allElecCount = Array.from(elecLayers.values()).reduce((sum, arr) => sum + arr.length, 0);
  const shouldTryStackedAlignedPneu =
    hasElectricalComponents &&
    !incremental &&
    options?.strategy !== 'spaced' &&
    options?.strategy !== 'layered' &&
    pneuUnplaced.length > 0 &&
    (pneuUnplaced.length >= 10 || allElecCount >= 16);

  // Promote sheet size automatically only when component density exceeds A4
  if (!incremental && targetSheetWidthMm < 400 && components.length > (isExplicitPortrait ? 18 : 14)) {
    targetSheetWidthMm = 420;
    targetSheetHeightMm = 297;
    targetSheetSize = 'DIN_A3_LANDSCAPE';
  }
  if (!incremental && !shouldTryStackedAlignedPneu && components.length > 55) {
    targetSheetWidthMm = Math.max(targetSheetWidthMm, 580);
    targetSheetHeightMm = Math.max(targetSheetHeightMm, 420);
    targetSheetSize = 'DIN_A3_LANDSCAPE';
  }

  const computePrintableRight = (wMm: number): { printableRight: number; pneuRight: number } => {
    const printableRight =
      wMm >= 400 ? wMm - MARGIN_X_MM - 8 : Math.min(wMm - MARGIN_X_MM, Math.max(185, wMm - 22));
    const pneuRight = hasElectricalComponents ? Math.max(wMm * 0.48, 175) : printableRight;
    return { printableRight, pneuRight };
  };

  let { printableRight: maxPrintableRightMm, pneuRight: pneuMaxRightMm } =
    computePrintableRight(targetSheetWidthMm);

  if (shouldTryStackedAlignedPneu) {
    targetSheetWidthMm = Math.max(targetSheetWidthMm, 420);
    targetSheetHeightMm = Math.max(targetSheetHeightMm, 297);
    targetSheetSize = 'DIN_A3_LANDSCAPE';
    ({ printableRight: maxPrintableRightMm, pneuRight: pneuMaxRightMm } =
      computePrintableRight(targetSheetWidthMm));
  }

  let maxPneuX = MARGIN_X_MM;
  let maxPneuY = HEADER_SAFE_Y_MM;
  for (const comp of components) {
    if (comp.layout) {
      const def = getCatalogComponent(comp.type);
      if ((def?.layoutLayer ?? 3) < 10) {
        const { w, h } = getRotatedDimensions(comp);
        maxPneuX = Math.max(maxPneuX, comp.layout.x + w);
        maxPneuY = Math.max(maxPneuY, comp.layout.y + h);
      }
    }
  }

  const alignedPneuIds = new Set<string>();
  if (shouldTryStackedAlignedPneu) {
    const tempDoc: CircuitDocument = { ...normalizedDoc, components };
    if (
      alignBranches(tempDoc, targetSheetWidthMm, 192, {
        pneumaticSubgraphOnly: true,
        compactHeightMm: 192,
      })
    ) {
      for (const comp of pneuUnplaced) {
        if (!comp.layout) continue;
        alignedPneuIds.add(comp.id);
        const { w, h } = getRotatedDimensions(comp);
        maxPneuX = Math.max(maxPneuX, comp.layout.x + w);
        if (!TERMINATOR_TYPES.has(comp.type)) {
          maxPneuY = Math.max(maxPneuY, comp.layout.y + h);
        }
      }
      pneuUnplaced.length = 0;
    }
  }

  // 1. Pneumatic Topological Branch & Backbone Layout
  if (pneuUnplaced.length > 0) {
    const backboneIds = new Set<string>();
    for (const c of pneuUnplaced) {
      if (BACKBONE_TYPES.has(c.type)) backboneIds.add(c.id);
    }
    const SUPPLY_ACCESSORY_TYPES = new Set([
      'pressure_gauge',
      'pressure_switch_differential',
      'pressure_switch_pew',
      'accumulator',
      'air_filter',
      'pressure_regulator',
      'shutoff_valve',
    ]);
    const backboneGroups = new Set<string>();
    for (const c of pneuUnplaced) {
      if (backboneIds.has(c.id) && c.group) backboneGroups.add(c.group);
    }
    let addedBackbone = true;
    while (addedBackbone) {
      addedBackbone = false;
      for (const c of pneuUnplaced) {
        if (backboneIds.has(c.id)) continue;
        const isJunction = c.type === 'pneumatic_junction';
        const isTerm = TERMINATOR_TYPES.has(c.type);
        const isAccessory = SUPPLY_ACCESSORY_TYPES.has(c.type);
        if (!isJunction && !isTerm && !isAccessory) continue;
        const nbrs = neighborIds.get(c.id);
        const touchesBackbone = nbrs ? [...nbrs].some((nid) => backboneIds.has(nid)) : false;
        const inBackboneGroup = isAccessory && c.group !== undefined && backboneGroups.has(c.group);
        if (touchesBackbone || inBackboneGroup) {
          backboneIds.add(c.id);
          addedBackbone = true;
        }
      }
    }

    const branchCandidates = pneuUnplaced.filter((c) => !backboneIds.has(c.id));
    const branchCandidateSet = new Set(branchCandidates.map((c) => c.id));
    const branches: ComponentNode[][] = [];

    const hasExplicitGroups = branchCandidates.some((c) => Boolean(c.group || c.sectionLabel));
    if (hasExplicitGroups) {
      const grouped = new Map<string, ComponentNode[]>();
      const assignedGroup = new Map<string, string>();
      const ungrouped: ComponentNode[] = [];
      for (const c of branchCandidates) {
        const gKey = c.group || c.sectionLabel;
        if (gKey) {
          const arr = grouped.get(gKey) ?? [];
          arr.push(c);
          grouped.set(gKey, arr);
          assignedGroup.set(c.id, gKey);
        } else {
          ungrouped.push(c);
        }
      }
      let propagated = true;
      while (propagated) {
        propagated = false;
        for (let i = ungrouped.length - 1; i >= 0; i--) {
          const c = ungrouped[i];
          const counts = new Map<string, number>();
          for (const nid of neighborIds.get(c.id) ?? []) {
            const ng = assignedGroup.get(nid);
            if (ng) counts.set(ng, (counts.get(ng) ?? 0) + 1);
          }
          if (counts.size > 0) {
            if (counts.size > 1 && c.type !== 'pneumatic_junction' && !TERMINATOR_TYPES.has(c.type)) continue;
            const bestGroup = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
            const arr = grouped.get(bestGroup) ?? [];
            arr.push(c);
            grouped.set(bestGroup, arr);
            assignedGroup.set(c.id, bestGroup);
            ungrouped.splice(i, 1);
            propagated = true;
          }
        }
      }
      for (const g of grouped.values()) branches.push(g);
      if (ungrouped.length > 0) {
        const seen = new Set<string>();
        const unSet = new Set(ungrouped.map((c) => c.id));
        for (const start of ungrouped) {
          if (seen.has(start.id)) continue;
          const compGroup: ComponentNode[] = [];
          const q = [start];
          seen.add(start.id);
          while (q.length > 0) {
            const cur = q.shift()!;
            compGroup.push(cur);
            for (const nid of neighborIds.get(cur.id) ?? []) {
              if (!seen.has(nid) && unSet.has(nid)) {
                const nc = compById.get(nid);
                if (nc) {
                  seen.add(nid);
                  q.push(nc);
                }
              }
            }
          }
          branches.push(compGroup);
        }
      }
    } else {
      const visited = new Set<string>();
      for (const start of branchCandidates) {
        if (visited.has(start.id)) continue;
        const group: ComponentNode[] = [];
        const queue: ComponentNode[] = [start];
        visited.add(start.id);
        while (queue.length > 0) {
          const cur = queue.shift()!;
          group.push(cur);
          for (const nid of neighborIds.get(cur.id) ?? []) {
            if (!visited.has(nid) && branchCandidateSet.has(nid)) {
              const next = compById.get(nid);
              if (next) {
                visited.add(nid);
                queue.push(next);
              }
            }
          }
        }
        branches.push(group);
      }
    }

    if (targetSheetWidthMm < 400 && targetSheetSize === 'DIN_A4_LANDSCAPE' && branches.length >= 3) {
      targetSheetWidthMm = 420;
      targetSheetHeightMm = 297;
      targetSheetSize = 'DIN_A3_LANDSCAPE';
      ({ printableRight: maxPrintableRightMm, pneuRight: pneuMaxRightMm } =
        computePrintableRight(targetSheetWidthMm));
    }

    const branchSortKey = (group: ComponentNode[]): string => {
      for (const c of group) {
        const m = c.group?.trim().match(/^(\d+)/);
        if (m) return `0:${m[1].padStart(4, '0')}`;
      }
      for (const c of group) {
        const m = c.sectionLabel?.trim().match(/^(\d+)/);
        if (m) return `0:${m[1].padStart(4, '0')}`;
      }
      const grp = group.find((c) => c.group);
      if (grp) return `0:${grp.group}`;
      const sec = group.find((c) => c.sectionLabel);
      if (sec) return `0:${sec.sectionLabel}`;
      const actuators = group
        .filter((c) => ACTUATOR_TYPES.has(c.type))
        .sort((a, b) => naturalCompare(a.label || a.id, b.label || b.id));
      if (actuators.length > 0) return `1:${actuators[0].label || actuators[0].id}`;
      const sorted = [...group].sort((a, b) => naturalCompare(a.label || a.id, b.label || b.id));
      return `2:${sorted[0]?.label || sorted[0]?.id || ''}`;
    };
    branches.sort((a, b) => naturalCompare(branchSortKey(a), branchSortKey(b)));

    const rankOf = new Map<string, number>();
    for (const group of branches) {
      const groupSet = new Set(group.map((c) => c.id));
      for (const c of group) {
        if (c.type === 'pneumatic_junction' || TERMINATOR_TYPES.has(c.type)) continue;
        rankOf.set(c.id, semanticBaseRank(c, normalizedDoc, compById));
      }
      const actuators = group.filter((c) => ACTUATOR_TYPES.has(c.type));
      if (actuators.length > 0) {
        const distFromAct = new Map<string, number>();
        const q: string[] = [];
        for (const a of actuators) {
          distFromAct.set(a.id, 0);
          q.push(a.id);
        }
        while (q.length > 0) {
          const curId = q.shift()!;
          const curDist = distFromAct.get(curId)!;
          for (const nid of neighborIds.get(curId) ?? []) {
            if (!groupSet.has(nid) || distFromAct.has(nid)) continue;
            const nc = compById.get(nid);
            if (!nc || TERMINATOR_TYPES.has(nc.type)) continue;
            const inc = nc.type === 'pneumatic_junction' ? 0.5 : 1;
            distFromAct.set(nid, curDist + inc);
            q.push(nid);
          }
        }
        for (const c of group) {
          if (c.type === 'pneumatic_junction' || TERMINATOR_TYPES.has(c.type)) continue;
          const base = rankOf.get(c.id) ?? 2;
          const d = distFromAct.get(c.id);
          if (base === 1 && d !== undefined && d >= 1.8) {
            rankOf.set(c.id, 1.5);
          }
        }
      }

      for (let pass = 0; pass < 3; pass++) {
        for (const c of group) {
          if (c.type !== 'pneumatic_junction') continue;
          const nbrRanks: number[] = [];
          for (const nid of neighborIds.get(c.id) ?? []) {
            if (!groupSet.has(nid)) continue;
            const nr = rankOf.get(nid);
            if (nr !== undefined) nbrRanks.push(nr);
          }
          if (nbrRanks.length > 0) {
            const avg = nbrRanks.reduce((s, v) => s + v, 0) / nbrRanks.length;
            rankOf.set(c.id, Math.round(avg * 2) / 2);
          } else {
            rankOf.set(c.id, 1.5);
          }
        }
      }

      for (const c of group) {
        if (!TERMINATOR_TYPES.has(c.type)) continue;
        let hostRank = 3;
        for (const nid of neighborIds.get(c.id) ?? []) {
          const nr = rankOf.get(nid);
          if (nr !== undefined) {
            hostRank = nr;
            break;
          }
        }
        rankOf.set(c.id, hostRank);
      }
    }

    const usableSpanMm = Math.max(120, pneuMaxRightMm - MARGIN_X_MM);
    const colGapMm = branches.length > 1 ? (spaced ? 24 : 16) : 0;
    const availableForColsMm = Math.max(80, usableSpanMm - colGapMm * Math.max(0, branches.length - 1));

    const branchWeights = branches.map((group) => {
      const byRank = new Map<number, ComponentNode[]>();
      for (const c of group) {
        const r = rankOf.get(c.id) ?? 2;
        const arr = byRank.get(r) ?? [];
        arr.push(c);
        byRank.set(r, arr);
      }
      let maxRowW = 50;
      for (const comps of byRank.values()) {
        const visible = comps.filter((c) => !TERMINATOR_TYPES.has(c.type));
        const active = visible.length > 0 ? visible : comps;
        const sumW = active.reduce((s, c) => s + getRotatedDimensions(c).w + getVisualPaddingRightMm(c), 0);
        const effW = Math.min(sumW + Math.max(0, active.length - 1) * (MIN_CLEARANCE_MM + 4), 170);
        maxRowW = Math.max(maxRowW, effW);
      }
      return maxRowW;
    });

    const totalWeight = branchWeights.reduce((a, b) => a + b, 0) || 1;
    let colCursorX = MARGIN_X_MM;
    let maxBranchBottomY = HEADER_SAFE_Y_MM;

    for (let bIdx = 0; bIdx < branches.length; bIdx++) {
      const group = branches[bIdx];
      const colWidth =
        branches.length === 1
          ? availableForColsMm
          : Math.max(60, snap((branchWeights[bIdx] / totalWeight) * availableForColsMm));
      const colLeft = colCursorX;
      const colRight =
        bIdx === branches.length - 1 ? Math.max(colLeft + colWidth, pneuMaxRightMm) : colLeft + colWidth;
      const colSpan = Math.max(55, colRight - colLeft);

      const byRank = new Map<number, ComponentNode[]>();
      for (const c of group) {
        const r = rankOf.get(c.id) ?? 2;
        const arr = byRank.get(r) ?? [];
        arr.push(c);
        byRank.set(r, arr);
      }
      const sortedRanks = Array.from(byRank.keys()).sort((a, b) => a - b);

      const rankOrder = new Map<number, ComponentNode[]>();
      for (const r of sortedRanks) {
        const list = [...byRank.get(r)!].sort((a, b) => naturalCompare(a.label || a.id, b.label || b.id));
        rankOrder.set(r, list);
      }

      const posIndex = new Map<string, number>();
      const refreshIndices = (): void => {
        for (const list of rankOrder.values()) {
          list.forEach((c, i) => posIndex.set(c.id, i));
        }
      };
      refreshIndices();

      for (let sweep = 0; sweep < 2; sweep++) {
        for (let ri = 1; ri < sortedRanks.length; ri++) {
          const r = sortedRanks[ri];
          const prevRankSet = new Set(rankOrder.get(sortedRanks[ri - 1])!.map((c) => c.id));
          const list = rankOrder.get(r)!;
          list.sort((a, b) => {
            const bary = (node: ComponentNode): number => {
              let sum = 0;
              let cnt = 0;
              for (const nid of neighborIds.get(node.id) ?? []) {
                if (prevRankSet.has(nid)) {
                  sum += posIndex.get(nid) ?? 0;
                  cnt++;
                }
              }
              return cnt > 0 ? sum / cnt : posIndex.get(node.id) ?? 0;
            };
            const diff = bary(a) - bary(b);
            if (Math.abs(diff) > 0.01) return diff;
            return naturalCompare(a.label || a.id, b.label || b.id);
          });
          refreshIndices();
        }
        for (let ri = sortedRanks.length - 2; ri >= 0; ri--) {
          const r = sortedRanks[ri];
          const nextRankSet = new Set(rankOrder.get(sortedRanks[ri + 1])!.map((c) => c.id));
          const list = rankOrder.get(r)!;
          list.sort((a, b) => {
            const bary = (node: ComponentNode): number => {
              let sum = 0;
              let cnt = 0;
              for (const nid of neighborIds.get(node.id) ?? []) {
                if (nextRankSet.has(nid)) {
                  sum += posIndex.get(nid) ?? 0;
                  cnt++;
                }
              }
              return cnt > 0 ? sum / cnt : posIndex.get(node.id) ?? 0;
            };
            const diff = bary(a) - bary(b);
            if (Math.abs(diff) > 0.01) return diff;
            return naturalCompare(a.label || a.id, b.label || b.id);
          });
          refreshIndices();
        }
      }

      const itemGap = MIN_CLEARANCE_MM + (spaced ? 12 : 4);
      const hasDualManifolds = pneuUnplaced.filter((c) => c.type === 'pneumatic_manifold').length >= 2;
      const branchBudgetH = Math.max(85, targetSheetHeightMm - (backboneIds.size > 0 ? (hasDualManifolds ? 100 : 86) : 42) - HEADER_SAFE_Y_MM);
      const estRowCount = Math.max(1, sortedRanks.length);
      const estRowsH = sortedRanks.reduce((sum, r) => {
        const comps = rankOrder.get(r)!;
        return sum + Math.max(10, ...comps.map((c) => getRotatedDimensions(c).h));
      }, 0);
      const rowGap = Math.max(
        MIN_CLEARANCE_MM + 1,
        Math.min(MIN_CLEARANCE_MM + (spaced ? 18 : 10), Math.floor((branchBudgetH - estRowsH) / Math.max(1, estRowCount - 1))),
      );
      const hasAnyHeading = branches.some((g) => g.some((c) => Boolean(c.sectionLabel)));
      let cursorY = hasAnyHeading ? 48 : HEADER_SAFE_Y_MM;

      for (const r of sortedRanks) {
        const comps = rankOrder.get(r)!;
        const rows: ComponentNode[][] = [];
        let curRow: ComponentNode[] = [];
        let curRowW = 0;
        for (const comp of comps) {
          const w = getRotatedDimensions(comp).w + getVisualPaddingRightMm(comp);
          const needed = curRow.length === 0 ? w : curRowW + itemGap + w;
          if (curRow.length > 0 && needed > colSpan) {
            rows.push(curRow);
            curRow = [comp];
            curRowW = w;
          } else {
            curRow.push(comp);
            curRowW = needed;
          }
        }
        if (curRow.length > 0) rows.push(curRow);

        for (const row of rows) {
          const rowTotalW =
            row.reduce((s, c) => s + getRotatedDimensions(c).w + getVisualPaddingRightMm(c), 0) +
            Math.max(0, row.length - 1) * itemGap;
          const defaultStartX = snap(Math.max(colLeft, colLeft + (colSpan - rowTotalW) / 2));

          const idealXByComp = new Map<string, number>();
          for (const comp of row) {
            const deltas: number[] = [];
            for (const e of normalizedDoc.connections) {
              let myPort: string | null = null;
              let otherComp: ComponentNode | undefined;
              let otherPort: string | null = null;
              if (e.from.componentId === comp.id) {
                myPort = e.from.port;
                otherComp = compById.get(e.to.componentId);
                otherPort = e.to.port;
              } else if (e.to.componentId === comp.id) {
                myPort = e.to.port;
                otherComp = compById.get(e.from.componentId);
                otherPort = e.from.port;
              }
              if (!myPort || !otherComp?.layout || !otherPort) continue;
              const otherPortWorldX = otherComp.layout.x + getEffectivePortOffset(otherComp, otherPort).x;
              const myPortLocalX = getEffectivePortOffset(comp, myPort).x;
              deltas.push(otherPortWorldX - myPortLocalX);
            }
            if (deltas.length > 0) {
              const avgOriginX = deltas.reduce((s, v) => s + v, 0) / deltas.length;
              idealXByComp.set(comp.id, avgOriginX);
            }
          }

          let minAllowedX = colLeft;
          let fallbackCursorX = defaultStartX;
          let rowMaxH = 0;

          for (const comp of row) {
            const { w: rawW, h } = getRotatedDimensions(comp);
            const fullW = rawW + getVisualPaddingRightMm(comp);
            const rot = getEffectiveRotationDeg(comp);
            const ideal = idealXByComp.get(comp.id);
            const desiredX =
              ideal !== undefined
                ? Math.max(minAllowedX, Math.min(colRight - fullW, ideal))
                : Math.max(minAllowedX, fallbackCursorX);
            const placedX = Math.max(MARGIN_X_MM, Math.round(desiredX));

            comp.layout = {
              x: placedX,
              y: snap(cursorY),
              rotationDeg: rot,
              ...(comp.sectionLabel ? {sectionCenterMm: colLeft + colSpan / 2} : {}),
            };
            minAllowedX = placedX + fullW + itemGap;
            fallbackCursorX = minAllowedX;
            rowMaxH = Math.max(rowMaxH, h);
            maxPneuX = Math.max(maxPneuX, placedX + fullW);
            maxBranchBottomY = Math.max(maxBranchBottomY, comp.layout.y + h);
          }

          cursorY = snap(cursorY + Math.max(rowMaxH, 10) + rowGap);
        }
      }

      colCursorX = snap(colRight + colGapMm);
    }

    const backboneSources = pneuUnplaced
      .filter((c) => backboneIds.has(c.id) && (c.type === 'air_source' || c.type === 'air_service_unit'))
      .sort((a, b) => (a.type === 'air_source' ? 0 : 1) - (b.type === 'air_source' ? 0 : 1) || naturalCompare(a.id, b.id));

    const baseBusY = snap(Math.max(targetSheetHeightMm >= 260 ? 150 : 120, maxBranchBottomY + MIN_CLEARANCE_MM + 6));
    let supplyRightX = MARGIN_X_MM;
    let backboneBottomY = baseBusY;

    if (backboneSources.length > 0) {
      let cx = MARGIN_X_MM;
      for (const comp of backboneSources) {
        const { w, h } = getRotatedDimensions(comp);
        comp.layout = {
          x: snap(cx),
          y: snap(comp.type === 'air_source' ? baseBusY + 4 : baseBusY - 4),
          rotationDeg: getEffectiveRotationDeg(comp),
        };
        cx = snap(comp.layout.x + w + MIN_CLEARANCE_MM + 5);
        supplyRightX = Math.max(supplyRightX, comp.layout.x + w);
        maxPneuX = Math.max(maxPneuX, comp.layout.x + w);
        backboneBottomY = Math.max(backboneBottomY, comp.layout.y + h);
      }
    }

    const isExhaustManifold = (c: ComponentNode): boolean => {
      if (c.type !== 'pneumatic_manifold') return false;
      if (String(c.params.busRole ?? '') === 'exhaust') return true;
      return normalizedDoc.connections.some((e) => {
        const isFrom = e.from.componentId === c.id;
        const isTo = e.to.componentId === c.id;
        if (!isFrom && !isTo) return false;
        const other = compById.get(isFrom ? e.to.componentId : e.from.componentId);
        const otherPort = isFrom ? e.to.port : e.from.port;
        if (!other) return false;
        return other.type === 'exhaust_silencer' || (other.type.startsWith('valve_') && (otherPort === '3' || otherPort === '5'));
      });
    };

    const getBackboneTargetX = (c: ComponentNode): number | undefined => {
      const xs: number[] = [];
      for (const e of normalizedDoc.connections) {
        let other: ComponentNode | undefined;
        let otherPort = '';
        if (e.from.componentId === c.id) {
          other = compById.get(e.to.componentId);
          otherPort = e.to.port;
        } else if (e.to.componentId === c.id) {
          other = compById.get(e.from.componentId);
          otherPort = e.from.port;
        }
        if (other?.layout && !backboneIds.has(other.id)) {
          xs.push(other.layout.x + getEffectivePortOffset(other, otherPort).x);
        }
      }
      if (xs.length === 0) return undefined;
      return xs.reduce((s, v) => s + v, 0) / xs.length;
    };

    const backboneDist = pneuUnplaced
      .filter((c) => backboneIds.has(c.id) && c.type !== 'air_source' && c.type !== 'air_service_unit')
      .sort((a, b) => {
        const rank = (c: ComponentNode): number =>
          c.type === 'pneumatic_manifold'
            ? isExhaustManifold(c)
              ? 1
              : 0
            : c.type === 'pneumatic_junction'
              ? 2
              : 3;
        const rDiff = rank(a) - rank(b);
        if (rDiff !== 0) return rDiff;
        const txA = getBackboneTargetX(a);
        const txB = getBackboneTargetX(b);
        if (txA !== undefined && txB !== undefined && Math.abs(txA - txB) > 1) return txA - txB;
        if (txA !== undefined && txB === undefined) return 1;
        if (txA === undefined && txB !== undefined) return -1;
        return naturalCompare(a.label || a.id, b.label || b.id);
      });

    if (backboneDist.length > 0) {
      const busStartX = supplyRightX > MARGIN_X_MM ? snap(supplyRightX + MIN_CLEARANCE_MM + 8) : MARGIN_X_MM;
      let rowY = baseBusY;
      let cursorX = busStartX;
      let rowMaxH = 0;
      let supplyManifoldTapXs: number[] = [];

      for (const comp of backboneDist) {
        const { w, h } = getRotatedDimensions(comp);
        const exhBus = isExhaustManifold(comp);
        const isSupplyAccessory = SUPPLY_ACCESSORY_TYPES.has(comp.type);

        if (isSupplyAccessory) {
          let tapX = cursorX;
          for (const nid of neighborIds.get(comp.id) ?? []) {
            const nc = compById.get(nid);
            if (nc?.layout) {
              tapX = nc.layout.x;
              break;
            }
          }
          const placeX = snap(Math.max(MARGIN_X_MM, Math.min(pneuMaxRightMm - w, tapX - w / 2)));
          const placeY = snap(Math.max(HEADER_SAFE_Y_MM, baseBusY + 14));
          comp.layout = {
            x: placeX,
            y: placeY,
            rotationDeg: getEffectiveRotationDeg(comp),
          };
          maxPneuX = Math.max(maxPneuX, comp.layout.x + w);
          backboneBottomY = Math.max(backboneBottomY, comp.layout.y + h);
          continue;
        }

        if ((exhBus && cursorX > busStartX) || (cursorX > busStartX && cursorX + w > pneuMaxRightMm)) {
          cursorX = busStartX;
          const stepY = TERMINATOR_TYPES.has(comp.type)
            ? Math.min(targetSheetHeightMm - 28, rowY + Math.max(rowMaxH, 8) + MIN_CLEARANCE_MM)
            : rowY + Math.max(rowMaxH, 8) + MIN_CLEARANCE_MM + 6;
          rowY = snap(stepY);
          rowMaxH = 0;
        }

        if (comp.type === 'pneumatic_manifold') {
          const rawTaps: Array<{ x: number; port: string; isTerm: boolean; isExhTerm: boolean }> = [];
          for (const e of normalizedDoc.connections) {
            const isFrom = e.from.componentId === comp.id;
            const isTo = e.to.componentId === comp.id;
            if (!isFrom && !isTo) continue;
            const myPort = isFrom ? e.from.port : e.to.port;
            const other = compById.get(isFrom ? e.to.componentId : e.from.componentId);
            const otherPort = isFrom ? e.to.port : e.from.port;
            if (!other) continue;
            const isTerm = TERMINATOR_TYPES.has(other.type);
            let tx = busStartX;
            if (!isTerm && other.layout) {
              tx = other.layout.x + getEffectivePortOffset(other, otherPort).x;
            }
            rawTaps.push({
              x: tx,
              port: myPort,
              isTerm,
              isExhTerm: other.type === 'exhaust_silencer',
            });
          }
          if (rawTaps.length >= 2) {
            const nonTermXs = rawTaps.filter((t) => !t.isTerm).map((t) => t.x);
            const minNT = nonTermXs.length > 0 ? Math.min(...nonTermXs) : busStartX + 16;
            const maxNT = nonTermXs.length > 0 ? Math.max(...nonTermXs) : pneuMaxRightMm - 24;
            let leftT = Math.max(busStartX, minNT - 10);
            let rightT = Math.min(pneuMaxRightMm - 8, maxNT + 10);
            for (const t of rawTaps) {
              if (t.isTerm) {
                if (t.isExhTerm && leftT >= busStartX) {
                  t.x = leftT;
                  leftT -= 10;
                } else {
                  t.x = rightT;
                  rightT -= 10;
                }
              } else if (exhBus && supplyManifoldTapXs.length > 0) {
                const hit = supplyManifoldTapXs.find((sx) => Math.abs(sx - t.x) < 3.5);
                if (hit !== undefined) t.x = t.x <= hit ? hit - 4.0 : hit + 4.0;
              }
            }
            rawTaps.sort((a, b) => a.x - b.x || naturalCompare(a.port, b.port));
            const minGap = 6.5;
            const maxX = pneuMaxRightMm - 8;
            for (let i = 0; i < rawTaps.length; i++) {
              rawTaps[i].x = Math.max(busStartX, Math.min(maxX, rawTaps[i].x));
              if (i > 0 && rawTaps[i].x < rawTaps[i - 1].x + minGap) {
                rawTaps[i].x = rawTaps[i - 1].x + minGap;
              }
            }
            if (rawTaps[rawTaps.length - 1].x > maxX) {
              rawTaps[rawTaps.length - 1].x = maxX;
              for (let i = rawTaps.length - 2; i >= 0; i--) {
                if (rawTaps[i].x > rawTaps[i + 1].x - minGap) rawTaps[i].x = rawTaps[i + 1].x - minGap;
              }
            }
            if (!exhBus) supplyManifoldTapXs = rawTaps.map((t) => t.x);
            const originX = Number(((rawTaps[0].x + rawTaps[rawTaps.length - 1].x - w) / 2).toFixed(2));
            comp.layout = {
              x: originX,
              y: snap(rowY),
              rotationDeg: getEffectiveRotationDeg(comp),
              tapOffsetsMm: Object.fromEntries(
                rawTaps.map((t) => [t.port, Number((t.x - originX).toFixed(2))]),
              ),
            };
            cursorX = snap(pneuMaxRightMm + MIN_CLEARANCE_MM);
            rowMaxH = Math.max(rowMaxH, h);
            maxPneuX = Math.max(maxPneuX, rawTaps[rawTaps.length - 1].x + 6);
            backboneBottomY = Math.max(backboneBottomY, comp.layout.y + h);
            continue;
          }
        }

        let desiredX = cursorX;
        if (comp.type === 'pneumatic_junction') {
          const tx = getBackboneTargetX(comp);
          if (tx !== undefined) {
            desiredX = Math.max(cursorX, Math.min(pneuMaxRightMm - w, tx - w / 2));
          }
        }

        comp.layout = {
          x: snap(desiredX),
          y: snap(rowY),
          rotationDeg: getEffectiveRotationDeg(comp),
        };
        const reservedW = comp.type === 'pneumatic_manifold' ? Math.max(w, pneuMaxRightMm - comp.layout.x) : w;
        cursorX = snap(comp.layout.x + reservedW + MIN_CLEARANCE_MM + 8);
        rowMaxH = Math.max(rowMaxH, h);
        maxPneuX = Math.max(maxPneuX, comp.layout.x + w);
        backboneBottomY = Math.max(backboneBottomY, comp.layout.y + h);
      }
    }

    for (const comp of pneuUnplaced) {
      if (!comp.layout) {
        comp.layout = {
          x: MARGIN_X_MM,
          y: snap(backboneBottomY + MIN_CLEARANCE_MM + 6),
          rotationDeg: getEffectiveRotationDeg(comp),
        };
      }
      if (comp.layout) {
        const { w, h } = getRotatedDimensions(comp);
        maxPneuX = Math.max(maxPneuX, comp.layout.x + w);
        if (!TERMINATOR_TYPES.has(comp.type)) {
          maxPneuY = Math.max(maxPneuY, comp.layout.y + h);
        }
      }
    }
  }

  // 2. Electrical 24V / 0V Ladder Organizer (side-by-side for compact circuits, stacked below wide/aligned pneumatics)
  const stackElecBelowPneu =
    (alignedPneuIds.size > 0 && (maxPneuX > 195 || allElecCount >= 16)) ||
    (hasElectricalComponents && allElecCount >= 24 && maxPneuX > 195);
  const elecOriginX =
    stackElecBelowPneu || alignedPneuIds.size === 0 && pneuUnplaced.length === 0
      ? MARGIN_X_MM
      : pneuUnplaced.length > 0 || alignedPneuIds.size > 0
        ? snap(Math.max(150, maxPneuX + 24))
        : MARGIN_X_MM;
  const elecLayerY: Record<number, number> = stackElecBelowPneu
    ? (() => {
        const y0 = snap(maxPneuY + 12);
        return { 10: y0, 10.5: y0 + 15, 11: y0 + 30, 12: y0 + 55, 13: y0 + 80, 14: y0 + 105 };
      })()
    : targetSheetHeightMm >= 260
      ? { 10: HEADER_SAFE_Y_MM, 10.5: 56, 11: 82, 12: 126, 13: 174, 14: 222 }
      : { 10: HEADER_SAFE_Y_MM, 10.5: 50, 11: 72, 12: 106, 13: 140, 14: 176 };

  const allElecComps: ComponentNode[] = [];
  for (const list of elecLayers.values()) {
    allElecComps.push(...list);
  }
  const portAlignedElecIds = new Set<string>();

  if (allElecComps.length > 0) {
    const elecSet = new Set(allElecComps.map((c) => c.id));
    const power24Comps = allElecComps.filter((c) => c.type === 'power_24v');
    const power0Comps = allElecComps.filter((c) => c.type === 'power_0v');
    const LOAD_TYPES = new Set([
      'relay_coil',
      'timer_relay_on_delay',
      'timer_relay_off_delay',
      'electrical_counter',
      'valve_solenoid',
      'indicator_lamp',
    ]);
    const loadComps = allElecComps
      .filter((c) => LOAD_TYPES.has(c.type))
      .sort((a, b) => {
        if (a.group || b.group) {
          if (a.group && !b.group) return -1;
          if (!a.group && b.group) return 1;
          const gc = naturalCompare(a.group ?? '', b.group ?? '');
          if (gc !== 0) return gc;
        }
        const typeRank = (t: string): number =>
          t === 'relay_coil'
            ? 0
            : t === 'timer_relay_on_delay' || t === 'timer_relay_off_delay'
              ? 1
              : t === 'electrical_counter'
                ? 2
                : t === 'valve_solenoid'
                  ? 3
                  : 4;
        return typeRank(a.type) - typeRank(b.type) || naturalCompare(a.label || a.id, b.label || b.id);
      });

    const bus24Ids = new Set<string>();
    const bus0Ids = new Set<string>();
    const estopIds = new Set<string>();
    for (const c of allElecComps) {
      if (c.label === 'ESTOP' || c.id.toUpperCase().includes('ESTOP')) {
        estopIds.add(c.id);
      } else if (c.type === 'pushbutton_nc' || c.type === 'switch_detent_nc') {
        const nbrs = Array.from(neighborIds.get(c.id) ?? []).filter((nid) => elecSet.has(nid));
        const touches24 = nbrs.some((nid) => compById.get(nid)?.type === 'power_24v');
        const touchesLoad = nbrs.some((nid) => LOAD_TYPES.has(compById.get(nid)?.type ?? ''));
        if (touches24 && !touchesLoad && nbrs.length <= 2) {
          estopIds.add(c.id);
        }
      }
    }
    const seedBus24: string[] = [];
    const seedBus0: string[] = [];
    for (const c of allElecComps) {
      if (c.type !== 'electrical_junction') continue;
      const nbrs = Array.from(neighborIds.get(c.id) ?? []).filter((nid) => elecSet.has(nid));
      const touches24 = nbrs.some((nid) => {
        const nc = compById.get(nid);
        return nc && (nc.type === 'power_24v' || estopIds.has(nc.id));
      });
      const touches0 = nbrs.some((nid) => compById.get(nid)?.type === 'power_0v');
      if (c.id === 'BUS_24V' || (touches24 && nbrs.length >= 2)) {
        bus24Ids.add(c.id);
        seedBus24.push(c.id);
      } else if (c.id === 'BUS_0V' || (touches0 && nbrs.length >= 2)) {
        bus0Ids.add(c.id);
        seedBus0.push(c.id);
      }
    }
    const propagateBus = (seeds: string[], dest: Set<string>): void => {
      const q = [...seeds];
      while (q.length > 0) {
        const cid = q.shift()!;
        for (const nid of neighborIds.get(cid) ?? []) {
          if (dest.has(nid) || bus24Ids.has(nid) || bus0Ids.has(nid)) continue;
          const nc = compById.get(nid);
          if (nc?.type === 'electrical_junction') {
            dest.add(nid);
            q.push(nid);
          }
        }
      }
    };
    propagateBus(seedBus24, bus24Ids);
    propagateBus(seedBus0, bus0Ids);

    const railBarrierIds = new Set<string>([
      ...power24Comps.map((c) => c.id),
      ...power0Comps.map((c) => c.id),
      ...bus24Ids,
      ...bus0Ids,
      ...estopIds,
    ]);

    const rungMembers: ComponentNode[][] = loadComps.map((lc) => [lc]);
    const assignedRung = new Map<string, number>();
    loadComps.forEach((lc, idx) => assignedRung.set(lc.id, idx));

    const elecEdges = normalizedDoc.connections.filter(
      (e) => e.domain === 'electrical' && elecSet.has(e.from.componentId) && elecSet.has(e.to.componentId),
    );
    const elecAdj = new Map<string, string[]>();
    for (const e of elecEdges) {
      const a = elecAdj.get(e.from.componentId) ?? [];
      a.push(e.to.componentId);
      elecAdj.set(e.from.componentId, a);
      const b = elecAdj.get(e.to.componentId) ?? [];
      b.push(e.from.componentId);
      elecAdj.set(e.to.componentId, b);
    }

    const depthFromLoad = new Map<string, number>();
    const queue: Array<{ id: string; rungIdx: number; depth: number }> = [];
    loadComps.forEach((lc, idx) => {
      depthFromLoad.set(lc.id, 0);
      queue.push({ id: lc.id, rungIdx: idx, depth: 0 });
    });

    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const nid of elecAdj.get(cur.id) ?? []) {
        if (railBarrierIds.has(nid) || LOAD_TYPES.has(compById.get(nid)?.type ?? '')) continue;
        if (!assignedRung.has(nid)) {
          assignedRung.set(nid, cur.rungIdx);
          depthFromLoad.set(nid, cur.depth + 1);
          const nc = compById.get(nid);
          if (nc) rungMembers[cur.rungIdx].push(nc);
          queue.push({ id: nid, rungIdx: cur.rungIdx, depth: cur.depth + 1 });
        }
      }
    }

    for (const c of allElecComps) {
      if (railBarrierIds.has(c.id) || assignedRung.has(c.id)) continue;
      const idx = rungMembers.length;
      assignedRung.set(c.id, idx);
      depthFromLoad.set(c.id, 1);
      rungMembers.push([c]);
    }

    const rungCount = Math.max(1, rungMembers.length);
    const hasEstopOnRail = estopIds.size > 0;
    const hasPowerRailOnLeft = power24Comps.length > 0 || power0Comps.length > 0;
    const leftRailReserve = stackElecBelowPneu
      ? hasEstopOnRail
        ? 32
        : 24
      : !hasEstopOnRail && hasPowerRailOnLeft
        ? 24
        : 0;
    const rungStartX = snap(elecOriginX + leftRailReserve);
    let maxRungCompW = 14;
    let maxLogicStack = 0;
    const rungWidths = rungMembers.map((members) => {
      let logicCount = 0;
      let maxW = 10;
      for (const m of members) {
        const { w } = getRotatedDimensions(m);
        const effW = w + getVisualPaddingRightMm(m);
        maxW = Math.max(maxW, effW);
        maxRungCompW = Math.max(maxRungCompW, effW);
        if (!LOAD_TYPES.has(m.type)) logicCount++;
      }
      maxLogicStack = Math.max(maxLogicStack, logicCount);
      return snap(Math.max(20, Math.ceil((maxW + MIN_CLEARANCE_MM) / GRID_MM) * GRID_MM));
    });

    const availW = stackElecBelowPneu
      ? Math.max(240, maxPrintableRightMm - rungStartX)
      : Math.max(120, Math.max(maxPrintableRightMm, rungStartX + Math.min(rungCount, 12) * snap(Math.max(spaced ? 40 : 25, maxRungCompW + MIN_CLEARANCE_MM + GRID_MM))) - rungStartX);
    const minSafeColPitch = snap(Math.max(spaced ? 40 : 25, maxRungCompW + MIN_CLEARANCE_MM + GRID_MM));
    const singleRowVarW = rungWidths.reduce((a, b) => a + b, 0);
    const useVarSingleRow = stackElecBelowPneu && rungCount > 8 && singleRowVarW <= availW + 8;
    const maxRungsPerRow = useVarSingleRow
      ? rungCount
      : rungCount > 14
        ? Math.max(8, Math.floor(availW / minSafeColPitch))
        : rungCount;
    const maxCompactPitch = stackElecBelowPneu && rungCount <= 8 ? 45 : 35;
    const colPitch = Math.max(
      minSafeColPitch,
      Math.min(maxCompactPitch, snap(Math.floor(availW / Math.max(1, Math.min(rungCount, maxRungsPerRow))))),
    );

    const rail24Y = snap(elecLayerY[10]);
    const bus24Y = hasEstopOnRail
      ? snap(stackElecBelowPneu ? rail24Y + 14 : rail24Y + 20)
      : rail24Y;
    const topLogicY = snap(stackElecBelowPneu ? bus24Y + (hasEstopOnRail ? 15 : 16) : bus24Y + 20);
    const safeStepY = spaced ? 30 : stackElecBelowPneu ? 20 : 25;
    const rowSpanY = Math.max(stackElecBelowPneu ? 88 : 115, Math.max(1, maxLogicStack) * safeStepY + (stackElecBelowPneu ? 40 : 55));
    const firstLoadY = stackElecBelowPneu
      ? snap(topLogicY + Math.max(1, maxLogicStack) * safeStepY + (maxLogicStack <= 1 && !hasEstopOnRail ? 6 : 8))
      : Math.max(snap(elecLayerY[13]), snap(topLogicY + Math.max(1, maxLogicStack) * safeStepY + 10));

    const colXByRung: number[] = [];
    if (useVarSingleRow) {
      let cx = rungStartX;
      for (let r = 0; r < rungMembers.length; r++) {
        colXByRung.push(snap(cx));
        cx += rungWidths[r];
      }
    } else {
      for (let r = 0; r < rungMembers.length; r++) {
        colXByRung.push(snap(rungStartX + (r % maxRungsPerRow) * colPitch));
      }
    }

    let topCursorX = elecOriginX;
    for (const p24 of power24Comps) {
      const { w } = getRotatedDimensions(p24);
      p24.layout = { x: snap(topCursorX), y: rail24Y, rotationDeg: getEffectiveRotationDeg(p24) };
      portAlignedElecIds.add(p24.id);
      if (!stackElecBelowPneu || !hasEstopOnRail) topCursorX = snap(p24.layout.x + w + 15);
    }
    let estopOffsetY = rail24Y;
    for (const eid of estopIds) {
      const ec = compById.get(eid);
      if (!ec) continue;
      const { w } = getRotatedDimensions(ec);
      if (stackElecBelowPneu && topCursorX === elecOriginX) {
        estopOffsetY = bus24Y;
        ec.layout = { x: snap(elecOriginX), y: estopOffsetY, rotationDeg: getEffectiveRotationDeg(ec) };
        topCursorX = snap(ec.layout.x + w + 10);
      } else {
        ec.layout = { x: snap(topCursorX), y: rail24Y, rotationDeg: getEffectiveRotationDeg(ec) };
        topCursorX = snap(ec.layout.x + w + 15);
      }
    }

    const getVerticalPinOffsetX = (comp: ComponentNode): number => {
      const proto = getFluidSim45Prototype(comp.type);
      const topGate =
        proto?.gates.find((g) => g.normal === 'N') ??
        proto?.gates.find((g) => ['A1', 'X1', '3', '13', '11', '1'].includes(g.portName ?? '')) ??
        proto?.gates[0];
      return topGate ? getEffectivePortOffset(comp, topGate.portName ?? '').x : getRotatedDimensions(comp).w / 2;
    };

    let maxLoadY = firstLoadY;
    for (let r = 0; r < rungMembers.length; r++) {
      const bankIdx = Math.floor(r / maxRungsPerRow);
      const bankTopY = snap(topLogicY + bankIdx * rowSpanY);
      const bankLoadY = bankIdx === 0 ? firstLoadY : snap(bankTopY + Math.max(1, maxLogicStack) * safeStepY + 10);
      maxLoadY = Math.max(maxLoadY, bankLoadY);

      const members = rungMembers[r];
      const colLeftX = colXByRung[r];
      const loadsInRung = members.filter((m) => LOAD_TYPES.has(m.type));
      const logicInRung = members
        .filter((m) => !LOAD_TYPES.has(m.type))
        .sort((a, b) => (depthFromLoad.get(b.id) ?? 0) - (depthFromLoad.get(a.id) ?? 0) || naturalCompare(a.id, b.id));
      const hasPeConverter = logicInRung.some((m) => m.type === 'pressure_converter_pe');
      const hasCounter = members.some((m) => m.type === 'electrical_counter');
      const alignVerticalByPort = !hasPeConverter && !hasCounter;
      const rungAxisX = colLeftX + 10;
      const loadX = hasPeConverter ? snap(colLeftX + 30) : colLeftX;

      for (const lc of loadsInRung) {
        const lx = alignVerticalByPort ? Number((rungAxisX - getVerticalPinOffsetX(lc)).toFixed(2)) : loadX;
        lc.layout = {
          x: lx,
          y: bankLoadY,
          rotationDeg: getEffectiveRotationDeg(lc),
        };
        if (alignVerticalByPort) portAlignedElecIds.add(lc.id);
      }

      const count = logicInRung.length;
      if (count > 0) {
        for (let i = 0; i < count; i++) {
          const comp = logicInRung[i];
          const canPortAlign =
            alignVerticalByPort &&
            comp.type !== 'relay_contact_changeover' &&
            comp.type !== 'switch_detent_changeover' &&
            comp.type !== 'pushbutton_changeover';
          const cx = canPortAlign ? Number((rungAxisX - getVerticalPinOffsetX(comp)).toFixed(2)) : colLeftX;
          const y =
            count === 1
              ? snap(bankTopY + Math.floor((bankLoadY - bankTopY) * 0.35))
              : snap(bankTopY + i * safeStepY);
          comp.layout = {
            x: cx,
            y: Math.min(bankLoadY - 18, y),
            rotationDeg: getEffectiveRotationDeg(comp),
          };
          if (canPortAlign) portAlignedElecIds.add(comp.id);
        }
      }
    }

    const rail0Y = snap(maxLoadY + (stackElecBelowPneu ? (maxLogicStack <= 1 ? 20 : 22) : 30));

    // Align and monotonically reorder bus24Ids & bus0Ids junction chains left-to-right so bus rails stay laser-flat
    const placeAndReorderBusJunctions = (ids: Set<string>, railY: number, minStartX: number): void => {
      if (ids.size === 0) return;
      const handled = new Set<string>();
      const jCompList = Array.from(ids)
        .map((id) => compById.get(id))
        .filter((c): c is ComponentNode => Boolean(c));
      const jAdj = new Map<string, string[]>();
      for (const e of normalizedDoc.connections) {
        if (ids.has(e.from.componentId) && ids.has(e.to.componentId)) {
          const lf = jAdj.get(e.from.componentId) ?? [];
          lf.push(e.to.componentId);
          jAdj.set(e.from.componentId, lf);
          const lt = jAdj.get(e.to.componentId) ?? [];
          lt.push(e.from.componentId);
          jAdj.set(e.to.componentId, lt);
        }
      }

      for (const seed of jCompList) {
        if (handled.has(seed.id)) continue;
        const compJNodes: ComponentNode[] = [];
        const q = [seed];
        handled.add(seed.id);
        while (q.length > 0) {
          const cur = q.shift()!;
          compJNodes.push(cur);
          for (const nid of jAdj.get(cur.id) ?? []) {
            if (!handled.has(nid)) {
              const nc = compById.get(nid);
              if (nc) {
                handled.add(nid);
                q.push(nc);
              }
            }
          }
        }
        compJNodes.sort((a, b) => naturalCompare(a.id, b.id));
        const compJSet = new Set(compJNodes.map((n) => n.id));
        const internalEdges = normalizedDoc.connections.filter(
          (e) => compJSet.has(e.from.componentId) && compJSet.has(e.to.componentId),
        );
        const extItems = normalizedDoc.connections
          .filter((e) => compJSet.has(e.from.componentId) !== compJSet.has(e.to.componentId))
          .map((e) => {
            const jIsFrom = compJSet.has(e.from.componentId);
            const extRef = jIsFrom ? e.to : e.from;
            const extComp = compById.get(extRef.componentId);
            const worldX = extComp?.layout
              ? extComp.layout.x + getEffectivePortOffset(extComp, extRef.port).x
              : minStartX;
            const worldY = extComp?.layout?.y ?? railY;
            const isSupplyRoot = Boolean(
              extComp &&
                (extComp.type === 'power_24v' ||
                  extComp.type === 'power_0v' ||
                  estopIds.has(extComp.id)),
            );
            return { edge: e, extRef, worldX, worldY, isSupplyRoot };
          });

        if (extItems.length === compJNodes.length + 2 && internalEdges.length === compJNodes.length - 1) {
          extItems.sort(
            (a, b) =>
              Number(b.isSupplyRoot) - Number(a.isSupplyRoot) ||
              a.worldX - b.worldX ||
              a.worldY - b.worldY ||
              naturalCompare(a.extRef.componentId, b.extRef.componentId) ||
              naturalCompare(a.extRef.port, b.extRef.port),
          );
          let curMinX = minStartX;
          for (let idx = 0; idx < compJNodes.length; idx++) {
            const jn = compJNodes[idx];
            const { w } = getRotatedDimensions(jn);
            const tapWorldX = extItems[idx + 1].worldX;
            const px = Number(Math.max(curMinX, tapWorldX - w / 2).toFixed(2));
            jn.layout = { x: px, y: railY, rotationDeg: getEffectiveRotationDeg(jn) };
            portAlignedElecIds.add(jn.id);
            curMinX = px + w + MIN_CLEARANCE_MM;
          }

          // Rewrite junction edges cleanly left-to-right and sync matching net.endpoints
          extItems[0].edge.from = { ...extItems[0].extRef };
          extItems[0].edge.to = { componentId: compJNodes[0].id, port: '1' };
          for (let idx = 0; idx < compJNodes.length; idx++) {
            extItems[idx + 1].edge.from = { componentId: compJNodes[idx].id, port: '3' };
            extItems[idx + 1].edge.to = { ...extItems[idx + 1].extRef };
          }
          const lastExt = extItems[extItems.length - 1];
          lastExt.edge.from = { componentId: compJNodes[compJNodes.length - 1].id, port: '2' };
          lastExt.edge.to = { ...lastExt.extRef };
          for (let idx = 0; idx < compJNodes.length - 1; idx++) {
            internalEdges[idx].from = { componentId: compJNodes[idx].id, port: '2' };
            internalEdges[idx].to = { componentId: compJNodes[idx + 1].id, port: '1' };
          }

          const netId = compJNodes[0].rawMetadata?._netId;
          if (typeof netId === 'string' && normalizedDoc.nets) {
            const net = normalizedDoc.nets.find((n) => n.id === netId);
            if (net) {
              net.endpoints = extItems.map((it) => ({
                componentId: it.extRef.componentId,
                port: it.extRef.port,
              }));
            }
          }
        } else {
          // Fallback for standalone/4-port junctions without linear T-chain decomposition
          const fallbackItems = compJNodes
            .map((bc) => ({
              comp: bc,
              desiredX:
                extItems
                  .filter((it) => it.edge.from.componentId === bc.id || it.edge.to.componentId === bc.id)
                  .reduce((s, it, _, arr) => s + it.worldX / arr.length, 0) || minStartX,
            }))
            .sort((a, b) => a.desiredX - b.desiredX || naturalCompare(a.comp.id, b.comp.id));
          let curMinX = minStartX;
          for (const item of fallbackItems) {
            const { w } = getRotatedDimensions(item.comp);
            const px = snap(Math.max(curMinX, item.desiredX - w / 2));
            item.comp.layout = { x: px, y: railY, rotationDeg: getEffectiveRotationDeg(item.comp) };
            curMinX = px + w + MIN_CLEARANCE_MM;
          }
        }
      }
    };

    placeAndReorderBusJunctions(bus24Ids, bus24Y, Math.max(snap(elecOriginX + 15), topCursorX));

    let botCursorX = elecOriginX;
    for (const p0 of power0Comps) {
      const { w } = getRotatedDimensions(p0);
      p0.layout = { x: snap(botCursorX), y: rail0Y, rotationDeg: getEffectiveRotationDeg(p0) };
      portAlignedElecIds.add(p0.id);
      botCursorX = snap(p0.layout.x + w + 15);
    }
    placeAndReorderBusJunctions(bus0Ids, rail0Y, Math.max(snap(elecOriginX + 15), botCursorX));
  }

  // 2b. Clean non-overlapping grid placement for Digital / DDE / GRAFCET / Misc library blocks (layoutLayer >= 20)
  if (extraLibUnplaced.length > 0) {
    let startY = HEADER_SAFE_Y_MM;
    for (const c of components) {
      if (!c.layout) continue;
      const { h } = getRotatedDimensions(c);
      startY = Math.max(startY, snap(c.layout.y + h + 20));
    }
    const rowMaxW = Math.max(260, targetSheetWidthMm - MARGIN_X_MM);
    let cx = MARGIN_X_MM;
    let cy = startY;
    let rowMaxH = 0;
    const sorted = [...extraLibUnplaced].sort((a, b) => {
      const la = getCatalogComponent(a.type)?.layoutLayer ?? 20;
      const lb = getCatalogComponent(b.type)?.layoutLayer ?? 20;
      return la - lb || naturalCompare(a.id, b.id);
    });
    for (const comp of sorted) {
      const { w, h } = getRotatedDimensions(comp);
      if (cx > MARGIN_X_MM && cx + w > rowMaxW) {
        cx = MARGIN_X_MM;
        cy = snap(cy + rowMaxH + 15);
        rowMaxH = 0;
      }
      comp.layout = { x: snap(cx), y: snap(cy), rotationDeg: getEffectiveRotationDeg(comp) };
      cx = snap(cx + w + 15);
      rowMaxH = Math.max(rowMaxH, h);
    }
  }

  // 3. Snap coordinates & resolve bounding-box overlaps (keeping aligned pneumatic & port-aligned electrical nodes pristine)
  for (const comp of components) {
    if (!comp.layout || alignedPneuIds.has(comp.id)) continue;
    if (!portAlignedElecIds.has(comp.id)) {
      comp.layout.x = snap(comp.layout.x);
    }
    comp.layout.y = snap(comp.layout.y);
  }
  const wrapLimitX = hasElectricalComponents && !stackElecBelowPneu ? undefined : stackElecBelowPneu ? maxPrintableRightMm : pneuMaxRightMm;
  resolveBoundingBoxOverlaps(
    components,
    wrapLimitX,
    hasElectricalComponents ? elecOriginX : undefined,
    alignedPneuIds,
  );

  if (!incremental && !hasElectricalComponents && (options?.strategy === 'aligned' || options?.strategy === undefined)) {
    alignBranches({ ...normalizedDoc, components }, targetSheetWidthMm, targetSheetHeightMm);
  }

  // Recompute sheet bounds after overlap resolution
  let maxRightMm = targetSheetWidthMm;
  let maxBottomMm = targetSheetHeightMm;
  for (const comp of components) {
    if (!comp.layout) continue;
    const { w, h } = getRotatedDimensions(comp);
    maxRightMm = Math.max(maxRightMm, comp.layout.x + w + MARGIN_X_MM);
    maxBottomMm = Math.max(maxBottomMm, comp.layout.y + h + MARGIN_Y_MM + 4);
  }

  const sheetWidthMm = Math.max(targetSheetWidthMm, snap(maxRightMm));
  const sheetHeightMm = Math.max(targetSheetHeightMm, snap(maxBottomMm));

  const nextSheetSize =
    sheetWidthMm <= 225 && sheetHeightMm >= 280
      ? ('DIN_A4_PORTRAIT' as const)
      : sheetWidthMm > 300 || (sheetWidthMm > 225 && sheetHeightMm > 225)
        ? ('DIN_A3_LANDSCAPE' as const)
        : targetSheetSize ?? ('DIN_A4_LANDSCAPE' as const);

  const draftDoc: CircuitDocument = {
    ...normalizedDoc,
    metadata: {
      ...normalizedDoc.metadata,
      sheetSize: nextSheetSize,
      sheetWidthMm,
      sheetHeightMm,
    },
    components,
    connections: normalizedDoc.connections,
  };

  if (skipRouting) {
    return draftDoc;
  }

  // 4. Unified bitmap A* orthogonal routing (skipRouting: false)
  const routedWaypoints = routeDocumentConnectionsMm(draftDoc);
  const connections = normalizedDoc.connections.map((edge) => {
    const wp = routedWaypoints.get(edge.id);
    if (wp && wp.length >= 2) {
      return { ...edge, waypoints: wp };
    }
    const fromComp = compById.get(edge.from.componentId);
    const toComp = compById.get(edge.to.componentId);
    if (!fromComp?.layout || !toComp?.layout) return { ...edge };
    const o1 = getEffectivePortOffset(fromComp, edge.from.port);
    const o2 = getEffectivePortOffset(toComp, edge.to.port);
    const p1 = { x: Number((fromComp.layout.x + o1.x).toFixed(2)), y: Number((fromComp.layout.y + o1.y).toFixed(2)) };
    const p2 = { x: Number((toComp.layout.x + o2.x).toFixed(2)), y: Number((toComp.layout.y + o2.y).toFixed(2)) };
    if (Math.abs(p1.x - p2.x) < 0.05 || Math.abs(p1.y - p2.y) < 0.05) {
      return { ...edge, waypoints: [p1, p2] };
    }
    const midY = Number(((p1.y + p2.y) / 2).toFixed(2));
    return { ...edge, waypoints: [p1, { x: p1.x, y: midY }, { x: p2.x, y: midY }, p2] };
  });

  return {
    ...draftDoc,
    connections,
  };
}

function resolveBoundingBoxOverlaps(
  components: ComponentNode[],
  maxRightMm?: number,
  elecOriginX?: number,
  lockedIds?: Set<string>,
): void {
  const boxes = components.map((c) => {
    const { w, h } = getRotatedDimensions(c);
    const offsets =
      c.type === 'pneumatic_manifold' && c.layout?.tapOffsetsMm
        ? Object.values(c.layout.tapOffsetsMm)
        : undefined;
    const leftExt = offsets && offsets.length > 0 ? Math.min(0, ...offsets) : 0;
    const rightExt =
      offsets && offsets.length > 0
        ? Math.max(w, ...offsets.map((o) => o + 4))
        : w + getVisualPaddingRightMm(c);
    return {
      comp: c,
      w: rightExt - leftExt,
      leftExt,
      rightExt,
      h,
      locked: lockedIds?.has(c.id) ?? false,
    };
  });

  for (const b of boxes) {
    if (!b.locked && b.comp.layout && b.comp.layout.y < HEADER_SAFE_Y_MM - 5) {
      b.comp.layout.y = HEADER_SAFE_Y_MM;
    }
  }

  for (let pass = 0; pass < 48; pass++) {
    let moved = false;
    for (let i = 0; i < boxes.length; i++) {
      const a = boxes[i];
      if (!a.comp.layout) continue;
      for (let j = 0; j < boxes.length; j++) {
        if (i === j) continue;
        const b = boxes[j];
        if (!b.comp.layout || (a.locked && b.locked)) continue;
        // Collapsed inline EX1/EX3 terminators sit inside port props in FluidSIM and occupy no sheet box
        if ((a.locked && TERMINATOR_TYPES.has(a.comp.type)) || (b.locked && TERMINATOR_TYPES.has(b.comp.type))) continue;
        const overlapX =
          a.comp.layout.x + a.leftExt < b.comp.layout.x + b.rightExt + MIN_CLEARANCE_MM &&
          a.comp.layout.x + a.rightExt + MIN_CLEARANCE_MM > b.comp.layout.x + b.leftExt;
        const overlapY =
          a.comp.layout.y < b.comp.layout.y + b.h + MIN_CLEARANCE_MM &&
          a.comp.layout.y + a.h + MIN_CLEARANCE_MM > b.comp.layout.y;
        if (overlapX && overlapY) {
          const target = a.locked
            ? b
            : b.locked
              ? a
              : a.comp.layout.y > b.comp.layout.y ||
                  (a.comp.layout.y === b.comp.layout.y && a.comp.layout.x >= b.comp.layout.x)
                ? a
                : b;
          const anchor = target === a ? b : a;
          const nextX = snap(anchor.comp.layout!.x + anchor.rightExt + MIN_CLEARANCE_MM + GRID_MM - target.leftExt);
          if (maxRightMm !== undefined && nextX + target.rightExt > maxRightMm) {
            const isElec = (getCatalogComponent(target.comp.type)?.layoutLayer ?? 3) >= 10;
            target.comp.layout!.x = isElec && elecOriginX !== undefined ? elecOriginX : MARGIN_X_MM;
            target.comp.layout!.y = snap(
              Math.max(target.comp.layout!.y, anchor.comp.layout!.y + anchor.h + MIN_CLEARANCE_MM + GRID_MM),
            );
            moved = true;
          } else if (nextX > target.comp.layout!.x) {
            target.comp.layout!.x = nextX;
            moved = true;
          } else {
            target.comp.layout!.y = snap(anchor.comp.layout!.y + anchor.h + MIN_CLEARANCE_MM + GRID_MM);
            moved = true;
          }
        }
      }
    }
    if (!moved) break;
  }
}
