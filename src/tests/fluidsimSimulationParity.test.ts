import test from 'node:test';
import assert from 'node:assert/strict';
import type { CircuitDocument } from '../contracts/circuit';
import { simulateCircuit } from '../simulator/simulator';
import { verifyCircuitSequence } from '../simulator/sequenceVerifier';
import { validateCircuitStatic } from '../simulator/validator';
import { generateCircuitFromSpec } from '../authoring/specGenerator';

function baseDoubleActingDoc(cylParams: Record<string, number | string | boolean> = {}): CircuitDocument {
  return {
    schemaVersion: '1.0',
    metadata: {
      title: 'FluidSIM Parity Test',
      fluidsimVersion: '4.5',
      format: 'fsim-ir-json',
      sheetWidthMm: 297,
      sheetHeightMm: 210,
    },
    components: [
      { id: 'SRC', type: 'air_source', params: { pressureBar: 6 } },
      {
        id: 'V1',
        type: 'valve_5_2',
        label: 'V1',
        params: {},
        leftActuation: { type: 'pushbutton', label: 'S1' },
        rightActuation: { type: 'spring' },
      },
      { id: 'EX3', type: 'exhaust_silencer', params: {} },
      { id: 'EX5', type: 'exhaust_silencer', params: {} },
      { id: 'G1', type: 'pressure_gauge', label: 'P1', params: {} },
      { id: 'PS1', type: 'pressure_switch_pew', label: 'PEW1', params: { pressureBar: 2.0, triggerMode: 'above' } },
      {
        id: 'C1',
        type: 'cylinder_double_acting',
        label: 'A',
        params: { strokeMm: 100, pistonDiameterMm: 25, rodDiameterMm: 10, ...cylParams },
        distanceRule: [
          { label: 'a0', positionMm: 0, beginMm: 0, endMm: 5 },
          { label: 'a_mid', positionMm: 50, beginMm: 40, endMm: 60 },
          { label: 'a1', positionMm: 100, beginMm: 95, endMm: 100 },
        ],
      },
    ],
    connections: [
      { id: 'E1', from: { componentId: 'SRC', port: '1' }, to: { componentId: 'V1', port: '1' }, domain: 'pneumatic' },
      { id: 'E2', from: { componentId: 'V1', port: '4' }, to: { componentId: 'C1', port: 'A' }, domain: 'pneumatic' },
      { id: 'E3', from: { componentId: 'V1', port: '2' }, to: { componentId: 'C1', port: 'B' }, domain: 'pneumatic' },
      { id: 'E4', from: { componentId: 'V1', port: '3' }, to: { componentId: 'EX3', port: '1' }, domain: 'pneumatic' },
      { id: 'E5', from: { componentId: 'V1', port: '5' }, to: { componentId: 'EX5', port: '1' }, domain: 'pneumatic' },
      { id: 'E6', from: { componentId: 'V1', port: '4' }, to: { componentId: 'G1', port: '1' }, domain: 'pneumatic' },
      { id: 'E7', from: { componentId: 'V1', port: '4' }, to: { componentId: 'PS1', port: '1' }, domain: 'pneumatic' },
    ],
  };
}

test('FluidSIM parity: openingPct=0 cleanly blocks cylinder movement', () => {
  const doc = generateCircuitFromSpec({
    actuators: [{ label: 'A', strokeMm: 100, throttles: true, throttleOpeningPct: 0 }],
    sequence: ['A+', 'A-'],
    controlMethod: 'electro-pneumatic-step-chain',
  });
  assert.equal(validateCircuitStatic(doc).valid, true);
  const sim = simulateCircuit(doc, {
    durationMs: 1200,
    stepMs: 10,
    inputs: [{ label: 'S1', action: 'press', atMs: 100, durationMs: 200 }],
  });
  assert.deepEqual(sim.observedSequence, []);
  assert.equal(sim.finalState.cylinders.CYL_A.positionMm, 0);
});

