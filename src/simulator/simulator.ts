import type { CircuitDocument } from '../core/circuit';
import { EngineeringError } from '../core/errors';
import { createNullProtoRecord, hasOwn, isForbiddenProtoKey } from '../core/safeMap';
import type {
  SimDiagnostic,
  SimEventRecord,
  SimFinalState,
  SimInitialStateOverrides,
  SimOptions,
  SimResult,
  SimSample,
  SimSnapshot,
  StateDiagramSummary,
} from '../core/simulation';
import { normalizeCircuitTopology } from '../ir/lowerTopology';
import {
  buildElectricalStaticTopology,
  createInitialElectricalState,
  stepElectricalSolver,
} from './electricalSolver';
import { collectNativePartialDiagnostics, evaluateDigitalLogic } from './digitalSolver';
import {
  buildPneumaticStaticTopology,
  createInitialPneumaticState,
  evaluateCylinderMarkers,
  stepPneumaticSolver,
  type AirMotorRuntimeState,
  type CylinderRuntimeState,
  type PneumaticState,
  type ValveRuntimeState,
} from './pneumatic/index';

const MAX_SIM_TICKS_PER_CALL = 15_000;
const MAX_NEXT_TICK = 1_000_000;
const MAX_SAMPLES_PER_RUN = 5_000;

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertFiniteDeep(val: unknown, fieldPath: string, depth = 0): void {
  if (depth > 8) {
    throw new EngineeringError({
      category: 'InvalidTopology',
      code: 'INVALID_SIM_SNAPSHOT',
      message: `initialSnapshot.${fieldPath} exceeds maximum nesting depth.`,
      offendingIds: [],
      suggestedFix: 'Pass an unmodified snapshot returned by simulateCircuit({ includeSnapshot: true }).',
    });
  }
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) {
      throw new EngineeringError({
        category: 'InvalidTopology',
        code: 'INVALID_SIM_SNAPSHOT',
        message: `initialSnapshot.${fieldPath} contains non-finite number.`,
        offendingIds: [],
        suggestedFix: 'Ensure all numeric values in initialSnapshot are finite.',
      });
    }
    return;
  }
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) {
      assertFiniteDeep(val[i], `${fieldPath}[${i}]`, depth + 1);
    }
    return;
  }
  if (isPlainRecord(val)) {
    for (const key of Object.keys(val)) {
      if (isForbiddenProtoKey(key)) {
        throw new EngineeringError({
          category: 'InvalidTopology',
          code: 'INVALID_SIM_SNAPSHOT',
          message: `initialSnapshot.${fieldPath} contains forbidden key "${key}".`,
          offendingIds: [],
          suggestedFix: 'Pass a clean serialized snapshot object.',
        });
      }
      assertFiniteDeep(val[key], `${fieldPath}.${key}`, depth + 1);
    }
  }
}

function copySafeNumberRecord(
  src: Record<string, unknown> | undefined,
): Record<string, number> {
  const out: Record<string, number> = createNullProtoRecord();
  if (!src) return out;
  for (const [k, v] of Object.entries(src)) {
    if (!isForbiddenProtoKey(k) && typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
    }
  }
  return out;
}

function copySafeBoolRecord(
  src: Record<string, unknown> | undefined,
): Record<string, boolean> {
  const out: Record<string, boolean> = createNullProtoRecord();
  if (!src) return out;
  for (const [k, v] of Object.entries(src)) {
    if (!isForbiddenProtoKey(k) && typeof v === 'boolean') {
      out[k] = v;
    }
  }
  return out;
}

function copySafeEntryRecord<T extends object>(
  src: Record<string, unknown> | undefined,
  validate: (val: unknown, key: string) => T | null,
  fieldName: string,
): Record<string, T> {
  const out: Record<string, T> = createNullProtoRecord();
  if (!src) return out;
  for (const [k, v] of Object.entries(src)) {
    if (isForbiddenProtoKey(k)) continue;
    const item = validate(v, k);
    if (!item) {
      throw new EngineeringError({
        category: 'InvalidTopology',
        code: 'INVALID_SIM_SNAPSHOT',
        message: `Invalid entry "${k}" in initialSnapshot.${fieldName}.`,
        offendingIds: [k],
        suggestedFix: 'Pass a valid snapshot returned by simulateCircuit({ includeSnapshot: true }).',
      });
    }
    out[k] = item;
  }
  return out;
}

