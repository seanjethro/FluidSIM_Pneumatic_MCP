import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CircuitDocument } from '../core/circuit';
import { decodeCtContainer } from '../codec/ctBinaryCodec';
import { verifyCtVisualLayoutInvariants } from '../codec/ctInvariants';
import { verifyCodecRoundtrip } from '../codec/ctRoundtripGuard';
import { serializeCircuitDocument } from '../codec/ctSerializer';
import { autoLayoutCircuit } from '../layout/layoutRouter';
import { createFluidsimMcpServer } from '../mcp/server';
import {
  checkCatalogIntegrity,
  FLUIDSIM45_PROTOTYPES,
  PNEUMATICS_45_CATALOG,
} from '../registry/fluidsim45Registry';
import { evaluateDigitalLogic } from '../simulator/digitalSolver';
import { simulateCircuit } from '../simulator/simulator';
import { validateCircuitStatic } from '../simulator/validator';

const SYM_DIR = 'C:\\Program Files (x86)\\Didactic\\fl_sim_p4.en\\sym';

test('Full library catalog covers all 210 official FluidSIM 4.5 sym/*.ct files + DTriconnection + GTriconnection', () => {
  const integrity = checkCatalogIntegrity();
  assert.equal(integrity.ok, true, `Catalog integrity issues: ${integrity.issues.join('; ')}`);
  assert.ok(PNEUMATICS_45_CATALOG.length >= 220, `Expected >=220 entries, got ${PNEUMATICS_45_CATALOG.length}`);
  assert.ok(FLUIDSIM45_PROTOTYPES.digital_junction);
  assert.ok(FLUIDSIM45_PROTOTYPES.grafcet_junction);
  assert.ok(FLUIDSIM45_PROTOTYPES.digital_logic_module_8io);
  assert.ok(FLUIDSIM45_PROTOTYPES.digital_logic_module_16io);
  assert.ok(FLUIDSIM45_PROTOTYPES.two_hand_safety_control_block);

  if (fs.existsSync(SYM_DIR)) {
    const walk = (d: string): string[] =>
      fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
        const p = path.join(d, e.name);
        return e.isDirectory() ? walk(p) : e.name.toLowerCase().endsWith('.ct') ? [p] : [];
      });
    const allSymFiles = walk(SYM_DIR).map((f) => path.relative(SYM_DIR, f).replace(/\\/g, '/').toLowerCase());
    const covered = new Set(
      Object.values(FLUIDSIM45_PROTOTYPES)
        .filter((p) => p.symSource.startsWith('sym/'))
        .map((p) => p.symSource.slice(4).toLowerCase()),
    );
    const missing = allSymFiles.filter((f) => !covered.has(f));
    assert.deepEqual(missing, [], `Missing sym/*.ct files: ${missing.join(', ')}`);
  }
});