test('FluidSIM parity: initialStateOverrides start cylinder extended with beginMm..endMm sensor active at t=0', () => {
  const doc = baseDoubleActingDoc();
  const sim = simulateCircuit(doc, {
    durationMs: 100,
    stepMs: 10,
    includeSamples: true,
    sampleIntervalMs: 10,
    initialStateOverrides: {
      cylinderPositionsMm: { A: 100 },
    },
  });
  // Original doc must remain completely untouched
  assert.equal(doc.components.find((c) => c.id === 'C1')?.params.initialPositionMm, undefined);
  assert.ok(sim.samples && sim.samples.length > 0);
  assert.ok(sim.samples[0].activeSensors?.includes('a1'), 'Expected a1 active at t=0 when overridden to 100mm');
  assert.equal(sim.samples[0].cylinders.C1.positionMm < 100, true, 'Spring-return should retract from 100mm');
});

test('FluidSIM parity: movingMassKg, mountingAngleDeg, friction, and internalLeakage measurably alter dynamics', () => {
  const runExtendTime = (params: Record<string, number | string | boolean>) => {
    const sim = simulateCircuit(baseDoubleActingDoc(params), {
      durationMs: 3000,
      stepMs: 10,
      inputs: [{ label: 'S1', action: 'hold', atMs: 100 }],
    });
    const ev = sim.events.find((e) => e.kind === 'cylinder_extended');
    return { ev, sim };
  };

  const baseline = runExtendTime({ movingMassKg: 0, mountingAngleDeg: 0, cushioning: false });
  const heavy = runExtendTime({ movingMassKg: 40, mountingAngleDeg: 0, cushioning: false });
  const verticalUp = runExtendTime({ movingMassKg: 10, mountingAngleDeg: 90, cushioning: false });
  const verticalDown = runExtendTime({ movingMassKg: 10, mountingAngleDeg: 270, cushioning: false });
  const leaky = runExtendTime({ internalLeakageLMinMpa: 15, cushioning: false });
  const highFriction = runExtendTime({ staticFriction: 2.0, movingMassKg: 50, mountingAngleDeg: 90, cushioning: false });

  assert.ok(baseline.ev && heavy.ev, 'Baseline and heavy should both extend');
  assert.ok(heavy.ev.timeMs > baseline.ev.timeMs, `Heavy (${heavy.ev.timeMs}ms) must be slower than baseline (${baseline.ev.timeMs}ms)`);
  assert.ok(verticalUp.ev && verticalDown.ev);
  assert.ok(
    verticalUp.ev.timeMs > verticalDown.ev.timeMs,
    `Lifting vertically (${verticalUp.ev.timeMs}ms) must be slower than lowering (${verticalDown.ev.timeMs}ms)`,
  );
  assert.ok(leaky.ev);
  assert.ok(
    leaky.ev.timeMs > baseline.ev.timeMs,
    `Leaky seal (${leaky.ev.timeMs}ms) must be slower than sealed (${baseline.ev.timeMs}ms)`,
  );
  assert.equal(highFriction.ev, undefined, 'Extreme static friction + vertical load should prevent breakaway');
});

test('FluidSIM parity: single-step snapshot resume matches uninterrupted simulation tick-for-tick', () => {
  const doc = generateCircuitFromSpec({
    actuators: [{ label: 'A', strokeMm: 100 }, { label: 'B', strokeMm: 100 }],
    sequence: ['A+', 'B+', 'B-', 'A-'],
    controlMethod: 'electro-pneumatic-step-chain',
  });
  const inputs = [{ label: 'S1', action: 'press' as const, atMs: 100, durationMs: 150 }];

  const full = simulateCircuit(doc, {
    durationMs: 1000,
    stepMs: 10,
    inputs,
    includeSnapshot: true,
    timeFactor: 5,
  });

  // Step in 5 chunks of 200ms each
  let snap = undefined;
  let chunked = simulateCircuit(doc, {
    durationMs: 200,
    stepMs: 10,
    inputs,
    includeSnapshot: true,
  });
  snap = chunked.snapshot;
  for (let i = 0; i < 4; i++) {
    chunked = simulateCircuit(doc, {
      durationMs: 200,
      stepMs: 10,
      inputs,
      initialSnapshot: snap,
      includeSnapshot: true,
    });
    snap = chunked.snapshot;
  }

  assert.equal(full.timeFactor, 5);
  assert.deepEqual(chunked.observedSequence, full.observedSequence);
  assert.deepEqual(chunked.finalState.cylinders, full.finalState.cylinders);
  assert.deepEqual(chunked.finalState.valves, full.finalState.valves);
  assert.deepEqual(chunked.finalState.relays, full.finalState.relays);
  assert.deepEqual(chunked.finalState.solenoids, full.finalState.solenoids);
});

