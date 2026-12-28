import type { CircuitDocument, ComponentNode } from '../core/circuit';
import { transformBox } from '../core/d4Transform';
import { getCatalogComponent, getFluidSim45Prototype } from '../registry/fluidsim45Registry';
import { symbolPort, symbolRotation, symbolSize } from '../routing/schematicGeometry';

type Link = { node: ComponentNode; port: string; peerPort: string };
const VALVES_GAP_MM = 16;
const INLINE_GAP_MM = 10;
const terminal = (n: ComponentNode) => ['blind_plug', 'exhaust_silencer'].includes(n.type);
const valve = (n: ComponentNode) => /^valve_[2345]_[23]$/.test(n.type);
const actuator = (n: ComponentNode) => /^(cylinder_|swivel_drive|vacuum_sucker|air_motor)/.test(n.type);
const supplyAcc = (n: ComponentNode) =>
  ['pressure_switch_pew', 'pressure_switch_differential', 'pressure_gauge', 'accumulator', 'pressure_regulator', 'shutoff_valve', 'air_filter'].includes(n.type);
const size = (n: ComponentNode) => {
  const s = symbolSize(n);
  return transformBox(s.width, s.height, symbolRotation(n));
};
const round = (n: number) => Number(n.toFixed(2));
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const name = (n: ComponentNode) => n.group || n.sectionLabel || n.label || n.id;
const byName = (a: ComponentNode, b: ComponentNode) =>
  name(a).localeCompare(name(b), 'en', { numeric: true }) ||
  (a.label || a.id).localeCompare(b.label || b.id, 'en', { numeric: true });
const branchNumPrefix = (group: ComponentNode[]): number | undefined => {
  for (const c of group) {
    const m = c.group?.trim().match(/^(\d+)/);
    if (m) return Number(m[1]);
  }
  for (const c of group) {
    const m = c.sectionLabel?.trim().match(/^(\d+)/);
    if (m) return Number(m[1]);
  }
  return undefined;
};

interface HorizontalFootprint {
  leftWing: number;
  bodyW: number;
  rightWing: number;
  totalW: number;
}

function getHorizontalFootprint(n: ComponentNode): HorizontalFootprint {
  const boxW = size(n).w;
  if (!valve(n)) {
    return { leftWing: 0, bodyW: boxW, rightWing: 0, totalW: boxW };
  }
  return { leftWing: 0, bodyW: boxW, rightWing: 0, totalW: boxW };
}

function nudgeMonotoneTaps(
  taps: Array<{ x: number; port: string }>,
  minX: number,
  maxX: number,
  minGap = 6.5,
): Array<{ x: number; port: string }> {
  const sorted = [...taps].sort((a, b) => a.x - b.x || a.port.localeCompare(b.port, 'en', { numeric: true }));
  for (let i = 0; i < sorted.length; i++) {
    sorted[i].x = Math.max(minX, Math.min(maxX, sorted[i].x));
    if (i > 0 && sorted[i].x < sorted[i - 1].x + minGap) {
      sorted[i].x = sorted[i - 1].x + minGap;
    }
  }
  if (sorted.length > 0 && sorted[sorted.length - 1].x > maxX) {
    sorted[sorted.length - 1].x = maxX;
    for (let i = sorted.length - 2; i >= 0; i--) {
      if (sorted[i].x > sorted[i + 1].x - minGap) {
        sorted[i].x = sorted[i + 1].x - minGap;
      }
    }
    if (sorted[0].x < minX) {
      const shift = minX - sorted[0].x;
      for (const t of sorted) t.x += shift;
    }
  }
  for (const t of sorted) t.x = round(t.x);
  return sorted;
}

/**
 * Deterministic ISO 1219 aligned branch & manifold rail layout (Band 0..5).
 * Discovers independent working branches by separating common supply/exhaust nodes,
 * places all actuators on Band 2, inline devices evenly inside Band 3, directional
 * power valves on Band 4, and full-width supply/exhaust rails on Band 5.
 * Never partially applies a candidate if a branch cannot fit cleanly.
 */