test('Every single registered component (all 220+) emits valid .ct, passes F6/F9/DXF/format invariants, and roundtrips losslessly', () => {
  const entries = Object.values(FLUIDSIM45_PROTOTYPES);
  const failures: string[] = [];

  for (const proto of entries) {
    try {
      const w = Math.max(420, Math.ceil(proto.sizeMm.width + 80));
      const h = Math.max(297, Math.ceil(proto.sizeMm.height + 90));
      const doc: CircuitDocument = {
        schemaVersion: '3.0',
        metadata: {
          title: `Single ${proto.catalogType}`,
          fluidsimVersion: '4.5',
          format: 'fluidsim-4.5-ct',
          sheetWidthMm: w,
          sheetHeightMm: h,
          sheetSize: 'DIN_A3_LANDSCAPE',
        },
        components: [
          {
            id: 'U1',
            type: proto.catalogType,
            params: {},
            layout: { x: 25, y: 45, rotationDeg: 0 },
          },
        ],
        connections: [],
      };
      const bytes = serializeCircuitDocument(doc, { format: 'fluidsim-4.5-ct' });
      const dec = decodeCtContainer(bytes, `${proto.catalogType}.ct`);
      const vis = verifyCtVisualLayoutInvariants(dec.ctBody, dec.trailerText, {
        sheetWidthMm: w,
        sheetHeightMm: h,
      });
      if (vis.formatErrors.length > 0) {
        failures.push(`${proto.catalogType} formatErrors: ${vis.formatErrors.join('; ')}`);
      }
      if (vis.missingSymbols.length > 0) {
        failures.push(`${proto.catalogType} missingSymbols: ${vis.missingSymbols.map((m) => `${m.prop}=>${m.symIdx}`).join(',')}`);
      }
      if (vis.overlaps.length > 0) {
        failures.push(`${proto.catalogType} overlaps: ${vis.overlaps.map((o) => `${o.a}<->${o.b}`).join(',')}`);
      }
      if (!vis.f9Solver.ok) {
        failures.push(`${proto.catalogType} f9Solver failed`);
      }
      verifyCodecRoundtrip(doc, bytes, `${proto.catalogType}.ct`);
    } catch (err) {
      failures.push(`${proto.catalogType}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  assert.deepEqual(failures, [], `Component roundtrip/invariant failures:\n  ${failures.join('\n  ')}`);
});

test('Multi-domain Digital (DLine + DTriconnection) builds, evaluates logic, validates, and roundtrips', () => {
  const doc: CircuitDocument = {
    schemaVersion: '3.0',
    metadata: {
      title: 'Digital AND/NOT Test',
      fluidsimVersion: '4.5',
      format: 'fluidsim-4.5-ct',
      sheetWidthMm: 297,
      sheetHeightMm: 210,
      sheetSize: 'DIN_A4_LANDSCAPE',
      sheetDomain: 'digital',
    },
    components: [
      { id: 'HI', type: 'digital_source_high', params: {} },
      { id: 'SW', type: 'digital_source_low', label: 'IN1', params: {} },
      { id: 'G_AND', type: 'digital_and', params: {} },
      { id: 'G_NOT', type: 'digital_not', params: {} },
      { id: 'J1', type: 'digital_junction', params: {} },
    ],
    connections: [
      { id: 'e1', from: { componentId: 'HI', port: '1' }, to: { componentId: 'J1', port: '1' }, domain: 'digital' },
      { id: 'e2', from: { componentId: 'J1', port: '2' }, to: { componentId: 'G_AND', port: '1' }, domain: 'digital' },
      { id: 'e3', from: { componentId: 'J1', port: '3' }, to: { componentId: 'G_NOT', port: '1' }, domain: 'digital' },
      { id: 'e4', from: { componentId: 'SW', port: '1' }, to: { componentId: 'G_AND', port: '2' }, domain: 'digital' },
    ],
  };

  const laid = autoLayoutCircuit(doc);
  const val = validateCircuitStatic(laid);
  assert.equal(val.errorCount, 0, JSON.stringify(val.findings));

  const bytes = serializeCircuitDocument(laid, { format: 'fluidsim-4.5-ct' });
  const dec = decodeCtContainer(bytes, 'digital.ct');
  assert.ok(dec.ctBody.includes('CON DLine '), 'Expected CON DLine in .ct body');
  assert.ok(dec.ctBody.includes('DTriconnection '), 'Expected DTriconnection in .ct body');
  verifyCodecRoundtrip(laid, bytes, 'digital.ct');

  const offEval = evaluateDigitalLogic(laid, new Set());
  assert.equal(offEval.outputsByCompId.get('G_AND'), false);
  assert.equal(offEval.outputsByCompId.get('G_NOT'), false);

  const onEval = evaluateDigitalLogic(laid, new Set(['IN1']));
  assert.equal(onEval.outputsByCompId.get('G_AND'), true);

  const sim = simulateCircuit(laid, { durationMs: 50, stepMs: 10, inputs: [] });
  assert.equal(sim.completed, true);
});

test('Multi-domain GRAFCET (GLine + GTriconnection) builds, validates, and roundtrips', () => {
  const doc: CircuitDocument = {
    schemaVersion: '3.0',
    metadata: {
      title: 'GRAFCET Step-Trans-Action Test',
      fluidsimVersion: '4.5',
      format: 'fluidsim-4.5-ct',
      sheetWidthMm: 297,
      sheetHeightMm: 210,
      sheetSize: 'DIN_A4_LANDSCAPE',
      sheetDomain: 'grafcet',
    },
    components: [
      { id: 'S1', type: 'grafcet_step', params: {} },
      { id: 'T1', type: 'grafcet_transition', params: {} },
      { id: 'A1', type: 'grafcet_action', params: {} },
      { id: 'GJ1', type: 'grafcet_junction', params: {} },
    ],
    connections: [
      { id: 'g1', from: { componentId: 'S1', port: '2' }, to: { componentId: 'T1', port: '1' }, domain: 'grafcet' },
      { id: 'g2', from: { componentId: 'S1', port: '3' }, to: { componentId: 'GJ1', port: '1' }, domain: 'grafcet' },
      { id: 'g3', from: { componentId: 'GJ1', port: '2' }, to: { componentId: 'A1', port: '4' }, domain: 'grafcet' },
    ],
  };
  const laid = autoLayoutCircuit(doc);
  const val = validateCircuitStatic(laid);
  assert.equal(val.errorCount, 0, JSON.stringify(val.findings));

  const bytes = serializeCircuitDocument(laid, { format: 'fluidsim-4.5-ct' });
  const dec = decodeCtContainer(bytes, 'grafcet.ct');
  assert.ok(dec.ctBody.includes('CON GLine '), 'Expected CON GLine in .ct body');
  assert.ok(dec.ctBody.includes('GTriconnection '), 'Expected GTriconnection in .ct body');
  verifyCodecRoundtrip(laid, bytes, 'grafcet.ct');
});

test('tools/list stays well under 32 KB and Gemini OpenAPI 3.0 compliant', async () => {
  const { server } = createFluidsimMcpServer({
    workspaceRoot: process.cwd(),
    accessMode: 'read-only',
  });
  const client = new Client({ name: 'full-lib-check', version: '1.0.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
  const listed = await client.listTools();
  const payloadBytes = Buffer.byteLength(JSON.stringify(listed), 'utf8');
  assert.ok(payloadBytes < 32_768, `tools/list payload exceeded 32 KB: ${payloadBytes} bytes`);
  const json = JSON.stringify(listed);
  assert.equal(/"(oneOf|anyOf|propertyNames|\$defs)"/.test(json), false);
  await client.close();
  await server.close();
});
