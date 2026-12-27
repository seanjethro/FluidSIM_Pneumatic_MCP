import type { CircuitDocument, ComponentNode, ConnectionEdge } from '../../core/circuit';
import { createNullProtoRecord } from '../../core/safeMap';
import { normalizeCircuitTopology } from '../../ir/lowerTopology';
import type {
  AirMotorRuntimeState,
  CylinderRuntimeState,
  GaugeRuntimeState,
  PneumaticStaticTopology,
  PneumaticState,
  PressureSwitchRuntimeState,
  VacuumRuntimeState,
  ValveRuntimeState,
  ValveSpoolState,
} from './types';

export const DIRECTIONAL_VALVE_TYPES = new Set([
  'valve_2_2',
  'valve_3_2',
  'valve_4_2',
  'valve_5_2',
  'valve_5_3',
]);

export const ACTUATOR_TYPES = new Set([
  'cylinder_single_acting',
  'cylinder_double_acting',
  'cylinder_rodless',
  'swivel_drive',
]);

export function pKey(compId: string, port: string): string {
  return `${compId}::${port}`;
}

export function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

export function computeInitialValveState(comp: ComponentNode): ValveSpoolState {
  if (comp.type === 'valve_5_3') return 'center';
  const isNo = comp.params.normallyOpen === true || comp.params.normalState === 'NO';
  if (comp.type === 'valve_2_2' || comp.type === 'valve_3_2') {
    return isNo ? 'left' : 'right';
  }
  return comp.params.initialState === 'left' ? 'left' : 'right';
}

export function createInitialPneumaticState(doc: CircuitDocument): PneumaticState {
  const { document: normDoc } = normalizeCircuitTopology(doc);
  const cylinders: Record<string, CylinderRuntimeState> = createNullProtoRecord();
  const valves: Record<string, ValveRuntimeState> = createNullProtoRecord();
  const vacuum: Record<string, VacuumRuntimeState> = createNullProtoRecord();
  const pressureSwitches: Record<string, PressureSwitchRuntimeState> = createNullProtoRecord();
  const gauges: Record<string, GaugeRuntimeState> = createNullProtoRecord();
  const airMotors: Record<string, AirMotorRuntimeState> = createNullProtoRecord();
  const timeDelayElapsedMs: Record<string, number> = createNullProtoRecord();
  const activeSensorLabels = new Set<string>();
  const sensorDirectionByLabel: Record<string, 'extending' | 'retracting' | 'idle'> =
    createNullProtoRecord();

  for (const c of normDoc.components) {
    if (ACTUATOR_TYPES.has(c.type)) {
      const isSwivel = c.type === 'swivel_drive';
      const defaultStroke = isSwivel
        ? 180
        : c.type === 'cylinder_single_acting'
          ? 50
          : c.type === 'cylinder_rodless'
            ? 200
            : 100;
      const strokeMm = Number(
        (isSwivel ? c.params.maxAngleDeg : c.params.strokeMm) ?? defaultStroke,
      );
      const initRaw = Number(
        (isSwivel ? c.params.initialAngleDeg : c.params.initialPositionMm) ?? 0,
      );
      const posMm = clamp(Number.isFinite(initRaw) ? initRaw : 0, 0, Math.max(1, strokeMm));
      const activeMarkers: string[] = [];
      for (const m of c.distanceRule ?? []) {
        const tol = m.toleranceMm ?? 2;
        const winStart = m.beginMm !== undefined ? m.beginMm : m.positionMm - tol;
        const winEnd = m.endMm !== undefined ? m.endMm : m.positionMm + tol;
        if (posMm >= winStart - 0.5 && posMm <= winEnd + 0.5) {
          activeMarkers.push(m.label);
          activeSensorLabels.add(m.label);
        }
        sensorDirectionByLabel[m.label] = 'idle';
      }
      cylinders[c.id] = {
        id: c.id,
        label: c.label ?? c.id,
        strokeMm,
        unit: isSwivel ? 'deg' : 'mm',
        positionMm: posMm,
        velocityMmPerS: 0,
        lastMotionState: 'idle',
        lastEndReached: posMm <= 0.2 ? 'retracted' : posMm >= strokeMm - 0.2 ? 'extended' : 'mid',
        activeMarkers,
        exhaustBlockedReported: false,
        overloadStallReported: false,
      };
    } else if (DIRECTIONAL_VALVE_TYPES.has(c.type)) {
      const initState = computeInitialValveState(c);
      valves[c.id] = {
        id: c.id,
        label: c.label ?? c.id,
        state: initState,
        pilotLeftBar: 0,
        pilotRightBar: 0,
        opposingPilotActive: false,
        detentLatched: false,
        leftDetentLatched: false,
        rightDetentLatched: false,
      };
    } else if (c.type === 'vacuum_suction_nozzle' || c.type === 'vacuum_sucker') {
      vacuum[c.id] = {
        id: c.id,
        label: c.label ?? c.id,
        pressureBar: 0,
        gripped: false,
      };
    } else if (c.type === 'pressure_switch_differential' || c.type === 'pressure_switch_pew') {
      const thresholdBar =
        typeof c.params.pressureBar === 'number'
          ? c.params.pressureBar
          : c.type === 'pressure_switch_pew'
            ? 2.5
            : -0.5;
      pressureSwitches[c.id] = {
        id: c.id,
        label: c.label ?? c.id,
        pressureBar: 0,
        thresholdBar,
        triggered: false,
      };
    } else if (c.type === 'pressure_gauge') {
      gauges[c.id] = {
        id: c.id,
        label: c.label ?? c.id,
        pressureBar: 0,
      };
    } else if (c.type === 'air_motor') {
      airMotors[c.id] = {
        id: c.id,
        label: c.label ?? c.id,
        rpm: 0,
        direction: 'stopped',
        exhaustBlockedReported: false,
      };
    } else if (c.type === 'time_delay_valve') {
      timeDelayElapsedMs[c.id] = 0;
    }
  }

  return {
    cylinders,
    valves,
    vacuum,
    pressureSwitches,
    gauges,
    airMotors,
    trappedPressures: createNullProtoRecord(),
    portPressures: createNullProtoRecord(),
    timeDelayElapsedMs,
    activeSensorLabels,
    sensorDirectionByLabel,
  };
}

