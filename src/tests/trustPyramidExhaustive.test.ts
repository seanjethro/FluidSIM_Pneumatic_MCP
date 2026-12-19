import test from 'node:test';
import assert from 'node:assert/strict';
import type { CircuitDocument, MirrorMode } from '../contracts/circuit';
import { serializeCircuitDocument } from '../codec/ctSerializer';
import { decodeCtContainer } from '../codec/ctBinaryCodec';
import { verifyCtValveSolverInvariants } from '../codec/ctValveCompiler';
import { verifyCtVisualLayoutInvariants } from '../codec/ctTextCompiler';
import { generateCircuitFromSpec } from '../authoring/specGenerator';
import { renderCircuitToSvg } from '../codec/ctSvgRenderer';
import { autoLayoutCircuit } from '../authoring/layoutRouter';

const ROTATIONS: readonly (0 | 90 | 180 | 270)[] = [0, 90, 180, 270];
const MIRRORS: readonly MirrorMode[] = ['none', 'horizontal', 'vertical', 'both'];

function buildMinimalValveCircuit(
  valveType: 'valve_2_2' | 'valve_3_2' | 'valve_4_2' | 'valve_5_2' | 'valve_5_3',
  opts: {
    rotationDeg: 0 | 90 | 180 | 270;
    mirror: MirrorMode;
    centerType?: 'closed' | 'exhausted' | 'pressurized';
    leftType: 'solenoid' | 'pneumatic_pilot' | 'pushbutton' | 'detent' | 'roller';
    rightType: 'spring' | 'pneumatic_spring' | 'pneumatic_pilot' | 'solenoid';
  },
): CircuitDocument {
  const isTwoWay = valveType === 'valve_2_2';
  const isThreeWay = valveType === 'valve_3_2';
  const isFiveWay = valveType === 'valve_5_2' || valveType === 'valve_5_3';

  const leftPilot = isTwoWay || isThreeWay ? '12' : '14';
  const rightPilot = isTwoWay || isThreeWay ? '10' : '12';

  const portTerminators: Record<string, 'exhaust_silencer' | 'blind_plug'> = {};
  if (isThreeWay) portTerminators['3'] = 'exhaust_silencer';
  if (valveType === 'valve_4_2') portTerminators['3'] = 'exhaust_silencer';
  if (isFiveWay) {
    portTerminators['3'] = 'exhaust_silencer';
    portTerminators['5'] = 'exhaust_silencer';
  }

  const components: CircuitDocument['components'] = [
    { id: 'SRC', type: 'air_source', params: { pressureBar: 6 } },
    {
      id: 'V1',
      type: valveType,
      label: 'V1',
      rotationDeg: opts.rotationDeg,
      mirror: opts.mirror,
      params: {
        ...(valveType === 'valve_5_3' ? { centerType: opts.centerType ?? 'closed' } : {}),
        ...(isTwoWay || isThreeWay ? { normalState: 'NC' } : {}),
      },
      leftActuation: {
        type: opts.leftType,
        ...(opts.leftType === 'solenoid' ? { label: 'Y1' } : {}),
        ...(opts.leftType === 'roller' ? { label: 'a0' } : {}),
        ...(opts.leftType === 'pushbutton' || opts.leftType === 'detent' ? { label: 'S1' } : {}),
      },
      rightActuation: {
        type: opts.rightType,
        ...(opts.rightType === 'solenoid' ? { label: 'Y2' } : {}),
      },
      ...(Object.keys(portTerminators).length > 0 ? { portTerminators } : {}),
    },
    isTwoWay || isThreeWay
      ? {
          id: 'C1',
          type: 'cylinder_single_acting',
          label: 'A',
          params: { strokeMm: 50 },
          ...(opts.leftType === 'roller' ? { distanceRule: [{ label: 'a0', positionMm: 0 }] } : {}),
        }
      : {
          id: 'C1',
          type: 'cylinder_double_acting',
          label: 'A',
          params: { strokeMm: 100 },
          ...(opts.leftType === 'roller' ? { distanceRule: [{ label: 'a0', positionMm: 0 }] } : {}),
        },
  ];

  const connections: CircuitDocument['connections'] = [
    { id: 'E1', from: { componentId: 'SRC', port: '1' }, to: { componentId: 'V1', port: '1' }, domain: 'pneumatic' },
  ];

  if (isTwoWay || isThreeWay) {
    connections.push({ id: 'E2', from: { componentId: 'V1', port: '2' }, to: { componentId: 'C1', port: 'A' }, domain: 'pneumatic' });
  } else {
    connections.push({ id: 'E2', from: { componentId: 'V1', port: '4' }, to: { componentId: 'C1', port: 'A' }, domain: 'pneumatic' });
    connections.push({ id: 'E3', from: { componentId: 'V1', port: '2' }, to: { componentId: 'C1', port: 'B' }, domain: 'pneumatic' });
  }

  // Wire pilot lines if pneumatic_pilot actuation is selected
  if (opts.leftType === 'pneumatic_pilot') {
    components.push({
      id: 'PL',
      type: 'valve_3_2',
      label: 'S_L',
      params: { normalState: 'NC' },
      leftActuation: { type: 'pushbutton', label: 'S_L' },
      rightActuation: { type: 'spring' },
      portTerminators: { '3': 'exhaust_silencer' },
    });
    connections.push({ id: 'EPL1', from: { componentId: 'SRC', port: '1' }, to: { componentId: 'PL', port: '1' }, domain: 'pneumatic' });
    connections.push({ id: 'EPL2', from: { componentId: 'PL', port: '2' }, to: { componentId: 'V1', port: leftPilot }, domain: 'pneumatic' });
  }
  if (opts.rightType === 'pneumatic_pilot') {
    components.push({
      id: 'PR',
      type: 'valve_3_2',
      label: 'S_R',
      params: { normalState: 'NC' },
      leftActuation: { type: 'pushbutton', label: 'S_R' },
      rightActuation: { type: 'spring' },
      portTerminators: { '3': 'exhaust_silencer' },
    });
    connections.push({ id: 'EPR1', from: { componentId: 'SRC', port: '1' }, to: { componentId: 'PR', port: '1' }, domain: 'pneumatic' });
    connections.push({ id: 'EPR2', from: { componentId: 'PR', port: '2' }, to: { componentId: 'V1', port: rightPilot }, domain: 'pneumatic' });
  }

  return autoLayoutCircuit({
    schemaVersion: '2.0',
    metadata: {
      title: `Exhaustive ${valveType}`,
      fluidsimVersion: '4.5',
      format: 'fluidsim-4.5-ct',
      sheetWidthMm: 297,
      sheetHeightMm: 210,
      allowExternalElectricalSheet: true,
    },
    components,
    connections,
  });
}

