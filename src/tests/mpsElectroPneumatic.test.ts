import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkspaceGuard } from '../safety/workspaceGuard';
import { handleCircuitBuild } from '../mcp/tools/authorTools';
import { handleCircuitGetLabelMap, handleCircuitRenderSvg } from '../mcp/tools/readTools';
import { decodeCtContainer } from '../codec/ctBinaryCodec';
import { parseCtBodyAst } from '../codec/ctAst';
import { verifyCtVisualLayoutInvariants } from '../codec/ctInvariants';
import { parseCircuitBuffer } from '../codec/ctParser';
import { simulateCircuit } from '../simulator/simulator';

function createTempMcpCtx(prefix: string) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const guard = new WorkspaceGuard({ workspaceRoot: workspace });
  const ctx = {
    guard,
    accessMode: 'authoring' as const,
    maxPayloadBytes: 262_144,
    repoRoot: process.cwd(),
    serverVersion: '3.0.0',
  };
  return { workspace, ctx };
}

/**
 * Guards against FluidSIM 4.5's F9 parameter-solver crash (0xC0000005) on single-segment
 * polylines attached to PTriconnection/port objects by verifying every non-trivial straight
 * wire emits at least two `L` segments (collinear midpoint split).
 */
function assertNoSingleSegmentNonTrivialWires(ctBody: string): void {
  const ast = parseCtBodyAst(ctBody);
  for (const obj of ast.objects) {
    const lLines = obj.props.map((p) => p.trim()).filter((p) => p.startsWith('L '));
    if (lLines.length !== 1) continue;
    const m = /^L\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)$/.exec(lLines[0]);
    if (!m) continue;
    const dx1 = Number(m[1]);
    const dy1 = Number(m[2]);
    const dx2 = Number(m[3]);
    const dy2 = Number(m[4]);
    const manhattan = Math.abs(dx2 - dx1 + 10240) + Math.abs(dy2 - dy1 + 10240);
    assert.ok(
      manhattan <= 4,
      `Object ${obj.cls}#O${obj.objId} emitted a non-trivial single-segment polyline (${lLines[0]}, span=${manhattan})`,
    );
  }
}

