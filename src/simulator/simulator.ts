import type { CircuitDocument } from '../contracts/circuit';
import { EngineeringError } from '../contracts/errors';
import type {
  SimDiagnostic,
  SimEventRecord,
  SimFinalState,
  SimInitialStateOverrides,
  SimInputEvent,
  SimOptions,
  SimResult,
  SimSample,
  SimSnapshot,
  StateDiagramSummary,
} from '../contracts/simulation';
import {
  buildElectricalStaticTopology,
  createInitialElectricalState,
  stepElectricalSolver,
  type ElectricalState,
} from './electricalSolver';
import {
  buildPneumaticStaticTopology,
  createInitialPneumaticState,
  stepPneumaticSolver,
  type PneumaticState,
} from './pneumaticSolver';
import { normalizeCircuitTopology } from '../authoring/topologyNormalizer';

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function validateSimSnapshot(raw: unknown): SimSnapshot {
  if (!isPlainRecord(raw)) {
    throw new EngineeringError({
      category: 'InvalidTopology',
      code: 'INVALID_SIM_SNAPSHOT',
      message: 'initialSnapshot must be a JSON object produced by a prior circuit_simulate run.',
      offendingIds: [],
      suggestedFix: 'Pass the exact snapshot object returned when includeSnapshot=true.',
    });
  }
  const hasArrays =
    Array.isArray(raw.heldInputs) &&
    Array.isArray(raw.processedInputIndices) &&
    Array.isArray(raw.observedSequence);
  const p = raw.pneumatic;
  const e = raw.electrical;
  const validPneu =
    isPlainRecord(p) &&
    isPlainRecord(p.cylinders) &&
    isPlainRecord(p.valves) &&
    isPlainRecord(p.vacuum) &&
    isPlainRecord(p.pressureSwitches) &&
    isPlainRecord(p.gauges) &&
    isPlainRecord(p.portPressures) &&
    isPlainRecord(p.timeDelayElapsedMs) &&
    Array.isArray(p.activeSensorLabels) &&
    isPlainRecord(p.sensorDirectionByLabel);
  const validElec =
    isPlainRecord(e) &&
    isPlainRecord(e.relayCoilById) &&
    isPlainRecord(e.solenoidsById) &&
    isPlainRecord(e.solenoidsByLabel) &&
    isPlainRecord(e.coilOutputsByLabel) &&
    isPlainRecord(e.lampsById) &&
    isPlainRecord(e.detentLatched) &&
    isPlainRecord(e.timerElapsedMs) &&
    isPlainRecord(e.offDelayRemainingMs) &&
    isPlainRecord(e.counterCounts);
  if (
    typeof raw.nextTick !== 'number' ||
    !Number.isInteger(raw.nextTick) ||
    raw.nextTick < 0 ||
    typeof raw.elapsedMs !== 'number' ||
    !Number.isFinite(raw.elapsedMs) ||
    raw.elapsedMs < 0 ||
    !hasArrays ||
    !validPneu ||
    !validElec
  ) {
    throw new EngineeringError({
      category: 'InvalidTopology',
      code: 'INVALID_SIM_SNAPSHOT',
      message: 'initialSnapshot is missing required fields or has invalid types.',
      offendingIds: [],
      suggestedFix: 'Re-generate the snapshot with circuit_simulate (includeSnapshot=true) and pass it unmodified.',
    });
  }
  return raw as unknown as SimSnapshot;
}

