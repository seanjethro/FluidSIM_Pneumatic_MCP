import { hasOwn } from '../../core/safeMap';
import type { SimDiagnostic } from '../../core/simulation';
import type { NetworkSolveResult } from './flowNetwork';
import { pKey } from './topology';
import type { PneumaticMotionEvent, PneumaticState, PneumaticStaticTopology } from './types';

function resolveRollersFromSensors(
  state: PneumaticState,
  label: string,
  rollerType: 'roller' | 'idle_return_roller',
  requiredDirection?: 'extending' | 'retracting',
): boolean {
  if (!state.activeSensorLabels.has(label)) return false;
  if (rollerType === 'roller') return true;
  // idle_return_roller NEVER triggers while cylinder is stationary ('idle')
  if (!hasOwn(state.sensorDirectionByLabel, label)) return false;
  const dir = state.sensorDirectionByLabel[label];
  if (dir === 'idle') return false;
  if (requiredDirection) return dir === requiredDirection;
  return dir === 'extending';
}

export function stepTimeDelayValves(
  topology: PneumaticStaticTopology,
  state: PneumaticState,
  net: NetworkSolveResult,
  stepMs: number,
): void {
  for (const td of topology.timeDelays) {
    const delayMs = typeof td.params.delayMs === 'number' ? td.params.delayMs : 1000;
    const sensePort = topology.portAdjacency.has(pKey(td.id, '12')) ? '12' : '1';
    const pilotP = net.getPortPressure(pKey(td.id, sensePort));
    const cur = state.timeDelayElapsedMs[td.id] ?? 0;
    if (pilotP >= 1.5) {
      state.timeDelayElapsedMs[td.id] = Math.min(delayMs + 1000, cur + stepMs);
    } else {
      state.timeDelayElapsedMs[td.id] = 0;
    }
  }
}