export function alignBranches(
  doc: CircuitDocument,
  width: number,
  height: number,
  options?: { pneumaticSubgraphOnly?: boolean; compactHeightMm?: number },
): boolean {
  const pneuOnly = options?.pneumaticSubgraphOnly === true;
  if (!pneuOnly && doc.connections.some((e) => e.domain !== 'pneumatic')) {
    return false;
  }

  const targetIndices: number[] = [];
  for (let i = 0; i < doc.components.length; i++) {
    const c = doc.components[i];
    if (!getFluidSim45Prototype(c.type)) return false;
    if (pneuOnly) {
      const layer = getCatalogComponent(c.type)?.layoutLayer ?? 3;
      if (layer >= 10) continue;
    }
    targetIndices.push(i);
  }
  if (targetIndices.length === 0) return false;

  const nodes = structuredClone(targetIndices.map((idx) => doc.components[idx]));
  const byId = new Map(nodes.map((c) => [c.id, c]));
  const links = new Map(nodes.map((n) => [n, [] as Link[]]));
  const relevantEdges = pneuOnly ? doc.connections.filter((e) => e.domain === 'pneumatic') : doc.connections;
  for (const e of relevantEdges) {
    const a = byId.get(e.from.componentId);
    const b = byId.get(e.to.componentId);
    if (!a || !b) return false;
    links.get(a)!.push({ node: b, port: e.from.port, peerPort: e.to.port });
    links.get(b)!.push({ node: a, port: e.to.port, peerPort: e.from.port });
  }
  const adjacent = (n: ComponentNode) => links.get(n)!;

  const backbone = new Set<ComponentNode>(
    nodes.filter((n) => ['air_source', 'air_service_unit', 'pneumatic_manifold'].includes(n.type)),
  );
  const feeds: ComponentNode[] = [];
  const supplyAccessories: ComponentNode[] = [];

  // A junction is supply-eligible if every non-junction neighbor is a supply source,
  // terminal, valve supply port ('1'), or leaf supply accessory.
  const isLeafSupplyAcc = (n: ComponentNode): boolean => {
    if (!supplyAcc(n)) return false;
    const nonTerm = adjacent(n).filter((l) => !terminal(l.node));
    return (
      nonTerm.length === 1 &&
      (backbone.has(nonTerm[0].node) || nonTerm[0].node.type === 'pneumatic_junction')
    );
  };
  const isSupplyJunctionCand = (n: ComponentNode): boolean => {
    if (n.type !== 'pneumatic_junction') return false;
    return adjacent(n).every(
      (l) =>
        l.node.type === 'pneumatic_junction' ||
        backbone.has(l.node) ||
        terminal(l.node) ||
        (valve(l.node) && l.peerPort === '1') ||
        isLeafSupplyAcc(l.node),
    );
  };

  // BFS from sources/FRL through supply-eligible junctions & leaf accessories
  const bfsQueue: ComponentNode[] = [...backbone];
  while (bfsQueue.length > 0) {
    const cur = bfsQueue.shift()!;
    for (const { node: nbr } of adjacent(cur)) {
      if (backbone.has(nbr) || terminal(nbr)) continue;
      if (isSupplyJunctionCand(nbr)) {
        backbone.add(nbr);
        feeds.push(nbr);
        bfsQueue.push(nbr);
      } else if (isLeafSupplyAcc(nbr)) {
        backbone.add(nbr);
        supplyAccessories.push(nbr);
      }
    }
  }

  const supply = (n: ComponentNode) => backbone.has(n);
  const pilotTarget = (n: ComponentNode) =>
    adjacent(n).find((l) => l.port === '2' && valve(l.node) && ['12', '14'].includes(l.peerPort));

  const pending = new Set(nodes.filter((n) => !terminal(n) && !supply(n)));
  const groups: ComponentNode[][] = [];
  for (const n of pending) {
    const group = [n];
    pending.delete(n);
    for (const member of group) {
      for (const { node } of adjacent(member)) {
        if (pending.delete(node)) group.push(node);
      }
    }
    if (!group.some(valve)) return false;
    if (group.filter(actuator).length > 2 || group.filter(valve).length > 3) return false;
    groups.push(group.sort(byName));
  }

  const key = (group: ComponentNode[]) =>
    group.find((c) => c.group) ??
    group.find((c) => c.sectionLabel) ??
    group.find(actuator) ??
    group[0];
  groups.sort((a, b) => {
    const na = branchNumPrefix(a);
    const nb = branchNumPrefix(b);
    if (na !== undefined && nb !== undefined && na !== nb) return na - nb;
    if (na !== undefined && nb === undefined) return -1;
    if (na === undefined && nb !== undefined) return 1;
    return byName(key(a), key(b));
  });

  if (!groups.length || (width - 36) / groups.length < 60) return false;

  const buses = nodes.filter((n) => n.type === 'pneumatic_manifold');
  const sources = nodes.filter((n) => n.type === 'air_source');
  const services = nodes.filter((n) => n.type === 'air_service_unit');
  if (sources.length > 1 || services.length > 1 || buses.length > 2) return false;

  const compactMode = options?.compactHeightMm !== undefined && options.compactHeightMm <= 185;
  const effH = options?.compactHeightMm ?? height;
  const isA3Tall = !compactMode && effH >= 265;
  const actuatorY = compactMode ? 25 : isA3Tall ? 54 : 38;
  const band3Top = compactMode ? 41 : isA3Tall ? 92 : 66;
  const valveY = compactMode ? 124 : isA3Tall ? 178 : buses.length > 0 ? 136 : 148;
  const railSupY = compactMode ? 154 : isA3Tall ? 216 : Math.min(effH - 34, valveY + 34);
  const railExhY = compactMode ? 162 : isA3Tall ? 238 : Math.min(effH - 16, railSupY + 20);

  // Side-branch leaf accessories hanging off a junction below an actuator (e.g. PSW_2B1 on J_VAC_2)
  const sidePeers = new Map<ComponentNode, ComponentNode>();
  for (const group of groups) {
    const gSet = new Set(group);
    for (const n of group) {
      if (!supplyAcc(n)) continue;
      const nonTerm = adjacent(n).filter((l) => !terminal(l.node) && gSet.has(l.node));
      if (nonTerm.length === 1 && nonTerm[0].node.type === 'pneumatic_junction') {
        sidePeers.set(n, nonTerm[0].node);
      }
    }
  }

  const level = new Map<ComponentNode, number>();
  const rows = groups.map((group) => {
    const queue = group.filter((n) => valve(n) && !pilotTarget(n));
    if (queue.length === 0) queue.push(...group.filter(valve));
    for (const n of queue) level.set(n, 0);
    for (const n of queue) {
      for (const { node } of adjacent(n)) {
        if (supply(node) || terminal(node) || sidePeers.has(node) || level.has(node)) continue;
        level.set(node, level.get(n)! + 1);
        queue.push(node);
      }
    }

    // Place side-branch leaf sensors at the exact same level as their host junction
    for (const [acc, hostJ] of sidePeers.entries()) {
      if (level.has(hostJ) && !level.has(acc)) {
        level.set(acc, level.get(hostJ)!);
      }
    }

    // Flatten multi-junction chains feeding leaf work nozzles so all nozzles align on one row
    const groupLeafNozzles = group.filter(
      (n) =>
        (n.type === 'nozzle' || n.type === 'orifice') &&
        adjacent(n).every((l) => l.node.type === 'pneumatic_junction' || terminal(l.node)),
    );
    if (groupLeafNozzles.length >= 2 && !group.some(actuator)) {
      const topNozLvl = Math.max(...groupLeafNozzles.map((n) => level.get(n) ?? 1));
      const jLvl = Math.max(1, topNozLvl - 1);
      for (const n of group) {
        if (n.type === 'pneumatic_junction') level.set(n, jLvl);
      }
      for (const n of groupLeafNozzles) level.set(n, topNozLvl);
    }

    // Keep all actuators at the top row of their branch
    const maxLvl = Math.max(...group.map((n) => level.get(n) ?? 0));
    for (const n of group) {
      if (actuator(n)) level.set(n, maxLvl);
    }

    const byLvl = new Map<number, ComponentNode[]>();
    for (const n of group) {
      const lv = level.get(n) ?? 0;
      const arr = byLvl.get(lv) ?? [];
      arr.push(n);
      byLvl.set(lv, arr);
    }
    const sortedLvls = Array.from(byLvl.keys()).sort((a, b) => a - b);
    return sortedLvls.map((lv) => byLvl.get(lv)!);
  });

  // Allocate proportional column spans inside FluidSIM A3 red border (<= 346mm) with >=16mm inter/intra-valve gap
  const leftMargin = width >= 400 ? 14 : 16;
  const usableW = width >= 400 ? Math.min(width - 36, 332) : width - 36;
  const leftInterPad = (idx: number) => (idx === 0 ? 0 : VALVES_GAP_MM / 2);
  const rightInterPad = (idx: number) => (idx === rows.length - 1 ? 4 : VALVES_GAP_MM / 2);
  const colMinWidths = rows.map((col, idx) => {
    let maxRowW = 54 + leftInterPad(idx) + rightInterPad(idx);
    for (const row of col) {
      const hasValves = row.some(valve);
      const sumW = hasValves
        ? row.reduce((s, n) => s + getHorizontalFootprint(n).totalW, 0) +
          Math.max(0, row.length - 1) * VALVES_GAP_MM
        : row.reduce((s, n) => s + size(n).w, 0) + Math.max(0, row.length - 1) * 14 + 12;
      maxRowW = Math.max(maxRowW, sumW + leftInterPad(idx) + rightInterPad(idx));
    }
    return maxRowW;
  });
  const equalSpan = usableW / groups.length;
  let colSpans: number[];
  if (colMinWidths.every((w) => w <= equalSpan)) {
    colSpans = groups.map(() => equalSpan);
  } else {
    const totalMin = colMinWidths.reduce((a, b) => a + b, 0);
    if (totalMin > usableW) return false;
    const extra = usableW - totalMin;
    colSpans = colMinWidths.map((w) => w + extra / groups.length);
  }

  const place = (n: ComponentNode, x: number, y: number, center?: number) => {
    n.layout = {
      x: round(x),
      y: round(y),
      rotationDeg: n.rotationDeg ?? 0,
      ...(n.sectionLabel && center !== undefined ? { sectionCenterMm: round(center) } : {}),
    };
  };
  const worldX = (node: ComponentNode, port: string) => node.layout!.x + symbolPort(node, port).x;

  let colLeft = leftMargin;
  for (const [i, column] of rows.entries()) {
    const span = colSpans[i];
    const colRight = colLeft + span;
    const usableLeft = colLeft + leftInterPad(i);
    const usableRight = colRight - rightInterPad(i);
    const cx = (usableLeft + usableRight) / 2;

    // Precompute vertical Band 2 / Band 3 / Band 4 Y coordinates for this column
    const topIdx = column.length - 1;
    const hasTopActuator = topIdx > 0 && column[topIdx].some(actuator);
    const topRowH = Math.max(6, ...column[topIdx].map((n) => size(n).h));
    const rowYByIdx = new Array<number>(column.length).fill(valveY);
    rowYByIdx[0] = valveY;

    if (column.length >= 2) {
      if (hasTopActuator) {
        rowYByIdx[topIdx] = actuatorY;
      } else {
        rowYByIdx[topIdx] = band3Top;
      }
      const midStart = 1;
      const midEnd = hasTopActuator ? topIdx - 1 : topIdx;
      const midIndices: number[] = [];
      for (let k = midStart; k <= midEnd; k++) {
        if (k !== topIdx || !hasTopActuator) midIndices.push(k);
      }
      if (hasTopActuator && midIndices.length > 0) {
        const upperLimitY = actuatorY + topRowH;
        const lowerLimitY = valveY;
        const midHeights = midIndices.map((k) => Math.max(4, ...column[k].map((n) => size(n).h)));
        const sumMidH = midHeights.reduce((a, b) => a + b, 0);
        const gap = (lowerLimitY - upperLimitY - sumMidH) / (midIndices.length + 1);
        if (gap < (compactMode ? 4 : 7)) return false;
        let curBottom = lowerLimitY - gap;
        for (let m = 0; m < midIndices.length; m++) {
          const k = midIndices[m];
          const h = midHeights[m];
          rowYByIdx[k] = round(curBottom - h);
          curBottom -= h + gap;
        }
      } else if (!hasTopActuator && topIdx >= 2) {
        const upperLimitY = band3Top + topRowH;
        const lowerLimitY = valveY;
        const midSub = midIndices.filter((k) => k < topIdx);
        const midHeights = midSub.map((k) => Math.max(4, ...column[k].map((n) => size(n).h)));
        const sumMidH = midHeights.reduce((a, b) => a + b, 0);
        const gap = (lowerLimitY - upperLimitY - sumMidH) / (midSub.length + 1);
        if (gap < (compactMode ? 4 : 7)) return false;
        let curBottom = lowerLimitY - gap;
        for (let m = 0; m < midSub.length; m++) {
          const k = midSub[m];
          const h = midHeights[m];
          rowYByIdx[k] = round(curBottom - h);
          curBottom -= h + gap;
        }
      }
    }

    // Precompute upper actuator port X offsets so 2-port inline rows align straight beneath actuator A/B ports
    const singleUpperAct = hasTopActuator && column[topIdx].length === 1 ? column[topIdx][0] : undefined;
    const actLowerPorts = singleUpperAct
      ? adjacent(singleUpperAct)
          .filter((l) => column[topIdx - 1].includes(l.node))
          .map((l) => l.peerPort)
      : [];
    const actPortsMeanX =
      singleUpperAct && actLowerPorts.length > 0
        ? mean(actLowerPorts.map((p) => symbolPort(singleUpperAct, p).x))
        : singleUpperAct
          ? size(singleUpperAct).w / 2
          : 0;

    for (const [k, row] of column.entries()) {
      const lowerSet = new Set(k > 0 ? column[k - 1] : []);
      const upperSet = new Set(k + 1 < column.length ? column[k + 1] : []);
      const maxItemW = Math.max(12, ...row.map((n) => size(n).w));
      const pitch = Math.max(maxItemW + 11, Math.min(30, (usableRight - usableLeft - 8) / Math.max(1, row.length)));

      // Orient unspecified inline devices along vertical flow
      for (const n of row) {
        const lower = adjacent(n).filter((l) => lowerSet.has(l.node));
        const upper = adjacent(n).filter((l) => upperSet.has(l.node));
        if (
          lower.length === 1 &&
          upper.length === 1 &&
          n.rotationDeg === undefined &&
          !n.mirror &&
          ['check_valve_spring', 'check_valve', 'throttle_valve', 'air_filter', 'flow_control_one_way'].includes(n.type)
        ) {
          const a = symbolPort(n, lower[0].port);
          const b = symbolPort(n, upper[0].port);
          const rotation = a.x < b.x ? 90 : a.x > b.x ? 270 : a.y < b.y ? 180 : 0;
          if (rotation) n.rotationDeg = rotation;
        }
      }

      const alignToUpperActuator =
        singleUpperAct !== undefined &&
        k === topIdx - 1 &&
        row.filter((n) => adjacent(n).some((l) => l.node === singleUpperAct)).length >= 2;

      const positions = row
        .map((n) => {
          const lower = adjacent(n).filter((l) => lowerSet.has(l.node));
          const upper = adjacent(n).filter((l) => upperSet.has(l.node));
          const upperAct = singleUpperAct ? upper.filter((l) => l.node === singleUpperAct) : [];
          const pilot = pilotTarget(n);
          let axis = cx;
          if (sidePeers.has(n)) {
            const hostJ = sidePeers.get(n)!;
            const hostLower = adjacent(hostJ).filter((l) => lowerSet.has(l.node));
            const hostAxis = hostLower.length ? mean(hostLower.map((l) => worldX(l.node, l.peerPort))) : cx;
            axis = hostAxis + 16;
          } else if (alignToUpperActuator && upperAct.length > 0 && singleUpperAct) {
            axis = mean(
              upperAct.map((l) => cx - actPortsMeanX + symbolPort(singleUpperAct, l.peerPort).x),
            );
          } else if (lower.length > 0) {
            axis = mean(lower.map((l) => worldX(l.node, l.peerPort)));
          } else if (pilot) {
            axis = cx + Math.sign(symbolPort(pilot.node, pilot.peerPort).x - size(pilot.node).w / 2);
          }

          const sideHost = sidePeers.get(n);
          const sideAnchor = sideHost ? adjacent(n).filter((l) => l.node === sideHost) : [];
          const anchors =
            sideAnchor.length > 0
              ? sideAnchor
              : alignToUpperActuator && upperAct.length > 0
                ? upperAct
                : lower.length > 0
                  ? lower
                  : upper;
          const dx =
            anchors.length > 0
              ? mean(anchors.map((l) => symbolPort(n, l.port).x))
              : valve(n)
                ? symbolPort(n, '1').x
                : size(n).w / 2;
          return { n, axis, dx };
        })
        .sort((a, b) => a.axis - b.axis || byName(a.n, b.n));

      const hasValveRow = positions.some((p) => valve(p.n));
      let placedXs: number[];
      if (hasValveRow) {
        const footprints = positions.map((p) => getHorizontalFootprint(p.n));
        const totalFootW =
          footprints.reduce((s, f) => s + f.totalW, 0) +
          Math.max(0, positions.length - 1) * VALVES_GAP_MM;
        const extra = Math.max(0, usableRight - usableLeft - totalFootW);
        placedXs = new Array<number>(positions.length);
        let cursor = usableLeft + extra / 2;
        for (let j = 0; j < positions.length; j++) {
          const fp = footprints[j];
          placedXs[j] = cursor + fp.leftWing;
          cursor += fp.totalW + VALVES_GAP_MM;
        }
      } else {
        const inlineGap = row.some((n) => n.type === 'nozzle' || n.type === 'orifice') ? 16 : INLINE_GAP_MM;
        const spread = positions.some(
          (p, j) =>
            j > 0 &&
            p.axis - p.dx <
              positions[j - 1].axis - positions[j - 1].dx + size(positions[j - 1].n).w + inlineGap,
        );

        placedXs = positions.map(({ n, axis, dx }, j) => {
          const rawX = (spread ? cx + (j - (row.length - 1) / 2) * pitch : axis) - dx;
          return Math.max(colLeft + 2, Math.min(colRight - size(n).w - 2, rawX));
        });
        // Enforce strictly non-overlapping horizontal clearance within the row
        for (let j = 1; j < placedXs.length; j++) {
          const minNext = placedXs[j - 1] + size(positions[j - 1].n).w + inlineGap;
          if (placedXs[j] < minNext) placedXs[j] = minNext;
        }
        const lastIdx = placedXs.length - 1;
        if (lastIdx >= 0 && placedXs[lastIdx] + size(positions[lastIdx].n).w > colRight - 2) {
          const overflow = placedXs[lastIdx] + size(positions[lastIdx].n).w - (colRight - 2);
          for (let j = 0; j < placedXs.length; j++) placedXs[j] -= overflow;
          for (let j = lastIdx - 1; j >= 0; j--) {
            const maxCur = placedXs[j + 1] - size(positions[j].n).w - inlineGap;
            if (placedXs[j] > maxCur) placedXs[j] = maxCur;
          }
        }
      }

      const rowBaseY = rowYByIdx[k];
      const hasSideAcc = row.some((n) => sidePeers.has(n));
      const rowMidY = hasSideAcc ? rowBaseY + Math.max(4, ...row.map((n) => size(n).h)) / 2 : rowBaseY;

      for (const [j, { n }] of positions.entries()) {
        const x = placedXs[j];
        let y = rowBaseY + (k === 0 && pilotTarget(n) ? 16 : 0);
        if (hasSideAcc) {
          if (sidePeers.has(n)) {
            const p1 = adjacent(n).find((l) => l.node === sidePeers.get(n));
            const py = p1 ? symbolPort(n, p1.port).y : size(n).h / 2;
            y = rowMidY - py;
          } else if (n.type === 'pneumatic_junction') {
            y = rowMidY - size(n).h / 2;
          }
        }
        if (x < colLeft - 2 || x + size(n).w > colRight + 2) return false;
        place(n, x, y, cx);
      }
    }

    colLeft = colRight;
  }

  // Band 5: Supply source + FRL anchored on left, supply junctions / manifolds full-width
  const service = services[0];
  if (service) {
    const p2y = symbolPort(service, '2').y;
    place(service, 24, railSupY - p2y);
  }
  if (sources[0]) {
    place(sources[0], service ? 8 : 16, compactMode ? railSupY + 12 : service ? railSupY + 16 : railSupY + 8);
  }

  const minRailX = service ? 24 + size(service).w + 10 : sources[0] ? 16 + size(sources[0]).w + 10 : 18;
  const maxRailX = leftMargin + usableW;

  // Supply accessories (e.g. PEW_0B1 on supply bus)
  let accCursorX = minRailX;
  for (const acc of supplyAccessories) {
    const nbrFeed = adjacent(acc).find((l) => feeds.includes(l.node));
    let targetX = accCursorX;
    if (nbrFeed) {
      const feedValveNbr = adjacent(nbrFeed.node).find((l) => l.node.layout && !supply(l.node));
      if (feedValveNbr) targetX = Math.max(minRailX, worldX(feedValveNbr.node, feedValveNbr.peerPort) - size(acc).w - 14);
    }
    const ax = Math.max(minRailX, Math.min(maxRailX - size(acc).w, targetX));
    place(acc, ax, railSupY + 14);
    accCursorX = ax + size(acc).w + 12;
  }

  // Chained supply feed junctions (when no pneumatic_manifold exists, e.g. Testing Station)
  if (feeds.length > 0) {
    const orderedFeeds = feeds.map((f) => {
      const targets = adjacent(f)
        .filter((l) => l.node.layout && !backbone.has(l.node))
        .map((l) => worldX(l.node, l.peerPort));
      const desiredX = targets.length > 0 ? mean(targets) : minRailX + 10;
      return { node: f, x: desiredX };
    });
    const nudged = nudgeMonotoneTaps(
      orderedFeeds.map((f) => ({ x: f.x, port: f.node.id })),
      minRailX,
      maxRailX - 4,
      10,
    );
    for (const item of nudged) {
      const fNode = byId.get(item.port)!;
      place(fNode, item.x - size(fNode).w / 2, railSupY - size(fNode).h / 2);
    }
  }

  // Pneumatic manifolds (supply bus at y=225mm, exhaust bus at y=248mm)
  const exhaust = (n: ComponentNode) =>
    n.params.busRole === 'exhaust' ||
    adjacent(n).some((l) => valve(l.node) && ['3', '5'].includes(l.peerPort));
  buses.sort((a, b) => Number(exhaust(a)) - Number(exhaust(b)));

  let supplyTapXs: number[] = [];
  for (const [i, bus] of buses.entries()) {
    const isExh = exhaust(bus);
    const railY = isExh && (i > 0 || buses.length === 1) ? (i === 0 ? railSupY : railExhY) : railSupY;
    const rawConns = adjacent(bus);
    const nonTermXs = rawConns
      .filter((l) => !terminal(l.node) && l.node.layout)
      .map((l) => worldX(l.node, l.peerPort));
    const minNonTermX = nonTermXs.length > 0 ? Math.min(...nonTermXs) : minRailX + 20;
    const maxNonTermX = nonTermXs.length > 0 ? Math.max(...nonTermXs) : maxRailX - 20;

    let leftTermX = Math.max(minRailX, minNonTermX - 10);
    let rightTermX = Math.min(maxRailX, maxNonTermX + 10);

    const taps = rawConns.map((l) => {
      if (terminal(l.node)) {
        if (l.node.type === 'exhaust_silencer' && leftTermX >= minRailX) {
          const tx = leftTermX;
          leftTermX -= 10;
          return { x: tx, port: l.port };
        }
        const tx = rightTermX;
        rightTermX -= 10;
        return { x: tx, port: l.port };
      }
      let tx = l.node.layout ? worldX(l.node, l.peerPort) : minRailX;
      // Keep exhaust drops >= 3.5mm away from supply manifold slices above
      if (isExh && supplyTapXs.length > 0) {
        const hit = supplyTapXs.find((sx) => Math.abs(sx - tx) < 3.5);
        if (hit !== undefined) {
          tx = tx <= hit ? hit - 4.0 : hit + 4.0;
        }
      }
      return { x: tx, port: l.port };
    });

    if (taps.length < 2) return false;
    const nudged = nudgeMonotoneTaps(taps, minRailX, maxRailX, 6.5);
    if (nudged.some((t, j) => j > 0 && t.x - nudged[j - 1].x < 6.0)) return false;

    if (nudged.length >= 2 && Math.round((nudged[0].x + nudged[nudged.length - 1].x) * 100) % 2 !== 0) {
      const last = nudged[nudged.length - 1];
      last.x = round(last.x + 0.01 <= maxRailX ? last.x + 0.01 : last.x - 0.01);
    }
    if (!isExh) supplyTapXs = nudged.map((t) => t.x);

    const origin = round((nudged[0].x + nudged[nudged.length - 1].x - size(bus).w) / 2);
    place(bus, origin, railY - size(bus).h / 2);
    bus.layout!.tapOffsetsMm = Object.fromEntries(nudged.map((t) => [t.port, round(t.x - origin)]));
  }

  // Inline terminators have no separate symbol in FluidSIM; give them stable non-overlapping IR coords
  const termBaseY = compactMode
    ? Math.min(effH - 12, railExhY + 8)
    : isA3Tall
      ? Math.min(effH - 20, railExhY + 14)
      : effH - 18;
  for (const [i, n] of nodes.filter(terminal).entries()) {
    if (adjacent(n).length !== 1) return false;
    place(n, Math.min(width - 20, 78 + 14 * i), termBaseY);
  }

  const clearMm = compactMode ? 4 : 6;
  // Final strict bounds & pairwise clearance verification
  for (const [i, n] of nodes.entries()) {
    if (!n.layout || n.layout.x < 6 || n.layout.y < 14 || n.layout.x + size(n).w > width - 10 || n.layout.y + size(n).h > effH - 6) {
      return false;
    }
    for (const m of nodes.slice(i + 1)) {
      if (!m.layout) return false;
      if (
        n.layout.x < m.layout.x + size(m).w + clearMm &&
        m.layout.x < n.layout.x + size(n).w + clearMm &&
        n.layout.y < m.layout.y + size(m).h + clearMm &&
        m.layout.y < n.layout.y + size(n).h + clearMm
      ) {
        return false;
      }
    }
  }

  for (let k = 0; k < targetIndices.length; k++) {
    Object.assign(doc.components[targetIndices[k]], nodes[k]);
  }
  return true;
}