function validateAndRestoreSnapshot(snapshot: SimSnapshot): {
  nextTick: number;
  elapsedMs: number;
  heldInputs: Set<string>;
  processedInputIndices: Set<number>;
  observedSequence: string[];
  pneumatic: PneumaticState;
  electrical: ReturnType<typeof createInitialElectricalState>;
} {
  if (!isPlainRecord(snapshot)) {
    throw new EngineeringError({
      category: 'InvalidTopology',
      code: 'INVALID_SIM_SNAPSHOT',
      message: 'initialSnapshot must be a non-null plain object returned by simulateCircuit.',
      offendingIds: [],
      suggestedFix: 'Run simulateCircuit with includeSnapshot=true and pass result.snapshot untouched.',
    });
  }

  assertFiniteDeep(snapshot, 'root', 0);

  if (
    typeof snapshot.nextTick !== 'number' ||
    !Number.isInteger(snapshot.nextTick) ||
    snapshot.nextTick < 0 ||
    snapshot.nextTick > MAX_NEXT_TICK
  ) {
    throw new EngineeringError({
      category: 'InvalidTopology',
      code: 'INVALID_SIM_SNAPSHOT',
      message: `initialSnapshot.nextTick must be an integer in [0, ${MAX_NEXT_TICK}] (got ${String(snapshot.nextTick)}).`,
      offendingIds: [],
      suggestedFix: 'Pass an unmodified snapshot with a valid integer nextTick.',
    });
  }
  if (typeof snapshot.elapsedMs !== 'number' || !Number.isFinite(snapshot.elapsedMs) || snapshot.elapsedMs < 0) {
    throw new EngineeringError({
      category: 'InvalidTopology',
      code: 'INVALID_SIM_SNAPSHOT',
      message: 'initialSnapshot.elapsedMs must be a non-negative finite number.',
      offendingIds: [],
      suggestedFix: 'Pass a valid snapshot object.',
    });
  }
  if (!Array.isArray(snapshot.heldInputs) || !Array.isArray(snapshot.processedInputIndices) || !Array.isArray(snapshot.observedSequence)) {
    throw new EngineeringError({
      category: 'InvalidTopology',
      code: 'INVALID_SIM_SNAPSHOT',
      message: 'initialSnapshot is missing array fields (heldInputs, processedInputIndices, observedSequence).',
      offendingIds: [],
      suggestedFix: 'Pass a complete snapshot object from a previous simulateCircuit call.',
    });
  }

  const pneuRaw = snapshot.pneumatic as unknown;
  const elecRaw = snapshot.electrical as unknown;
  if (!isPlainRecord(pneuRaw) || !isPlainRecord(elecRaw)) {
    throw new EngineeringError({
      category: 'InvalidTopology',
      code: 'INVALID_SIM_SNAPSHOT',
      message: 'initialSnapshot is missing valid pneumatic or electrical state objects.',
      offendingIds: [],
      suggestedFix: 'Pass a complete snapshot object from a previous simulateCircuit call.',
    });
  }

  for (const field of [
    'cylinders',
    'valves',
    'vacuum',
    'pressureSwitches',
    'gauges',
    'portPressures',
    'timeDelayElapsedMs',
    'sensorDirectionByLabel',
  ]) {
    if (!isPlainRecord(pneuRaw[field])) {
      throw new EngineeringError({
        category: 'InvalidTopology',
        code: 'INVALID_SIM_SNAPSHOT',
        message: `initialSnapshot.pneumatic.${field} is missing or invalid.`,
        offendingIds: [],
        suggestedFix: 'Pass a complete snapshot object.',
      });
    }
  }
  if (!Array.isArray(pneuRaw.activeSensorLabels)) {
    throw new EngineeringError({
      category: 'InvalidTopology',
      code: 'INVALID_SIM_SNAPSHOT',
      message: 'initialSnapshot.pneumatic.activeSensorLabels must be an array.',
      offendingIds: [],
      suggestedFix: 'Pass a complete snapshot object.',
    });
  }

  for (const field of [
    'coilOutputsByLabel',
    'relayCoilById',
    'solenoidsByLabel',
    'solenoidsById',
    'lampsById',
    'timerElapsedMs',
    'offDelayRemainingMs',
    'counterCounts',
    'counterPrevPulse',
    'detentLatched',
  ]) {
    if (!isPlainRecord(elecRaw[field])) {
      throw new EngineeringError({
        category: 'InvalidTopology',
        code: 'INVALID_SIM_SNAPSHOT',
        message: `initialSnapshot.electrical.${field} is missing or invalid.`,
        offendingIds: [],
        suggestedFix: 'Pass a complete snapshot object.',
      });
    }
  }

  const cylinders = copySafeEntryRecord<CylinderRuntimeState>(
    pneuRaw.cylinders as Record<string, unknown>,
    (v) => {
      if (!isPlainRecord(v)) return null;
      if (typeof v.id !== 'string' || typeof v.label !== 'string' || typeof v.strokeMm !== 'number' || typeof v.positionMm !== 'number' || typeof v.velocityMmPerS !== 'number') {
        return null;
      }
      if (v.strokeMm <= 0 || v.positionMm < 0) return null;
      const unit: 'mm' | 'deg' = v.unit === 'deg' ? 'deg' : 'mm';
      const lastMotionState: 'idle' | 'extending' | 'retracting' =
        v.lastMotionState === 'extending' || v.lastMotionState === 'retracting' ? v.lastMotionState : 'idle';
      const lastEndReached: 'retracted' | 'extended' | 'mid' =
        v.lastEndReached === 'extended' || v.lastEndReached === 'retracted' ? v.lastEndReached : 'mid';
      return {
        id: v.id,
        label: v.label,
        strokeMm: v.strokeMm,
        unit,
        positionMm: v.positionMm,
        velocityMmPerS: v.velocityMmPerS,
        lastMotionState,
        lastEndReached,
        activeMarkers: Array.isArray(v.activeMarkers) ? v.activeMarkers.filter((m): m is string => typeof m === 'string') : [],
        exhaustBlockedReported: Boolean(v.exhaustBlockedReported),
        overloadStallReported: Boolean(v.overloadStallReported),
      };
    },
    'pneumatic.cylinders',
  );

  const valves = copySafeEntryRecord<ValveRuntimeState>(
    pneuRaw.valves as Record<string, unknown>,
    (v) => {
      if (!isPlainRecord(v)) return null;
      if (typeof v.id !== 'string' || typeof v.label !== 'string') return null;
      if (v.state !== 'left' && v.state !== 'center' && v.state !== 'right') return null;
      if (typeof v.pilotLeftBar !== 'number' || typeof v.pilotRightBar !== 'number') return null;
      return {
        id: v.id,
        label: v.label,
        state: v.state,
        pilotLeftBar: v.pilotLeftBar,
        pilotRightBar: v.pilotRightBar,
        opposingPilotActive: Boolean(v.opposingPilotActive),
        detentLatched: Boolean(v.detentLatched),
        leftDetentLatched: typeof v.leftDetentLatched === 'boolean' ? v.leftDetentLatched : Boolean(v.detentLatched),
        rightDetentLatched: typeof v.rightDetentLatched === 'boolean' ? v.rightDetentLatched : false,
      };
    },
    'pneumatic.valves',
  );

  const sensorDir: Record<string, 'extending' | 'retracting' | 'idle'> = createNullProtoRecord();
  for (const [k, v] of Object.entries(pneuRaw.sensorDirectionByLabel as Record<string, unknown>)) {
    if (!isForbiddenProtoKey(k) && (v === 'extending' || v === 'retracting' || v === 'idle')) {
      sensorDir[k] = v;
    }
  }

  const pneumatic: PneumaticState = {
    cylinders,
    valves,
    vacuum: copySafeEntryRecord(
      pneuRaw.vacuum as Record<string, unknown>,
      (v) =>
        isPlainRecord(v) && typeof v.id === 'string' && typeof v.label === 'string' && typeof v.pressureBar === 'number'
          ? { id: v.id, label: v.label, pressureBar: v.pressureBar, gripped: Boolean(v.gripped) }
          : null,
      'pneumatic.vacuum',
    ),
    pressureSwitches: copySafeEntryRecord(
      pneuRaw.pressureSwitches as Record<string, unknown>,
      (v) =>
        isPlainRecord(v) && typeof v.id === 'string' && typeof v.label === 'string' && typeof v.pressureBar === 'number' && typeof v.thresholdBar === 'number'
          ? { id: v.id, label: v.label, pressureBar: v.pressureBar, thresholdBar: v.thresholdBar, triggered: Boolean(v.triggered) }
          : null,
      'pneumatic.pressureSwitches',
    ),
    gauges: copySafeEntryRecord(
      pneuRaw.gauges as Record<string, unknown>,
      (v) =>
        isPlainRecord(v) && typeof v.id === 'string' && typeof v.label === 'string' && typeof v.pressureBar === 'number'
          ? { id: v.id, label: v.label, pressureBar: v.pressureBar }
          : null,
      'pneumatic.gauges',
    ),
    airMotors: isPlainRecord(pneuRaw.airMotors)
      ? copySafeEntryRecord<AirMotorRuntimeState>(
          pneuRaw.airMotors as Record<string, unknown>,
          (v) => {
            if (!isPlainRecord(v) || typeof v.id !== 'string' || typeof v.label !== 'string' || typeof v.rpm !== 'number') {
              return null;
            }
            const direction: 'cw' | 'ccw' | 'stopped' =
              v.direction === 'cw' || v.direction === 'ccw' ? v.direction : 'stopped';
            return {
              id: v.id,
              label: v.label,
              rpm: v.rpm,
              direction,
              exhaustBlockedReported: Boolean(v.exhaustBlockedReported),
            };
          },
          'pneumatic.airMotors',
        )
      : createNullProtoRecord(),
    trappedPressures: isPlainRecord(pneuRaw.trappedPressures)
      ? copySafeNumberRecord(pneuRaw.trappedPressures as Record<string, unknown>)
      : createNullProtoRecord(),
    portPressures: copySafeNumberRecord(pneuRaw.portPressures as Record<string, unknown>),
    timeDelayElapsedMs: copySafeNumberRecord(pneuRaw.timeDelayElapsedMs as Record<string, unknown>),
    activeSensorLabels: new Set(pneuRaw.activeSensorLabels.filter((x): x is string => typeof x === 'string')),
    sensorDirectionByLabel: sensorDir,
  };

  const electrical = {
    coilOutputsByLabel: copySafeBoolRecord(elecRaw.coilOutputsByLabel as Record<string, unknown>),
    relayCoilById: copySafeBoolRecord(elecRaw.relayCoilById as Record<string, unknown>),
    solenoidsByLabel: copySafeBoolRecord(elecRaw.solenoidsByLabel as Record<string, unknown>),
    solenoidsById: copySafeBoolRecord(elecRaw.solenoidsById as Record<string, unknown>),
    lampsById: copySafeBoolRecord(elecRaw.lampsById as Record<string, unknown>),
    timerElapsedMs: copySafeNumberRecord(elecRaw.timerElapsedMs as Record<string, unknown>),
    offDelayRemainingMs: copySafeNumberRecord(elecRaw.offDelayRemainingMs as Record<string, unknown>),
    timerWasPowered: isPlainRecord(elecRaw.timerWasPowered)
      ? copySafeBoolRecord(elecRaw.timerWasPowered as Record<string, unknown>)
      : createNullProtoRecord<boolean>(),
    counterCounts: copySafeNumberRecord(elecRaw.counterCounts as Record<string, unknown>),
    counterPrevPulse: copySafeBoolRecord(elecRaw.counterPrevPulse as Record<string, unknown>),
    detentLatched: copySafeBoolRecord(elecRaw.detentLatched as Record<string, unknown>),
  };

  return {
    nextTick: snapshot.nextTick,
    elapsedMs: snapshot.elapsedMs,
    heldInputs: new Set(snapshot.heldInputs.filter((s): s is string => typeof s === 'string')),
    processedInputIndices: new Set(
      snapshot.processedInputIndices.filter((n): n is number => typeof n === 'number' && Number.isInteger(n)),
    ),
    observedSequence: snapshot.observedSequence.filter((s): s is string => typeof s === 'string'),
    pneumatic,
    electrical,
  };
}