export function buildPneumaticStaticTopology(doc: CircuitDocument): PneumaticStaticTopology {
  const { document: normDoc } = normalizeCircuitTopology(doc);
  const compById = new Map<string, ComponentNode>(normDoc.components.map((c) => [c.id, c]));
  const pneumaticEdges: ConnectionEdge[] = normDoc.connections.filter((e) => e.domain === 'pneumatic');

  const portAdjacency = new Map<string, string[]>();
  const addLink = (a: string, b: string): void => {
    let la = portAdjacency.get(a);
    if (!la) {
      la = [];
      portAdjacency.set(a, la);
    }
    la.push(b);
    let lb = portAdjacency.get(b);
    if (!lb) {
      lb = [];
      portAdjacency.set(b, lb);
    }
    lb.push(a);
  };

  for (const e of pneumaticEdges) {
    addLink(pKey(e.from.componentId, e.from.port), pKey(e.to.componentId, e.to.port));
  }

  const exhaustSilencerPorts = new Set<string>();
  const airSources: ComponentNode[] = [];
  const valves: ComponentNode[] = [];
  const cylinders: ComponentNode[] = [];
  const vacuums: ComponentNode[] = [];
  const pressureSwitches: ComponentNode[] = [];
  const gauges: ComponentNode[] = [];
  const airMotors: ComponentNode[] = [];
  const reliefValves: ComponentNode[] = [];
  const checkValves: ComponentNode[] = [];
  const throttles: ComponentNode[] = [];
  const oneWayThrottles: ComponentNode[] = [];
  const quickExhausts: ComponentNode[] = [];
  const shuttles: ComponentNode[] = [];
  const dualPressures: ComponentNode[] = [];
  const timeDelays: ComponentNode[] = [];
  const sequenceValves: ComponentNode[] = [];
  const passThroughs: ComponentNode[] = [];

  for (const c of normDoc.components) {
    switch (c.type) {
      case 'air_source':
        airSources.push(c);
        break;
      case 'exhaust_silencer':
        exhaustSilencerPorts.add(pKey(c.id, '1'));
        break;
      case 'air_service_unit':
      case 'air_filter':
      case 'pressure_regulator':
      case 'air_reservoir':
      case 'pneumatic_junction':
      case 'pneumatic_manifold':
        passThroughs.push(c);
        break;
      case 'pressure_relief_valve':
        reliefValves.push(c);
        break;
      case 'throttle_valve':
      case 'nozzle':
      case 'orifice':
        throttles.push(c);
        break;
      case 'flow_control_one_way':
        oneWayThrottles.push(c);
        break;
      case 'check_valve':
      case 'check_valve_spring':
      case 'check_valve_pilot_open':
        checkValves.push(c);
        break;
      case 'quick_exhaust_valve':
        quickExhausts.push(c);
        break;
      case 'shuttle_valve_or':
        shuttles.push(c);
        break;
      case 'dual_pressure_valve_and':
        dualPressures.push(c);
        break;
      case 'time_delay_valve':
        timeDelays.push(c);
        break;
      case 'pressure_sequence_valve':
        sequenceValves.push(c);
        break;
      case 'vacuum_suction_nozzle':
      case 'vacuum_sucker':
        vacuums.push(c);
        break;
      case 'pressure_switch_differential':
      case 'pressure_switch_pew':
        pressureSwitches.push(c);
        break;
      case 'pressure_gauge':
        gauges.push(c);
        break;
      case 'air_motor':
        airMotors.push(c);
        break;
      default:
        if (DIRECTIONAL_VALVE_TYPES.has(c.type)) valves.push(c);
        else if (ACTUATOR_TYPES.has(c.type)) cylinders.push(c);
        break;
    }
  }

  return {
    doc: normDoc,
    compById,
    pneumaticEdges,
    portAdjacency,
    exhaustSilencerPorts,
    airSources,
    valves,
    cylinders,
    vacuums,
    pressureSwitches,
    gauges,
    airMotors,
    reliefValves,
    checkValves,
    throttles,
    oneWayThrottles,
    quickExhausts,
    shuttles,
    dualPressures,
    timeDelays,
    sequenceValves,
    passThroughs,
  };
}
