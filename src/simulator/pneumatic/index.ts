import { createNullProtoRecord } from '../../core/safeMap';
import type { SimDiagnostic } from '../../core/simulation';
import { evaluateCylinderMarkers, stepActuatorsAndMotors } from './actuators';
import {
  stepDirectionalValves,
  stepSensorsGaugesAndVacuum,
  stepTimeDelayValves,
} from './elements';
import { solvePneumaticNetwork } from './flowNetwork';
import type { PneumaticMotionEvent, PneumaticTickInput, PneumaticTickOutput } from './types';

export * from './types';
export { buildPneumaticStaticTopology, createInitialPneumaticState } from './topology';
export { evaluateCylinderMarkers } from './actuators';

export function stepPneumaticSolver(input: PneumaticTickInput): PneumaticTickOutput {
  const {
    topology,
    state,
    stepMs,
    tick,
    timeMs,
    supplyPressureBar,
    solenoidsByLabel,
    heldInputs,
    justPressedInputs,
  } = input;

  const events: PneumaticMotionEvent[] = [];
  const diagnostics: SimDiagnostic[] = [];

  // 1. Solve network pressures with current spool positions
  let net = solvePneumaticNetwork(topology, state, supplyPressureBar);

  // 2. Step pneumatic time delays & directional valves
  stepTimeDelayValves(topology, state, net, stepMs);
  stepDirectionalValves(
    topology,
    state,
    net,
    { tick, timeMs, solenoidsByLabel, heldInputs, justPressedInputs },
    events,
    diagnostics,
  );

  // 3. Re-solve network pressures immediately after valve switching
  net = solvePneumaticNetwork(topology, state, supplyPressureBar);

  // Persist resolved port pressures onto state using null-proto container
  const nextPortPressures: Record<string, number> = createNullProtoRecord();
  for (const [k, v] of net.portPressures.entries()) {
    nextPortPressures[k] = v;
  }
  state.portPressures = nextPortPressures;

  // 4. Advance cylinders / swivel drives / air motors & refresh distance rules
  stepActuatorsAndMotors(topology, state, net, stepMs, tick, timeMs, events, diagnostics);

  // 5. Evaluate Venturi vacuum propagation, gauges, suction cups & PEW/PSW1 switches
  stepSensorsGaugesAndVacuum(topology, state, net, tick, timeMs, events);

  return {
    events,
    diagnostics,
    activeSensorLabels: new Set(state.activeSensorLabels),
  };
}