function validateAndApplyInitialOverrides(
  overrides: SimInitialStateOverrides | undefined,
  pneuState: PneumaticState,
  elecState: ReturnType<typeof createInitialElectricalState>,
  normDoc: CircuitDocument,
): void {
  if (!overrides) return;
  if (!isPlainRecord(overrides)) {
    throw new EngineeringError({
      category: 'InvalidTopology',
      code: 'INVALID_INITIAL_STATE_OVERRIDES',
      message: 'initialStateOverrides must be a plain object.',
      offendingIds: [],
      suggestedFix: 'Pass valid initialStateOverrides fields.',
    });
  }

  if (overrides.cylinderPositionsMm) {
    if (!isPlainRecord(overrides.cylinderPositionsMm)) {
      throw new EngineeringError({
        category: 'InvalidTopology',
        code: 'INVALID_INITIAL_STATE_OVERRIDES',
        message: 'initialStateOverrides.cylinderPositionsMm must be a plain object.',
        offendingIds: [],
        suggestedFix: 'Map cylinder ID or label to a finite non-negative position.',
      });
    }
    for (const [key, pos] of Object.entries(overrides.cylinderPositionsMm)) {
      if (isForbiddenProtoKey(key)) continue;
      if (typeof pos !== 'number' || !Number.isFinite(pos) || pos < 0) {
        throw new EngineeringError({
          category: 'InvalidTopology',
          code: 'INVALID_INITIAL_STATE_OVERRIDES',
          message: `Invalid initial cylinder position "${String(pos)}" for "${key}".`,
          offendingIds: [key],
          suggestedFix: 'Specify a finite number >= 0 within the cylinder stroke.',
        });
      }
      for (const cs of Object.values(pneuState.cylinders)) {
        if (cs.id === key || cs.label === key) {
          if (pos > cs.strokeMm) {
            throw new EngineeringError({
              category: 'InvalidTopology',
              code: 'INVALID_INITIAL_STATE_OVERRIDES',
              message: `Initial position ${pos}${cs.unit} for "${key}" exceeds stroke ${cs.strokeMm}${cs.unit}.`,
              offendingIds: [cs.id],
              suggestedFix: `Set initial position within [0, ${cs.strokeMm}].`,
            });
          }
          cs.positionMm = pos;
          cs.lastEndReached = pos <= 0.2 ? 'retracted' : pos >= cs.strokeMm - 0.2 ? 'extended' : 'mid';
        }
      }
    }
  }

  if (overrides.detentStates) {
    if (!isPlainRecord(overrides.detentStates)) {
      throw new EngineeringError({
        category: 'InvalidTopology',
        code: 'INVALID_INITIAL_STATE_OVERRIDES',
        message: 'initialStateOverrides.detentStates must be a plain object.',
        offendingIds: [],
        suggestedFix: 'Map switch/valve ID or label to a boolean.',
      });
    }
    for (const [key, val] of Object.entries(overrides.detentStates)) {
      if (isForbiddenProtoKey(key)) continue;
      if (typeof val !== 'boolean') {
        throw new EngineeringError({
          category: 'InvalidTopology',
          code: 'INVALID_INITIAL_STATE_OVERRIDES',
          message: `Invalid detentState "${String(val)}" for "${key}" (expected boolean).`,
          offendingIds: [key],
          suggestedFix: 'Use true or false.',
        });
      }
      for (const vs of Object.values(pneuState.valves)) {
        if (vs.id === key || vs.label === key) {
          vs.detentLatched = val;
          vs.leftDetentLatched = val;
          if (val) vs.rightDetentLatched = false;
        }
      }
      for (const comp of normDoc.components) {
        if ((comp.id === key || comp.label === key) && hasOwn(elecState.detentLatched, comp.id)) {
          elecState.detentLatched[comp.id] = val;
        }
      }
    }
  }

  if (overrides.timerElapsedMs) {
    if (!isPlainRecord(overrides.timerElapsedMs)) {
      throw new EngineeringError({
        category: 'InvalidTopology',
        code: 'INVALID_INITIAL_STATE_OVERRIDES',
        message: 'initialStateOverrides.timerElapsedMs must be a plain object.',
        offendingIds: [],
        suggestedFix: 'Map timer ID or label to non-negative ms.',
      });
    }
    for (const [key, ms] of Object.entries(overrides.timerElapsedMs)) {
      if (isForbiddenProtoKey(key)) continue;
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
        throw new EngineeringError({
          category: 'InvalidTopology',
          code: 'INVALID_INITIAL_STATE_OVERRIDES',
          message: `Invalid timerElapsedMs "${String(ms)}" for "${key}".`,
          offendingIds: [key],
          suggestedFix: 'Use finite number >= 0.',
        });
      }
      for (const comp of normDoc.components) {
        if (comp.id === key || comp.label === key) {
          if (hasOwn(elecState.timerElapsedMs, comp.id)) elecState.timerElapsedMs[comp.id] = ms;
          if (hasOwn(pneuState.timeDelayElapsedMs, comp.id)) pneuState.timeDelayElapsedMs[comp.id] = ms;
        }
      }
    }
  }

  if (overrides.counterCounts) {
    if (!isPlainRecord(overrides.counterCounts)) {
      throw new EngineeringError({
        category: 'InvalidTopology',
        code: 'INVALID_INITIAL_STATE_OVERRIDES',
        message: 'initialStateOverrides.counterCounts must be a plain object.',
        offendingIds: [],
        suggestedFix: 'Map counter ID or label to non-negative integer.',
      });
    }
    for (const [key, count] of Object.entries(overrides.counterCounts)) {
      if (isForbiddenProtoKey(key)) continue;
      if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) {
        throw new EngineeringError({
          category: 'InvalidTopology',
          code: 'INVALID_INITIAL_STATE_OVERRIDES',
          message: `Invalid counterCounts "${String(count)}" for "${key}".`,
          offendingIds: [key],
          suggestedFix: 'Use finite number >= 0.',
        });
      }
      for (const comp of normDoc.components) {
        if ((comp.id === key || comp.label === key) && hasOwn(elecState.counterCounts, comp.id)) {
          elecState.counterCounts[comp.id] = Math.round(count);
        }
      }
    }
  }
}

