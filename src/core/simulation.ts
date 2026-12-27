/**
 * Deterministic headless coupled simulation and sequence verification contracts (Level 0).
 */

import type { FailureCategory } from './errors';

export type InputAction = 'press' | 'release' | 'toggle' | 'hold';

export interface SimInputEvent {
  /** Component label (e.g., "S1", "ESTOP", "-1M1") or component ID. */
  label: string;
  action: InputAction;
  /** Timestamp in milliseconds when input action begins. */
  atMs: number;
  /** Optional duration for 'press' (auto-releases at atMs + durationMs). */
  durationMs?: number;
}

export interface SimInitialStateOverrides {
  /** Initial piston position (mm) or swivel angle (deg) keyed by component ID or label. */
  cylinderPositionsMm?: Record<string, number>;
  /** Initial latched state for detent valves or detent electrical switches keyed by component ID or label. */
  detentStates?: Record<string, boolean>;
  /** Initial elapsed time (ms) for electrical on-delay timers or pneumatic time-delay valves keyed by ID or label. */
  timerElapsedMs?: Record<string, number>;
  /** Initial accumulated count for electrical counters keyed by ID or label. */
  counterCounts?: Record<string, number>;
}

export interface SimSnapshot {
  /** Next tick index to execute when resuming. */
  nextTick: number;
  /** Accumulated simulated time in milliseconds. */
  elapsedMs: number;
  /** Currently held manual input labels. */
  heldInputs: string[];
  /** Previously processed input event indices. */
  processedInputIndices: number[];
  /** Observed motion tokens accumulated so far. */
  observedSequence: string[];
  /** Serialized pneumatic solver state. */
  pneumatic: {
    cylinders: Record<string, {
      id: string;
      label: string;
      strokeMm: number;
      unit: 'mm' | 'deg';
      positionMm: number;
      velocityMmPerS: number;
      lastMotionState: 'idle' | 'extending' | 'retracting';
      lastEndReached: 'retracted' | 'extended' | 'mid';
      activeMarkers: string[];
      exhaustBlockedReported: boolean;
      overloadStallReported: boolean;
    }>;
    valves: Record<string, {
      id: string;
      label: string;
      state: 'left' | 'center' | 'right';
      pilotLeftBar: number;
      pilotRightBar: number;
      opposingPilotActive: boolean;
      detentLatched: boolean;
      leftDetentLatched?: boolean;
      rightDetentLatched?: boolean;
    }>;
    vacuum: Record<string, { id: string; label: string; pressureBar: number; gripped: boolean }>;
    pressureSwitches: Record<string, { id: string; label: string; pressureBar: number; thresholdBar: number; triggered: boolean }>;
    gauges: Record<string, { id: string; label: string; pressureBar: number }>;
    airMotors?: Record<string, { id: string; label: string; rpm: number; direction: 'cw' | 'ccw' | 'stopped'; exhaustBlockedReported?: boolean }>;
    trappedPressures?: Record<string, number>;
    portPressures: Record<string, number>;
    timeDelayElapsedMs: Record<string, number>;
    activeSensorLabels: string[];
    sensorDirectionByLabel: Record<string, 'extending' | 'retracting' | 'idle'>;
  };
  /** Serialized electrical solver state. */
  electrical: {
    coilOutputsByLabel: Record<string, boolean>;
    relayCoilById: Record<string, boolean>;
    solenoidsByLabel: Record<string, boolean>;
    solenoidsById: Record<string, boolean>;
    lampsById: Record<string, boolean>;
    timerElapsedMs: Record<string, number>;
    offDelayRemainingMs: Record<string, number>;
    timerWasPowered?: Record<string, boolean>;
    counterCounts: Record<string, number>;
    counterPrevPulse: Record<string, boolean>;
    detentLatched: Record<string, boolean>;
  };
}

export interface SimOptions {
  durationMs?: number;
  stepMs?: number;
  inputs?: SimInputEvent[];
  /** Include periodic sampled snapshots in addition to event timeline (default false to save tokens). */
  includeSamples?: boolean;
  sampleIntervalMs?: number;
  /** Supply pressure override in bar (default 6.0). */
  supplyPressureBar?: number;
  /** Non-destructive initial state overrides matching FluidSIM 4.5 initial settings. */
  initialStateOverrides?: SimInitialStateOverrides;
  /** Optional slow-motion playback factor metadata (e.g. 1 = real-time, 5 = 1:5 slow motion). */
  timeFactor?: number;
  /** Optional snapshot returned by a previous call to resume single-step/chunked execution. */
  initialSnapshot?: SimSnapshot;
  /** Return final resumable snapshot so callers can pause, inspect, toggle inputs, and step forward. */
  includeSnapshot?: boolean;
}