export function stepDirectionalValves(
  topology: PneumaticStaticTopology,
  state: PneumaticState,
  net: NetworkSolveResult,
  input: {
    tick: number;
    timeMs: number;
    solenoidsByLabel: Record<string, boolean>;
    heldInputs: Set<string>;
    justPressedInputs: Set<string>;
  },
  events: PneumaticMotionEvent[],
  diagnostics: SimDiagnostic[],
): void {
  const { tick, timeMs, solenoidsByLabel, heldInputs, justPressedInputs } = input;

  const isSolenoidActive = (lbl: string | undefined): boolean =>
    Boolean(lbl && hasOwn(solenoidsByLabel, lbl) && solenoidsByLabel[lbl]);

  for (const v of topology.valves) {
    const vs = state.valves[v.id];
    if (!vs) continue;

    const leftPilotPort = v.type === 'valve_3_2' || v.type === 'valve_2_2' ? '12' : '14';
    const rightPilotPort = v.type === 'valve_3_2' || v.type === 'valve_2_2' ? '10' : '12';
    const supplyP = net.getPortPressure(pKey(v.id, '1'));

    const sideForce = (
      side: typeof v.leftActuation,
      pilotPort: string,
      isLeft: boolean,
    ): { active: boolean; pressureBar: number } => {
      if (!side || side.type === 'none') return { active: false, pressureBar: 0 };
      const label = side.label ?? vs.label;
      let manualHit = false;
      if (side.manualOverride && (heldInputs.has(label) || heldInputs.has(v.id))) {
        manualHit = true;
      }

      if (side.type === 'solenoid') {
        const elecOn = Boolean(side.label && isSolenoidActive(side.label));
        const extHold = Boolean(
          side.label && (heldInputs.has(side.label) || heldInputs.has(v.id)),
        );
        const pilotSupplyOk = !side.internalPilot || supplyP >= 1.5;
        const active = (elecOn && pilotSupplyOk) || extHold || manualHit;
        return { active, pressureBar: active ? Math.max(1.5, supplyP) : 0 };
      }

      if (side.type === 'pneumatic_pilot') {
        const p = net.getPortPressure(pKey(v.id, pilotPort));
        const active = p >= 1.5 || manualHit;
        return { active, pressureBar: Math.max(p, manualHit ? 6.0 : 0) };
      }

      if (side.type === 'pushbutton') {
        const active = heldInputs.has(label) || heldInputs.has(v.id) || manualHit;
        return { active, pressureBar: active ? 6.0 : 0 };
      }

      if (side.type === 'detent') {
        const toggled = justPressedInputs.has(label) || justPressedInputs.has(v.id);
        if (toggled) {
          if (isLeft) {
            vs.leftDetentLatched = !vs.leftDetentLatched;
            if (vs.leftDetentLatched) vs.rightDetentLatched = false;
          } else {
            vs.rightDetentLatched = !vs.rightDetentLatched;
            if (vs.rightDetentLatched) vs.leftDetentLatched = false;
          }
          vs.detentLatched = vs.leftDetentLatched || vs.rightDetentLatched;
        }
        const latched = isLeft ? vs.leftDetentLatched : vs.rightDetentLatched;
        return { active: latched, pressureBar: latched ? 6.0 : 0 };
      }

      if (side.type === 'roller' || side.type === 'idle_return_roller') {
        const reqDir =
          typeof v.params.rollerActiveDirection === 'string' &&
          (v.params.rollerActiveDirection === 'extending' ||
            v.params.rollerActiveDirection === 'retracting')
            ? v.params.rollerActiveDirection
            : undefined;
        const active = Boolean(
          side.label && resolveRollersFromSensors(state, side.label, side.type, reqDir),
        );
        return { active, pressureBar: active ? 6.0 : 0 };
      }

      if (side.type === 'spring' || side.type === 'pneumatic_spring') {
        return { active: true, pressureBar: 0.5 };
      }

      return { active: false, pressureBar: 0 };
    };

    const left = sideForce(v.leftActuation, leftPilotPort, true);
    const right = sideForce(v.rightActuation, rightPilotPort, false);
    vs.pilotLeftBar = left.pressureBar;
    vs.pilotRightBar = right.pressureBar;

    const prevState = vs.state;
    const isLeftSpring =
      v.leftActuation?.type === 'spring' || v.leftActuation?.type === 'pneumatic_spring';
    const isRightSpring =
      v.rightActuation?.type === 'spring' || v.rightActuation?.type === 'pneumatic_spring';

    const leftActive = !isLeftSpring && left.active;
    const rightActive = !isRightSpring && right.active;

    if (leftActive && rightActive && (left.pressureBar >= 1.5 || right.pressureBar >= 1.5)) {
      if (!vs.opposingPilotActive) {
        vs.opposingPilotActive = true;
        diagnostics.push({
          severity: 'error',
          category: 'PneumaticRuleViolation',
          code: 'OPPOSING_PILOT_SIGNAL',
          tick,
          timeMs,
          message: `Opposing pilot lockup on valve "${v.id}" (${vs.label}): both left and right pilots active simultaneously at t=${timeMs}ms.`,
          offendingIds: [v.id],
          suggestedFix:
            'Eliminate opposing pilot signals using cascade group air supplies, idle-return rollers, or an electro-pneumatic step-chain.',
        });
      }
    } else {
      vs.opposingPilotActive = false;
      if (v.type === 'valve_5_3') {
        if (leftActive && !rightActive) vs.state = 'left';
        else if (rightActive && !leftActive) vs.state = 'right';
        else vs.state = 'center';
      } else {
        const isNo =
          (v.type === 'valve_3_2' || v.type === 'valve_2_2') &&
          (v.params.normallyOpen === true || v.params.normalState === 'NO');
        if (isNo && isRightSpring && !isLeftSpring) {
          if (leftActive && !rightActive) vs.state = 'right';
          else if (rightActive && !leftActive) vs.state = 'left';
          else vs.state = 'left';
        } else {
          if (leftActive && !rightActive) vs.state = 'left';
          else if (rightActive && !leftActive) vs.state = 'right';
          else if (isRightSpring) vs.state = 'right';
          else if (isLeftSpring) vs.state = 'left';
        }
      }
    }

    if (vs.state !== prevState) {
      events.push({
        tick,
        timeMs,
        kind: 'valve_switched',
        componentId: v.id,
        label: vs.label,
        detail: `${vs.label} (${v.id}) switched ${prevState} -> ${vs.state}`,
      });
    }
  }
}

