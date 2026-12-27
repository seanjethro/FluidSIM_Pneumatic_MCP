import type { ComponentNode } from '../../core/circuit';
import { pKey } from './topology';
import type { PneumaticState, PneumaticStaticTopology } from './types';

export interface FlowLink {
  a: string;
  b: string;
  /** Conductance scalar: wire=5000, valve/element=200, throttle=10*(pct/100), qevExhaust=400. */
  g: number;
  dir: 'bidir' | 'a_to_b' | 'b_to_a';
}

export interface NetworkSolveResult {
  portPressures: Map<string, number>;
  activeLinks: FlowLink[];
  nodeExhaustReachable: Set<string>;
  canSupplyNodes: Set<string>;
  getPortPressure: (pk: string) => number;
  computeChamberFlowFactor: (
    compId: string,
    port: string,
    mode: 'fill' | 'exhaust',
  ) => { factor: number; hasExhaustPath: boolean };
}

function getEffectiveThrottleG(comp: ComponentNode): number {
  const raw = Number(comp.params.openingPct ?? 50);
  const pct = Number.isFinite(raw) ? Math.max(0, Math.min(100, raw)) : 50;
  if (pct <= 0) return 0;
  return 10 * (pct / 100);
}

export function buildActiveFlowLinks(
  topology: PneumaticStaticTopology,
  state: PneumaticState,
  prevPortP: (pk: string) => number,
): { links: FlowLink[]; regulatedCaps: Array<{ portKey: string; capBar: number }>; atmosphericVents: Set<string> } {
  const links: FlowLink[] = [];
  const regulatedCaps: Array<{ portKey: string; capBar: number }> = [];
  const atmosphericVents = new Set<string>(topology.exhaustSilencerPorts);

  const G_WIRE = 5000;
  const G_COMPONENT = 200;
  const G_QEV_EXH = 400;

  // All physical pneumatic hoses
  for (const e of topology.pneumaticEdges) {
    links.push({
      a: pKey(e.from.componentId, e.from.port),
      b: pKey(e.to.componentId, e.to.port),
      g: G_WIRE,
      dir: 'bidir',
    });
  }

  // Pass-through distributors, reservoirs, filters, FRLs, regulators
  for (const c of topology.passThroughs) {
    if (c.type === 'pneumatic_junction') {
      const wired = ['1', '2', '3', '4'].filter((pn) => topology.portAdjacency.has(pKey(c.id, pn)));
      for (let i = 1; i < wired.length; i++) {
        links.push({ a: pKey(c.id, wired[0]), b: pKey(c.id, wired[i]), g: G_WIRE, dir: 'bidir' });
      }
    } else if (c.type === 'pneumatic_manifold') {
      const wired = ['1', '2', '3', '4', '5', '6', '7', '8'].filter((pn) =>
        topology.portAdjacency.has(pKey(c.id, pn)),
      );
      for (let i = 1; i < wired.length; i++) {
        links.push({ a: pKey(c.id, wired[0]), b: pKey(c.id, wired[i]), g: G_WIRE, dir: 'bidir' });
      }
    } else if (c.type === 'pressure_regulator') {
      const capBar = typeof c.params.setPressureBar === 'number' ? Math.max(0, c.params.setPressureBar) : 4.0;
      links.push({ a: pKey(c.id, '1'), b: pKey(c.id, '2'), g: G_COMPONENT, dir: 'a_to_b' });
      regulatedCaps.push({ portKey: pKey(c.id, '2'), capBar });
    } else {
      links.push({ a: pKey(c.id, '1'), b: pKey(c.id, '2'), g: G_COMPONENT, dir: 'bidir' });
    }
  }

  // Directional valves
  for (const v of topology.valves) {
    const vs = state.valves[v.id];
    if (!vs) continue;

    if (v.type === 'valve_2_2') {
      if (vs.state === 'left') {
        links.push({ a: pKey(v.id, '1'), b: pKey(v.id, '2'), g: G_COMPONENT, dir: 'bidir' });
      }
    } else if (v.type === 'valve_3_2') {
      if (vs.state === 'left') {
        links.push({ a: pKey(v.id, '1'), b: pKey(v.id, '2'), g: G_COMPONENT, dir: 'bidir' });
      } else {
        links.push({ a: pKey(v.id, '2'), b: pKey(v.id, '3'), g: G_COMPONENT, dir: 'bidir' });
      }
    } else if (v.type === 'valve_4_2') {
      if (vs.state === 'left') {
        links.push({ a: pKey(v.id, '1'), b: pKey(v.id, '4'), g: G_COMPONENT, dir: 'bidir' });
        links.push({ a: pKey(v.id, '2'), b: pKey(v.id, '3'), g: G_COMPONENT, dir: 'bidir' });
      } else {
        links.push({ a: pKey(v.id, '1'), b: pKey(v.id, '2'), g: G_COMPONENT, dir: 'bidir' });
        links.push({ a: pKey(v.id, '4'), b: pKey(v.id, '3'), g: G_COMPONENT, dir: 'bidir' });
      }
    } else if (v.type === 'valve_5_2') {
      if (vs.state === 'left') {
        links.push({ a: pKey(v.id, '1'), b: pKey(v.id, '4'), g: G_COMPONENT, dir: 'bidir' });
        links.push({ a: pKey(v.id, '2'), b: pKey(v.id, '3'), g: G_COMPONENT, dir: 'bidir' });
      } else {
        links.push({ a: pKey(v.id, '1'), b: pKey(v.id, '2'), g: G_COMPONENT, dir: 'bidir' });
        links.push({ a: pKey(v.id, '4'), b: pKey(v.id, '5'), g: G_COMPONENT, dir: 'bidir' });
      }
    } else if (v.type === 'valve_5_3') {
      if (vs.state === 'left') {
        links.push({ a: pKey(v.id, '1'), b: pKey(v.id, '4'), g: G_COMPONENT, dir: 'bidir' });
        links.push({ a: pKey(v.id, '2'), b: pKey(v.id, '3'), g: G_COMPONENT, dir: 'bidir' });
      } else if (vs.state === 'right') {
        links.push({ a: pKey(v.id, '1'), b: pKey(v.id, '2'), g: G_COMPONENT, dir: 'bidir' });
        links.push({ a: pKey(v.id, '4'), b: pKey(v.id, '5'), g: G_COMPONENT, dir: 'bidir' });
      } else {
        const ct = String(v.params.centerType ?? 'closed').toLowerCase();
        if (ct === 'exhaust' || ct === 'exhausted' || ct === 'open_exhaust') {
          links.push({ a: pKey(v.id, '4'), b: pKey(v.id, '5'), g: G_COMPONENT, dir: 'bidir' });
          links.push({ a: pKey(v.id, '2'), b: pKey(v.id, '3'), g: G_COMPONENT, dir: 'bidir' });
        } else if (ct === 'pressurized') {
          links.push({ a: pKey(v.id, '1'), b: pKey(v.id, '4'), g: G_COMPONENT, dir: 'bidir' });
          links.push({ a: pKey(v.id, '1'), b: pKey(v.id, '2'), g: G_COMPONENT, dir: 'bidir' });
        }
        // 'closed' center leaves 1, 2, 4, 3, 5 mutually isolated (traps downstream chamber pressure)
      }
    }
  }

  // Bi-directional throttles, nozzles, orifices
  for (const th of topology.throttles) {
    const g = getEffectiveThrottleG(th);
    if (th.type === 'nozzle' && !topology.portAdjacency.has(pKey(th.id, '2'))) {
      // Open nozzle venting port 2 to atmosphere
      if (g > 0) {
        atmosphericVents.add(pKey(th.id, '2'));
        links.push({ a: pKey(th.id, '1'), b: pKey(th.id, '2'), g, dir: 'a_to_b' });
      }
    } else if (g > 0) {
      links.push({ a: pKey(th.id, '1'), b: pKey(th.id, '2'), g, dir: 'bidir' });
    }
  }

  // One-way flow control valves (directional check + throttled opposite direction)
  for (const fc of topology.oneWayThrottles) {
    const freeDir = fc.params.freeFlowDirection === '2_to_1' ? '2_to_1' : '1_to_2';
    const gThrot = getEffectiveThrottleG(fc);
    if (freeDir === '1_to_2') {
      links.push({ a: pKey(fc.id, '1'), b: pKey(fc.id, '2'), g: G_COMPONENT, dir: 'a_to_b' });
      if (gThrot > 0) {
        links.push({ a: pKey(fc.id, '2'), b: pKey(fc.id, '1'), g: gThrot, dir: 'a_to_b' });
      }
    } else {
      links.push({ a: pKey(fc.id, '2'), b: pKey(fc.id, '1'), g: G_COMPONENT, dir: 'a_to_b' });
      if (gThrot > 0) {
        links.push({ a: pKey(fc.id, '1'), b: pKey(fc.id, '2'), g: gThrot, dir: 'a_to_b' });
      }
    }
  }

  // Check valves & pilot-operated check valves
  for (const ck of topology.checkValves) {
    const crackBar = typeof ck.params.crackingPressureBar === 'number' ? ck.params.crackingPressureBar : 0.05;
    const p1 = prevPortP(pKey(ck.id, '1'));
    const p2 = prevPortP(pKey(ck.id, '2'));
    const forwardOpen =
      p1 >= p2 + crackBar || (p1 >= crackBar && p2 > 0.05 && p1 >= p2 - 0.01);
    if (ck.type === 'check_valve_pilot_open') {
      const unlockBar = typeof ck.params.pilotUnlockBar === 'number' ? ck.params.pilotUnlockBar : 1.5;
      const pilotP = prevPortP(pKey(ck.id, '12'));
      if (pilotP >= unlockBar) {
        links.push({ a: pKey(ck.id, '1'), b: pKey(ck.id, '2'), g: G_COMPONENT, dir: 'bidir' });
      } else if (forwardOpen) {
        links.push({ a: pKey(ck.id, '1'), b: pKey(ck.id, '2'), g: G_COMPONENT, dir: 'a_to_b' });
      }
    } else if (forwardOpen) {
      links.push({ a: pKey(ck.id, '1'), b: pKey(ck.id, '2'), g: G_COMPONENT, dir: 'a_to_b' });
    }
  }

  // Quick exhaust valves: charge 1->2 when supplied; vent 2->3 rapidly once supply drops
  for (const q of topology.quickExhausts) {
    const p1 = prevPortP(pKey(q.id, '1'));
    const p2 = prevPortP(pKey(q.id, '2'));
    if (p1 > 0.15 && p1 >= p2 - 0.05) {
      links.push({ a: pKey(q.id, '1'), b: pKey(q.id, '2'), g: G_COMPONENT, dir: 'a_to_b' });
    } else {
      links.push({ a: pKey(q.id, '2'), b: pKey(q.id, '3'), g: G_QEV_EXH, dir: 'a_to_b' });
    }
  }

  // Shuttle OR valves
  for (const sh of topology.shuttles) {
    const p1 = prevPortP(pKey(sh.id, '1'));
    const p12 = prevPortP(pKey(sh.id, '1_2'));
    if (p1 >= p12 && p1 > 0.1) {
      links.push({ a: pKey(sh.id, '1'), b: pKey(sh.id, '2'), g: G_COMPONENT, dir: 'bidir' });
    } else if (p12 > p1 && p12 > 0.1) {
      links.push({ a: pKey(sh.id, '1_2'), b: pKey(sh.id, '2'), g: G_COMPONENT, dir: 'bidir' });
    } else {
      links.push({ a: pKey(sh.id, '2'), b: pKey(sh.id, '1'), g: G_COMPONENT, dir: 'a_to_b' });
    }
  }

  // Dual-pressure AND valves
  for (const andV of topology.dualPressures) {
    const p1 = prevPortP(pKey(andV.id, '1'));
    const p12 = prevPortP(pKey(andV.id, '1_2'));
    if (p1 > 0.1 && p12 > 0.1) {
      const lowerKey = p1 <= p12 ? pKey(andV.id, '1') : pKey(andV.id, '1_2');
      links.push({ a: lowerKey, b: pKey(andV.id, '2'), g: G_COMPONENT, dir: 'bidir' });
    }
  }

  // Pneumatic time-delay valves
  for (const td of topology.timeDelays) {
    const delayMs = typeof td.params.delayMs === 'number' ? td.params.delayMs : 1000;
    const isNo = td.params.normalState === 'NO';
    const elapsed = state.timeDelayElapsedMs[td.id] ?? 0;
    const switched = elapsed >= delayMs;
    const passOpen = isNo ? !switched : switched;
    if (passOpen) {
      links.push({ a: pKey(td.id, '1'), b: pKey(td.id, '2'), g: G_COMPONENT, dir: 'bidir' });
    } else {
      links.push({ a: pKey(td.id, '2'), b: pKey(td.id, '3'), g: G_COMPONENT, dir: 'bidir' });
    }
  }

  // Pressure sequence valves
  for (const sq of topology.sequenceValves) {
    const thresh = typeof sq.params.thresholdBar === 'number' ? sq.params.thresholdBar : 4.0;
    const pPilot = prevPortP(pKey(sq.id, '12'));
    if (pPilot >= thresh) {
      links.push({ a: pKey(sq.id, '1'), b: pKey(sq.id, '2'), g: G_COMPONENT, dir: 'bidir' });
    } else {
      links.push({ a: pKey(sq.id, '2'), b: pKey(sq.id, '3'), g: G_COMPONENT, dir: 'bidir' });
    }
  }

  // Pressure relief valves (limit line pressure when relieving; atmospheric sink when unpiped on exhaust port)
  for (const prv of topology.reliefValves) {
    const reliefBar = typeof prv.params.reliefPressureBar === 'number' ? prv.params.reliefPressureBar : 6.5;
    regulatedCaps.push({ portKey: pKey(prv.id, '1'), capBar: reliefBar });
    const outPort = topology.portAdjacency.has(pKey(prv.id, '3')) ? '3' : '2';
    if (prevPortP(pKey(prv.id, '1')) > reliefBar + 0.02) {
      links.push({ a: pKey(prv.id, '1'), b: pKey(prv.id, outPort), g: G_COMPONENT, dir: 'a_to_b' });
    }
  }

  // Venturi vacuum suction nozzles (PAV1): built-in exhaust port 3 always vents nozzle supply 1->3
  // (prevents trapping positive supply pressure behind a closed 2/2 NC valve) and vents 1v->3 when supply is off.
  for (const vac of topology.vacuums) {
    if (vac.type !== 'vacuum_suction_nozzle') continue;
    const exhKey = pKey(vac.id, '3');
    atmosphericVents.add(exhKey);
    links.push({ a: pKey(vac.id, '1'), b: exhKey, g: G_COMPONENT, dir: 'a_to_b' });
    const minSup = typeof vac.params.minSupplyBar === 'number' ? vac.params.minSupplyBar : 3.0;
    if (prevPortP(pKey(vac.id, '1')) < minSup) {
      links.push({ a: pKey(vac.id, '1v'), b: exhKey, g: G_COMPONENT, dir: 'a_to_b' });
    }
  }

  return { links, regulatedCaps, atmosphericVents };
}