test('FluidSIM parity: enriched State Diagram samples & summary + sequenceVerifier settings/mismatch accuracy', () => {
  const doc = baseDoubleActingDoc();
  const sim = simulateCircuit(doc, {
    durationMs: 1000,
    stepMs: 10,
    includeSamples: true,
    sampleIntervalMs: 100,
    timeFactor: 2,
    inputs: [{ label: 'S1', action: 'press', atMs: 100, durationMs: 500 }],
  });

  assert.ok(sim.stateDiagramSummary);
  assert.equal(sim.stateDiagramSummary.timeFactor, 2);
  assert.equal(sim.stateDiagramSummary.peakPressureBar, 6);
  assert.ok(sim.stateDiagramSummary.totalSwitchTransitions > 0);
  assert.ok(sim.stateDiagramSummary.actuators.C1.maxPositionMm >= 99);

  const energizedSample = sim.samples?.find((s) => (s.gauges?.G1 ?? 0) >= 5);
  assert.ok(energizedSample, 'Expected sample with gauge pressure >= 5 bar');
  assert.equal(energizedSample.pressureSwitches?.PS1.active, true);
  assert.ok((energizedSample.valves.V1.pilotLeftBar ?? 0) >= 0);

  // Verify sequenceVerifier forwards supplyPressureBar (low pressure stalls high load)
  const heavyDoc = baseDoubleActingDoc({ externalLoadN: 200 });
  const passHigh = verifyCircuitSequence(heavyDoc, {
    expectedSequence: ['A+'],
    inputs: [{ label: 'S1', action: 'hold', atMs: 50 }],
    durationMs: 1500,
    supplyPressureBar: 6,
  });
  const failLow = verifyCircuitSequence(heavyDoc, {
    expectedSequence: ['A+'],
    inputs: [{ label: 'S1', action: 'hold', atMs: 50 }],
    durationMs: 1500,
    supplyPressureBar: 2,
  });
  assert.equal(passHigh.passed, true);
  assert.equal(failLow.passed, false);
  assert.ok(failLow.diagnostics.some((d) => d.code === 'ACTUATOR_STALLED_OVERLOAD'));

  // Verify parallel-group mismatch reports TRUE observed token slice (not group index)
  const parDoc = generateCircuitFromSpec({
    actuators: [{ label: 'A', throttles: false }, { label: 'B', throttles: false }],
    sequence: ['A+B+', 'A-B-'],
    controlMethod: 'electro-pneumatic-step-chain',
  });
  const parMismatch = verifyCircuitSequence(parDoc, {
    expectedSequence: ['A+B+', 'A+B+'],
    inputs: [{ label: 'S1', action: 'press', atMs: 100, durationMs: 150 }],
    durationMs: 4000,
  });
  assert.equal(parMismatch.passed, false);
  assert.equal(parMismatch.mismatchIndex, 1);
  assert.ok(
    parMismatch.failureSummary?.includes('observed "A-,B-"') ||
      parMismatch.failureSummary?.includes('observed "B-,A-"'),
    `Expected failure summary to slice true observed tokens at cursor 2, got: ${parMismatch.failureSummary}`,
  );
});