export interface SimEventRecord {
  tick: number;
  timeMs: number;
  kind:
    | 'input'
    | 'cylinder_start_extend'
    | 'cylinder_extended'
    | 'cylinder_start_retract'
    | 'cylinder_retracted'
    | 'sensor_triggered'
    | 'valve_switched'
    | 'relay_energized'
    | 'relay_deenergized'
    | 'solenoid_energized'
    | 'solenoid_deenergized'
    | 'vacuum_gripped'
    | 'vacuum_released'
    | 'diagnostic';
  componentId: string;
  label?: string;
  detail: string;
}

export interface SimSample {
  tick: number;
  timeMs: number;
  cylinders: Record<string, { positionMm: number; pct: number; velocityMmPerS: number }>;
  valves: Record<string, { state: 'left' | 'center' | 'right'; pilotLeftBar?: number; pilotRightBar?: number }>;
  relays: Record<string, boolean>;
  solenoids: Record<string, boolean>;
  timers?: Record<string, number>;
  counters?: Record<string, number>;
  pressureSwitches?: Record<string, { active: boolean; pressureBar: number }>;
  gauges?: Record<string, number>;
  vacuum?: Record<string, { pressureBar: number; gripped: boolean }>;
  activeSensors?: string[];
}

export interface StateDiagramSummary {
  timeFactor: number;
  peakPressureBar: number;
  minVacuumBar: number;
  totalSwitchTransitions: number;
  sensorActivationCount: number;
  actuators: Record<string, {
    label: string;
    minPositionMm: number;
    maxPositionMm: number;
    peakSpeedMmPerS: number;
    finalPct: number;
  }>;
}

export interface SimDiagnostic {
  severity: 'error' | 'warning';
  category: FailureCategory;
  code: string;
  tick: number;
  timeMs: number;
  message: string;
  offendingIds: string[];
  suggestedFix: string;
}

export interface SimFinalState {
  cylinders: Record<
    string,
    {
      label: string;
      positionMm: number;
      strokeMm: number;
      pct: number;
      activeMarkers: string[];
      unit?: 'mm' | 'deg';
    }
  >;
  valves: Record<
    string,
    {
      label: string;
      state: 'left' | 'center' | 'right';
      pilotLeftBar: number;
      pilotRightBar: number;
    }
  >;
  relays: Record<string, { label: string; energized: boolean }>;
  solenoids: Record<string, { label: string; energized: boolean }>;
  lamps: Record<string, { label: string; lit: boolean }>;
  vacuum?: Record<string, { label: string; pressureBar: number; gripped?: boolean }>;
  pressureSwitches?: Record<string, { label: string; active: boolean; diffBar: number; thresholdBar: number }>;
  gauges?: Record<string, { label: string; pressureBar: number }>;
  airMotors?: Record<string, { label: string; rpm: number; direction: 'cw' | 'ccw' | 'stopped' }>;
  timers?: Record<string, { label: string; elapsedMs: number; remainingHoldMs?: number }>;
  counters?: Record<string, { label: string; count: number; preset: number }>;
}

export interface SimResult {
  completed: boolean;
  durationMs: number;
  stepMs: number;
  totalTicks: number;
  timeFactor?: number;
  observedSequence: string[];
  events: SimEventRecord[];
  samples?: SimSample[];
  stateDiagramSummary?: StateDiagramSummary;
  diagnostics: SimDiagnostic[];
  finalState: SimFinalState;
  snapshot?: SimSnapshot;
}

export interface SequenceAssertion {
  expectedSequence: string[];
  inputs: SimInputEvent[];
  durationMs?: number;
  stepMs?: number;
  /** Supply pressure override in bar (forwarded to simulator). */
  supplyPressureBar?: number;
  /** Non-destructive initial state overrides (forwarded to simulator). */
  initialStateOverrides?: SimInitialStateOverrides;
  /** Optional maximum cycle completion time in ms. */
  maxCycleMs?: number;
  /** When true, accepts repeating copies of expectedSequence (for continuous startMode). */
  allowRepeatCycles?: boolean;
  /** Minimum full cycles required when allowRepeatCycles is true (default 1). */
  minCycles?: number;
  /** Optional E-stop verification check mid-cycle. */
  eStopCheck?: {
    label: string;
    triggerAtMs: number;
    expectNoFurtherMotionsAfterMs?: number;
  };
}

export interface SequenceVerificationResult {
  passed: boolean;
  expectedSequence: string[];
  observedSequence: string[];
  mismatchIndex: number | null;
  cycleTimeMs: number | null;
  cyclesObserved?: number;
  diagnostics: SimDiagnostic[];
  failureSummary?: string;
  eStopVerified?: boolean;
  events?: SimEventRecord[];
  finalState?: SimFinalState;
}

export interface StaticValidationFinding {
  severity: 'error' | 'warning';
  category: FailureCategory;
  code: string;
  message: string;
  offendingIds: string[];
  suggestedFix: string;
}

export interface StaticValidationReport {
  valid: boolean;
  errorCount: number;
  warningCount: number;
  findings: StaticValidationFinding[];
}

export interface StaticValidationOptions {
  /** When true, solenoid-labeled valves validate without requiring electrical valve_solenoid coils on the same sheet. */
  allowExternalElectricalSheet?: boolean;
}