/**
 * Solves static nodal pressures over up to 64 propagation rounds (handling check valves,
 * regulators, pressure relief valves, and trapped-chamber retention) and evaluates
 * exact Gauss-Seidel nodal conductance on connected subgraphs for actuator chambers.
 */
export function solvePneumaticNetwork(
  topology: PneumaticStaticTopology,
  state: PneumaticState,
  supplyPressureOverride?: number,
): NetworkSolveResult {
  const prevP = (pk: string): number => state.portPressures[pk] ?? 0;

  let activeLinks: FlowLink[] = [];
  let regulatedCaps: Array<{ portKey: string; capBar: number }> = [];
  let atmosphericVents = new Set<string>();
  let finalCanSupply = new Set<string>();
  const portPressures = new Map<string, number>();

  // 2 outer iterations so pressure-dependent elements (check valves, shuttles, relief) settle immediately
  for (let outer = 0; outer < 2; outer++) {
    const refP = outer === 0 ? prevP : (pk: string) => portPressures.get(pk) ?? 0;
    const built = buildActiveFlowLinks(topology, state, refP);
    activeLinks = built.links;
    regulatedCaps = built.regulatedCaps;
    atmosphericVents = built.atmosphericVents;

    // Build bidirectional wire adjacency for Relief Valve local net clamping & zero-drop propagation
    const forwardAdj = new Map<string, Array<{ to: string; g: number }>>();
    const reverseAdj = new Map<string, string[]>();
    const addDir = (u: string, v: string, g: number): void => {
      let arr = forwardAdj.get(u);
      if (!arr) {
        arr = [];
        forwardAdj.set(u, arr);
      }
      arr.push({ to: v, g });
      let rArr = reverseAdj.get(v);
      if (!rArr) {
        rArr = [];
        reverseAdj.set(v, rArr);
      }
      rArr.push(u);
    };

    for (const ln of activeLinks) {
      if (ln.dir === 'bidir') {
        addDir(ln.a, ln.b, ln.g);
        addDir(ln.b, ln.a, ln.g);
      } else if (ln.dir === 'a_to_b') {
        addDir(ln.a, ln.b, ln.g);
      } else {
        addDir(ln.b, ln.a, ln.g);
      }
    }

    // BFS exhaust reachability (reverse along valid flow directions into atmospheric vents)
    const canExhaust = new Set<string>(atmosphericVents);
    const eqQueue = [...atmosphericVents];
    while (eqQueue.length > 0) {
      const v = eqQueue.shift()!;
      for (const u of reverseAdj.get(v) ?? []) {
        if (!canExhaust.has(u)) {
          canExhaust.add(u);
          eqQueue.push(u);
        }
      }
    }

    // BFS supply reachability & pressure propagation (up to 64 hops)
    portPressures.clear();
    const fixedSources = new Map<string, number>();
    for (const src of topology.airSources) {
      const p =
        supplyPressureOverride ??
        (typeof src.params.pressureBar === 'number' ? src.params.pressureBar : 6.0);
      const sk = pKey(src.id, '1');
      fixedSources.set(sk, p);
      portPressures.set(sk, p);
    }

    // Compute per-node cap from regulators / relief valves reachable through open zero-resistance manifolds
    const nodeCap = new Map<string, number>();
    for (const cap of regulatedCaps) {
      const compCap = cap.capBar;
      const visited = new Set<string>([cap.portKey]);
      const q = [cap.portKey];
      while (q.length > 0) {
        const cur = q.shift()!;
        const existingCap = nodeCap.get(cur);
        if (existingCap === undefined || compCap < existingCap) {
          nodeCap.set(cur, compCap);
        }
        // Only propagate relief cap directly across wires/junctions/manifolds (`g >= 2000`)
        // or downstream (`forwardAdj` for regulator port 2)
        for (const edge of forwardAdj.get(cur) ?? []) {
          if (visited.has(edge.to)) continue;
          if (edge.g >= 2000 && !fixedSources.has(edge.to)) {
            visited.add(edge.to);
            q.push(edge.to);
          }
        }
      }
    }

    // If a pressure_relief_valve directly relieves an air_source junction, ensure relief port itself & tapped neighbors obey capBar
    const canSupply = new Set<string>(fixedSources.keys());
    const supQueue = [...fixedSources.keys()];
    let rounds = 0;
    while (supQueue.length > 0 && rounds < 64 * Math.max(1, activeLinks.length)) {
      const u = supQueue.shift()!;
      rounds++;
      let pu = portPressures.get(u) ?? 0;
      const capU = nodeCap.get(u);
      if (capU !== undefined) pu = Math.min(pu, capU);
      portPressures.set(u, pu);

      for (const edge of forwardAdj.get(u) ?? []) {
        let nextP = pu;
        const capV = nodeCap.get(edge.to);
        if (capV !== undefined) nextP = Math.min(nextP, capV);
        const curP = portPressures.get(edge.to);
        if (!canSupply.has(edge.to) || curP === undefined || nextP > curP + 1e-4) {
          canSupply.add(edge.to);
          portPressures.set(edge.to, nextP);
          supQueue.push(edge.to);
        }
      }
    }

    // Update exhaust nodes to 0 bar; isolated non-exhaust trapped chambers preserve prior pressure
    const allNodeKeys = new Set<string>(topology.portAdjacency.keys());
    for (const ln of activeLinks) {
      allNodeKeys.add(ln.a);
      allNodeKeys.add(ln.b);
    }

    for (const nk of allNodeKeys) {
      if (canSupply.has(nk)) continue;
      if (canExhaust.has(nk)) {
        portPressures.set(nk, 0);
      } else {
        const trapped = state.trappedPressures[nk] ?? 0;
        if (trapped > 0.01) {
          portPressures.set(nk, trapped);
        } else {
          portPressures.set(nk, 0);
        }
      }
    }

    // Enforce relief valve cap on wire-connected relief nodes even if air_source tried to hold above it
    for (const [nk, capVal] of nodeCap.entries()) {
      const p = portPressures.get(nk) ?? 0;
      if (p > capVal) {
        portPressures.set(nk, capVal);
      }
    }

    finalCanSupply = canSupply;

    // Save solved pressures as trapped baseline for the next tick (unless vented or open vacuum cup)
    const openCupPorts = new Set<string>();
    for (const v of topology.vacuums) {
      if (v.type === 'vacuum_sucker') openCupPorts.add(pKey(v.id, '1v'));
    }
    for (const nk of allNodeKeys) {
      const p = portPressures.get(nk) ?? 0;
      if (canExhaust.has(nk) || openCupPorts.has(nk)) {
        state.trappedPressures[nk] = 0;
      } else if (canSupply.has(nk) && p > 0.01) {
        state.trappedPressures[nk] = p;
      }
    }
  }

  // Final exhaust set from last outer pass
  const revAdj = new Map<string, string[]>();
  const dirAdj = new Map<string, Array<{ to: string; g: number }>>();
  for (const ln of activeLinks) {
    const pushR = (v: string, u: string) => {
      let arr = revAdj.get(v);
      if (!arr) {
        arr = [];
        revAdj.set(v, arr);
      }
      arr.push(u);
    };
    const pushF = (u: string, v: string, g: number) => {
      let arr = dirAdj.get(u);
      if (!arr) {
        arr = [];
        dirAdj.set(u, arr);
      }
      arr.push({ to: v, g });
    };
    if (ln.dir === 'bidir') {
      pushF(ln.a, ln.b, ln.g);
      pushF(ln.b, ln.a, ln.g);
      pushR(ln.b, ln.a);
      pushR(ln.a, ln.b);
    } else if (ln.dir === 'a_to_b') {
      pushF(ln.a, ln.b, ln.g);
      pushR(ln.b, ln.a);
    } else {
      pushF(ln.b, ln.a, ln.g);
      pushR(ln.a, ln.b);
    }
  }

  const nodeExhaustReachable = new Set<string>(atmosphericVents);
  const eq = [...atmosphericVents];
  while (eq.length > 0) {
    const v = eq.shift()!;
    for (const u of revAdj.get(v) ?? []) {
      if (!nodeExhaustReachable.has(u)) {
        nodeExhaustReachable.add(u);
        eq.push(u);
      }
    }
  }

  const computeChamberFlowFactor = (
    compId: string,
    port: string,
    mode: 'fill' | 'exhaust',
  ): { factor: number; hasExhaustPath: boolean } => {
    const startKey = pKey(compId, port);
    const hasExhaustPath = nodeExhaustReachable.has(startKey);

    if (mode === 'exhaust' && !hasExhaustPath) {
      return { factor: 0, hasExhaustPath: false };
    }

    // Collect relevant active component subgraph reachable from startKey
    // In 'fill': walk reverse edges back to pressurized nodes (P > 0.2)
    // In 'exhaust': walk forward edges out to atmospheric vents
    const subNodes = new Set<string>([startKey]);
    const distFromStart = new Map<string, number>([[startKey, 0]]);
    const queue = [startKey];
    const fixedPotentials = new Map<string, number>();
    fixedPotentials.set(startKey, mode === 'fill' ? 0.0 : 1.0);

    while (queue.length > 0) {
      const cur = queue.shift()!;
      const curDist = distFromStart.get(cur) ?? 0;
      const nextList =
        mode === 'fill'
          ? (revAdj.get(cur) ?? []).map((prev) => prev)
          : (dirAdj.get(cur) ?? []).map((e) => e.to);
      for (const nxt of nextList) {
        if (!subNodes.has(nxt)) {
          subNodes.add(nxt);
          distFromStart.set(nxt, curDist + 1);
          if (mode === 'fill') {
            // Fixed source if air_source
            if (topology.airSources.some((s) => pKey(s.id, '1') === nxt)) {
              fixedPotentials.set(nxt, 1.0);
              continue;
            }
          } else if (atmosphericVents.has(nxt)) {
            fixedPotentials.set(nxt, 0.0);
            continue;
          }
          queue.push(nxt);
        }
      }
    }

    // Build symmetric conductance edges inside subgraph strictly between edges aligned with flow direction
    const subAdj = new Map<string, Array<{ to: string; g: number }>>();
    const addSym = (u: string, v: string, g: number): void => {
      if (!subNodes.has(u) || !subNodes.has(v)) return;
      let a = subAdj.get(u);
      if (!a) {
        a = [];
        subAdj.set(u, a);
      }
      a.push({ to: v, g });
      let b = subAdj.get(v);
      if (!b) {
        b = [];
        subAdj.set(v, b);
      }
      b.push({ to: u, g });
    };

    for (const ln of activeLinks) {
      if (ln.dir === 'bidir') {
        addSym(ln.a, ln.b, ln.g);
        continue;
      }
      const src = ln.dir === 'a_to_b' ? ln.a : ln.b;
      const dst = ln.dir === 'a_to_b' ? ln.b : ln.a;
      const dSrc = distFromStart.get(src);
      const dDst = distFromStart.get(dst);
      if (dSrc === undefined || dDst === undefined) continue;
      // Exclude anti-parallel check-valve bypass diodes pointing opposite to net fill/exhaust flow
      if (mode === 'exhaust' ? dSrc < dDst : dSrc > dDst) {
        addSym(src, dst, ln.g);
      }
    }

    const pot = new Map<string, number>();
    for (const n of subNodes) {
      pot.set(n, fixedPotentials.get(n) ?? 0.5);
    }

    // Check that at least one terminal opposite to startKey exists
    let hasOppositeBoundary = false;
    for (const [k, v] of fixedPotentials.entries()) {
      if (k !== startKey && ((mode === 'fill' && v === 1.0) || (mode === 'exhaust' && v === 0.0))) {
        hasOppositeBoundary = true;
        break;
      }
    }
    if (!hasOppositeBoundary) {
      return { factor: 0, hasExhaustPath };
    }

    // Exact nodal conductance linear solve (Gaussian elimination with partial pivoting;
    // eliminates high-contrast wire-vs-throttle Gauss-Seidel stiffness), with iterative fallback for large graphs
    const activeRelax = Array.from(subNodes).filter(
      (n) => !fixedPotentials.has(n) && (subAdj.get(n)?.length ?? 0) > 0,
    );
    const nRel = activeRelax.length;
    const runFallbackRelax = (): void => {
      for (let iter = 0; iter < 200; iter++) {
        for (const n of activeRelax) {
          const nbrs = subAdj.get(n)!;
          let num = 0;
          let den = 0;
          for (const e of nbrs) {
            num += e.g * (pot.get(e.to) ?? 0);
            den += e.g;
          }
          if (den > 0) pot.set(n, num / den);
        }
      }
    };

    if (nRel > 0 && nRel <= 80) {
      const idxOf = new Map<string, number>();
      for (let i = 0; i < nRel; i++) idxOf.set(activeRelax[i], i);
      const A: number[][] = Array.from({ length: nRel }, () => new Array<number>(nRel + 1).fill(0));
      for (let i = 0; i < nRel; i++) {
        const nbrs = subAdj.get(activeRelax[i])!;
        let diag = 0;
        let rhs = 0;
        for (const e of nbrs) {
          diag += e.g;
          const fVal = fixedPotentials.get(e.to);
          if (fVal !== undefined) {
            rhs += e.g * fVal;
          } else {
            const j = idxOf.get(e.to);
            if (j !== undefined) A[i][j] -= e.g;
          }
        }
        A[i][i] = diag;
        A[i][nRel] = rhs;
      }

      let singular = false;
      for (let k = 0; k < nRel; k++) {
        let maxRow = k;
        let maxVal = Math.abs(A[k][k]);
        for (let r = k + 1; r < nRel; r++) {
          const av = Math.abs(A[r][k]);
          if (av > maxVal) {
            maxVal = av;
            maxRow = r;
          }
        }
        if (maxVal < 1e-12) {
          singular = true;
          break;
        }
        if (maxRow !== k) {
          const tmp = A[k];
          A[k] = A[maxRow];
          A[maxRow] = tmp;
        }
        const pivot = A[k][k];
        for (let r = k + 1; r < nRel; r++) {
          const f = A[r][k] / pivot;
          if (f === 0) continue;
          for (let c = k; c <= nRel; c++) {
            A[r][c] -= f * A[k][c];
          }
        }
      }

      if (!singular) {
        const sol = new Array<number>(nRel).fill(0);
        for (let r = nRel - 1; r >= 0; r--) {
          let sum = A[r][nRel];
          for (let c = r + 1; c < nRel; c++) {
            sum -= A[r][c] * sol[c];
          }
          sol[r] = sum / A[r][r];
          pot.set(activeRelax[r], sol[r]);
        }
      } else {
        runFallbackRelax();
      }
    } else if (nRel > 80) {
      runFallbackRelax();
    }

    // Total effective flow conductance I into (fill) or out of (exhaust) startKey
    let totalI = 0;
    for (const e of subAdj.get(startKey) ?? []) {
      const pNbr = pot.get(e.to) ?? 0;
      totalI += mode === 'fill' ? e.g * pNbr : e.g * (1 - pNbr);
    }

    if (totalI <= 1e-4) {
      return { factor: 0, hasExhaustPath };
    }

    // Baseline normalization: unthrottled valve path has G_eq >= ~100 -> factor = 1.0
    // A single 50% throttle has G = 5 -> G_eff ~= 4.88 -> factor ~= 0.49 (exact ~50% speed!)
    // Series 10% + 10% (G=1, G=1) -> G_eff ~= 0.5 -> factor ~= 0.05 (half of single 10%!)
    // Parallel 100% || 10% (G=10, G=1) -> G_eff ~= 10.4 -> factor = 1.0!
    // Quick exhaust direct path (G=400 vs 200) boosts QEV retraction subtly (>1.0)
    let factor = Math.min(1.0, totalI / 10);
    if (mode === 'exhaust' && totalI >= 250) {
      factor = 1.35;
    }
    return { factor, hasExhaustPath };
  };

  return {
    portPressures,
    activeLinks,
    nodeExhaustReachable,
    canSupplyNodes: finalCanSupply,
    getPortPressure: (pk: string) => portPressures.get(pk) ?? 0,
    computeChamberFlowFactor,
  };
}