function validateInitialStateOverrides(raw: unknown): SimInitialStateOverrides {
  if (!isPlainRecord(raw)) {
    throw new EngineeringError({
      category: 'InvalidTopology',
      code: 'INVALID_INITIAL_STATE_OVERRIDES',
      message: 'initialStateOverrides must be a plain object.',
      offendingIds: [],
      suggestedFix: 'Pass an object with optional cylinderPositionsMm, detentStates, timerElapsedMs, or counterCounts maps.',
    });
  }
  const checkNumericMap = (key: string, allowNegative: boolean): void => {
    const mapVal = raw[key];
    if (mapVal === undefined) return;
    if (!isPlainRecord(mapVal)) {
      throw new EngineeringError({
        category: 'InvalidTopology',
        code: 'INVALID_INITIAL_STATE_OVERRIDES',
        message: `initialStateOverrides.${key} must be a record of component/label -> finite number.`,
        offendingIds: [],
        suggestedFix: `Provide an object mapping IDs/labels to finite numbers for ${key}.`,
      });
    }
    for (const [k, v] of Object.entries(mapVal)) {
      if (typeof v !== 'number' || !Number.isFinite(v) || (!allowNegative && v < 0)) {
        throw new EngineeringError({
          category: 'InvalidTopology',
          code: 'INVALID_INITIAL_STATE_OVERRIDES',
          message: `initialStateOverrides.${key}["${k}"] must be a finite ${allowNegative ? 'number' : 'non-negative number'}.`,
          offendingIds: [k],
          suggestedFix: `Set initialStateOverrides.${key}["${k}"] to a valid finite ${allowNegative ? 'number' : 'value >= 0'}.`,
        });
      }
    }
  };
  checkNumericMap('cylinderPositionsMm', false);
  checkNumericMap('timerElapsedMs', false);
  checkNumericMap('counterCounts', false);
  if (raw.detentStates !== undefined) {
    if (!isPlainRecord(raw.detentStates)) {
      throw new EngineeringError({
        category: 'InvalidTopology',
        code: 'INVALID_INITIAL_STATE_OVERRIDES',
        message: 'initialStateOverrides.detentStates must be a record of component/label -> boolean.',
        offendingIds: [],
        suggestedFix: 'Provide boolean values for each detentStates entry.',
      });
    }
    for (const [k, v] of Object.entries(raw.detentStates)) {
      if (typeof v !== 'boolean') {
        throw new EngineeringError({
          category: 'InvalidTopology',
          code: 'INVALID_INITIAL_STATE_OVERRIDES',
          message: `initialStateOverrides.detentStates["${k}"] must be a boolean.`,
          offendingIds: [k],
          suggestedFix: `Set initialStateOverrides.detentStates["${k}"] to true or false.`,
        });
      }
    }
  }
  return raw as SimInitialStateOverrides;
}

function isMarkerActiveAt(
  m: { positionMm: number; toleranceMm?: number; beginMm?: number; endMm?: number },
  pos: number,
): boolean {
  if (typeof m.beginMm === 'number' || typeof m.endMm === 'number') {
    const lo = typeof m.beginMm === 'number' ? m.beginMm : m.positionMm;
    const hi = typeof m.endMm === 'number' ? m.endMm : m.positionMm;
    return pos >= Math.min(lo, hi) - 0.001 && pos <= Math.max(lo, hi) + 0.001;
  }
  const tol = m.toleranceMm ?? 2;
  return Math.abs(pos - m.positionMm) <= tol;
}

function serializeSnapshot(
  nextTick: number,
  elapsedMs: number,
  heldInputs: Set<string>,
  processedInputIdx: Set<number>,
  observedSequence: string[],
  pneuState: PneumaticState,
  elecState: ElectricalState,
): SimSnapshot {
  return {
    nextTick,
    elapsedMs,
    heldInputs: [...heldInputs],
    processedInputIndices: [...processedInputIdx],
    observedSequence: [...observedSequence],
    pneumatic: {
      cylinders: structuredClone(pneuState.cylinders),
      valves: structuredClone(pneuState.valves),
      vacuum: structuredClone(pneuState.vacuum),
      pressureSwitches: structuredClone(pneuState.pressureSwitches),
      gauges: structuredClone(pneuState.gauges),
      portPressures: { ...pneuState.portPressures },
      timeDelayElapsedMs: { ...pneuState.timeDelayElapsedMs },
      activeSensorLabels: [...pneuState.activeSensorLabels],
      sensorDirectionByLabel: { ...pneuState.sensorDirectionByLabel },
    },
    electrical: structuredClone(elecState),
  };
}