test('Detent switches and changeover pushbuttons validate cleanly and simulate latching/momentary transitions', () => {
  const { workspace, ctx } = createTempMcpCtx('fsim-mps-switches-');
  try {
    const built = handleCircuitBuild(ctx, {
      path: 'detent_and_changeover.ct',
      title: 'Detent and Changeover Switch Regression',
      sheetSize: 'DIN_A4_PORTRAIT',
      sheetDomain: 'electrical-only',
      overwrite: true,
      components: [
        { id: 'PWR_24', type: 'power_24v', label: '+24V', paramsJson: '{"voltageV":24}' },
        { id: 'PWR_0', type: 'power_0v', label: '0V' },
        { id: 'SW_NO', type: 'switch_detent_no', label: '-Y0', group: 'r1' },
        { id: 'K_NO', type: 'relay_coil', label: 'K_NO', group: 'r1' },
        { id: 'H_NO', type: 'indicator_lamp', label: 'H_NO', paramsJson: '{"color":"green"}', group: 'r1b' },
        { id: 'C_NO', type: 'relay_contact_no', label: 'K_NO', group: 'r1b' },
        { id: 'SW_NC', type: 'switch_detent_nc', label: '-S_NC', group: 'r2' },
        { id: 'H_NC', type: 'indicator_lamp', label: 'H_NC', paramsJson: '{"color":"yellow"}', group: 'r2' },
        { id: 'SW_CO', type: 'switch_detent_changeover', label: '-S_CO', group: 'r3' },
        { id: 'H_CO_NC', type: 'indicator_lamp', label: 'H_CO_NC', paramsJson: '{"color":"yellow"}', group: 'r3' },
        { id: 'H_CO_NO', type: 'indicator_lamp', label: 'H_CO_NO', paramsJson: '{"color":"green"}', group: 'r3' },
        { id: 'PB_CO', type: 'pushbutton_changeover', label: '-PB_CO', group: 'r4' },
        { id: 'H_PB_NC', type: 'indicator_lamp', label: 'H_PB_NC', paramsJson: '{"color":"yellow"}', group: 'r4' },
        { id: 'H_PB_NO', type: 'indicator_lamp', label: 'H_PB_NO', paramsJson: '{"color":"green"}', group: 'r4' },
      ],
      nets: [
        {
          id: 'N24',
          domain: 'electrical',
          endpoints: [
            { componentId: 'PWR_24', port: 'OUT' },
            { componentId: 'SW_NO', port: '3' },
            { componentId: 'C_NO', port: '13' },
            { componentId: 'SW_NC', port: '1' },
            { componentId: 'SW_CO', port: '1' },
            { componentId: 'PB_CO', port: '1' },
          ],
        },
        {
          id: 'N0',
          domain: 'electrical',
          endpoints: [
            { componentId: 'PWR_0', port: 'IN' },
            { componentId: 'K_NO', port: 'A2' },
            { componentId: 'H_NO', port: 'X2' },
            { componentId: 'H_NC', port: 'X2' },
            { componentId: 'H_CO_NC', port: 'X2' },
            { componentId: 'H_CO_NO', port: 'X2' },
            { componentId: 'H_PB_NC', port: 'X2' },
            { componentId: 'H_PB_NO', port: 'X2' },
          ],
        },
        { id: 'NR1', domain: 'electrical', endpoints: [{ componentId: 'SW_NO', port: '4' }, { componentId: 'K_NO', port: 'A1' }] },
        { id: 'NR1B', domain: 'electrical', endpoints: [{ componentId: 'C_NO', port: '14' }, { componentId: 'H_NO', port: 'X1' }] },
        { id: 'NR2', domain: 'electrical', endpoints: [{ componentId: 'SW_NC', port: '2' }, { componentId: 'H_NC', port: 'X1' }] },
        { id: 'NR3A', domain: 'electrical', endpoints: [{ componentId: 'SW_CO', port: '2' }, { componentId: 'H_CO_NC', port: 'X1' }] },
        { id: 'NR3B', domain: 'electrical', endpoints: [{ componentId: 'SW_CO', port: '4' }, { componentId: 'H_CO_NO', port: 'X1' }] },
        { id: 'NR4A', domain: 'electrical', endpoints: [{ componentId: 'PB_CO', port: '2' }, { componentId: 'H_PB_NC', port: 'X1' }] },
        { id: 'NR4B', domain: 'electrical', endpoints: [{ componentId: 'PB_CO', port: '4' }, { componentId: 'H_PB_NO', port: 'X1' }] },
      ],
    });

    assert.equal(built.postconditionPassed, true);
    assert.equal(built.validation.valid, true, JSON.stringify(built.validation.findings));
    assert.equal(built.validation.errorCount, 0);
    assert.equal(built.validation.warningCount, 0);

    const ctBytes = fs.readFileSync(path.join(workspace, 'detent_and_changeover.ct'));
    const { document: reparsed } = parseCircuitBuffer(ctBytes, 'detent_and_changeover.ct');

    const switchInputs = [
      { label: '-Y0', action: 'press' as const, atMs: 75 },
      { label: '-S_NC', action: 'press' as const, atMs: 75 },
      { label: '-S_CO', action: 'press' as const, atMs: 75 },
      { label: '-PB_CO', action: 'press' as const, atMs: 75, durationMs: 200 },
      { label: '-Y0', action: 'press' as const, atMs: 300 },
      { label: '-S_NC', action: 'press' as const, atMs: 300 },
      { label: '-S_CO', action: 'press' as const, atMs: 300 },
    ];

    // Phase A: Initial idle state (ticks 0..2 -> t=0..50ms)
    const s0 = simulateCircuit(reparsed, { durationMs: 50, stepMs: 25, includeSnapshot: true });
    assert.equal(
      s0.diagnostics.filter((d) => d.code === 'SIMULATION_PARTIAL_NATIVE_COMPONENT').length,
      0,
      JSON.stringify(s0.diagnostics),
    );
    assert.equal(s0.finalState.lamps.H_NO.lit, false);
    assert.equal(s0.finalState.lamps.H_NC.lit, true);
    assert.equal(s0.finalState.lamps.H_CO_NC.lit, true);
    assert.equal(s0.finalState.lamps.H_CO_NO.lit, false);
    assert.equal(s0.finalState.lamps.H_PB_NC.lit, true);
    assert.equal(s0.finalState.lamps.H_PB_NO.lit, false);

    // Phase B: Toggle detent switches (single 'press' latches them) & hold PB_CO (t=75..225ms)
    const s1 = simulateCircuit(reparsed, {
      durationMs: 175,
      stepMs: 25,
      includeSnapshot: true,
      initialSnapshot: s0.snapshot,
      inputs: switchInputs,
    });
    assert.equal(s1.diagnostics.length, 0);
    assert.equal(s1.finalState.lamps.H_NO.lit, true, 'switch_detent_no should stay latched');
    assert.equal(s1.finalState.lamps.H_NC.lit, false, 'switch_detent_nc should stay latched open');
    assert.equal(s1.finalState.lamps.H_CO_NC.lit, false);
    assert.equal(s1.finalState.lamps.H_CO_NO.lit, true);
    assert.equal(s1.finalState.lamps.H_PB_NC.lit, false);
    assert.equal(s1.finalState.lamps.H_PB_NO.lit, true);

    // Phase C: PB_CO auto-releases at t=275ms & second press at t=300ms toggles detents back (t=250..425ms)
    const s2 = simulateCircuit(reparsed, {
      durationMs: 200,
      stepMs: 25,
      initialSnapshot: s1.snapshot,
      inputs: switchInputs,
    });
    assert.equal(s2.diagnostics.length, 0);
    assert.equal(s2.finalState.lamps.H_NO.lit, false);
    assert.equal(s2.finalState.lamps.H_NC.lit, true);
    assert.equal(s2.finalState.lamps.H_CO_NC.lit, true);
    assert.equal(s2.finalState.lamps.H_CO_NO.lit, false);
    assert.equal(s2.finalState.lamps.H_PB_NC.lit, true, 'pushbutton_changeover should return on release');
    assert.equal(s2.finalState.lamps.H_PB_NO.lit, false);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('PEW + 3-pin ELW coupling, EX3 port terminator, and CylDGPPAB CP_0M rodless cylinder roundtrip cleanly', () => {
  const { workspace, ctx } = createTempMcpCtx('fsim-mps-pew-elw-');
  try {
    const built = handleCircuitBuild(ctx, {
      path: 'pew_elw_rodless.ct',
      title: 'PEW ELW and Rodless Cylinder Verification',
      sheetSize: 'DIN_A3_LANDSCAPE',
      sheetDomain: 'mixed',
      overwrite: true,
      components: [
        { id: 'SRC', type: 'air_source', label: 'P', paramsJson: '{"pressureBar":6,"maxFlowLMin":800}', group: 'vac' },
        {
          id: 'V_VAC',
          type: 'valve_3_2',
          label: '-2V1',
          paramsJson: '{"normalState":"NC","normallyOpen":false,"nominalFlowLMin":300}',
          leftActuation: { type: 'solenoid', label: '-2M1', manualOverride: true, internalPilot: true },
          rightActuation: { type: 'pneumatic_spring' },
          portTerminators: [{ port: '3', terminator: 'exhaust_silencer' }],
          group: 'vac',
        },
        {
          id: 'VENT',
          type: 'vacuum_suction_nozzle',
          label: '-2Z1',
          mirror: 'horizontal',
          paramsJson: '{"vacuumBar":-0.75,"minSupplyBar":2.5}',
          portTerminators: [{ port: '3', terminator: 'exhaust_silencer' }],
          group: 'vac',
        },
        {
          id: 'PEW_2B1',
          type: 'pressure_switch_pew',
          label: '-2B1',
          paramsJson: '{"pressureBar":0.3,"hysteresisBar":0.05,"triggerMode":"above"}',
          portTerminators: [{ port: 'P1', terminator: 'exhaust_silencer' }],
          group: 'vac',
        },
        { id: 'CUP', type: 'vacuum_sucker', label: '-2A1', paramsJson: '{"gripThresholdBar":-0.3}', group: 'vac' },
        {
          id: 'V_RODLESS',
          type: 'valve_5_2',
          label: '-1V1',
          paramsJson: '{"initialState":"right","nominalFlowLMin":400}',
          leftActuation: { type: 'solenoid', label: '-1M1', manualOverride: true, internalPilot: true },
          rightActuation: { type: 'pneumatic_spring' },
          portTerminators: [
            { port: '5', terminator: 'exhaust_silencer' },
            { port: '3', terminator: 'exhaust_silencer' },
          ],
          group: 'rodless',
        },
        {
          id: 'CYL_RODLESS',
          type: 'cylinder_rodless',
          label: '-1A1',
          paramsJson: '{"strokeMm":150,"pistonDiameterMm":18,"initialPositionMm":0}',
          group: 'rodless',
        },
        { id: 'PWR_24', type: 'power_24v', label: '+24V', paramsJson: '{"voltageV":24}' },
        { id: 'PWR_0', type: 'power_0v', label: '0V' },
        { id: 'SW_VAC', type: 'switch_detent_no', label: '-Y1', group: 'e1' },
        { id: 'SOL_2M1', type: 'valve_solenoid', label: '-2M1', group: 'e1' },
        { id: 'SW_EXT', type: 'switch_detent_no', label: '-Y0', group: 'e2' },
        { id: 'SOL_1M1', type: 'valve_solenoid', label: '-1M1', group: 'e2' },
        { id: 'ELW_2B1', type: 'pressure_converter_pe', label: '-2B1', group: 'e3' },
        { id: 'H_2B1', type: 'indicator_lamp', label: 'H_2B1', paramsJson: '{"color":"blue"}', group: 'e3' },
      ],
      nets: [
        {
          id: 'NP_SUP',
          domain: 'pneumatic',
          endpoints: [
            { componentId: 'SRC', port: '1' },
            { componentId: 'V_VAC', port: '1' },
            { componentId: 'V_RODLESS', port: '1' },
          ],
        },
        { id: 'NP_VAC1', domain: 'pneumatic', endpoints: [{ componentId: 'V_VAC', port: '2' }, { componentId: 'VENT', port: '1' }] },
        {
          id: 'NP_VAC2',
          domain: 'pneumatic',
          endpoints: [
            { componentId: 'VENT', port: '1v' },
            { componentId: 'PEW_2B1', port: 'P2' },
            { componentId: 'CUP', port: '1v' },
          ],
        },
        { id: 'NP_R_A', domain: 'pneumatic', endpoints: [{ componentId: 'V_RODLESS', port: '4' }, { componentId: 'CYL_RODLESS', port: 'A' }] },
        { id: 'NP_R_B', domain: 'pneumatic', endpoints: [{ componentId: 'V_RODLESS', port: '2' }, { componentId: 'CYL_RODLESS', port: 'B' }] },
        {
          id: 'NE_24',
          domain: 'electrical',
          endpoints: [
            { componentId: 'PWR_24', port: 'OUT' },
            { componentId: 'SW_VAC', port: '3' },
            { componentId: 'SW_EXT', port: '3' },
            { componentId: 'ELW_2B1', port: '1' },
          ],
        },
        {
          id: 'NE_0',
          domain: 'electrical',
          endpoints: [
            { componentId: 'PWR_0', port: 'IN' },
            { componentId: 'SOL_2M1', port: 'A2' },
            { componentId: 'SOL_1M1', port: 'A2' },
            { componentId: 'ELW_2B1', port: '2' },
            { componentId: 'H_2B1', port: 'X2' },
          ],
        },
        { id: 'NE_1', domain: 'electrical', endpoints: [{ componentId: 'SW_VAC', port: '4' }, { componentId: 'SOL_2M1', port: 'A1' }] },
        { id: 'NE_2', domain: 'electrical', endpoints: [{ componentId: 'SW_EXT', port: '4' }, { componentId: 'SOL_1M1', port: 'A1' }] },
        { id: 'NE_3', domain: 'electrical', endpoints: [{ componentId: 'ELW_2B1', port: '3' }, { componentId: 'H_2B1', port: 'X1' }] },
      ],
    });

    assert.equal(built.postconditionPassed, true);
    assert.equal(built.validation.valid, true, JSON.stringify(built.validation.findings));

    const labelMap = handleCircuitGetLabelMap(ctx, { path: 'pew_elw_rodless.ct' });
    assert.equal(labelMap.brokenBindings.length, 0, JSON.stringify(labelMap.brokenBindings));

    const ctBytes = fs.readFileSync(path.join(workspace, 'pew_elw_rodless.ct'));
    const decoded = decodeCtContainer(ctBytes, 'pew_elw_rodless.ct');
    assert.ok(decoded.ctBody.includes('PEW '), 'Expected PEW class in .ct body');
    assert.ok(decoded.ctBody.includes('ELW '), 'Expected ELW class in .ct body');
    assert.ok(decoded.ctBody.includes('S EX3'), 'Expected exhaust_silencer S EX3 terminator preserved on PEW P1');
    assert.ok(decoded.ctBody.includes('CylDGPPAB '), 'Expected CylDGPPAB rodless cylinder class');
    assert.ok(decoded.ctBody.includes('S piston S CP_0M'), 'Expected CP_0M piston style on CylDGPPAB');
    assertNoSingleSegmentNonTrivialWires(decoded.ctBody);

    const { document: reparsed } = parseCircuitBuffer(ctBytes, 'pew_elw_rodless.ct');
    assert.equal(reparsed.components.find((c) => c.id === 'CYL_RODLESS')?.type, 'cylinder_rodless');
    assert.equal(reparsed.components.find((c) => c.id === 'ELW_2B1')?.type, 'pressure_converter_pe');

    const sim = simulateCircuit(reparsed, {
      durationMs: 400,
      stepMs: 25,
      inputs: [{ label: '-Y1', action: 'press', atMs: 50 }],
    });
    assert.equal(sim.diagnostics.length, 0, JSON.stringify(sim.diagnostics));
    assert.equal(sim.finalState.pressureSwitches?.PEW_2B1?.active, true, 'PEW -2B1 should trigger at >0.3 bar differential');
    assert.equal(sim.finalState.lamps.H_2B1.lit, true, 'ELW -2B1 pin 1->3 should close and light H_2B1');
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('Full Festo MPS-C Distributing Station (electro-pneumatic CPV10) passes layout invariants, .ct crash guard, and end-to-end simulation', () => {
  const { workspace, ctx } = createTempMcpCtx('fsim-mps-dist-ep-');
  try {
    const built = handleCircuitBuild(ctx, {
      path: 'distributing_station_ep.ct',
      title: 'Festo MPS-C Distributing Station (Electro-Pneumatic CPV10)',
      sheetSize: 'DIN_A3_LANDSCAPE',
      sheetDomain: 'mixed',
      overwrite: true,
      components: [
        { id: 'SRC_0Z0', type: 'air_source', label: 'P', paramsJson: '{"pressureBar":6,"maxFlowLMin":1000}', group: '00_supply' },
        { id: 'FRL_0V1', type: 'air_service_unit', label: '-0V1', paramsJson: '{"nominalPressureBar":6}', group: '00_supply' },
        { id: 'BUS_1', type: 'pneumatic_manifold', label: '1', paramsJson: '{"busRole":"supply"}', group: '00_supply' },
        {
          id: 'V_1V1',
          type: 'valve_5_2',
          label: '-1V1',
          paramsJson: '{"initialState":"right","nominalFlowLMin":400}',
          leftActuation: { type: 'solenoid', label: '-1M1', manualOverride: true, internalPilot: true },
          rightActuation: { type: 'pneumatic_spring' },
          portTerminators: [
            { port: '5', terminator: 'exhaust_silencer' },
            { port: '3', terminator: 'exhaust_silencer' },
          ],
          group: '01_ejecting',
          sectionLabel: '1: Ejecting Cylinder (-1A1)',
        },
        { id: 'TH_1V2', type: 'flow_control_one_way', label: '-1V2', rotationDeg: 180, paramsJson: '{"openingPct":60,"freeFlowDirection":"2_to_1"}', group: '01_ejecting' },
        { id: 'TH_1V3', type: 'flow_control_one_way', label: '-1V3', rotationDeg: 180, paramsJson: '{"openingPct":60,"freeFlowDirection":"2_to_1"}', group: '01_ejecting' },
        {
          id: 'CYL_1A1',
          type: 'cylinder_double_acting',
          label: '-1A1',
          paramsJson: '{"strokeMm":80,"pistonDiameterMm":8,"rodDiameterMm":4,"externalLoadN":0,"cushioning":true,"initialPositionMm":80}',
          distanceRule: [
            { label: '-1B1', positionMm: 0, toleranceMm: 2 },
            { label: '-1B2', positionMm: 80, toleranceMm: 2 },
          ],
          group: '01_ejecting',
        },
        {
          id: 'V_2M1',
          type: 'valve_2_2',
          label: '-2M1',
          paramsJson: '{"normalState":"NC","normallyOpen":false,"nominalFlowLMin":250}',
          leftActuation: { type: 'solenoid', label: '-2M1', manualOverride: true, internalPilot: true },
          rightActuation: { type: 'pneumatic_spring', springReturn: true },
          group: '02_vacuum',
          sectionLabel: '2: Vacuum Suction (-2A1)',
        },
        {
          id: 'V_2M2',
          type: 'valve_2_2',
          label: '-2M2',
          paramsJson: '{"normalState":"NC","normallyOpen":false,"nominalFlowLMin":250}',
          leftActuation: { type: 'solenoid', label: '-2M2', manualOverride: true, internalPilot: true },
          rightActuation: { type: 'pneumatic_spring' },
          group: '02_vacuum',
        },
        {
          id: 'VENT_2V1',
          type: 'vacuum_suction_nozzle',
          label: '-2V1',
          mirror: 'horizontal',
          paramsJson: '{"vacuumBar":-0.75,"minSupplyBar":2.5}',
          portTerminators: [{ port: '3', terminator: 'exhaust_silencer' }],
          group: '02_vacuum',
        },
        { id: 'CHK_2V2', type: 'check_valve_spring', label: '-2V2', rotationDeg: 180, paramsJson: '{"crackingPressureBar":0.1}', group: '02_vacuum' },
        { id: 'THR_2V3', type: 'flow_control_one_way', label: '-2V3', paramsJson: '{"openingPct":50,"freeFlowDirection":"1_to_2"}', group: '02_vacuum' },
        { id: 'FLT_2Z1', type: 'air_filter', label: '-2Z1', rotationDeg: 90, paramsJson: '{"nominalFlowLMin":500}', group: '02_vacuum' },
        { id: 'PEW_2B1', type: 'pressure_switch_pew', label: '-2B1', paramsJson: '{"pressureBar":0.3,"hysteresisBar":0.05,"triggerMode":"above"}', portTerminators: [{ port: 'P1', terminator: 'exhaust_silencer' }], group: '02_vacuum' },
        { id: 'CUP_2A1', type: 'vacuum_sucker', label: '-2A1', paramsJson: '{"gripThresholdBar":-0.3}', group: '02_vacuum' },
        {
          id: 'V_3M1',
          type: 'valve_3_2',
          label: '-3M1',
          paramsJson: '{"normalState":"NO","normallyOpen":true,"nominalFlowLMin":300}',
          leftActuation: { type: 'solenoid', label: '-3M1', manualOverride: true, internalPilot: true },
          rightActuation: { type: 'pneumatic_spring' },
          portTerminators: [{ port: '3', terminator: 'exhaust_silencer' }],
          group: '03_swivel',
          sectionLabel: '3: Swivel Drive (-3A1)',
        },
        {
          id: 'V_3M2',
          type: 'valve_3_2',
          label: '-3M2',
          paramsJson: '{"normalState":"NO","normallyOpen":true,"nominalFlowLMin":300}',
          leftActuation: { type: 'solenoid', label: '-3M2', manualOverride: true, internalPilot: true },
          rightActuation: { type: 'pneumatic_spring' },
          portTerminators: [{ port: '3', terminator: 'exhaust_silencer' }],
          group: '03_swivel',
        },
        { id: 'TH_3V2', type: 'flow_control_one_way', label: '-3V2', rotationDeg: 180, paramsJson: '{"openingPct":60,"freeFlowDirection":"2_to_1"}', group: '03_swivel' },
        { id: 'TH_3V3', type: 'flow_control_one_way', label: '-3V3', rotationDeg: 180, paramsJson: '{"openingPct":60,"freeFlowDirection":"2_to_1"}', group: '03_swivel' },
        {
          id: 'SWIVEL_3A1',
          type: 'swivel_drive',
          label: '-3A1',
          paramsJson: '{"maxAngleDeg":180,"initialAngleDeg":0,"torqueNm":5,"externalLoadNm":0}',
          distanceRule: [
            { label: '-3B1', positionMm: 0, toleranceMm: 2 },
            { label: '-3B2', positionMm: 180, toleranceMm: 2 },
          ],
          group: '03_swivel',
        },
        { id: 'PWR_24V', type: 'power_24v', label: '+24V', paramsJson: '{"voltageV":24}' },
        { id: 'PWR_0V', type: 'power_0v', label: '0V' },
        { id: 'PB_STOP', type: 'pushbutton_nc', label: '-S2' },
        { id: 'SW_Y0', type: 'switch_detent_no', label: '-Y0', group: 'e01_kf1' },
        { id: 'KF1', type: 'relay_coil', label: '-KF1', group: 'e01_kf1' },
        { id: 'SW_Y1', type: 'switch_detent_no', label: '-Y1', group: 'e02_kf2' },
        { id: 'K_ILK_KF3', type: 'relay_contact_nc', label: '-KF3', group: 'e02_kf2' },
        { id: 'KF2', type: 'relay_coil', label: '-KF2', group: 'e02_kf2' },
        { id: 'SW_Y2', type: 'switch_detent_no', label: '-Y2', group: 'e03_kf3' },
        { id: 'K_ILK_KF2', type: 'relay_contact_nc', label: '-KF2', group: 'e03_kf3' },
        { id: 'KF3', type: 'relay_coil', label: '-KF3', group: 'e03_kf3' },
        { id: 'SW_Y3', type: 'switch_detent_no', label: '-Y3', group: 'e04_kf4' },
        { id: 'K_ILK_KF5', type: 'relay_contact_nc', label: '-KF5', group: 'e04_kf4' },
        { id: 'KF4', type: 'relay_coil', label: '-KF4', group: 'e04_kf4' },
        { id: 'SW_Y4', type: 'switch_detent_no', label: '-Y4', group: 'e05_kf5' },
        { id: 'K_ILK_KF4', type: 'relay_contact_nc', label: '-KF4', group: 'e05_kf5' },
        { id: 'KF5', type: 'relay_coil', label: '-KF5', group: 'e05_kf5' },
        { id: 'K_KF1_SOL', type: 'relay_contact_no', label: '-KF1', group: 'e06_sol_1m1' },
        { id: 'SOL_1M1', type: 'valve_solenoid', label: '-1M1', group: 'e06_sol_1m1' },
        { id: 'K_KF2_SOL', type: 'relay_contact_no', label: '-KF2', group: 'e07_sol_2m1' },
        { id: 'SOL_2M1', type: 'valve_solenoid', label: '-2M1', group: 'e07_sol_2m1' },
        { id: 'K_KF3_SOL', type: 'relay_contact_no', label: '-KF3', group: 'e08_sol_2m2' },
        { id: 'SOL_2M2', type: 'valve_solenoid', label: '-2M2', group: 'e08_sol_2m2' },
        { id: 'K_KF4_SOL', type: 'relay_contact_no', label: '-KF4', group: 'e09_sol_3m1' },
        { id: 'SOL_3M1', type: 'valve_solenoid', label: '-3M1', group: 'e09_sol_3m1' },
        { id: 'K_KF5_SOL', type: 'relay_contact_no', label: '-KF5', group: 'e10_sol_3m2' },
        { id: 'SOL_3M2', type: 'valve_solenoid', label: '-3M2', group: 'e10_sol_3m2' },
        { id: 'SEN_1B1', type: 'limit_switch_no', label: '-1B1', group: 'e11_ind_1b1' },
        { id: 'H_1B1', type: 'indicator_lamp', label: 'H_1B1', paramsJson: '{"color":"yellow"}', group: 'e11_ind_1b1' },
        { id: 'SEN_1B2', type: 'limit_switch_no', label: '-1B2', group: 'e12_ind_1b2' },
        { id: 'H_1B2', type: 'indicator_lamp', label: 'H_1B2', paramsJson: '{"color":"green"}', group: 'e12_ind_1b2' },
        { id: 'SEN_2B1', type: 'pressure_converter_pe', label: '-2B1', group: 'e13_ind_2b1' },
        { id: 'H_2B1', type: 'indicator_lamp', label: 'H_2B1', paramsJson: '{"color":"blue"}', group: 'e13_ind_2b1' },
        { id: 'SEN_3B1', type: 'limit_switch_no', label: '-3B1', group: 'e14_ind_3b1' },
        { id: 'H_3B1', type: 'indicator_lamp', label: 'H_3B1', paramsJson: '{"color":"yellow"}', group: 'e14_ind_3b1' },
        { id: 'SEN_3B2', type: 'limit_switch_no', label: '-3B2', group: 'e15_ind_3b2' },
        { id: 'H_3B2', type: 'indicator_lamp', label: 'H_3B2', paramsJson: '{"color":"green"}', group: 'e15_ind_3b2' },
      ],
      nets: [
        { id: 'NP_SRC', domain: 'pneumatic', endpoints: [{ componentId: 'SRC_0Z0', port: '1' }, { componentId: 'FRL_0V1', port: '1' }] },
        { id: 'NP_SUP', domain: 'pneumatic', endpoints: [{ componentId: 'FRL_0V1', port: '2' }, { componentId: 'BUS_1', port: '1' }] },
        { id: 'NP_B1', domain: 'pneumatic', endpoints: [{ componentId: 'BUS_1', port: '2' }, { componentId: 'V_1V1', port: '1' }] },
        { id: 'NP_B2', domain: 'pneumatic', endpoints: [{ componentId: 'BUS_1', port: '3' }, { componentId: 'V_2M1', port: '1' }] },
        { id: 'NP_B3', domain: 'pneumatic', endpoints: [{ componentId: 'BUS_1', port: '4' }, { componentId: 'V_2M2', port: '1' }] },
        { id: 'NP_B4', domain: 'pneumatic', endpoints: [{ componentId: 'BUS_1', port: '5' }, { componentId: 'V_3M1', port: '1' }] },
        { id: 'NP_B5', domain: 'pneumatic', endpoints: [{ componentId: 'BUS_1', port: '6' }, { componentId: 'V_3M2', port: '1' }] },
        { id: 'NP_1A', domain: 'pneumatic', endpoints: [{ componentId: 'V_1V1', port: '2' }, { componentId: 'TH_1V2', port: '2' }] },
        { id: 'NP_1B', domain: 'pneumatic', endpoints: [{ componentId: 'TH_1V2', port: '1' }, { componentId: 'CYL_1A1', port: 'A' }] },
        { id: 'NP_1C', domain: 'pneumatic', endpoints: [{ componentId: 'V_1V1', port: '4' }, { componentId: 'TH_1V3', port: '2' }] },
        { id: 'NP_1D', domain: 'pneumatic', endpoints: [{ componentId: 'TH_1V3', port: '1' }, { componentId: 'CYL_1A1', port: 'B' }] },
        { id: 'NP_2A', domain: 'pneumatic', endpoints: [{ componentId: 'V_2M1', port: '2' }, { componentId: 'VENT_2V1', port: '1' }] },
        { id: 'NP_2B', domain: 'pneumatic', endpoints: [{ componentId: 'VENT_2V1', port: '1v' }, { componentId: 'CHK_2V2', port: '2' }] },
        { id: 'NP_2C', domain: 'pneumatic', endpoints: [{ componentId: 'V_2M2', port: '2' }, { componentId: 'THR_2V3', port: '1' }] },
        {
          id: 'NP_2_MIX',
          domain: 'pneumatic',
          endpoints: [
            { componentId: 'CHK_2V2', port: '1' },
            { componentId: 'THR_2V3', port: '2' },
            { componentId: 'FLT_2Z1', port: '1' },
          ],
        },
        {
          id: 'NP_2_SENS',
          domain: 'pneumatic',
          endpoints: [
            { componentId: 'FLT_2Z1', port: '2' },
            { componentId: 'PEW_2B1', port: 'P2' },
            { componentId: 'CUP_2A1', port: '1v' },
          ],
        },
        { id: 'NP_3A', domain: 'pneumatic', endpoints: [{ componentId: 'V_3M1', port: '2' }, { componentId: 'TH_3V2', port: '2' }] },
        { id: 'NP_3B', domain: 'pneumatic', endpoints: [{ componentId: 'TH_3V2', port: '1' }, { componentId: 'SWIVEL_3A1', port: 'A' }] },
        { id: 'NP_3C', domain: 'pneumatic', endpoints: [{ componentId: 'V_3M2', port: '2' }, { componentId: 'TH_3V3', port: '2' }] },
        { id: 'NP_3D', domain: 'pneumatic', endpoints: [{ componentId: 'TH_3V3', port: '1' }, { componentId: 'SWIVEL_3A1', port: 'B' }] },
        { id: 'NE_24_STOP', domain: 'electrical', endpoints: [{ componentId: 'PWR_24V', port: 'OUT' }, { componentId: 'PB_STOP', port: '11' }] },
        {
          id: 'NE_24_BUS',
          domain: 'electrical',
          endpoints: [
            { componentId: 'PB_STOP', port: '12' },
            { componentId: 'SW_Y0', port: '3' },
            { componentId: 'SW_Y1', port: '3' },
            { componentId: 'SW_Y2', port: '3' },
            { componentId: 'SW_Y3', port: '3' },
            { componentId: 'SW_Y4', port: '3' },
            { componentId: 'K_KF1_SOL', port: '13' },
            { componentId: 'K_KF2_SOL', port: '13' },
            { componentId: 'K_KF3_SOL', port: '13' },
            { componentId: 'K_KF4_SOL', port: '13' },
            { componentId: 'K_KF5_SOL', port: '13' },
            { componentId: 'SEN_1B1', port: '13' },
            { componentId: 'SEN_1B2', port: '13' },
            { componentId: 'SEN_2B1', port: '1' },
            { componentId: 'SEN_3B1', port: '13' },
            { componentId: 'SEN_3B2', port: '13' },
          ],
        },
        {
          id: 'NE_0_BUS',
          domain: 'electrical',
          endpoints: [
            { componentId: 'PWR_0V', port: 'IN' },
            { componentId: 'KF1', port: 'A2' },
            { componentId: 'KF2', port: 'A2' },
            { componentId: 'KF3', port: 'A2' },
            { componentId: 'KF4', port: 'A2' },
            { componentId: 'KF5', port: 'A2' },
            { componentId: 'SOL_1M1', port: 'A2' },
            { componentId: 'SOL_2M1', port: 'A2' },
            { componentId: 'SOL_2M2', port: 'A2' },
            { componentId: 'SOL_3M1', port: 'A2' },
            { componentId: 'SOL_3M2', port: 'A2' },
            { componentId: 'SEN_2B1', port: '2' },
            { componentId: 'H_1B1', port: 'X2' },
            { componentId: 'H_1B2', port: 'X2' },
            { componentId: 'H_2B1', port: 'X2' },
            { componentId: 'H_3B1', port: 'X2' },
            { componentId: 'H_3B2', port: 'X2' },
          ],
        },
        { id: 'NE_R1', domain: 'electrical', endpoints: [{ componentId: 'SW_Y0', port: '4' }, { componentId: 'KF1', port: 'A1' }] },
        { id: 'NE_R2A', domain: 'electrical', endpoints: [{ componentId: 'SW_Y1', port: '4' }, { componentId: 'K_ILK_KF3', port: '11' }] },
        { id: 'NE_R2B', domain: 'electrical', endpoints: [{ componentId: 'K_ILK_KF3', port: '12' }, { componentId: 'KF2', port: 'A1' }] },
        { id: 'NE_R3A', domain: 'electrical', endpoints: [{ componentId: 'SW_Y2', port: '4' }, { componentId: 'K_ILK_KF2', port: '11' }] },
        { id: 'NE_R3B', domain: 'electrical', endpoints: [{ componentId: 'K_ILK_KF2', port: '12' }, { componentId: 'KF3', port: 'A1' }] },
        { id: 'NE_R4A', domain: 'electrical', endpoints: [{ componentId: 'SW_Y3', port: '4' }, { componentId: 'K_ILK_KF5', port: '11' }] },
        { id: 'NE_R4B', domain: 'electrical', endpoints: [{ componentId: 'K_ILK_KF5', port: '12' }, { componentId: 'KF4', port: 'A1' }] },
        { id: 'NE_R5A', domain: 'electrical', endpoints: [{ componentId: 'SW_Y4', port: '4' }, { componentId: 'K_ILK_KF4', port: '11' }] },
        { id: 'NE_R5B', domain: 'electrical', endpoints: [{ componentId: 'K_ILK_KF4', port: '12' }, { componentId: 'KF5', port: 'A1' }] },
        { id: 'NE_R6', domain: 'electrical', endpoints: [{ componentId: 'K_KF1_SOL', port: '14' }, { componentId: 'SOL_1M1', port: 'A1' }] },
        { id: 'NE_R7', domain: 'electrical', endpoints: [{ componentId: 'K_KF2_SOL', port: '14' }, { componentId: 'SOL_2M1', port: 'A1' }] },
        { id: 'NE_R8', domain: 'electrical', endpoints: [{ componentId: 'K_KF3_SOL', port: '14' }, { componentId: 'SOL_2M2', port: 'A1' }] },
        { id: 'NE_R9', domain: 'electrical', endpoints: [{ componentId: 'K_KF4_SOL', port: '14' }, { componentId: 'SOL_3M1', port: 'A1' }] },
        { id: 'NE_R10', domain: 'electrical', endpoints: [{ componentId: 'K_KF5_SOL', port: '14' }, { componentId: 'SOL_3M2', port: 'A1' }] },
        { id: 'NE_R11', domain: 'electrical', endpoints: [{ componentId: 'SEN_1B1', port: '14' }, { componentId: 'H_1B1', port: 'X1' }] },
        { id: 'NE_R12', domain: 'electrical', endpoints: [{ componentId: 'SEN_1B2', port: '14' }, { componentId: 'H_1B2', port: 'X1' }] },
        { id: 'NE_R13', domain: 'electrical', endpoints: [{ componentId: 'SEN_2B1', port: '3' }, { componentId: 'H_2B1', port: 'X1' }] },
        { id: 'NE_R14', domain: 'electrical', endpoints: [{ componentId: 'SEN_3B1', port: '14' }, { componentId: 'H_3B1', port: 'X1' }] },
        { id: 'NE_R15', domain: 'electrical', endpoints: [{ componentId: 'SEN_3B2', port: '14' }, { componentId: 'H_3B2', port: 'X1' }] },
      ],
    });

    assert.equal(built.postconditionPassed, true);
    assert.equal(built.layoutStrategy, 'aligned');
    assert.equal(built.validation.valid, true, JSON.stringify(built.validation.findings));
    assert.equal(built.validation.errorCount, 0);
    assert.equal(built.validation.warningCount, 0);

    const labelMap = handleCircuitGetLabelMap(ctx, { path: 'distributing_station_ep.ct' });
    assert.equal(labelMap.brokenBindings.length, 0, JSON.stringify(labelMap.brokenBindings));

    const ctBytes = fs.readFileSync(path.join(workspace, 'distributing_station_ep.ct'));
    const decoded = decodeCtContainer(ctBytes, 'distributing_station_ep.ct');
    const vis = verifyCtVisualLayoutInvariants(decoded.ctBody, decoded.trailerText, {
      sheetWidthMm: 420,
      sheetHeightMm: 297,
    });
    assert.equal(vis.ok, true, JSON.stringify(vis));
    assert.equal(vis.overlaps.length, 0);
    assert.equal(vis.wireGeometry.outOfBoundsObjects.length, 0);
    assert.equal(vis.wireGeometry.wireThroughBodyHits, 0);
    assert.equal(vis.wireGeometry.wireOverlaps, 0);
    assert.equal(vis.f9Solver.ok, true);
    assertNoSingleSegmentNonTrivialWires(decoded.ctBody);

    const svgOut = handleCircuitRenderSvg(ctx, { path: 'distributing_station_ep.ct', includeSvg: true });
    assert.equal(svgOut.diagnostics.componentOverlaps, 0);
    assert.equal(svgOut.diagnostics.wireThroughComponent, 0);

    const { document: reparsed } = parseCircuitBuffer(ctBytes, 'distributing_station_ep.ct');

    const distInputs = [
      { label: '-Y0', action: 'press' as const, atMs: 100 },
      { label: '-Y0', action: 'press' as const, atMs: 1600 },
      { label: '-Y1', action: 'press' as const, atMs: 3100 },
      { label: '-Y1', action: 'press' as const, atMs: 3700 },
      { label: '-Y2', action: 'press' as const, atMs: 3800 },
      { label: '-Y2', action: 'press' as const, atMs: 4100 },
      { label: '-Y4', action: 'press' as const, atMs: 4200 },
      { label: '-Y4', action: 'press' as const, atMs: 5400 },
      { label: '-Y3', action: 'press' as const, atMs: 5500 },
      { label: '-Y3', action: 'press' as const, atMs: 6700 },
    ];

    // Phase 1: Retract -1A1 via -Y0, verify full retract (~1.3s), then release -Y0 (returns extended ~1.1s)
    const p1 = simulateCircuit(reparsed, {
      durationMs: 3000,
      stepMs: 25,
      includeSnapshot: true,
      inputs: distInputs,
    });
    assert.equal(p1.diagnostics.length, 0, JSON.stringify(p1.diagnostics));
    const cyl1Ev = p1.events.filter((e) => e.componentId === 'CYL_1A1');
    assert.ok(cyl1Ev.some((e) => e.kind === 'cylinder_retracted'), 'Expected -1A1 to retract on -Y0');
    assert.ok(cyl1Ev.some((e) => e.kind === 'cylinder_extended'), 'Expected -1A1 to return extended on -Y0 off');

    // Phase 2: Vacuum ON via -Y1 -> -2A1 vacuum + PEW -2B1 + ELW -2B1 -> H_2B1 ON
    const p2 = simulateCircuit(reparsed, {
      durationMs: 600,
      stepMs: 25,
      includeSnapshot: true,
      initialSnapshot: p1.snapshot,
      inputs: distInputs,
    });
    assert.equal(p2.diagnostics.length, 0, JSON.stringify(p2.diagnostics));
    assert.ok((p2.finalState.vacuum?.CUP_2A1?.pressureBar ?? 0) < -0.5, 'Expected negative vacuum on -2A1');
    assert.equal(p2.finalState.pressureSwitches?.PEW_2B1?.active, true);
    assert.equal(p2.finalState.lamps.H_2B1.lit, true, 'Expected ELW -2B1 to light H_2B1');

    // Phase 3: Vacuum OFF (-Y1), Blow-off (-Y2 pulse), then Swivel to 180 deg (-Y4) and return to 0 deg (-Y3)
    const p3 = simulateCircuit(reparsed, {
      durationMs: 3300,
      stepMs: 25,
      inputs: distInputs,
      initialSnapshot: p2.snapshot,
    });
    assert.equal(p3.diagnostics.length, 0, JSON.stringify(p3.diagnostics));
    const swivEv = p3.events.filter((e) => e.componentId === 'SWIVEL_3A1');
    assert.ok(swivEv.some((e) => e.kind === 'cylinder_extended'), 'Expected -3A1 to swivel to 180 deg (-3B2) on -Y4');
    assert.ok(swivEv.some((e) => e.kind === 'cylinder_retracted'), 'Expected -3A1 to return to 0 deg (-3B1) on -Y3');
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('Full Festo MPS-C Testing Station (electro-pneumatic CPV10) passes layout invariants, .ct crash guard, and end-to-end simulation', () => {
  const { workspace, ctx } = createTempMcpCtx('fsim-mps-test-ep-');
  try {
    const built = handleCircuitBuild(ctx, {
      path: 'testing_station_ep.ct',
      title: 'Festo MPS-C Testing Station (Electro-Pneumatic CPV10)',
      sheetSize: 'DIN_A3_LANDSCAPE',
      sheetDomain: 'mixed',
      overwrite: true,
      components: [
        { id: 'SRC_0Z0', type: 'air_source', label: 'P', paramsJson: '{"pressureBar":6,"maxFlowLMin":1000}', group: '00_supply' },
        { id: 'FRL_0V1', type: 'air_service_unit', label: '-0V1', paramsJson: '{"nominalPressureBar":6}', group: '00_supply' },
        { id: 'BUS_1', type: 'pneumatic_manifold', label: '1', paramsJson: '{"busRole":"supply"}', group: '00_supply' },
        {
          id: 'V_1M1',
          type: 'valve_3_2',
          label: '-1M1',
          paramsJson: '{"normalState":"NC","normallyOpen":false,"nominalFlowLMin":300}',
          leftActuation: { type: 'solenoid', label: '-1M1', manualOverride: true, internalPilot: true },
          rightActuation: { type: 'pneumatic_spring' },
          portTerminators: [{ port: '3', terminator: 'exhaust_silencer' }],
          group: '01_lifting',
          sectionLabel: '1: Lifting Cylinder (-1A1)',
        },
        {
          id: 'V_1M2',
          type: 'valve_3_2',
          label: '-1M2',
          paramsJson: '{"normalState":"NC","normallyOpen":false,"nominalFlowLMin":300}',
          leftActuation: { type: 'solenoid', label: '-1M2', manualOverride: true, internalPilot: true },
          rightActuation: { type: 'pneumatic_spring' },
          portTerminators: [{ port: '3', terminator: 'exhaust_silencer' }],
          group: '01_lifting',
        },
        { id: 'TH_1V2', type: 'flow_control_one_way', label: '-1V2', rotationDeg: 180, paramsJson: '{"openingPct":60,"freeFlowDirection":"2_to_1"}', group: '01_lifting' },
        { id: 'TH_1V3', type: 'flow_control_one_way', label: '-1V3', rotationDeg: 180, paramsJson: '{"openingPct":60,"freeFlowDirection":"2_to_1"}', group: '01_lifting' },
        { id: 'CHK_1V4', type: 'check_valve_pilot_open', label: '-1V4', paramsJson: '{"crackingPressureBar":0.5,"pilotUnlockBar":1.5}', group: '01_lifting' },
        { id: 'CHK_1V5', type: 'check_valve_pilot_open', label: '-1V5', paramsJson: '{"crackingPressureBar":0.5,"pilotUnlockBar":1.5}', group: '01_lifting' },
        {
          id: 'CYL_1A1',
          type: 'cylinder_rodless',
          label: '-1A1',
          paramsJson: '{"strokeMm":250,"pistonDiameterMm":15,"externalLoadN":0,"initialPositionMm":0}',
          distanceRule: [
            { label: '-1B1', positionMm: 0, toleranceMm: 2 },
            { label: '-1B2', positionMm: 250, toleranceMm: 2 },
          ],
          group: '01_lifting',
        },
        {
          id: 'V_2V1',
          type: 'valve_5_2',
          label: '-2V1',
          paramsJson: '{"initialState":"right","nominalFlowLMin":450}',
          leftActuation: { type: 'solenoid', label: '-2M1', manualOverride: true, internalPilot: true },
          rightActuation: { type: 'pneumatic_spring' },
          portTerminators: [
            { port: '5', terminator: 'exhaust_silencer' },
            { port: '3', terminator: 'exhaust_silencer' },
          ],
          group: '02_ejecting',
          sectionLabel: '2: Ejecting Cylinder (-2A1)',
        },
        { id: 'TH_2V2', type: 'flow_control_one_way', label: '-2V2', rotationDeg: 180, paramsJson: '{"openingPct":60,"freeFlowDirection":"2_to_1"}', group: '02_ejecting' },
        {
          id: 'CYL_2A1',
          type: 'cylinder_double_acting',
          label: '-2A1',
          paramsJson: '{"strokeMm":100,"pistonDiameterMm":16,"rodDiameterMm":8,"externalLoadN":0,"cushioning":true,"initialPositionMm":0}',
          distanceRule: [{ label: '-2B1', positionMm: 0, toleranceMm: 2 }],
          group: '02_ejecting',
        },
        {
          id: 'V_3V1',
          type: 'valve_5_2',
          label: '-3V1',
          paramsJson: '{"initialState":"right","nominalFlowLMin":450}',
          leftActuation: { type: 'solenoid', label: '-3M1', manualOverride: true, internalPilot: true },
          rightActuation: { type: 'pneumatic_spring' },
          portTerminators: [
            { port: '2', terminator: 'blind_plug' },
            { port: '5', terminator: 'exhaust_silencer' },
            { port: '3', terminator: 'exhaust_silencer' },
          ],
          group: '03_air_slide',
          sectionLabel: '3: Air Slide (-3A1)',
        },
        { id: 'TH_3V2', type: 'flow_control_one_way', label: '-3V2', paramsJson: '{"openingPct":50,"freeFlowDirection":"2_to_1"}', group: '03_air_slide' },
        { id: 'NOZ_3A1_1', type: 'nozzle', label: '-3A1.1', rotationDeg: 90, paramsJson: '{"openingPct":50}', portTerminators: [{ port: '2', terminator: 'exhaust_silencer' }], group: '03_air_slide' },
        { id: 'NOZ_3A1_2', type: 'nozzle', label: '-3A1.2', rotationDeg: 90, paramsJson: '{"openingPct":50}', portTerminators: [{ port: '2', terminator: 'exhaust_silencer' }], group: '03_air_slide' },
        { id: 'NOZ_3A1_3', type: 'nozzle', label: '-3A1.3', rotationDeg: 90, paramsJson: '{"openingPct":50}', portTerminators: [{ port: '2', terminator: 'exhaust_silencer' }], group: '03_air_slide' },
        { id: 'PWR_24V', type: 'power_24v', label: '+24V', paramsJson: '{"voltageV":24}' },
        { id: 'PWR_0V', type: 'power_0v', label: '0V' },
        { id: 'PB_STOP', type: 'pushbutton_nc', label: '-S2' },
        { id: 'SW_Y0', type: 'switch_detent_no', label: '-Y0', group: 'e01_kf1' },
        { id: 'K_ILK_KF2', type: 'relay_contact_nc', label: '-KF2', group: 'e01_kf1' },
        { id: 'KF1', type: 'relay_coil', label: '-KF1', group: 'e01_kf1' },
        { id: 'SW_Y1', type: 'switch_detent_no', label: '-Y1', group: 'e02_kf2' },
        { id: 'K_ILK_KF1', type: 'relay_contact_nc', label: '-KF1', group: 'e02_kf2' },
        { id: 'KF2', type: 'relay_coil', label: '-KF2', group: 'e02_kf2' },
        { id: 'SW_Y2', type: 'switch_detent_no', label: '-Y2', group: 'e03_kf3' },
        { id: 'KF3', type: 'relay_coil', label: '-KF3', group: 'e03_kf3' },
        { id: 'SW_Y3', type: 'switch_detent_no', label: '-Y3', group: 'e04_kf4' },
        { id: 'KF4', type: 'relay_coil', label: '-KF4', group: 'e04_kf4' },
        { id: 'K_KF1_SOL', type: 'relay_contact_no', label: '-KF1', group: 'e05_sol_1m1' },
        { id: 'SOL_1M1', type: 'valve_solenoid', label: '-1M1', group: 'e05_sol_1m1' },
        { id: 'K_KF2_SOL', type: 'relay_contact_no', label: '-KF2', group: 'e06_sol_1m2' },
        { id: 'SOL_1M2', type: 'valve_solenoid', label: '-1M2', group: 'e06_sol_1m2' },
        { id: 'K_KF3_SOL', type: 'relay_contact_no', label: '-KF3', group: 'e07_sol_2m1' },
        { id: 'SOL_2M1', type: 'valve_solenoid', label: '-2M1', group: 'e07_sol_2m1' },
        { id: 'K_KF4_SOL', type: 'relay_contact_no', label: '-KF4', group: 'e08_sol_3m1' },
        { id: 'SOL_3M1', type: 'valve_solenoid', label: '-3M1', group: 'e08_sol_3m1' },
        { id: 'SEN_1B1', type: 'limit_switch_no', label: '-1B1', group: 'e09_ind_1b1' },
        { id: 'H_1B1', type: 'indicator_lamp', label: 'H_1B1', paramsJson: '{"color":"green"}', group: 'e09_ind_1b1' },
        { id: 'SEN_1B2', type: 'limit_switch_no', label: '-1B2', group: 'e10_ind_1b2' },
        { id: 'H_1B2', type: 'indicator_lamp', label: 'H_1B2', paramsJson: '{"color":"yellow"}', group: 'e10_ind_1b2' },
        { id: 'SEN_2B1', type: 'limit_switch_no', label: '-2B1', group: 'e11_ind_2b1' },
        { id: 'H_2B1', type: 'indicator_lamp', label: 'H_2B1', paramsJson: '{"color":"yellow"}', group: 'e11_ind_2b1' },
      ],
      nets: [
        { id: 'NP_SRC', domain: 'pneumatic', endpoints: [{ componentId: 'SRC_0Z0', port: '1' }, { componentId: 'FRL_0V1', port: '1' }] },
        { id: 'NP_SUP', domain: 'pneumatic', endpoints: [{ componentId: 'FRL_0V1', port: '2' }, { componentId: 'BUS_1', port: '1' }] },
        { id: 'NP_B1', domain: 'pneumatic', endpoints: [{ componentId: 'BUS_1', port: '2' }, { componentId: 'V_1M1', port: '1' }] },
        { id: 'NP_B2', domain: 'pneumatic', endpoints: [{ componentId: 'BUS_1', port: '3' }, { componentId: 'V_1M2', port: '1' }] },
        { id: 'NP_B3', domain: 'pneumatic', endpoints: [{ componentId: 'BUS_1', port: '4' }, { componentId: 'V_2V1', port: '1' }] },
        { id: 'NP_B4', domain: 'pneumatic', endpoints: [{ componentId: 'BUS_1', port: '5' }, { componentId: 'V_3V1', port: '1' }] },
        {
          id: 'NP_1_LEFT_TAP',
          domain: 'pneumatic',
          endpoints: [
            { componentId: 'V_1M1', port: '2' },
            { componentId: 'TH_1V2', port: '2' },
            { componentId: 'CHK_1V5', port: '12' },
          ],
        },
        { id: 'NP_1_LEFT_MID', domain: 'pneumatic', endpoints: [{ componentId: 'TH_1V2', port: '1' }, { componentId: 'CHK_1V4', port: '1' }] },
        { id: 'NP_1_LEFT_TOP', domain: 'pneumatic', endpoints: [{ componentId: 'CHK_1V4', port: '2' }, { componentId: 'CYL_1A1', port: 'A' }] },
        {
          id: 'NP_1_RIGHT_TAP',
          domain: 'pneumatic',
          endpoints: [
            { componentId: 'V_1M2', port: '2' },
            { componentId: 'TH_1V3', port: '2' },
            { componentId: 'CHK_1V4', port: '12' },
          ],
        },
        { id: 'NP_1_RIGHT_MID', domain: 'pneumatic', endpoints: [{ componentId: 'TH_1V3', port: '1' }, { componentId: 'CHK_1V5', port: '1' }] },
        { id: 'NP_1_RIGHT_TOP', domain: 'pneumatic', endpoints: [{ componentId: 'CHK_1V5', port: '2' }, { componentId: 'CYL_1A1', port: 'B' }] },
        { id: 'NP_2_EXT', domain: 'pneumatic', endpoints: [{ componentId: 'V_2V1', port: '4' }, { componentId: 'CYL_2A1', port: 'A' }] },
        { id: 'NP_2_RET_1', domain: 'pneumatic', endpoints: [{ componentId: 'V_2V1', port: '2' }, { componentId: 'TH_2V2', port: '2' }] },
        { id: 'NP_2_RET_2', domain: 'pneumatic', endpoints: [{ componentId: 'TH_2V2', port: '1' }, { componentId: 'CYL_2A1', port: 'B' }] },
        { id: 'NP_3_IN', domain: 'pneumatic', endpoints: [{ componentId: 'V_3V1', port: '4' }, { componentId: 'TH_3V2', port: '1' }] },
        {
          id: 'NP_3_NOZZLES',
          domain: 'pneumatic',
          endpoints: [
            { componentId: 'TH_3V2', port: '2' },
            { componentId: 'NOZ_3A1_1', port: '1' },
            { componentId: 'NOZ_3A1_2', port: '1' },
            { componentId: 'NOZ_3A1_3', port: '1' },
          ],
        },
        { id: 'NE_24_STOP', domain: 'electrical', endpoints: [{ componentId: 'PWR_24V', port: 'OUT' }, { componentId: 'PB_STOP', port: '11' }] },
        {
          id: 'NE_24_BUS',
          domain: 'electrical',
          endpoints: [
            { componentId: 'PB_STOP', port: '12' },
            { componentId: 'SW_Y0', port: '3' },
            { componentId: 'SW_Y1', port: '3' },
            { componentId: 'SW_Y2', port: '3' },
            { componentId: 'SW_Y3', port: '3' },
            { componentId: 'K_KF1_SOL', port: '13' },
            { componentId: 'K_KF2_SOL', port: '13' },
            { componentId: 'K_KF3_SOL', port: '13' },
            { componentId: 'K_KF4_SOL', port: '13' },
            { componentId: 'SEN_1B1', port: '13' },
            { componentId: 'SEN_1B2', port: '13' },
            { componentId: 'SEN_2B1', port: '13' },
          ],
        },
        {
          id: 'NE_0_BUS',
          domain: 'electrical',
          endpoints: [
            { componentId: 'PWR_0V', port: 'IN' },
            { componentId: 'KF1', port: 'A2' },
            { componentId: 'KF2', port: 'A2' },
            { componentId: 'KF3', port: 'A2' },
            { componentId: 'KF4', port: 'A2' },
            { componentId: 'SOL_1M1', port: 'A2' },
            { componentId: 'SOL_1M2', port: 'A2' },
            { componentId: 'SOL_2M1', port: 'A2' },
            { componentId: 'SOL_3M1', port: 'A2' },
            { componentId: 'H_1B1', port: 'X2' },
            { componentId: 'H_1B2', port: 'X2' },
            { componentId: 'H_2B1', port: 'X2' },
          ],
        },
        { id: 'NE_R1A', domain: 'electrical', endpoints: [{ componentId: 'SW_Y0', port: '4' }, { componentId: 'K_ILK_KF2', port: '11' }] },
        { id: 'NE_R1B', domain: 'electrical', endpoints: [{ componentId: 'K_ILK_KF2', port: '12' }, { componentId: 'KF1', port: 'A1' }] },
        { id: 'NE_R2A', domain: 'electrical', endpoints: [{ componentId: 'SW_Y1', port: '4' }, { componentId: 'K_ILK_KF1', port: '11' }] },
        { id: 'NE_R2B', domain: 'electrical', endpoints: [{ componentId: 'K_ILK_KF1', port: '12' }, { componentId: 'KF2', port: 'A1' }] },
        { id: 'NE_R3', domain: 'electrical', endpoints: [{ componentId: 'SW_Y2', port: '4' }, { componentId: 'KF3', port: 'A1' }] },
        { id: 'NE_R4', domain: 'electrical', endpoints: [{ componentId: 'SW_Y3', port: '4' }, { componentId: 'KF4', port: 'A1' }] },
        { id: 'NE_R5', domain: 'electrical', endpoints: [{ componentId: 'K_KF1_SOL', port: '14' }, { componentId: 'SOL_1M1', port: 'A1' }] },
        { id: 'NE_R6', domain: 'electrical', endpoints: [{ componentId: 'K_KF2_SOL', port: '14' }, { componentId: 'SOL_1M2', port: 'A1' }] },
        { id: 'NE_R7', domain: 'electrical', endpoints: [{ componentId: 'K_KF3_SOL', port: '14' }, { componentId: 'SOL_2M1', port: 'A1' }] },
        { id: 'NE_R8', domain: 'electrical', endpoints: [{ componentId: 'K_KF4_SOL', port: '14' }, { componentId: 'SOL_3M1', port: 'A1' }] },
        { id: 'NE_R9', domain: 'electrical', endpoints: [{ componentId: 'SEN_1B1', port: '14' }, { componentId: 'H_1B1', port: 'X1' }] },
        { id: 'NE_R10', domain: 'electrical', endpoints: [{ componentId: 'SEN_1B2', port: '14' }, { componentId: 'H_1B2', port: 'X1' }] },
        { id: 'NE_R11', domain: 'electrical', endpoints: [{ componentId: 'SEN_2B1', port: '14' }, { componentId: 'H_2B1', port: 'X1' }] },
      ],
    });

    assert.equal(built.postconditionPassed, true);
    assert.equal(built.layoutStrategy, 'aligned');
    assert.equal(built.validation.valid, true, JSON.stringify(built.validation.findings));
    assert.equal(built.validation.errorCount, 0);
    assert.equal(built.validation.warningCount, 0);

    const labelMap = handleCircuitGetLabelMap(ctx, { path: 'testing_station_ep.ct' });
    assert.equal(labelMap.brokenBindings.length, 0, JSON.stringify(labelMap.brokenBindings));

    const ctBytes = fs.readFileSync(path.join(workspace, 'testing_station_ep.ct'));
    const decoded = decodeCtContainer(ctBytes, 'testing_station_ep.ct');
    const vis = verifyCtVisualLayoutInvariants(decoded.ctBody, decoded.trailerText, {
      sheetWidthMm: 420,
      sheetHeightMm: 297,
    });
    assert.equal(vis.ok, true, JSON.stringify(vis));
    assert.equal(vis.overlaps.length, 0);
    assert.equal(vis.wireGeometry.outOfBoundsObjects.length, 0);
    assert.equal(vis.wireGeometry.wireThroughBodyHits, 0);
    assert.equal(vis.wireGeometry.wireOverlaps, 0);
    assert.equal(vis.f9Solver.ok, true);
    assertNoSingleSegmentNonTrivialWires(decoded.ctBody);

    const { document: reparsed } = parseCircuitBuffer(ctBytes, 'testing_station_ep.ct');
    assert.equal(reparsed.components.find((c) => c.id === 'CYL_1A1')?.type, 'cylinder_rodless');

    const testInputs = [
      { label: '-Y0', action: 'press' as const, atMs: 100 },
      { label: '-Y0', action: 'press' as const, atMs: 700 },
      { label: '-Y1', action: 'press' as const, atMs: 1400 },
      { label: '-Y1', action: 'press' as const, atMs: 2600 },
      { label: '-Y2', action: 'press' as const, atMs: 2700 },
      { label: '-Y2', action: 'press' as const, atMs: 3600 },
      { label: '-Y3', action: 'press' as const, atMs: 4250 },
      { label: '-Y3', action: 'press' as const, atMs: 4650 },
    ];

    // Phase 1: -Y0 ON then OFF mid-stroke -> -1A1 lowers partially and locks on -1V4/-1V5
    const p1 = simulateCircuit(reparsed, {
      durationMs: 1100,
      stepMs: 25,
      includeSnapshot: true,
      inputs: testInputs,
    });
    assert.equal(p1.diagnostics.length, 0, JSON.stringify(p1.diagnostics));
    const midPos = p1.finalState.cylinders.CYL_1A1.positionMm;
    assert.ok(midPos > 20 && midPos < 245, `Expected mid-stroke lock position in (20, 245), got ${midPos}`);

    // Phase 2: Hold 250ms with all valves de-energized to assert zero drift (cross-piloted lock holds)
    const p2 = simulateCircuit(reparsed, {
      durationMs: 250,
      stepMs: 25,
      includeSnapshot: true,
      initialSnapshot: p1.snapshot,
      inputs: testInputs,
    });
    assert.equal(p2.diagnostics.length, 0);
    assert.ok(
      Math.abs(p2.finalState.cylinders.CYL_1A1.positionMm - midPos) <= 0.1,
      `Expected -1A1 to hold at ${midPos}mm during mid-stroke lock, drifted to ${p2.finalState.cylinders.CYL_1A1.positionMm}mm`,
    );

    // Phase 3: Raise -1A1 to 0 (-Y1), cycle -2A1 (-Y2), and turn ON Air Slide -3A1 (-Y3)
    const p3 = simulateCircuit(reparsed, {
      durationMs: 3200,
      stepMs: 25,
      includeSnapshot: true,
      initialSnapshot: p2.snapshot,
      inputs: testInputs,
    });
    assert.equal(p3.diagnostics.length, 0, JSON.stringify(p3.diagnostics));
    assert.equal(p3.finalState.cylinders.CYL_1A1.positionMm, 0, 'Expected -1A1 raised back to 0mm');
    assert.ok(
      p3.events.some((e) => e.componentId === 'CYL_2A1' && e.kind === 'cylinder_extended') &&
        p3.events.some((e) => e.componentId === 'CYL_2A1' && e.kind === 'cylinder_retracted'),
      'Expected -2A1 to extend and retract on -Y2 toggle',
    );
    for (const nozId of ['NOZ_3A1_1', 'NOZ_3A1_2', 'NOZ_3A1_3']) {
      assert.ok(
        (p3.snapshot?.pneumatic.portPressures[`${nozId}::1`] ?? 0) > 2.5,
        `Expected air slide nozzle ${nozId} pressurized when -Y3 ON`,
      );
    }

    // Phase 4: Turn OFF -Y3 and verify nozzles depressurize
    const p4 = simulateCircuit(reparsed, {
      durationMs: 250,
      stepMs: 25,
      includeSnapshot: true,
      initialSnapshot: p3.snapshot,
      inputs: testInputs,
    });
    assert.equal(p4.diagnostics.length, 0);
    for (const nozId of ['NOZ_3A1_1', 'NOZ_3A1_2', 'NOZ_3A1_3']) {
      assert.equal(
        p4.snapshot?.pneumatic.portPressures[`${nozId}::1`] ?? 0,
        0,
        `Expected air slide nozzle ${nozId} exhausted when -Y3 OFF`,
      );
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