test('Adversarial regression: closed throttle blocks static pressure, flow_control_one_way honors free-flow direction', () => {
  const closedDoc: CircuitDocument = {
    schemaVersion: '1.0',
    metadata: { title: 'Closed Throttle', fluidsimVersion: '4.5', format: 'fsim-ir-json', sheetWidthMm: 297, sheetHeightMm: 210 },
    components: [
      { id: 'SRC', type: 'air_source', params: { pressureBar: 6 } },
      { id: 'TH', type: 'throttle_valve', params: { openingPct: 0 } },
      { id: 'G_TH', type: 'pressure_gauge', label: 'P_TH', params: {} },
      { id: 'FC_FWD', type: 'flow_control_one_way', params: { openingPct: 0, freeFlowDirection: '1_to_2' } },
      { id: 'G_FWD', type: 'pressure_gauge', label: 'P_FWD', params: {} },
      { id: 'FC_REV', type: 'flow_control_one_way', params: { openingPct: 0, freeFlowDirection: '2_to_1' } },
      { id: 'G_REV', type: 'pressure_gauge', label: 'P_REV', params: {} },
    ],
    connections: [
      { id: 'E1', from: { componentId: 'SRC', port: '1' }, to: { componentId: 'TH', port: '1' }, domain: 'pneumatic' },
      { id: 'E2', from: { componentId: 'TH', port: '2' }, to: { componentId: 'G_TH', port: '1' }, domain: 'pneumatic' },
      { id: 'E3', from: { componentId: 'SRC', port: '1' }, to: { componentId: 'FC_FWD', port: '1' }, domain: 'pneumatic' },
      { id: 'E4', from: { componentId: 'FC_FWD', port: '2' }, to: { componentId: 'G_FWD', port: '1' }, domain: 'pneumatic' },
      { id: 'E5', from: { componentId: 'SRC', port: '1' }, to: { componentId: 'FC_REV', port: '1' }, domain: 'pneumatic' },
      { id: 'E6', from: { componentId: 'FC_REV', port: '2' }, to: { componentId: 'G_REV', port: '1' }, domain: 'pneumatic' },
    ],
  };
  const sim = simulateCircuit(closedDoc, { durationMs: 50, stepMs: 10 });
  assert.equal(sim.finalState.gauges?.G_TH.pressureBar, 0, 'Closed throttle_valve must block static pressure');
  assert.equal(sim.finalState.gauges?.G_FWD.pressureBar, 6, 'One-way flow control free direction (1->2) must pass pressure even at openingPct=0');
  assert.equal(sim.finalState.gauges?.G_REV.pressureBar, 0, 'One-way flow control throttled direction (1->2 when free is 2->1) must block at openingPct=0');
});

test('Adversarial regression: gravity/friction stall emits diagnostic, swivel_drive models torque, right detent toggles', () => {
  // 1. Gravity + static friction stall with externalLoadN=0 MUST emit ACTUATOR_STALLED_OVERLOAD
  const frictionDoc = baseDoubleActingDoc({ externalLoadN: 0, movingMassKg: 50, mountingAngleDeg: 90, staticFriction: 2.0 });
  const frictionSim = simulateCircuit(frictionDoc, {
    durationMs: 400,
    stepMs: 10,
    inputs: [{ label: 'S1', action: 'hold', atMs: 20 }],
  });
  assert.ok(
    frictionSim.diagnostics.some((d) => d.code === 'ACTUATOR_STALLED_OVERLOAD'),
    'Expected ACTUATOR_STALLED_OVERLOAD when stalled by gravity + staticFriction',
  );

  // 2. swivel_drive respects torqueNm & externalLoadNm
  const makeSwivelDoc = (externalLoadNm: number): CircuitDocument => ({
    schemaVersion: '1.0',
    metadata: { title: 'Swivel Torque', fluidsimVersion: '4.5', format: 'fsim-ir-json', sheetWidthMm: 297, sheetHeightMm: 210 },
    components: [
      { id: 'SRC', type: 'air_source', params: { pressureBar: 6 } },
      { id: 'V1', type: 'valve_5_2', label: 'V1', params: {}, leftActuation: { type: 'spring' }, rightActuation: { type: 'detent', label: 'D2' } },
      { id: 'EX3', type: 'exhaust_silencer', params: {} },
      { id: 'EX5', type: 'exhaust_silencer', params: {} },
      { id: 'SW1', type: 'swivel_drive', label: 'R', params: { maxAngleDeg: 180, torqueNm: 4, externalLoadNm } },
    ],
    connections: [
      { id: 'E1', from: { componentId: 'SRC', port: '1' }, to: { componentId: 'V1', port: '1' }, domain: 'pneumatic' },
      { id: 'E2', from: { componentId: 'V1', port: '2' }, to: { componentId: 'SW1', port: 'A' }, domain: 'pneumatic' },
      { id: 'E3', from: { componentId: 'V1', port: '4' }, to: { componentId: 'SW1', port: 'B' }, domain: 'pneumatic' },
      { id: 'E4', from: { componentId: 'V1', port: '3' }, to: { componentId: 'EX3', port: '1' }, domain: 'pneumatic' },
      { id: 'E5', from: { componentId: 'V1', port: '5' }, to: { componentId: 'EX5', port: '1' }, domain: 'pneumatic' },
    ],
  });
  // Right-side detent D2 toggled via input should latch valve V1 to 'right' and rotate SW1
  const swOk = simulateCircuit(makeSwivelDoc(1), {
    durationMs: 1200,
    stepMs: 10,
    inputs: [{ label: 'D2', action: 'press', atMs: 50, durationMs: 50 }],
  });
  assert.equal(swOk.finalState.valves.V1.state, 'right', 'Right-side detent toggle must latch valve to right');
  assert.ok(swOk.finalState.cylinders.SW1.positionMm >= 179, 'Swivel drive should rotate to 180 deg under 1 Nm load');

  const swStalled = simulateCircuit(makeSwivelDoc(10), {
    durationMs: 400,
    stepMs: 10,
    inputs: [{ label: 'D2', action: 'press', atMs: 20, durationMs: 50 }],
  });
  assert.equal(swStalled.finalState.cylinders.SW1.positionMm, 0, 'Swivel drive must stall when externalLoadNm > torqueNm');
  assert.ok(
    swStalled.diagnostics.some((d) => d.code === 'ACTUATOR_STALLED_OVERLOAD'),
    'Expected ACTUATOR_STALLED_OVERLOAD on overloaded swivel_drive',
  );
});