export function simulateCircuit(rawDoc: CircuitDocument, options: SimOptions = {}): SimResult {
  const { document: doc } = normalizeCircuitTopology(rawDoc);
  const rawStep = options.stepMs ?? 10;
  const rawDur = options.durationMs ?? 3000;

  if (typeof rawStep !== 'number' || !Number.isFinite(rawStep) || rawStep < 1) {
    throw new EngineeringError({
      category: 'InvalidTopology',
      code: 'INVALID_SIM_OPTIONS',
      message: `stepMs must be a finite number >= 1 ms (got ${String(rawStep)}).`,
      offendingIds: [],
      suggestedFix: 'Pass stepMs >= 1 (recommended: 10 ms).',
    });
  }
  if (typeof rawDur !== 'number' || !Number.isFinite(rawDur) || rawDur < 0) {
    throw new EngineeringError({
      category: 'InvalidTopology',
      code: 'INVALID_SIM_OPTIONS',
      message: `durationMs must be a finite number >= 0 ms (got ${String(rawDur)}).`,
      offendingIds: [],
      suggestedFix: 'Pass durationMs >= 0.',
    });
  }

  if (options.supplyPressureBar !== undefined) {
    if (typeof options.supplyPressureBar !== 'number' || !Number.isFinite(options.supplyPressureBar) || options.supplyPressureBar <= 0) {
      throw new EngineeringError({
        category: 'InvalidTopology',
        code: 'INVALID_SIM_OPTIONS',
        message: `supplyPressureBar must be a finite positive number (got ${String(options.supplyPressureBar)}).`,
        offendingIds: [],
        suggestedFix: 'Set supplyPressureBar between 0.5 and 12 bar (default 6.0).',
      });
    }
  }
  if (options.timeFactor !== undefined) {
    if (typeof options.timeFactor !== 'number' || !Number.isFinite(options.timeFactor) || options.timeFactor <= 0) {
      throw new EngineeringError({
        category: 'InvalidTopology',
        code: 'INVALID_SIM_OPTIONS',
        message: `timeFactor must be a finite positive number (got ${String(options.timeFactor)}).`,
        offendingIds: [],
        suggestedFix: 'Set timeFactor > 0 (e.g. 1 for real-time).',
      });
    }
  }
  if (options.inputs !== undefined) {
    if (!Array.isArray(options.inputs)) {
      throw new EngineeringError({
        category: 'InvalidTopology',
        code: 'INVALID_SIM_OPTIONS',
        message: 'inputs must be an array of input events.',
        offendingIds: [],
        suggestedFix: 'Pass inputs as [{ label, action, atMs, durationMs? }].',
      });
    }
    for (let idx = 0; idx < options.inputs.length; idx++) {
      const ev = options.inputs[idx];
      if (!ev || typeof ev.label !== 'string' || ev.label.trim().length === 0) {
        throw new EngineeringError({
          category: 'InvalidTopology',
          code: 'INVALID_SIM_OPTIONS',
          message: `inputs[${idx}].label must be a non-empty string.`,
          offendingIds: [],
          suggestedFix: 'Specify a valid input label such as "S1" or "-1M1".',
        });
      }
      if (ev.action !== 'press' && ev.action !== 'release' && ev.action !== 'toggle' && ev.action !== 'hold') {
        throw new EngineeringError({
          category: 'InvalidTopology',
          code: 'INVALID_SIM_OPTIONS',
          message: `inputs[${idx}].action "${String(ev.action)}" is unsupported.`,
          offendingIds: [ev.label],
          suggestedFix: 'Use one of: "press", "release", "toggle", "hold".',
        });
      }
      if (typeof ev.atMs !== 'number' || !Number.isFinite(ev.atMs) || ev.atMs < 0) {
        throw new EngineeringError({
          category: 'InvalidTopology',
          code: 'INVALID_SIM_OPTIONS',
          message: `inputs[${idx}].atMs must be a finite number >= 0.`,
          offendingIds: [ev.label],
          suggestedFix: 'Provide a non-negative timestamp atMs in milliseconds.',
        });
      }
      if (ev.durationMs !== undefined && (typeof ev.durationMs !== 'number' || !Number.isFinite(ev.durationMs) || ev.durationMs <= 0)) {
        throw new EngineeringError({
          category: 'InvalidTopology',
          code: 'INVALID_SIM_OPTIONS',
          message: `inputs[${idx}].durationMs must be a positive finite number.`,
          offendingIds: [ev.label],
          suggestedFix: 'Specify a positive durationMs in milliseconds.',
        });
      }
    }
  }

  const stepMs = rawStep;
  const durationMs = rawDur;
  const sampleIntervalMs = Math.max(stepMs, options.sampleIntervalMs ?? 50);
  const includeSamples = options.includeSamples ?? false;
  const supplyPressureBar = options.supplyPressureBar;
  const timeFactor = options.timeFactor ?? 1;

  const isResumed = options.initialSnapshot !== undefined;
  let startTick = 0;
  let pneuState: PneumaticState;
  let elecState: ReturnType<typeof createInitialElectricalState>;
  let heldInputs = new Set<string>();
  let processedInputIndices = new Set<number>();
  let observedSequence: string[] = [];

  const pneuTopo = buildPneumaticStaticTopology(doc);
  const elecTopo = buildElectricalStaticTopology(doc);

  if (isResumed) {
    const restored = validateAndRestoreSnapshot(options.initialSnapshot!);
    startTick = restored.nextTick;
    pneuState = restored.pneumatic;
    elecState = restored.electrical;
    heldInputs = restored.heldInputs;
    processedInputIndices = restored.processedInputIndices;
    observedSequence = restored.observedSequence;
  } else {
    pneuState = createInitialPneumaticState(doc);
    elecState = createInitialElectricalState(doc);
  }

  validateAndApplyInitialOverrides(options.initialStateOverrides, pneuState, elecState, doc);
  evaluateCylinderMarkers(pneuTopo, pneuState, startTick, startTick * stepMs, [], false);

  const ticksToRun = isResumed ? Math.floor(durationMs / stepMs) : Math.floor(durationMs / stepMs) + 1;
  if (ticksToRun > MAX_SIM_TICKS_PER_CALL) {
    throw new EngineeringError({
      category: 'InvalidTopology',
      code: 'SIMULATION_TICK_LIMIT_EXCEEDED',
      message: `Requested simulation requires ${ticksToRun} ticks, exceeding maximum ${MAX_SIM_TICKS_PER_CALL} ticks per call.`,
      offendingIds: [],
      suggestedFix: `Reduce durationMs (${durationMs}) or increase stepMs (${stepMs}), or chunk via includeSnapshot/initialSnapshot.`,
    });
  }

  const endTick = startTick + ticksToRun;
  const inputEvents = options.inputs ?? [];
  const allEvents: SimEventRecord[] = [];
  const allDiagnostics: SimDiagnostic[] = [...collectNativePartialDiagnostics(doc)];
  evaluateDigitalLogic(doc, heldInputs);
  const samples: SimSample[] = [];
  const sampleStride = Math.max(1, Math.round(sampleIntervalMs / stepMs));

  const timerIds = doc.components.filter(
    (c) => c.type === 'timer_relay_on_delay' || c.type === 'timer_relay_off_delay',
  );
  const counterIds = doc.components.filter((c) => c.type === 'electrical_counter');

  let peakPressureBar = 0;
  let minVacuumBar = 0;
  let totalSwitchTransitions = 0;
  let sensorActivationCount = 0;
  const peakSpeedByCyl = new Map<string, number>();
  const minPosByCyl = new Map<string, number>();
  const maxPosByCyl = new Map<string, number>();

  let abortedEarly = false;
  let lastExecutedTick = startTick;

  for (let tick = startTick; tick < endTick; tick++) {
    lastExecutedTick = tick;
    const timeMs = tick * stepMs;
    const justPressedInputs = new Set<string>();

    for (let idx = 0; idx < inputEvents.length; idx++) {
      if (processedInputIndices.has(idx)) continue;
      const ev = inputEvents[idx];
      if (ev.atMs <= timeMs) {
        processedInputIndices.add(idx);
        if (ev.action === 'press' || ev.action === 'hold') {
          heldInputs.add(ev.label);
          justPressedInputs.add(ev.label);
          allEvents.push({
            tick,
            timeMs,
            kind: 'input',
            componentId: ev.label,
            label: ev.label,
            detail: `${ev.label} ${ev.action} at t=${timeMs}ms`,
          });
        } else if (ev.action === 'release') {
          heldInputs.delete(ev.label);
          allEvents.push({
            tick,
            timeMs,
            kind: 'input',
            componentId: ev.label,
            label: ev.label,
            detail: `${ev.label} released at t=${timeMs}ms`,
          });
        } else if (ev.action === 'toggle') {
          if (heldInputs.has(ev.label)) heldInputs.delete(ev.label);
          else heldInputs.add(ev.label);
          justPressedInputs.add(ev.label);
          allEvents.push({
            tick,
            timeMs,
            kind: 'input',
            componentId: ev.label,
            label: ev.label,
            detail: `${ev.label} toggled at t=${timeMs}ms`,
          });
        }
      }
    }

    // Handle timed auto-release for 'press' events with durationMs
    for (let idx = 0; idx < inputEvents.length; idx++) {
      const ev = inputEvents[idx];
      if (
        ev.action === 'press' &&
        ev.durationMs !== undefined &&
        processedInputIndices.has(idx) &&
        timeMs >= ev.atMs + ev.durationMs &&
        heldInputs.has(ev.label)
      ) {
        // Check if another active press holds the same label
        const stillHeld = inputEvents.some(
          (other, j) =>
            j !== idx &&
            other.label === ev.label &&
            other.atMs <= timeMs &&
            (other.action === 'hold' ||
              (other.action === 'press' &&
                (other.durationMs === undefined || timeMs < other.atMs + other.durationMs))),
        );
        if (!stillHeld) {
          heldInputs.delete(ev.label);
        }
      }
    }

    const elecOut = stepElectricalSolver({
      topology: elecTopo,
      state: elecState,
      stepMs,
      tick,
      timeMs,
      activeSensorLabels: pneuState.activeSensorLabels,
      heldInputs,
      justPressedInputs,
    });

    if (elecOut.diagnostics.length > 0) {
      allDiagnostics.push(...elecOut.diagnostics);
    }

    if (elecOut.chatterAborted || elecOut.shortCircuitAborted) {
      abortedEarly = true;
      break;
    }

    const pneuOut = stepPneumaticSolver({
      topology: pneuTopo,
      state: pneuState,
      stepMs,
      tick,
      timeMs,
      supplyPressureBar,
      solenoidsByLabel: elecState.solenoidsByLabel,
      heldInputs,
      justPressedInputs,
    });

    if (pneuOut.diagnostics.length > 0) {
      allDiagnostics.push(...pneuOut.diagnostics);
    }

    for (const pev of pneuOut.events) {
      allEvents.push(pev);
      if (pev.kind === 'cylinder_start_extend' && pev.label) {
        observedSequence.push(`${pev.label}+`);
      } else if (pev.kind === 'cylinder_start_retract' && pev.label) {
        observedSequence.push(`${pev.label}-`);
      } else if (pev.kind === 'valve_switched') {
        totalSwitchTransitions++;
      } else if (pev.kind === 'sensor_triggered') {
        sensorActivationCount++;
      }
    }

    // Track summary extrema
    for (const pVal of Object.values(pneuState.portPressures)) {
      if (pVal > peakPressureBar) peakPressureBar = pVal;
    }
    for (const v of Object.values(pneuState.vacuum)) {
      if (v.pressureBar < minVacuumBar) minVacuumBar = v.pressureBar;
    }
    for (const cs of Object.values(pneuState.cylinders)) {
      const sp = Math.abs(cs.velocityMmPerS);
      if (sp > (peakSpeedByCyl.get(cs.id) ?? 0)) peakSpeedByCyl.set(cs.id, sp);
      const minP = minPosByCyl.get(cs.id);
      if (minP === undefined || cs.positionMm < minP) minPosByCyl.set(cs.id, cs.positionMm);
      const maxP = maxPosByCyl.get(cs.id);
      if (maxP === undefined || cs.positionMm > maxP) maxPosByCyl.set(cs.id, cs.positionMm);
    }

    if (includeSamples && samples.length < MAX_SAMPLES_PER_RUN && (tick % sampleStride === 0 || tick === endTick - 1)) {
      const cylSamples: SimSample['cylinders'] = createNullProtoRecord();
      for (const [cid, cs] of Object.entries(pneuState.cylinders)) {
        cylSamples[cid] = {
          positionMm: Number(cs.positionMm.toFixed(2)),
          pct: Number(((cs.positionMm / Math.max(1, cs.strokeMm)) * 100).toFixed(1)),
          velocityMmPerS: Number(cs.velocityMmPerS.toFixed(1)),
        };
      }
      const valveSamples: SimSample['valves'] = createNullProtoRecord();
      for (const [vid, vs] of Object.entries(pneuState.valves)) {
        valveSamples[vid] = {
          state: vs.state,
          pilotLeftBar: Number(vs.pilotLeftBar.toFixed(2)),
          pilotRightBar: Number(vs.pilotRightBar.toFixed(2)),
        };
      }
      const gaugesSample: Record<string, number> = createNullProtoRecord();
      for (const [gid, gs] of Object.entries(pneuState.gauges)) {
        gaugesSample[gid] = gs.pressureBar;
      }
      const psSample: NonNullable<SimSample['pressureSwitches']> = createNullProtoRecord();
      for (const [pid, ps] of Object.entries(pneuState.pressureSwitches)) {
        psSample[pid] = { active: ps.triggered, pressureBar: ps.pressureBar };
      }
      const vacSample: NonNullable<SimSample['vacuum']> = createNullProtoRecord();
      for (const [vid, vs] of Object.entries(pneuState.vacuum)) {
        vacSample[vid] = { pressureBar: vs.pressureBar, gripped: vs.gripped };
      }
      const timerSamples: Record<string, number> = createNullProtoRecord();
      for (const tm of timerIds) {
        timerSamples[tm.id] = elecState.timerElapsedMs[tm.id] ?? 0;
      }
      const counterSamples: Record<string, number> = createNullProtoRecord();
      for (const cnt of counterIds) {
        counterSamples[cnt.id] = elecState.counterCounts[cnt.id] ?? 0;
      }

      samples.push({
        tick,
        timeMs,
        cylinders: cylSamples,
        valves: valveSamples,
        relays: { ...elecState.relayCoilById },
        solenoids: { ...elecState.solenoidsById },
        ...(timerIds.length > 0 ? { timers: timerSamples } : {}),
        ...(counterIds.length > 0 ? { counters: counterSamples } : {}),
        ...(Object.keys(psSample).length > 0 ? { pressureSwitches: psSample } : {}),
        ...(Object.keys(gaugesSample).length > 0 ? { gauges: gaugesSample } : {}),
        ...(Object.keys(vacSample).length > 0 ? { vacuum: vacSample } : {}),
        activeSensors: Array.from(pneuState.activeSensorLabels),
      });
    }
  }

  const finalState: SimFinalState = {
    cylinders: createNullProtoRecord(),
    valves: createNullProtoRecord(),
    relays: createNullProtoRecord(),
    solenoids: createNullProtoRecord(),
    lamps: createNullProtoRecord(),
    vacuum: createNullProtoRecord(),
    pressureSwitches: createNullProtoRecord(),
    gauges: createNullProtoRecord(),
    airMotors: createNullProtoRecord(),
    timers: createNullProtoRecord(),
    counters: createNullProtoRecord(),
  };

  const actuatorsSummary: StateDiagramSummary['actuators'] = createNullProtoRecord();

  for (const [id, cs] of Object.entries(pneuState.cylinders)) {
    const pct = Number(((cs.positionMm / Math.max(1, cs.strokeMm)) * 100).toFixed(1));
    finalState.cylinders[id] = {
      label: cs.label,
      positionMm: Number(cs.positionMm.toFixed(2)),
      strokeMm: cs.strokeMm,
      pct,
      activeMarkers: [...cs.activeMarkers],
      unit: cs.unit,
    };
    actuatorsSummary[id] = {
      label: cs.label,
      minPositionMm: Number((minPosByCyl.get(id) ?? cs.positionMm).toFixed(2)),
      maxPositionMm: Number((maxPosByCyl.get(id) ?? cs.positionMm).toFixed(2)),
      peakSpeedMmPerS: Number((peakSpeedByCyl.get(id) ?? 0).toFixed(1)),
      finalPct: pct,
    };
  }

  for (const [id, vs] of Object.entries(pneuState.valves)) {
    finalState.valves[id] = {
      label: vs.label,
      state: vs.state,
      pilotLeftBar: Number(vs.pilotLeftBar.toFixed(2)),
      pilotRightBar: Number(vs.pilotRightBar.toFixed(2)),
    };
  }

  for (const comp of doc.components) {
    if (hasOwn(elecState.relayCoilById, comp.id)) {
      finalState.relays[comp.id] = { label: comp.label ?? comp.id, energized: Boolean(elecState.relayCoilById[comp.id]) };
    }
    if (hasOwn(elecState.solenoidsById, comp.id)) {
      finalState.solenoids[comp.id] = { label: comp.label ?? comp.id, energized: Boolean(elecState.solenoidsById[comp.id]) };
    }
    if (hasOwn(elecState.lampsById, comp.id)) {
      finalState.lamps[comp.id] = { label: comp.label ?? comp.id, lit: Boolean(elecState.lampsById[comp.id]) };
    }
  }

  for (const [id, v] of Object.entries(pneuState.vacuum)) {
    finalState.vacuum![id] = { label: v.label, pressureBar: v.pressureBar, gripped: v.gripped };
  }
  for (const [id, ps] of Object.entries(pneuState.pressureSwitches)) {
    finalState.pressureSwitches![id] = {
      label: ps.label,
      active: ps.triggered,
      diffBar: ps.pressureBar,
      thresholdBar: ps.thresholdBar,
    };
  }
  for (const [id, g] of Object.entries(pneuState.gauges)) {
    finalState.gauges![id] = { label: g.label, pressureBar: g.pressureBar };
  }
  for (const [id, am] of Object.entries(pneuState.airMotors)) {
    finalState.airMotors![id] = { label: am.label, rpm: am.rpm, direction: am.direction };
  }
  for (const tm of timerIds) {
    finalState.timers![tm.id] = {
      label: tm.label ?? tm.id,
      elapsedMs: elecState.timerElapsedMs[tm.id] ?? 0,
      remainingHoldMs: elecState.offDelayRemainingMs[tm.id] ?? 0,
    };
  }
  for (const cnt of counterIds) {
    finalState.counters![cnt.id] = {
      label: cnt.label ?? cnt.id,
      count: elecState.counterCounts[cnt.id] ?? 0,
      preset: typeof cnt.params.presetCount === 'number' ? cnt.params.presetCount : 3,
    };
  }

  const nextResumeTick = abortedEarly ? lastExecutedTick + 1 : endTick;

  let snapshotOut: SimSnapshot | undefined;
  if (options.includeSnapshot) {
    snapshotOut = {
      nextTick: nextResumeTick,
      elapsedMs: nextResumeTick * stepMs,
      heldInputs: Array.from(heldInputs),
      processedInputIndices: Array.from(processedInputIndices),
      observedSequence: [...observedSequence],
      pneumatic: {
        cylinders: structuredClone(pneuState.cylinders),
        valves: structuredClone(pneuState.valves),
        vacuum: structuredClone(pneuState.vacuum),
        pressureSwitches: structuredClone(pneuState.pressureSwitches),
        gauges: structuredClone(pneuState.gauges),
        airMotors: structuredClone(pneuState.airMotors),
        trappedPressures: structuredClone(pneuState.trappedPressures),
        portPressures: structuredClone(pneuState.portPressures),
        timeDelayElapsedMs: structuredClone(pneuState.timeDelayElapsedMs),
        activeSensorLabels: Array.from(pneuState.activeSensorLabels),
        sensorDirectionByLabel: structuredClone(pneuState.sensorDirectionByLabel),
      },
      electrical: {
        coilOutputsByLabel: structuredClone(elecState.coilOutputsByLabel),
        relayCoilById: structuredClone(elecState.relayCoilById),
        solenoidsByLabel: structuredClone(elecState.solenoidsByLabel),
        solenoidsById: structuredClone(elecState.solenoidsById),
        lampsById: structuredClone(elecState.lampsById),
        timerElapsedMs: structuredClone(elecState.timerElapsedMs),
        offDelayRemainingMs: structuredClone(elecState.offDelayRemainingMs),
        timerWasPowered: structuredClone(elecState.timerWasPowered),
        counterCounts: structuredClone(elecState.counterCounts),
        counterPrevPulse: structuredClone(elecState.counterPrevPulse),
        detentLatched: structuredClone(elecState.detentLatched),
      },
    };
  }

  const stateDiagramSummary: StateDiagramSummary = {
    timeFactor,
    peakPressureBar: Number(peakPressureBar.toFixed(3)),
    minVacuumBar: Number(minVacuumBar.toFixed(3)),
    totalSwitchTransitions,
    sensorActivationCount,
    actuators: actuatorsSummary,
  };

  return {
    completed: !abortedEarly,
    durationMs,
    stepMs,
    totalTicks: abortedEarly ? lastExecutedTick - startTick + 1 : ticksToRun,
    ...(options.timeFactor !== undefined ? { timeFactor: options.timeFactor } : {}),
    observedSequence,
    events: allEvents,
    ...(includeSamples ? { samples } : {}),
    stateDiagramSummary,
    diagnostics: allDiagnostics,
    finalState,
    ...(snapshotOut ? { snapshot: snapshotOut } : {}),
  };
}