test('Trust Pyramid Gate 3: exhaustive valve family × D4 orientation matrix passes F9 solver & single-wire invariants', () => {
  const configs: Array<{
    valveType: 'valve_2_2' | 'valve_3_2' | 'valve_4_2' | 'valve_5_2' | 'valve_5_3';
    centerType?: 'closed' | 'exhausted' | 'pressurized';
    leftType: 'solenoid' | 'pneumatic_pilot' | 'pushbutton' | 'detent' | 'roller';
    rightType: 'spring' | 'pneumatic_spring' | 'pneumatic_pilot' | 'solenoid';
  }> = [
    { valveType: 'valve_2_2', leftType: 'solenoid', rightType: 'spring' },
    { valveType: 'valve_3_2', leftType: 'pushbutton', rightType: 'spring' },
    { valveType: 'valve_3_2', leftType: 'roller', rightType: 'spring' },
    { valveType: 'valve_3_2', leftType: 'detent', rightType: 'spring' },
    { valveType: 'valve_4_2', leftType: 'solenoid', rightType: 'spring' },
    { valveType: 'valve_5_2', leftType: 'solenoid', rightType: 'solenoid' },
    { valveType: 'valve_5_2', leftType: 'pneumatic_pilot', rightType: 'pneumatic_pilot' },
    { valveType: 'valve_5_2', leftType: 'pneumatic_pilot', rightType: 'pneumatic_spring' },
    { valveType: 'valve_5_3', centerType: 'closed', leftType: 'solenoid', rightType: 'solenoid' },
    { valveType: 'valve_5_3', centerType: 'exhausted', leftType: 'solenoid', rightType: 'solenoid' },
    { valveType: 'valve_5_3', centerType: 'pressurized', leftType: 'solenoid', rightType: 'solenoid' },
  ];

  let checked = 0;
  for (const cfg of configs) {
    for (const rotationDeg of ROTATIONS) {
      for (const mirror of MIRRORS) {
        const doc = buildMinimalValveCircuit(cfg.valveType, {
          rotationDeg,
          mirror,
          centerType: cfg.centerType,
          leftType: cfg.leftType,
          rightType: cfg.rightType,
        });
        const ctBytes = serializeCircuitDocument(doc, { format: 'fluidsim-4.5-ct' });
        const decoded = decodeCtContainer(ctBytes, `${cfg.valveType}-${rotationDeg}-${mirror}.ct`);

        const f9 = verifyCtValveSolverInvariants(decoded.ctBody);
        assert.equal(
          f9.ok,
          true,
          `${cfg.valveType}(${cfg.centerType ?? ''},${cfg.leftType}/${cfg.rightType}) rot=${rotationDeg} mirror=${mirror} failed F9: ${JSON.stringify(f9.valveErrors)} ${JSON.stringify(f9.junctionErrors)}`,
        );

        const vis = verifyCtVisualLayoutInvariants(decoded.ctBody, decoded.trailerText, {
          sheetWidthMm: 297,
          sheetHeightMm: 210,
        });
        assert.equal(
          vis.ok,
          true,
          `${cfg.valveType} rot=${rotationDeg} mirror=${mirror} failed visual/single-wire gate: formatErrors=${JSON.stringify(vis.formatErrors)} missingSymbols=${JSON.stringify(vis.missingSymbols)} wireErrs=${JSON.stringify(vis.wireGeometry)}`,
        );
        checked++;
      }
    }
  }

  assert.equal(checked, configs.length * 16);
});