test('Adversarial regression: malformed snapshot/overrides throw EngineeringError, totalTicks exact, inverted marker window rejected', async () => {
  const { EngineeringError } = await import('../contracts/errors');
  const { runWritePreflight } = await import('../authoring/writePreflight');
  const doc = baseDoubleActingDoc();

  assert.throws(
    () => simulateCircuit(doc, { initialSnapshot: { nextTick: 0 } as never }),
    (err: unknown) => err instanceof EngineeringError && err.code === 'INVALID_SIM_SNAPSHOT',
  );
  assert.throws(
    () => simulateCircuit(doc, { initialStateOverrides: { cylinderPositionsMm: { A: -5 } } }),
    (err: unknown) => err instanceof EngineeringError && err.code === 'INVALID_INITIAL_STATE_OVERRIDES',
  );

  // Exact totalTicks on fresh (0..10 = 11 ticks) vs resumed (11..20 = 10 ticks)
  const fresh = simulateCircuit(doc, { durationMs: 100, stepMs: 10, includeSnapshot: true });
  assert.equal(fresh.totalTicks, 11);
  const resumed = simulateCircuit(doc, { durationMs: 100, stepMs: 10, initialSnapshot: fresh.snapshot });
  assert.equal(resumed.totalTicks, 10);

  // Inverted distance-rule window beginMm > endMm rejected by validator & preflight
  const badDoc = baseDoubleActingDoc();
  badDoc.components.find((c) => c.id === 'C1')!.distanceRule = [{ label: 'a_bad', positionMm: 50, beginMm: 80, endMm: 20 }];
  const val = validateCircuitStatic(badDoc);
  assert.equal(val.valid, false);
  assert.ok(val.findings.some((f) => f.code === 'INVALID_DISTANCE_RULE_WINDOW'));
  assert.throws(
    () =>
      runWritePreflight(baseDoubleActingDoc(), [
        { op: 'set_distance_rule', componentId: 'C1', markers: [{ label: 'a_bad', positionMm: 50, beginMm: 80, endMm: 20 }] },
      ]),
    (err: unknown) => err instanceof EngineeringError && err.code === 'PREFLIGHT_INVALID_MARKER_WINDOW',
  );
});