export function stepSensorsGaugesAndVacuum(
  topology: PneumaticStaticTopology,
  state: PneumaticState,
  net: NetworkSolveResult,
  tick: number,
  timeMs: number,
  events: PneumaticMotionEvent[],
): void {
  // Propagate negative Venturi vacuum along connected pneumatic vacuum lines BEFORE reading gauges/switches
  for (const vac of topology.vacuums) {
    if (vac.type !== 'vacuum_suction_nozzle') continue;
    const supplyP = net.getPortPressure(pKey(vac.id, '1'));
    const minSup = typeof vac.params.minSupplyBar === 'number' ? vac.params.minSupplyBar : 3.0;
    const vacTarget = typeof vac.params.vacuumBar === 'number' ? vac.params.vacuumBar : -0.7;
    const vacP = supplyP >= minSup ? vacTarget : 0;

    const vs = state.vacuum[vac.id];
    if (vs) vs.pressureBar = vacP;

    if (vacP >= -0.01) continue;

    const startKey = pKey(vac.id, '1v');
    const bestVac = new Map<string, number>([[startKey, vacP]]);
    const q: Array<{ pk: string; p: number }> = [{ pk: startKey, p: vacP }];
    const enqueueVac = (nextKey: string, nextP: number): void => {
      if (nextP >= -0.01) return;
      const prev = bestVac.get(nextKey);
      if (prev === undefined || nextP < prev - 1e-4) {
        bestVac.set(nextKey, nextP);
        q.push({ pk: nextKey, p: nextP });
      }
    };

    while (q.length > 0) {
      const { pk, p: nodeVacP } = q.shift()!;
      // Positive supply / blow-off pressure overrides vacuum and halts further propagation
      if ((net.portPressures.get(pk) ?? 0) > 0.2) continue;

      net.portPressures.set(pk, Math.min(net.portPressures.get(pk) ?? 0, nodeVacP));

      for (const nbr of topology.portAdjacency.get(pk) ?? []) {
        enqueueVac(nbr, nodeVacP);
      }

      const sepIdx = pk.indexOf('::');
      if (sepIdx <= 0) continue;
      const cid = pk.slice(0, sepIdx);
      const pName = pk.slice(sepIdx + 2);
      const nc = topology.compById.get(cid);
      if (!nc) continue;

      if (nc.type === 'pneumatic_junction' || nc.type === 'pneumatic_manifold') {
        for (const pn of ['1', '2', '3', '4', '5', '6', '7', '8']) {
          const jk = pKey(nc.id, pn);
          if (topology.portAdjacency.has(jk)) {
            enqueueVac(jk, nodeVacP);
          }
        }
      } else if (
        nc.type === 'air_filter' ||
        nc.type === 'air_service_unit' ||
        nc.type === 'air_reservoir' ||
        nc.type === 'pressure_regulator'
      ) {
        if (pName === '1') enqueueVac(pKey(nc.id, '2'), nodeVacP);
        else if (pName === '2') enqueueVac(pKey(nc.id, '1'), nodeVacP);
      } else if (
        nc.type === 'throttle_valve' ||
        nc.type === 'nozzle' ||
        nc.type === 'orifice' ||
        nc.type === 'flow_control_one_way'
      ) {
        const pct = typeof nc.params.openingPct === 'number' ? nc.params.openingPct : 50;
        if (pct > 0) {
          if (pName === '1') enqueueVac(pKey(nc.id, '2'), nodeVacP);
          else if (pName === '2') enqueueVac(pKey(nc.id, '1'), nodeVacP);
        }
      } else if (
        nc.type === 'check_valve' ||
        nc.type === 'check_valve_spring' ||
        nc.type === 'check_valve_pilot_open'
      ) {
        const crackBar =
          typeof nc.params.crackingPressureBar === 'number' ? nc.params.crackingPressureBar : 0.05;
        if (pName === '2' && Math.abs(nodeVacP) > crackBar) {
          enqueueVac(pKey(nc.id, '1'), Math.min(0, nodeVacP + crackBar));
        }
        if (nc.type === 'check_valve_pilot_open') {
          const unlockBar =
            typeof nc.params.pilotUnlockBar === 'number' ? nc.params.pilotUnlockBar : 1.5;
          if (net.getPortPressure(pKey(nc.id, '12')) >= unlockBar) {
            if (pName === '1') enqueueVac(pKey(nc.id, '2'), nodeVacP);
            else if (pName === '2') enqueueVac(pKey(nc.id, '1'), nodeVacP);
          }
        }
      }
    }
  }

  for (const g of topology.gauges) {
    const p = net.getPortPressure(pKey(g.id, '1'));
    state.gauges[g.id] = {
      id: g.id,
      label: g.label ?? g.id,
      pressureBar: Number(p.toFixed(3)),
    };
  }

  for (const ps of topology.pressureSwitches) {
    // Support canonical 'P1'/'P2' (PSW1 / PEW) plus legacy '1'/'2'
    const hasP1 = topology.portAdjacency.has(pKey(ps.id, 'P1'));
    const hasP2 = topology.portAdjacency.has(pKey(ps.id, 'P2'));
    const pPos = hasP1 ? net.getPortPressure(pKey(ps.id, 'P1')) : net.getPortPressure(pKey(ps.id, '1'));
    const pNeg = hasP2 ? net.getPortPressure(pKey(ps.id, 'P2')) : net.getPortPressure(pKey(ps.id, '2'));
    const diff = pPos - pNeg;

    const thresh =
      typeof ps.params.pressureBar === 'number'
        ? ps.params.pressureBar
        : ps.type === 'pressure_switch_pew'
          ? 2.5
          : -0.5;
    const hyst = typeof ps.params.hysteresisBar === 'number' ? Math.max(0, ps.params.hysteresisBar) : 0.05;
    const mode = ps.params.triggerMode;
    const cur = state.pressureSwitches[ps.id];
    const was = cur?.triggered ?? false;
    const isBelow = mode === 'below' || (mode !== 'above' && thresh < 0);
    const triggered = isBelow
      ? was
        ? diff <= thresh + hyst
        : diff <= thresh
      : was
        ? diff >= thresh - hyst
        : diff >= thresh;

    state.pressureSwitches[ps.id] = {
      id: ps.id,
      label: ps.label ?? ps.id,
      pressureBar: Number(diff.toFixed(3)),
      thresholdBar: thresh,
      triggered,
    };
    if (triggered && ps.label) {
      state.activeSensorLabels.add(ps.label);
      if (!was) {
        events.push({
          tick,
          timeMs,
          kind: 'sensor_triggered',
          componentId: ps.id,
          label: ps.label,
          detail: `Pressure switch ${ps.label} (${ps.id}) triggered at ${diff.toFixed(2)} bar`,
        });
      }
    }
  }

  for (const sck of topology.vacuums) {
    if (sck.type !== 'vacuum_sucker') continue;
    const vacP = net.getPortPressure(pKey(sck.id, '1v'));
    const gripThresh = typeof sck.params.gripThresholdBar === 'number' ? sck.params.gripThresholdBar : -0.3;
    const vs = state.vacuum[sck.id];
    if (!vs) continue;
    const prevGripped = vs.gripped;
    vs.pressureBar = vacP;
    vs.gripped = vacP <= gripThresh;
    if (vs.gripped !== prevGripped) {
      events.push({
        tick,
        timeMs,
        kind: vs.gripped ? 'vacuum_gripped' : 'vacuum_released',
        componentId: sck.id,
        label: vs.label,
        detail: `${vs.label} (${sck.id}) ${vs.gripped ? 'gripped' : 'released'} (${vacP.toFixed(2)} bar)`,
      });
    }
  }
}