test('Trust Pyramid Gate 3: generated multi-actuator topologies pass F9 solver, single-wire gates, and zero overlaps', () => {
  const specs = [
    {
      name: 'ep-aa',
      actuators: [{ label: 'A', strokeMm: 100 }],
      sequence: ['A+', 'A-'],
      controlMethod: 'electro-pneumatic-step-chain' as const,
      includeEStop: true,
    },
    {
      name: 'ep-abba',
      actuators: [{ label: 'A', strokeMm: 100 }, { label: 'B', strokeMm: 100 }],
      sequence: ['A+', 'B+', 'B-', 'A-'],
      controlMethod: 'electro-pneumatic-step-chain' as const,
      includeEStop: true,
    },
    {
      name: 'ep-simul',
      actuators: [{ label: 'A', strokeMm: 100 }, { label: 'B', strokeMm: 100 }],
      sequence: ['A+B+', 'A-B-'],
      controlMethod: 'electro-pneumatic-step-chain' as const,
      includeEStop: false,
    },
    {
      name: 'ep-dwell',
      actuators: [{ label: 'A', strokeMm: 100 }],
      sequence: ['A+', 'WAIT:300ms', 'A-'],
      controlMethod: 'electro-pneumatic-step-chain' as const,
      includeEStop: false,
    },
    {
      name: 'cascade-abba',
      actuators: [{ label: 'A', strokeMm: 100 }, { label: 'B', strokeMm: 100 }],
      sequence: ['A+', 'B+', 'B-', 'A-'],
      controlMethod: 'pneumatic-cascade' as const,
      includeEStop: true,
    },
    {
      name: 'latch-a',
      actuators: [{ label: 'A', strokeMm: 100 }],
      sequence: ['A+'],
      controlMethod: 'electro-pneumatic-latch' as const,
      includeEStop: false,
    },
  ];

  for (const spec of specs) {
    const doc = generateCircuitFromSpec(spec);
    const ctBytes = serializeCircuitDocument(doc, { format: 'fluidsim-4.5-ct' });
    const decoded = decodeCtContainer(ctBytes, `${spec.name}.ct`);

    const f9 = verifyCtValveSolverInvariants(decoded.ctBody);
    assert.equal(f9.ok, true, `${spec.name} failed F9: ${JSON.stringify(f9.valveErrors)} ${JSON.stringify(f9.junctionErrors)}`);

    const vis = verifyCtVisualLayoutInvariants(decoded.ctBody, decoded.trailerText, {
      sheetWidthMm: doc.metadata.sheetWidthMm,
      sheetHeightMm: doc.metadata.sheetHeightMm,
    });
    assert.equal(
      vis.ok,
      true,
      `${spec.name} failed visual/single-wire gate: formatErrors=${JSON.stringify(vis.formatErrors)} overlaps=${JSON.stringify(vis.overlaps)} missingSymbols=${JSON.stringify(vis.missingSymbols)}`,
    );

    const svg = renderCircuitToSvg(doc);
    assert.equal(svg.diagnostics.componentOverlaps, 0, `${spec.name} has component overlaps`);
    assert.equal(svg.diagnostics.outOfBoundsCount, 0, `${spec.name} has out-of-bounds components`);
    assert.equal(
      svg.diagnostics.wireThroughComponent,
      0,
      `${spec.name} has ${svg.diagnostics.wireThroughComponent} wire-through-component collision(s): ${JSON.stringify(svg.diagnostics.details?.slice(0, 5))}`,
    );
    assert.equal(svg.diagnostics.visualLayoutOk, true, `${spec.name} failed SVG visualLayoutOk`);
  }
});