export function simulateCircuit(rawDoc: CircuitDocument, options: SimOptions = {}): SimResult {
  const { document: doc } = normalizeCircuitTopology(rawDoc);
  const stepMs = Math.max(2, Math.min(options.stepMs ?? 10, 100));
  const durationMs = Math.max(stepMs, Math.min(options.durationMs ?? 5000, 60_000));
  const inputs: SimInputEvent[] = options.inputs ?? [];
  const includeSamples = options.includeSamples ?? false;
  const includeSnapshot = options.includeSnapshot ?? false;
  const sampleIntervalMs = Math.max(stepMs, options.sampleIntervalMs ?? 100);
  const timeFactor =
    typeof options.timeFactor === 'number' && Number.isFinite(options.timeFactor) && options.timeFactor > 0
      ? options.timeFactor
      : 1;

  const elecTopology = buildElectricalStaticTopology(doc);
  const pneuTopology = buildPneumaticStaticTopology(doc);

  let elecState: ElectricalState;
  let pneuState: PneumaticState;
  let startTick = 0;
  let endTick = Math.floor(durationMs / stepMs);
  const heldInputs = new Set<string>();
  const processedInputIdx = new Set<number>();
  const observedSequence: string[] = [];

  if (options.initialSnapshot !== undefined) {
    const snap = validateSimSnapshot(options.initialSnapshot);
    startTick = snap.nextTick;
    const ticksToRun = Math.max(1, Math.floor(durationMs / stepMs));
    endTick = startTick + ticksToRun - 1;
    for (const h of snap.heldInputs) heldInputs.add(h);
    for (const idx of snap.processedInputIndices) processedInputIdx.add(idx);
    observedSequence.push(...snap.observedSequence);
    pneuState = {
      cylinders: structuredClone(snap.pneumatic.cylinders),
      valves: structuredClone(snap.pneumatic.valves),
      vacuum: structuredClone(snap.pneumatic.vacuum),
      pressureSwitches: structuredClone(snap.pneumatic.pressureSwitches),
      gauges: structuredClone(snap.pneumatic.gauges),
      portPressures: { ...snap.pneumatic.portPressures },
      timeDelayElapsedMs: { ...snap.pneumatic.timeDelayElapsedMs },
      activeSensorLabels: new Set(snap.pneumatic.activeSensorLabels),
      sensorDirectionByLabel: { ...snap.pneumatic.sensorDirectionByLabel },
    };
    elecState = structuredClone(snap.electrical);
  } else {
    elecState = createInitialElectricalState(doc);
    pneuState = createInitialPneumaticState(doc);

    // Apply non-destructive FluidSIM 4.5 initial-state overrides
    const overrides =
      options.initialStateOverrides !== undefined
        ? validateInitialStateOverrides(options.initialStateOverrides)
        : undefined;
    if (overrides) {
      if (overrides.cylinderPositionsMm) {
        pneuState.activeSensorLabels.clear();
        for (const k of Object.keys(pneuState.sensorDirectionByLabel)) {
          delete pneuState.sensorDirectionByLabel[k];
        }
        for (const c of doc.components) {
          const cs = pneuState.cylinders[c.id];
          if (!cs) continue;
          const ov =
            overrides.cylinderPositionsMm[c.id] ??
            (c.label ? overrides.cylinderPositionsMm[c.label] : undefined);
          if (typeof ov === 'number' && Number.isFinite(ov)) {
            cs.positionMm = Math.max(0, Math.min(cs.strokeMm, ov));
            cs.lastEndReached =
              cs.positionMm <= 0.5
                ? 'retracted'
                : cs.positionMm >= cs.strokeMm - 0.5
                  ? 'extended'
                  : 'mid';
          }
          cs.activeMarkers = [];
          for (const m of c.distanceRule ?? []) {
            if (isMarkerActiveAt(m, cs.positionMm)) {
              cs.activeMarkers.push(m.label);
              pneuState.activeSensorLabels.add(m.label);
              pneuState.sensorDirectionByLabel[m.label] = 'idle';
            }
          }
        }
      }
      if (overrides.detentStates) {
        for (const c of doc.components) {
          const ov =
            overrides.detentStates[c.id] ??
            (c.label ? overrides.detentStates[c.label] : undefined);
          if (typeof ov === 'boolean') {
            if (c.params.detent === true) {
              elecState.detentLatched[c.id] = ov;
            }
            if (pneuState.valves[c.id] && (c.leftActuation?.type === 'detent' || c.rightActuation?.type === 'detent')) {
              pneuState.valves[c.id].detentLatched = ov;
            }
          }
        }
      }
      if (overrides.timerElapsedMs) {
        for (const c of doc.components) {
          const ov =
            overrides.timerElapsedMs[c.id] ??
            (c.label ? overrides.timerElapsedMs[c.label] : undefined);
          if (typeof ov === 'number' && Number.isFinite(ov) && ov >= 0) {
            if (c.type === 'timer_relay_on_delay') {
              elecState.timerElapsedMs[c.id] = ov;
            } else if (c.type === 'timer_relay_off_delay') {
              elecState.offDelayRemainingMs[c.id] = ov;
            } else if (c.type === 'time_delay_valve') {
              pneuState.timeDelayElapsedMs[c.id] = ov;
            }
          }
        }
      }
      if (overrides.counterCounts) {
        for (const c of doc.components) {
          const ov =
            overrides.counterCounts[c.id] ??
            (c.label ? overrides.counterCounts[c.label] : undefined);
          if (typeof ov === 'number' && Number.isFinite(ov) && ov >= 0 && c.type === 'electrical_counter') {
            elecState.counterCounts[c.id] = Math.floor(ov);
          }
        }
      }
    }
  }

  const events: SimEventRecord[] = [];
  const samples: SimSample[] = [];
  const diagnostics: SimDiagnostic[] = [];

  // Track State Diagram summary metrics continuously (even when includeSamples=false)
  let peakPressureBar = 0;
  let minVacuumBar = 0;
  let totalSwitchTransitions = 0;
  let sensorActivationCount = 0;
  const actuatorBounds: Record<string, { min: number; max: number; peakSpeed: number }> = {};
  for (const [cid, cs] of Object.entries(pneuState.cylinders)) {
    actuatorBounds[cid] = {
      min: cs.positionMm,
      max: cs.positionMm,
      peakSpeed: Math.abs(cs.velocityMmPerS),
    };
  }

  // Track previous electrical states for concise edge-only event logging
  const prevRelays: Record<string, boolean> = { ...elecState.relayCoilById };
  const prevSolenoids: Record<string, boolean> = { ...elecState.solenoidsById };
  const prevSensors = new Set<string>(pneuState.activeSensorLabels);

  const compByLabelOrId = (labelOrId: string) =>
    doc.components.filter(
      (c) =>
        c.id === labelOrId ||
        c.label === labelOrId ||
        c.leftActuation?.label === labelOrId ||
        c.rightActuation?.label === labelOrId,
    );

  let lastExecutedTick = startTick - 1;

  for (let tick = startTick; tick <= endTick; tick++) {
    lastExecutedTick = tick;
    const timeMs = tick * stepMs;

    // 1. Evaluate active scripted inputs for this tick
    const pressedThisTick = new Set<string>(heldInputs);

    inputs.forEach((ev, idx) => {
      if (ev.action === 'press') {
        const endMs = ev.atMs + (ev.durationMs ?? 200);
        if (timeMs >= ev.atMs && timeMs < endMs) {
          pressedThisTick.add(ev.label);
        }
        if (timeMs >= ev.atMs && !processedInputIdx.has(idx)) {
          processedInputIdx.add(idx);
          for (const c of compByLabelOrId(ev.label)) {
            if (c.params.detent === true) {
              elecState.detentLatched[c.id] = !elecState.detentLatched[c.id];
            }
            if (pneuState.valves[c.id] && (c.leftActuation?.type === 'detent' || c.rightActuation?.type === 'detent')) {
              pneuState.valves[c.id].detentLatched = !pneuState.valves[c.id].detentLatched;
            }
          }
          events.push({
            tick,
            timeMs,
            kind: 'input',
            componentId: ev.label,
            label: ev.label,
            detail: `Input "${ev.label}" pressed (${ev.durationMs ?? 200}ms)`,
          });
        }
      } else if (ev.action === 'hold' && timeMs >= ev.atMs && !processedInputIdx.has(idx)) {
        processedInputIdx.add(idx);
        heldInputs.add(ev.label);
        pressedThisTick.add(ev.label);
        for (const c of compByLabelOrId(ev.label)) {
          if (c.params.detent === true) elecState.detentLatched[c.id] = true;
          if (pneuState.valves[c.id] && (c.leftActuation?.type === 'detent' || c.rightActuation?.type === 'detent')) {
            pneuState.valves[c.id].detentLatched = true;
          }
        }
        events.push({
          tick,
          timeMs,
          kind: 'input',
          componentId: ev.label,
          label: ev.label,
          detail: `Input "${ev.label}" held active`,
        });
      } else if (ev.action === 'release' && timeMs >= ev.atMs && !processedInputIdx.has(idx)) {
        processedInputIdx.add(idx);
        heldInputs.delete(ev.label);
        pressedThisTick.delete(ev.label);
        for (const c of compByLabelOrId(ev.label)) {
          if (c.params.detent === true) elecState.detentLatched[c.id] = false;
          if (pneuState.valves[c.id] && (c.leftActuation?.type === 'detent' || c.rightActuation?.type === 'detent')) {
            pneuState.valves[c.id].detentLatched = false;
          }
        }
        events.push({
          tick,
          timeMs,
          kind: 'input',
          componentId: ev.label,
          label: ev.label,
          detail: `Input "${ev.label}" released`,
        });
      } else if (ev.action === 'toggle' && timeMs >= ev.atMs && !processedInputIdx.has(idx)) {
        processedInputIdx.add(idx);
        if (heldInputs.has(ev.label)) heldInputs.delete(ev.label);
        else heldInputs.add(ev.label);
        for (const c of compByLabelOrId(ev.label)) {
          if (c.params.detent === true) {
            elecState.detentLatched[c.id] = !elecState.detentLatched[c.id];
          }
          if (pneuState.valves[c.id] && (c.leftActuation?.type === 'detent' || c.rightActuation?.type === 'detent')) {
            pneuState.valves[c.id].detentLatched = !pneuState.valves[c.id].detentLatched;
          }
        }
        events.push({
          tick,
          timeMs,
          kind: 'input',
          componentId: ev.label,
          label: ev.label,
          detail: `Input "${ev.label}" toggled`,
        });
      }
    });

    // 2. Step electrical ladder solver (uses current active cylinder sensors)
    const elecOut = stepElectricalSolver({
      doc,
      state: elecState,
      stepMs,
      tick,
      timeMs,
      pressedInputs: pressedThisTick,
      activeSensorLabels: pneuState.activeSensorLabels,
      topology: elecTopology,
    });

    for (const d of elecOut.diagnostics) {
      diagnostics.push(d);
      events.push({
        tick,
        timeMs,
        kind: 'diagnostic',
        componentId: d.offendingIds[0] ?? 'electrical',
        detail: `${d.code}: ${d.message}`,
      });
    }

    // Record relay / solenoid state transitions
    for (const c of doc.components) {
      if (
        c.type === 'relay_coil' ||
        c.type === 'timer_relay_on_delay' ||
        c.type === 'timer_relay_off_delay' ||
        c.type === 'electrical_counter'
      ) {
        const cur = elecState.relayCoilById[c.id] ?? false;
        if (prevRelays[c.id] !== cur) {
          prevRelays[c.id] = cur;
          totalSwitchTransitions++;
          events.push({
            tick,
            timeMs,
            kind: cur ? 'relay_energized' : 'relay_deenergized',
            componentId: c.id,
            label: c.label,
            detail: `Relay ${c.label ?? c.id} ${cur ? 'energized' : 'de-energized'}`,
          });
        }
      } else if (c.type === 'valve_solenoid') {
        const cur = elecState.solenoidsById[c.id] ?? false;
        if (prevSolenoids[c.id] !== cur) {
          prevSolenoids[c.id] = cur;
          totalSwitchTransitions++;
          events.push({
            tick,
            timeMs,
            kind: cur ? 'solenoid_energized' : 'solenoid_deenergized',
            componentId: c.id,
            label: c.label,
            detail: `Solenoid ${c.label ?? c.id} ${cur ? 'energized' : 'de-energized'}`,
          });
        }
      }
    }

    // 3. Step pneumatic solver (uses current solenoid states & inputs)
    const pneuOut = stepPneumaticSolver({
      doc,
      state: pneuState,
      stepMs,
      tick,
      timeMs,
      pressedInputs: pressedThisTick,
      solenoidsByLabel: elecState.solenoidsByLabel,
      supplyPressureOverrideBar: options.supplyPressureBar,
      topology: pneuTopology,
    });

    for (const d of pneuOut.diagnostics) {
      diagnostics.push(d);
      events.push({
        tick,
        timeMs,
        kind: 'diagnostic',
        componentId: d.offendingIds[0] ?? 'pneumatic',
        detail: `${d.code}: ${d.message}`,
      });
    }

    for (const ev of pneuOut.events) {
      if (ev.kind === 'valve_switched') totalSwitchTransitions++;
      events.push({
        tick,
        timeMs,
        kind: ev.kind,
        componentId: ev.componentId,
        label: ev.label,
        detail: ev.detail,
      });
      if (ev.sequenceToken) {
        observedSequence.push(ev.sequenceToken);
      }
    }

    // Update continuous State Diagram aggregates
    for (const pVal of Object.values(pneuState.portPressures)) {
      if (pVal > peakPressureBar) peakPressureBar = pVal;
      if (pVal < minVacuumBar) minVacuumBar = pVal;
    }
    for (const [cid, cs] of Object.entries(pneuState.cylinders)) {
      const b = actuatorBounds[cid];
      if (b) {
        if (cs.positionMm < b.min) b.min = cs.positionMm;
        if (cs.positionMm > b.max) b.max = cs.positionMm;
        const absV = Math.abs(cs.velocityMmPerS);
        if (absV > b.peakSpeed) b.peakSpeed = absV;
      }
    }

    // Track newly triggered distance-rule sensors
    for (const s of pneuState.activeSensorLabels) {
      if (!prevSensors.has(s)) {
        sensorActivationCount++;
        events.push({
          tick,
          timeMs,
          kind: 'sensor_triggered',
          componentId: s,
          label: s,
          detail: `Distance-rule sensor "${s}" activated`,
        });
      }
    }
    prevSensors.clear();
    for (const s of pneuState.activeSensorLabels) prevSensors.add(s);

    // Optional periodic sample snapshot (enriched FluidSIM State Diagram curves)
    if (includeSamples && timeMs % sampleIntervalMs === 0) {
      const cylSnap: SimSample['cylinders'] = {};
      for (const [cid, cs] of Object.entries(pneuState.cylinders)) {
        cylSnap[cid] = {
          positionMm: cs.positionMm,
          pct: Math.round((cs.positionMm / cs.strokeMm) * 100),
          velocityMmPerS: cs.velocityMmPerS,
        };
      }
      const valveSnap: SimSample['valves'] = {};
      for (const [vid, vs] of Object.entries(pneuState.valves)) {
        valveSnap[vid] = {
          state: vs.state,
          pilotLeftBar: Number(vs.pilotLeftBar.toFixed(2)),
          pilotRightBar: Number(vs.pilotRightBar.toFixed(2)),
        };
      }
      const timersSnap: Record<string, number> = {};
      for (const [tid, ms] of Object.entries(elecState.timerElapsedMs)) {
        if (ms > 0) timersSnap[tid] = ms;
      }
      for (const [tid, ms] of Object.entries(pneuState.timeDelayElapsedMs)) {
        if (ms > 0) timersSnap[tid] = ms;
      }
      const countersSnap: Record<string, number> = {};
      for (const [cid, cnt] of Object.entries(elecState.counterCounts)) {
        if (doc.components.some((c) => c.id === cid && c.type === 'electrical_counter')) {
          countersSnap[cid] = cnt;
        }
      }
      const psSnap: Record<string, { active: boolean; pressureBar: number }> = {};
      for (const [id, ps] of Object.entries(pneuState.pressureSwitches)) {
        psSnap[id] = { active: ps.triggered, pressureBar: ps.pressureBar };
      }
      const gaugesSnap: Record<string, number> = {};
      for (const [id, g] of Object.entries(pneuState.gauges)) {
        gaugesSnap[id] = g.pressureBar;
      }
      const vacSnap: Record<string, { pressureBar: number; gripped: boolean }> = {};
      for (const [id, v] of Object.entries(pneuState.vacuum)) {
        vacSnap[id] = { pressureBar: v.pressureBar, gripped: v.gripped };
      }
      samples.push({
        tick,
        timeMs,
        cylinders: cylSnap,
        valves: valveSnap,
        relays: { ...elecState.coilOutputsByLabel },
        solenoids: { ...elecState.solenoidsByLabel },
        ...(Object.keys(timersSnap).length > 0 ? { timers: timersSnap } : {}),
        ...(Object.keys(countersSnap).length > 0 ? { counters: countersSnap } : {}),
        ...(Object.keys(psSnap).length > 0 ? { pressureSwitches: psSnap } : {}),
        ...(Object.keys(gaugesSnap).length > 0 ? { gauges: gaugesSnap } : {}),
        ...(Object.keys(vacSnap).length > 0 ? { vacuum: vacSnap } : {}),
        ...(pneuState.activeSensorLabels.size > 0
          ? { activeSensors: [...pneuState.activeSensorLabels] }
          : {}),
      });
    }

    if (elecOut.shortCircuitDetected || elecOut.oscillationDetected) {
      break;
    }
  }

  // Build final state snapshot
  const finalState: SimFinalState = {
    cylinders: {},
    valves: {},
    relays: {},
    solenoids: {},
    lamps: {},
  };

  for (const [cid, cs] of Object.entries(pneuState.cylinders)) {
    finalState.cylinders[cid] = {
      label: cs.label,
      positionMm: cs.positionMm,
      strokeMm: cs.strokeMm,
      ...(cs.unit === 'deg' ? { unit: 'deg' as const } : {}),
      pct: Math.round((cs.positionMm / cs.strokeMm) * 100),
      activeMarkers: [...cs.activeMarkers],
    };
  }
  for (const [vid, vs] of Object.entries(pneuState.valves)) {
    finalState.valves[vid] = {
      label: vs.label,
      state: vs.state,
      pilotLeftBar: Number(vs.pilotLeftBar.toFixed(2)),
      pilotRightBar: Number(vs.pilotRightBar.toFixed(2)),
    };
  }
  if (Object.keys(pneuState.vacuum).length > 0) {
    finalState.vacuum = {};
    for (const [id, v] of Object.entries(pneuState.vacuum)) {
      finalState.vacuum[id] = {
        label: v.label,
        pressureBar: v.pressureBar,
        gripped: v.gripped,
      };
    }
  }
  if (Object.keys(pneuState.pressureSwitches).length > 0) {
    finalState.pressureSwitches = {};
    for (const [id, ps] of Object.entries(pneuState.pressureSwitches)) {
      finalState.pressureSwitches[id] = {
        label: ps.label,
        active: ps.triggered,
        diffBar: ps.pressureBar,
        thresholdBar: ps.thresholdBar,
      };
    }
  }
  if (Object.keys(pneuState.gauges).length > 0) {
    finalState.gauges = {};
    for (const [id, g] of Object.entries(pneuState.gauges)) {
      finalState.gauges[id] = {
        label: g.label,
        pressureBar: g.pressureBar,
      };
    }
  }
  const timersFinal: NonNullable<SimFinalState['timers']> = {};
  const countersFinal: NonNullable<SimFinalState['counters']> = {};
  for (const c of doc.components) {
    if (
      c.type === 'relay_coil' ||
      c.type === 'timer_relay_on_delay' ||
      c.type === 'timer_relay_off_delay' ||
      c.type === 'electrical_counter'
    ) {
      finalState.relays[c.id] = {
        label: c.label ?? c.id,
        energized: elecState.relayCoilById[c.id] ?? false,
      };
      if (c.type === 'timer_relay_on_delay' || c.type === 'timer_relay_off_delay') {
        timersFinal[c.id] = {
          label: c.label ?? c.id,
          elapsedMs: elecState.timerElapsedMs[c.id] ?? 0,
          ...(c.type === 'timer_relay_off_delay'
            ? { remainingHoldMs: elecState.offDelayRemainingMs[c.id] ?? 0 }
            : {}),
        };
      } else if (c.type === 'electrical_counter') {
        countersFinal[c.id] = {
          label: c.label ?? c.id,
          count: elecState.counterCounts[c.id] ?? 0,
          preset: typeof c.params.presetCount === 'number' ? c.params.presetCount : 3,
        };
      }
    } else if (c.type === 'time_delay_valve') {
      timersFinal[c.id] = {
        label: c.label ?? c.id,
        elapsedMs: pneuState.timeDelayElapsedMs[c.id] ?? 0,
      };
    } else if (c.type === 'valve_solenoid') {
      finalState.solenoids[c.id] = {
        label: c.label ?? c.id,
        energized: elecState.solenoidsById[c.id] ?? false,
      };
    } else if (c.type === 'indicator_lamp') {
      finalState.lamps[c.id] = {
        label: c.label ?? c.id,
        lit: elecState.lampsById[c.id] ?? false,
      };
    }
  }
  if (Object.keys(timersFinal).length > 0) finalState.timers = timersFinal;
  if (Object.keys(countersFinal).length > 0) finalState.counters = countersFinal;

  const stateDiagramSummary: StateDiagramSummary = {
    timeFactor,
    peakPressureBar: Number(peakPressureBar.toFixed(2)),
    minVacuumBar: Number(minVacuumBar.toFixed(2)),
    totalSwitchTransitions,
    sensorActivationCount,
    actuators: Object.fromEntries(
      Object.entries(pneuState.cylinders).map(([cid, cs]) => {
        const b = actuatorBounds[cid] ?? { min: cs.positionMm, max: cs.positionMm, peakSpeed: 0 };
        return [
          cid,
          {
            label: cs.label,
            minPositionMm: Number(b.min.toFixed(2)),
            maxPositionMm: Number(b.max.toFixed(2)),
            peakSpeedMmPerS: Number(b.peakSpeed.toFixed(2)),
            finalPct: Math.round((cs.positionMm / cs.strokeMm) * 100),
          },
        ];
      }),
    ),
  };

  const nextTick = lastExecutedTick + 1;
  const elapsedMs = nextTick * stepMs;

  return {
    completed: true,
    durationMs,
    stepMs,
    totalTicks: Math.max(0, lastExecutedTick - startTick + 1),
    timeFactor,
    observedSequence,
    events,
    ...(includeSamples ? { samples } : {}),
    stateDiagramSummary,
    diagnostics,
    finalState,
    ...(includeSnapshot
      ? {
          snapshot: serializeSnapshot(
            nextTick,
            elapsedMs,
            heldInputs,
            processedInputIdx,
            observedSequence,
            pneuState,
            elecState,
          ),
        }
      : {}),
  };
}
