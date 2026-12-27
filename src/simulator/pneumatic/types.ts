import type { CircuitDocument, ComponentNode, ConnectionEdge } from '../../core/circuit';
import type { SimDiagnostic } from '../../core/simulation';

export type ValveSpoolState = 'left' | 'center' | 'right';

export interface CylinderRuntimeState {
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
}

export interface ValveRuntimeState {
  id: string;
  label: string;
  state: ValveSpoolState;
  pilotLeftBar: number;
  pilotRightBar: number;
  opposingPilotActive: boolean;
  detentLatched: boolean;
  leftDetentLatched: boolean;
  rightDetentLatched: boolean;
}

export interface VacuumRuntimeState {
  id: string;
  label: string;
  pressureBar: number;
  gripped: boolean;
}

export interface PressureSwitchRuntimeState {
  id: string;
  label: string;
  pressureBar: number;
  thresholdBar: number;
  triggered: boolean;
}

export interface GaugeRuntimeState {
  id: string;
  label: string;
  pressureBar: number;
}

export interface AirMotorRuntimeState {
  id: string;
  label: string;
  rpm: number;
  direction: 'cw' | 'ccw' | 'stopped';
  exhaustBlockedReported: boolean;
}

export interface PneumaticState {
  cylinders: Record<string, CylinderRuntimeState>;
  valves: Record<string, ValveRuntimeState>;
  vacuum: Record<string, VacuumRuntimeState>;
  pressureSwitches: Record<string, PressureSwitchRuntimeState>;
  gauges: Record<string, GaugeRuntimeState>;
  airMotors: Record<string, AirMotorRuntimeState>;
  trappedPressures: Record<string, number>;
  portPressures: Record<string, number>;
  timeDelayElapsedMs: Record<string, number>;
  activeSensorLabels: Set<string>;
  sensorDirectionByLabel: Record<string, 'extending' | 'retracting' | 'idle'>;
}

export interface PneumaticStaticTopology {
  doc: CircuitDocument;
  compById: Map<string, ComponentNode>;
  pneumaticEdges: ConnectionEdge[];
  portAdjacency: Map<string, string[]>;
  exhaustSilencerPorts: Set<string>;
  airSources: ComponentNode[];
  valves: ComponentNode[];
  cylinders: ComponentNode[];
  vacuums: ComponentNode[];
  pressureSwitches: ComponentNode[];
  gauges: ComponentNode[];
  airMotors: ComponentNode[];
  reliefValves: ComponentNode[];
  checkValves: ComponentNode[];
  throttles: ComponentNode[];
  oneWayThrottles: ComponentNode[];
  quickExhausts: ComponentNode[];
  shuttles: ComponentNode[];
  dualPressures: ComponentNode[];
  timeDelays: ComponentNode[];
  sequenceValves: ComponentNode[];
  passThroughs: ComponentNode[];
}

export interface PneumaticTickInput {
  topology: PneumaticStaticTopology;
  state: PneumaticState;
  stepMs: number;
  tick: number;
  timeMs: number;
  supplyPressureBar?: number;
  solenoidsByLabel: Record<string, boolean>;
  heldInputs: Set<string>;
  justPressedInputs: Set<string>;
}

export interface PneumaticMotionEvent {
  tick: number;
  timeMs: number;
  kind:
    | 'cylinder_start_extend'
    | 'cylinder_extended'
    | 'cylinder_start_retract'
    | 'cylinder_retracted'
    | 'sensor_triggered'
    | 'valve_switched'
    | 'vacuum_gripped'
    | 'vacuum_released';
  componentId: string;
  label?: string;
  detail: string;
}

export interface PneumaticTickOutput {
  events: PneumaticMotionEvent[];
  diagnostics: SimDiagnostic[];
  activeSensorLabels: Set<string>;
}
