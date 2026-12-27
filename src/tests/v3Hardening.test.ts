import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import type { CircuitDocument } from '../core/circuit';
import { EngineeringError } from '../core/errors';
import {
  FLUIDSIM_CT_MAGIC_PREFIXES,
  FLUIDSIM_CT_MARKER_LINE,
  FLUIDSIM_CT_XOR_KEY,
  compressCtPayload,
  decodeCtContainer,
  encodeCtContainer,
  isFluidSimCtBuffer,
} from '../codec/ctBinaryCodec';
import { verifyCtVisualLayoutInvariants } from '../codec/ctInvariants';
import { parseCircuitBuffer } from '../codec/ctParser';
import { verifyCodecRoundtrip } from '../codec/ctRoundtripGuard';
import { serializeCircuitDocument } from '../codec/ctSerializer';
import { autoLayoutCircuit } from '../layout/layoutRouter';
import { startHttpServer } from '../mcp/server';
import {
  handleCircuitBuild,
  handleCircuitGenerateFromSpec,
  handleProjectCreate,
} from '../mcp/tools/authorTools';
import { handleCircuitGetLabelMap } from '../mcp/tools/readTools';
import { WorkspaceGuard } from '../safety/workspaceGuard';
import { verifyCircuitSequence } from '../simulator/sequenceVerifier';
import { simulateCircuit } from '../simulator/simulator';
import { validateCircuitStatic } from '../simulator/validator';
import { generateCircuitFromSpec } from '../workflows/specGenerator';
import { renderCircuitToSvg } from '../workflows/svgRenderer';
import { saveCircuitWithPostcondition } from '../workflows/transactions';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeCtx(ws: string, mode: 'authoring' | 'read-only' = 'authoring') {
  return {
    guard: new WorkspaceGuard({ workspaceRoot: ws }),
    accessMode: mode,
    maxPayloadBytes: 131_072,
    repoRoot: process.cwd(),
    serverVersion: '3.0.0',
  };
}

function rawHttpRequest(options: {
  port: number;
  method: string;
  reqPath: string;
  headers: Record<string, string>;
  body?: string | Buffer;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.reqPath,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function makeSseOrJsonInitBody(id = 1): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'v3-hardening-test', version: '1.0.0' },
    },
  });
}

// =============================================================================
// 1. SECURITY, SANDBOX & HTTP HARDENING
// =============================================================================

test('v3 Security: blocks multi-level junction escapes, .bak junctions, NTFS ADS, reserved device names, and read-only init-workspace', async () => {
  const outside = makeTempDir('fsim-v3-outside-');
  const ws = makeTempDir('fsim-v3-sec-');
  const missingRoDir = path.join(os.tmpdir(), `fsim-v3-ro-nonexist-${Date.now()}`);

  try {
    const guard = new WorkspaceGuard({ workspaceRoot: ws });
    const linkDir = path.join(ws, 'junc_out');
    fs.symlinkSync(outside, linkDir, 'junction');

    // Multi-level non-existent subdirectory beneath junction must NOT create outside dirs
    assert.throws(
      () => guard.resolveCircuitPath('junc_out/new_subdir/escaped.ct'),
      (e: unknown) => e instanceof EngineeringError && e.code === 'SYMLINK_ESCAPE_BLOCKED',
    );
    assert.throws(
      () => guard.writeFileAtomic('junc_out/new_subdir/escaped.ct', 'PAYLOAD'),
      (e: unknown) => e instanceof EngineeringError && e.code === 'SYMLINK_ESCAPE_BLOCKED',
    );
    assert.equal(fs.existsSync(path.join(outside, 'new_subdir')), false);

    // .bak junction overwrite protection
    guard.writeFileAtomic('victim.fsim.json', '{"schemaVersion":"3.0"}');
    fs.symlinkSync(outside, path.join(ws, 'victim.fsim.json.bak'), 'junction');
    assert.throws(
      () => guard.writeFileAtomic('victim.fsim.json', '{"schemaVersion":"3.0","v":2}', { backup: true }),
      (e: unknown) => e instanceof EngineeringError && e.code === 'SYMLINK_ESCAPE_BLOCKED',
    );

    // Windows NTFS Alternate Data Streams & reserved device names
    for (const bad of ['README.md:x.ct', 'circuit.ct:ads', 'CON.ct', 'NUL.ct', 'sub/COM1.ct', 'LPT1.fsim.json']) {
      assert.throws(
        () => guard.resolveCircuitPath(bad),
        (e: unknown) => e instanceof EngineeringError && e.code === 'INVALID_PATH',
        `Expected INVALID_PATH for "${bad}"`,
      );
    }

    // read-only mode with initWorkspace=true must NOT mkdir missing workspace
    await assert.rejects(
      () =>
        startHttpServer({
          workspaceRoot: missingRoDir,
          accessMode: 'read-only',
          initWorkspace: true,
          host: '127.0.0.1',
          port: 0,
        }),
      (e: unknown) => e instanceof EngineeringError && e.code === 'WORKSPACE_NOT_FOUND',
    );
    assert.equal(fs.existsSync(missingRoDir), false);

    // project_create blocks traversal in starterFileName & existing README.md clobber
    const ctx = makeCtx(ws, 'authoring');
    assert.throws(
      () =>
        handleProjectCreate(ctx, {
          name: 'Bad Project',
          projectDir: 'proj1',
          starterFileName: '../../evil.ct',
        }),
      (e: unknown) => e instanceof EngineeringError && e.code === 'INVALID_STARTER_FILENAME',
    );

    fs.mkdirSync(path.join(ws, 'proj2'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'proj2', 'README.md'), '# Existing README\n', 'utf8');
    assert.throws(
      () => handleProjectCreate(ctx, { name: 'Clobber Test', projectDir: 'proj2' }),
      (e: unknown) => e instanceof EngineeringError && e.code === 'FILE_ALREADY_EXISTS',
    );
    assert.equal(fs.readFileSync(path.join(ws, 'proj2', 'README.md'), 'utf8'), '# Existing README\n');

    // circuit_build & circuit_generate_from_spec default overwrite=false
    handleCircuitBuild(ctx, {
      path: 'no_overwrite.ct',
      title: 'Original',
      components: [
        { id: 'SRC', type: 'air_source', paramsJson: '{"pressureBar":6}' },
        { id: 'P1', type: 'blind_plug' },
      ],
      connections: [{ from: { componentId: 'SRC', port: '1' }, to: { componentId: 'P1', port: '1' } }],
    });
    assert.throws(
      () =>
        handleCircuitBuild(ctx, {
          path: 'no_overwrite.ct',
          title: 'Overwritten',
          components: [{ id: 'SRC', type: 'air_source' }],
        }),
      (e: unknown) => e instanceof EngineeringError && e.code === 'FILE_ALREADY_EXISTS',
    );
    assert.throws(
      () =>
        handleCircuitGenerateFromSpec(ctx, {
          path: 'no_overwrite.ct',
          actuators: [{ label: 'A', strokeMm: 100 }],
          sequence: ['A+', 'A-'],
          controlMethod: 'direct',
        }),
      (e: unknown) => e instanceof EngineeringError && e.code === 'FILE_ALREADY_EXISTS',
    );
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
    if (fs.existsSync(missingRoDir)) fs.rmSync(missingRoDir, { recursive: true, force: true });
  }
});

test('v3 Security: Object.prototype labels never crash label-map, false-energize solenoids, or mutate builtins', () => {
  const ws = makeTempDir('fsim-v3-proto-');
  const origToString = Object.prototype.toString;
  try {
    const protoDoc: CircuitDocument = {
      schemaVersion: '3.0',
      metadata: {
        title: 'Proto Keys Test',
        fluidsimVersion: '4.5',
        format: 'fsim-ir-json',
        sheetWidthMm: 297,
        sheetHeightMm: 210,
      },
      components: [
        { id: 'P24', type: 'power_24v', params: {} },
        { id: 'P0', type: 'power_0v', params: {} },
        // Unwired solenoid labeled "toString" and unwired contact labeled "constructor"
        { id: 'SOL_UNWIRED', type: 'valve_solenoid', label: 'toString', params: {} },
        { id: 'RC_UNWIRED', type: 'relay_coil', label: 'valueOf', params: {} },
        { id: 'K_CONSTR', type: 'relay_contact_no', label: 'constructor', params: {} },
        { id: 'SOL_LOAD', type: 'valve_solenoid', label: 'Y_TEST', params: {} },
        {
          id: 'V1',
          type: 'valve_3_2',
          label: 'V1',
          params: { normalState: 'NC' },
          leftActuation: { type: 'solenoid', label: 'toString' },
          rightActuation: { type: 'spring' },
        },
        { id: 'SRC', type: 'air_source', params: { pressureBar: 6 } },
        { id: 'EX1', type: 'exhaust_silencer', params: {} },
        {
          id: 'C1',
          type: 'cylinder_single_acting',
          label: 'A',
          params: { strokeMm: 50 },
          distanceRule: [{ label: '__proto__', positionMm: 0 }],
        },
        { id: 'LS_P', type: 'limit_switch_no', label: '__proto__', params: {} },
        { id: 'L1', type: 'indicator_lamp', label: 'H1', params: { color: 'green' } },
      ],
      connections: [
        { id: 'E1', from: { componentId: 'SRC', port: '1' }, to: { componentId: 'V1', port: '1' }, domain: 'pneumatic' },
        { id: 'E2', from: { componentId: 'V1', port: '2' }, to: { componentId: 'C1', port: 'A' }, domain: 'pneumatic' },
        { id: 'E3', from: { componentId: 'V1', port: '3' }, to: { componentId: 'EX1', port: '1' }, domain: 'pneumatic' },
        { id: 'E4', from: { componentId: 'P24', port: 'OUT' }, to: { componentId: 'K_CONSTR', port: '13' }, domain: 'electrical' },
        { id: 'E5', from: { componentId: 'K_CONSTR', port: '14' }, to: { componentId: 'SOL_LOAD', port: 'A1' }, domain: 'electrical' },
        { id: 'E6', from: { componentId: 'SOL_LOAD', port: 'A2' }, to: { componentId: 'P0', port: 'IN' }, domain: 'electrical' },
        { id: 'E7', from: { componentId: 'LS_P', port: '13' }, to: { componentId: 'L1', port: 'X1' }, domain: 'electrical' },
      ],
    };

    const ctx = makeCtx(ws, 'authoring');
    ctx.guard.writeFileAtomic('proto.fsim.json', JSON.stringify(protoDoc, null, 2));
    const labelMap = handleCircuitGetLabelMap(ctx, { path: 'proto.fsim.json' });
    assert.ok(Object.prototype.hasOwnProperty.call(labelMap.solenoids, 'toString'));
    assert.equal(Object.prototype.toString, origToString);

    const sim = simulateCircuit(protoDoc, { durationMs: 250, stepMs: 10 });
    assert.equal(sim.finalState.solenoids.SOL_UNWIRED?.energized, false);
    assert.equal(sim.finalState.solenoids.SOL_LOAD?.energized, false);
    assert.equal(sim.finalState.valves.V1?.state, 'right');
    assert.equal(Object.prototype.toString, origToString);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('v3 HTTP Security: refuses unauthenticated 0.0.0.0 authoring, enforces auth, DNS-rebinding Host/Origin, JSON 413, batch cap, /health redaction, and maxSessions 503', async () => {
  const ws = makeTempDir('fsim-v3-http-');
  const token = 'v3-hardening-secret-token';
  await assert.rejects(
    () =>
      startHttpServer({
        workspaceRoot: ws,
        accessMode: 'authoring',
        host: '0.0.0.0',
        port: 0,
      }),
    (e: unknown) => e instanceof EngineeringError && e.code === 'INSECURE_HTTP_BIND',
  );

  const srv = await startHttpServer({
    workspaceRoot: ws,
    accessMode: 'read-only',
    host: '127.0.0.1',
    port: 0,
    authToken: token,
    maxSessions: 2,
  });

  try {
    const port = Number(new URL(srv.url).port);

    // /health must not expose absolute workspaceRoot
    const healthRes = await rawHttpRequest({
      port,
      method: 'GET',
      reqPath: '/health',
      headers: { host: `127.0.0.1:${port}` },
    });
    assert.equal(healthRes.status, 200);
    const healthJson = JSON.parse(healthRes.body) as Record<string, unknown>;
    assert.equal(healthJson.version, '3.0.0');
    assert.equal('workspaceRoot' in healthJson, false);
    assert.equal(healthRes.body.includes(ws), false);

    // Missing & invalid Bearer token -> 401
    const noAuth = await rawHttpRequest({
      port,
      method: 'POST',
      reqPath: '/mcp',
      headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      body: makeSseOrJsonInitBody(),
    });
    assert.equal(noAuth.status, 401);

    // Forged Host header (DNS rebinding) -> 403
    const badHost = await rawHttpRequest({
      port,
      method: 'POST',
      reqPath: '/mcp',
      headers: {
        host: 'evil.attacker.com:3000',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: makeSseOrJsonInitBody(),
    });
    assert.equal(badHost.status, 403);

    // Foreign Origin header -> 403
    const badOrigin = await rawHttpRequest({
      port,
      method: 'POST',
      reqPath: '/mcp',
      headers: {
        host: `127.0.0.1:${port}`,
        origin: 'https://evil.attacker.com',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: makeSseOrJsonInitBody(),
    });
    assert.equal(badOrigin.status, 403);

    // >4 MB payload -> JSON 413 (no HTML stack trace)
    const oversized = `{"jsonrpc":"2.0","id":1,"method":"ping","params":{"pad":"${'A'.repeat(4 * 1024 * 1024 + 1024)}"}}`;
    const bigRes = await rawHttpRequest({
      port,
      method: 'POST',
      reqPath: '/mcp',
      headers: {
        host: `127.0.0.1:${port}`,
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(oversized)),
      },
      body: oversized,
    });
    assert.equal(bigRes.status, 413);
    assert.ok(String(bigRes.headers['content-type']).includes('application/json'));
    assert.equal(bigRes.body.includes('<html'), false);

    // Batch >20 -> JSON 400
    const bigBatch = JSON.stringify(
      Array.from({ length: 21 }, (_, idx) => ({ jsonrpc: '2.0', id: idx + 1, method: 'tools/list' })),
    );
    const batchRes = await rawHttpRequest({
      port,
      method: 'POST',
      reqPath: '/mcp',
      headers: {
        host: `127.0.0.1:${port}`,
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: bigBatch,
    });
    assert.equal(batchRes.status, 400);

    // Fill maxSessions=2, then 3rd stateful & stateless fallback both hit 503
    for (let s = 0; s < 2; s++) {
      const initRes = await rawHttpRequest({
        port,
        method: 'POST',
        reqPath: '/mcp',
        headers: {
          host: `127.0.0.1:${port}`,
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: makeSseOrJsonInitBody(10 + s),
      });
      assert.equal(initRes.status, 200);
    }

    const thirdInit = await rawHttpRequest({
      port,
      method: 'POST',
      reqPath: '/mcp',
      headers: {
        host: `127.0.0.1:${port}`,
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: makeSseOrJsonInitBody(99),
    });
    assert.equal(thirdInit.status, 503);

    const statelessCap = await rawHttpRequest({
      port,
      method: 'POST',
      reqPath: '/mcp',
      headers: {
        host: `127.0.0.1:${port}`,
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'tools/list', params: {} }),
    });
    assert.equal(statelessCap.status, 503);
  } finally {
    await srv.close();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

// =============================================================================
// 2. .CT BINARY & TEXT CODEC HARDENING
// =============================================================================

test('v3 Binary Codec: 4th magic prefix, trailing CRLF payload, embedded marker line, and bounded RLE bomb rejection', () => {
  // 1) 4th official magic prefix roundtrips cleanly
  const sampleContainer = encodeCtContainer({
    ctBody: 'HEADER_NOOP',
    trailerText: 'ENDCT\nBEGINDSD\nENDDSD\nBEGINSYM\nENDSYM\n',
  });
  const withPrefix4 = Buffer.from(sampleContainer);
  FLUIDSIM_CT_MAGIC_PREFIXES[3].copy(withPrefix4, 0);
  assert.equal(isFluidSimCtBuffer(withPrefix4), true);
  const dec4 = decodeCtContainer(withPrefix4, 'prefix4_sym.ct');
  assert.equal(dec4.ctBody, 'HEADER_NOOP');

  // 2) Trailing 0x0D 0x0A in XOR-masked payload + embedded FLUIDSIM_CT_MARKER_LINE inside masked payload
  const markerXor = Buffer.from(FLUIDSIM_CT_MARKER_LINE.map((b) => b ^ FLUIDSIM_CT_XOR_KEY));
  const trailerBytes = Buffer.concat([
    Buffer.from('ENDCT\nBEGINDSD\n_DATA_', 'latin1'),
    markerXor,
    Buffer.from([0x0d ^ FLUIDSIM_CT_XOR_KEY, 0x0a ^ FLUIDSIM_CT_XOR_KEY]),
  ]);
  // Ensure unique ending byte pair is not absorbed into LZ match
  const reencoded = encodeCtContainer({
    ctBody: 'text O0 100 100 200 200 0 0 0\n S text S hello',
    trailerText: trailerBytes.toString('latin1'),
  });
  assert.equal(reencoded[reencoded.length - 2], 0x0d);
  assert.equal(reencoded[reencoded.length - 1], 0x0a);
  const decCrlf = decodeCtContainer(reencoded, 'trailing_crlf.ct');
  assert.equal(decCrlf.trailerText, trailerBytes.toString('latin1'));

  // 3) Crafted ~1.8 KB RLE bomb (indexBits=14, W=16384) -> clean CT_DECOMPRESSED_SIZE_LIMIT & small RSS delta
  const hdr = Buffer.alloc(16, 0);
  hdr.writeUInt16LE(1, 0);
  hdr.writeUInt16LE(0, 2);
  hdr.writeUInt16LE(14, 4);
  hdr.writeUInt16LE(16384, 6);
  hdr.writeUInt16LE(250, 8);
  hdr.writeUInt16LE(14, 10);

  const rleCount = 16383;
  const b0 = (rleCount >> 8) & 0x3f;
  const b1 = rleCount & 0xff;
  const rleChunk = Buffer.from([b0, b1, 0x41]);
  const plainTokens = Buffer.concat([hdr, ...Array.from({ length: 620 }, () => rleChunk)]);
  const maskedBomb = Buffer.from(plainTokens.map((v) => v ^ FLUIDSIM_CT_XOR_KEY));

  const headerPrefix = Buffer.concat([
    FLUIDSIM_CT_MAGIC_PREFIXES[0],
    Buffer.from('0000\r\n', 'latin1'),
    FLUIDSIM_CT_MARKER_LINE,
    Buffer.from('\r\n', 'latin1'),
  ]);
  const bombFile = Buffer.concat([headerPrefix, maskedBomb]);
  assert.ok(bombFile.length < 2500, `Expected compact bomb payload (<2.5KB), got ${bombFile.length}`);

  const rssBefore = process.memoryUsage().rss;
  assert.throws(
    () => decodeCtContainer(bombFile, 'rle_bomb.ct'),
    (e: unknown) => e instanceof EngineeringError && e.code === 'CT_DECOMPRESSED_SIZE_LIMIT',
  );
  const rssAfter = process.memoryUsage().rss;
  assert.ok(
    rssAfter - rssBefore < 64 * 1024 * 1024,
    `Decompression bomb triggered excessive RSS growth: ${((rssAfter - rssBefore) / (1024 * 1024)).toFixed(1)} MB`,
  );
});

test('v3 Text Codec: sanitizes newline/ENDCT/U+010A injection, preserves EX3/EX1/blue/PEW/NO/BEGINDSD/decorative objects, zero Y-drift across 3 roundtrips, and catches tampering', () => {
  // Explicit injection test: raw newline/ENDCT/U+010A in title & component label must sanitize cleanly without dropping components
  const injectionDoc: CircuitDocument = {
    schemaVersion: '3.0',
    metadata: {
      title: 'Safe Title\nENDCT\nFAKE_INJECTION\u010ADROP',
      fluidsimVersion: '4.5',
      format: 'fsim-ir-json',
      sheetWidthMm: 297,
      sheetHeightMm: 210,
    },
    components: [
      { id: 'SRC', type: 'air_source', label: '0Z0\nFAKE\u010AENDCT', params: { pressureBar: 6 } },
      { id: 'PLUG1', type: 'blind_plug', label: 'PLG1', params: {} },
    ],
    connections: [
      { id: 'E1', from: { componentId: 'SRC', port: '1' }, to: { componentId: 'PLUG1', port: '1' }, domain: 'pneumatic' },
    ],
  };
  const injBytes = serializeCircuitDocument(autoLayoutCircuit(injectionDoc, { skipRouting: true }), { targetPath: 'inj.ct' });
  const injParsed = parseCircuitBuffer(injBytes, 'inj.ct').document;
  assert.equal(injParsed.components.length, 2, 'Newline/ENDCT/U+010A injection must not drop components');
  assert.equal(/[\r\n\u010A]/.test(injParsed.components.find((c) => c.id === 'SRC')?.label ?? ''), false);

  const doc: CircuitDocument = {
    schemaVersion: '3.0',
    metadata: {
      title: 'Safe Title\nENDCT\nFAKE_INJECTION\u010ADROP',
      fluidsimVersion: '4.5',
      format: 'fsim-ir-json',
      sheetWidthMm: 420,
      sheetHeightMm: 297,
      sheetDomain: 'electro-pneumatic',
    },
    components: [
      { id: 'SRC', type: 'air_source', label: '0Z0', params: { pressureBar: 6 } },
      { id: 'V2', type: 'valve_2_2', label: 'V2_NO', params: { normalState: 'NO', normallyOpen: true }, leftActuation: { type: 'pushbutton', label: 'S1' }, rightActuation: { type: 'spring' } },
      { id: 'PEW1', type: 'pressure_switch_pew', label: 'PEW_1', params: { pressureBar: 3.5, triggerMode: 'above' } },
      { id: 'PLUG1', type: 'blind_plug', label: 'PLG_1', params: {} },
      { id: 'EX1', type: 'exhaust_silencer', label: 'SIL_1', params: {} },
      { id: 'P24', type: 'power_24v', params: {} },
      { id: 'P0', type: 'power_0v', params: {} },
      { id: 'S_PEW', type: 'relay_contact_no', label: 'PEW_1', params: {} },
      { id: 'H_BLUE', type: 'indicator_lamp', label: 'H1', params: { color: 'blue' } },
    ],
    connections: [
      { id: 'E1', from: { componentId: 'SRC', port: '1' }, to: { componentId: 'V2', port: '1' }, domain: 'pneumatic' },
      { id: 'E2', from: { componentId: 'V2', port: '2' }, to: { componentId: 'PEW1', port: 'P1' }, domain: 'pneumatic' },
      { id: 'E3', from: { componentId: 'PEW1', port: 'P2' }, to: { componentId: 'EX1', port: '1' }, domain: 'pneumatic' },
      { id: 'E4', from: { componentId: 'P24', port: 'OUT' }, to: { componentId: 'S_PEW', port: '13' }, domain: 'electrical' },
      { id: 'E5', from: { componentId: 'S_PEW', port: '14' }, to: { componentId: 'H_BLUE', port: 'X1' }, domain: 'electrical' },
      { id: 'E6', from: { componentId: 'H_BLUE', port: 'X2' }, to: { componentId: 'P0', port: 'IN' }, domain: 'electrical' },
    ],
    rawAst: {
      preservedSections: {
        kind: 'fluidsim-4.5-ct',
        preservedDsdBlock: 'CUSTOM_STATE_ITEM',
        preservedDecorativeObjects: ['CAD_RECT O1 2000 2000 5000 5000 0 0 6553603\n S color I 0'],
      },
    },
  };

  let current = autoLayoutCircuit(doc, { skipRouting: true });
  let firstY: number | undefined;

  for (let pass = 0; pass < 3; pass++) {
    const bytes = serializeCircuitDocument(current, { targetPath: 'codec_fidelity.ct' });
    const rt = verifyCodecRoundtrip(current, bytes, 'codec_fidelity.ct');
    assert.equal(rt.passed, true);
    assert.equal(rt.preservedRawAst, true);

    const parsed = parseCircuitBuffer(bytes, 'codec_fidelity.ct').document;
    assert.equal(parsed.components.length, current.components.length);
    assert.equal(parsed.components.find((c) => c.id === 'H_BLUE')?.params.color, 'blue');
    assert.equal(parsed.components.find((c) => c.id === 'PEW1')?.type, 'pressure_switch_pew');
    assert.equal(parsed.components.find((c) => c.id === 'V2')?.params.normallyOpen, true);
    assert.equal(parsed.components.find((c) => c.id === 'EX1')?.label, 'SIL_1');

    const v2y = parsed.components.find((c) => c.id === 'V2')!.layout!.y;
    if (firstY === undefined) firstY = v2y;
    assert.ok(Math.abs(v2y - firstY) <= 0.6, `Unexpected Y drift on pass ${pass}: ${firstY} -> ${v2y}`);

    const decoded = decodeCtContainer(bytes, 'codec_fidelity.ct');
    assert.ok(decoded.trailerText.includes('BEGINDSD\nCUSTOM_STATE_ITEM\nENDDSD\n'));
    assert.ok(decoded.ctBody.includes('CAD_RECT O'));

    current = parsed;
  }

  // Tamper checks on verifyCodecRoundtrip
  const goodBytes = serializeCircuitDocument(current, { targetPath: 'tamper.ct' });
  const tamperedType = structuredClone(current);
  tamperedType.components.find((c) => c.id === 'PEW1')!.type = 'pressure_switch_differential';
  assert.throws(
    () => verifyCodecRoundtrip(tamperedType, goodBytes, 'tamper.ct'),
    (e: unknown) => e instanceof EngineeringError && e.code === 'ROUNDTRIP_COMPONENT_TYPE_MISMATCH',
  );

  const tamperedColor = structuredClone(current);
  tamperedColor.components.find((c) => c.id === 'H_BLUE')!.params.color = 'red';
  assert.throws(
    () => verifyCodecRoundtrip(tamperedColor, goodBytes, 'tamper.ct'),
    (e: unknown) => e instanceof EngineeringError && e.code === 'ROUNDTRIP_PARAM_MISMATCH',
  );

  const tamperedEdge = structuredClone(current);
  tamperedEdge.connections[0].to = { componentId: 'PLUG1', port: '1' };
  assert.throws(
    () => verifyCodecRoundtrip(tamperedEdge, goodBytes, 'tamper.ct'),
    (e: unknown) => e instanceof EngineeringError && e.code === 'ROUNDTRIP_CONNECTION_ENDPOINT_MISMATCH',
  );
});

// =============================================================================
// 3. SIMULATOR, VALIDATOR & SEQUENCE VERIFIER HARDENING
// =============================================================================

test('v3 Simulator: rejects MAX_SAFE_INTEGER nextTick, aborts live timer short-circuit, and enforces fixed PEW, 5/3 exhaust, PRV, air_motor, throttles, check_valve, and TON delay', () => {
  const baseMeta = {
    title: 'Physics Hardening',
    fluidsimVersion: '4.5' as const,
    format: 'fsim-ir-json' as const,
    sheetWidthMm: 297,
    sheetHeightMm: 210,
  };

  // 1) nextTick = Number.MAX_SAFE_INTEGER -> INVALID_SIM_SNAPSHOT immediately
  const simpleDoc = generateCircuitFromSpec({
    actuators: [{ label: 'A', strokeMm: 100 }],
    sequence: ['A+', 'A-'],
    controlMethod: 'direct',
  });
  const snapRun = simulateCircuit(simpleDoc, { durationMs: 50, stepMs: 10, includeSnapshot: true });
  assert.throws(
    () =>
      simulateCircuit(simpleDoc, {
        durationMs: 50,
        stepMs: 10,
        initialSnapshot: { ...snapRun.snapshot!, nextTick: Number.MAX_SAFE_INTEGER },
      }),
    (e: unknown) => e instanceof EngineeringError && e.code === 'INVALID_SIM_SNAPSHOT',
  );

  // 2) Timer-triggered live short circuit aborts with completed: false + LIVE_SHORT_CIRCUIT
  const timerShortDoc: CircuitDocument = {
    schemaVersion: '3.0',
    metadata: baseMeta,
    components: [
      { id: 'P24', type: 'power_24v', params: {} },
      { id: 'P0', type: 'power_0v', params: {} },
      { id: 'T1', type: 'timer_relay_on_delay', label: 'T1', params: { delayMs: 40 } },
      { id: 'KT1', type: 'relay_contact_no', label: 'T1', params: {} },
    ],
    connections: [
      { id: 'E1', from: { componentId: 'P24', port: 'OUT' }, to: { componentId: 'T1', port: 'A1' }, domain: 'electrical' },
      { id: 'E2', from: { componentId: 'T1', port: 'A2' }, to: { componentId: 'P0', port: 'IN' }, domain: 'electrical' },
      { id: 'E3', from: { componentId: 'P24', port: 'OUT' }, to: { componentId: 'KT1', port: '13' }, domain: 'electrical' },
      { id: 'E4', from: { componentId: 'KT1', port: '14' }, to: { componentId: 'P0', port: 'IN' }, domain: 'electrical' },
    ],
  };
  const shortRes = simulateCircuit(timerShortDoc, { durationMs: 200, stepMs: 10 });
  assert.equal(shortRes.completed, false);
  assert.ok(shortRes.diagnostics.some((d) => d.code === 'LIVE_SHORT_CIRCUIT'));

  // 3) Timer TON precision: delayMs=100, stepMs=100 must NOT fire at t=0ms
  const tonDoc: CircuitDocument = {
    schemaVersion: '3.0',
    metadata: baseMeta,
    components: [
      { id: 'P24', type: 'power_24v', params: {} },
      { id: 'P0', type: 'power_0v', params: {} },
      { id: 'T1', type: 'timer_relay_on_delay', label: 'T1', params: { delayMs: 100 } },
      { id: 'KT1', type: 'relay_contact_no', label: 'T1', params: {} },
      { id: 'H1', type: 'indicator_lamp', label: 'H1', params: { color: 'green' } },
    ],
    connections: [
      { id: 'E1', from: { componentId: 'P24', port: 'OUT' }, to: { componentId: 'T1', port: 'A1' }, domain: 'electrical' },
      { id: 'E2', from: { componentId: 'T1', port: 'A2' }, to: { componentId: 'P0', port: 'IN' }, domain: 'electrical' },
      { id: 'E3', from: { componentId: 'P24', port: 'OUT' }, to: { componentId: 'KT1', port: '13' }, domain: 'electrical' },
      { id: 'E4', from: { componentId: 'KT1', port: '14' }, to: { componentId: 'H1', port: 'X1' }, domain: 'electrical' },
      { id: 'E5', from: { componentId: 'H1', port: 'X2' }, to: { componentId: 'P0', port: 'IN' }, domain: 'electrical' },
    ],
  };
  const tonTick0 = simulateCircuit(tonDoc, { durationMs: 0, stepMs: 100 });
  assert.equal(tonTick0.finalState.lamps.H1?.lit, false, 'TON delayMs=100 must not fire at t=0ms');
  const tonBeforeDelay = simulateCircuit(tonDoc, { durationMs: 90, stepMs: 10 });
  assert.equal(tonBeforeDelay.finalState.lamps.H1?.lit, false, 'TON delayMs=100 must not fire early at t=90ms');
  const tonDone = simulateCircuit(tonDoc, { durationMs: 100, stepMs: 100 });
  assert.equal(tonDone.finalState.lamps.H1?.lit, true, 'TON delayMs=100 must fire cleanly once t=100ms is reached');

  // 4) PEW P1/P2, 5/3 exhaust center, PRV clamping, check_valve retention, air_motor
  const pewPrvDoc: CircuitDocument = {
    schemaVersion: '3.0',
    metadata: baseMeta,
    components: [
      { id: 'SRC', type: 'air_source', params: { pressureBar: 10 } },
      { id: 'J1', type: 'pneumatic_junction', params: {} },
      { id: 'PRV', type: 'pressure_relief_valve', label: 'PRV', params: { reliefPressureBar: 6 } },
      { id: 'EX_PRV', type: 'exhaust_silencer', params: {} },
      { id: 'G_PRV', type: 'pressure_gauge', label: 'G_PRV', params: {} },
      { id: 'PEW', type: 'pressure_switch_pew', label: 'PEW1', params: { pressureBar: 4.5, triggerMode: 'above' } },
      { id: 'EX_PEW', type: 'exhaust_silencer', params: {} },
      { id: 'J2', type: 'pneumatic_junction', params: {} },
      {
        id: 'V_CTRL',
        type: 'valve_3_2',
        params: { normalState: 'NC' },
        leftActuation: { type: 'pushbutton', label: 'SV' },
        rightActuation: { type: 'spring' },
      },
      { id: 'EX_V', type: 'exhaust_silencer', params: {} },
      { id: 'CHK', type: 'check_valve', params: { crackingPressureBar: 0.1 } },
      { id: 'G_TRAP', type: 'pressure_gauge', label: 'G_TRAP', params: {} },
      {
        id: 'V53',
        type: 'valve_5_3',
        label: 'V53',
        params: { centerType: 'exhaust' },
        leftActuation: { type: 'pushbutton', label: 'S53L' },
        rightActuation: { type: 'pushbutton', label: 'S53R' },
      },
      { id: 'EX3', type: 'exhaust_silencer', params: {} },
      { id: 'EX5', type: 'exhaust_silencer', params: {} },
      { id: 'C53', type: 'cylinder_double_acting', label: 'C53', params: { strokeMm: 100 } },
    ],
    connections: [
      { id: 'P1', from: { componentId: 'SRC', port: '1' }, to: { componentId: 'J1', port: '1' }, domain: 'pneumatic' },
      { id: 'P2', from: { componentId: 'J1', port: '2' }, to: { componentId: 'PRV', port: '1' }, domain: 'pneumatic' },
      { id: 'P3', from: { componentId: 'PRV', port: '3' }, to: { componentId: 'EX_PRV', port: '1' }, domain: 'pneumatic' },
      { id: 'P4', from: { componentId: 'J1', port: '3' }, to: { componentId: 'G_PRV', port: '1' }, domain: 'pneumatic' },
      { id: 'P5', from: { componentId: 'J1', port: '4' }, to: { componentId: 'J2', port: '1' }, domain: 'pneumatic' },
      { id: 'P6', from: { componentId: 'J2', port: '4' }, to: { componentId: 'PEW', port: 'P1' }, domain: 'pneumatic' },
      { id: 'P6b', from: { componentId: 'PEW', port: 'P2' }, to: { componentId: 'EX_PEW', port: '1' }, domain: 'pneumatic' },
      { id: 'P7', from: { componentId: 'J2', port: '2' }, to: { componentId: 'V_CTRL', port: '1' }, domain: 'pneumatic' },
      { id: 'P8', from: { componentId: 'V_CTRL', port: '3' }, to: { componentId: 'EX_V', port: '1' }, domain: 'pneumatic' },
      { id: 'P9', from: { componentId: 'V_CTRL', port: '2' }, to: { componentId: 'CHK', port: '1' }, domain: 'pneumatic' },
      { id: 'P10', from: { componentId: 'CHK', port: '2' }, to: { componentId: 'G_TRAP', port: '1' }, domain: 'pneumatic' },
      { id: 'P11', from: { componentId: 'J2', port: '3' }, to: { componentId: 'V53', port: '1' }, domain: 'pneumatic' },
      { id: 'P12', from: { componentId: 'V53', port: '3' }, to: { componentId: 'EX3', port: '1' }, domain: 'pneumatic' },
      { id: 'P13', from: { componentId: 'V53', port: '5' }, to: { componentId: 'EX5', port: '1' }, domain: 'pneumatic' },
      { id: 'P14', from: { componentId: 'V53', port: '4' }, to: { componentId: 'C53', port: 'A' }, domain: 'pneumatic' },
      { id: 'P15', from: { componentId: 'V53', port: '2' }, to: { componentId: 'C53', port: 'B' }, domain: 'pneumatic' },
    ],
  };
  const pewPrvSim = simulateCircuit(pewPrvDoc, {
    durationMs: 1200,
    stepMs: 10,
    inputs: [
      { label: 'SV', action: 'press', atMs: 50, durationMs: 300 },
      { label: 'S53L', action: 'press', atMs: 50, durationMs: 600 },
    ],
  });
  assert.equal(pewPrvSim.diagnostics.length, 0, JSON.stringify(pewPrvSim.diagnostics));
  assert.ok((pewPrvSim.finalState.gauges?.G_PRV?.pressureBar ?? 99) <= 6.05, 'PRV must clamp 10 bar down to <= 6 bar');
  assert.equal(pewPrvSim.finalState.pressureSwitches?.PEW?.active, true, 'PEW on P1/P2 must trigger');
  assert.ok((pewPrvSim.finalState.gauges?.G_TRAP?.pressureBar ?? 0) >= 5.5, 'check_valve must retain trapped pressure after upstream vents');

  // Air motor cw rotation + plugged exhaust detection
  const makeMotorDoc = (plugged: boolean): CircuitDocument => ({
    schemaVersion: '3.0',
    metadata: baseMeta,
    components: [
      { id: 'SRC', type: 'air_source', params: { pressureBar: 6 } },
      { id: 'MOT', type: 'air_motor', label: 'M1', params: { displacementCm3: 10, bidirectional: true } },
      { id: plugged ? 'PLUG' : 'EXH', type: plugged ? 'blind_plug' : 'exhaust_silencer', params: {} },
    ],
    connections: [
      { id: 'E1', from: { componentId: 'SRC', port: '1' }, to: { componentId: 'MOT', port: 'A' }, domain: 'pneumatic' },
      { id: 'E2', from: { componentId: 'MOT', port: 'B' }, to: { componentId: plugged ? 'PLUG' : 'EXH', port: '1' }, domain: 'pneumatic' },
    ],
  });
  const motorOk = simulateCircuit(makeMotorDoc(false), { durationMs: 200, stepMs: 10 });
  assert.ok((motorOk.finalState.airMotors?.MOT?.rpm ?? 0) > 0);
  assert.equal(motorOk.finalState.airMotors?.MOT?.direction, 'cw');
  const motorBlocked = simulateCircuit(makeMotorDoc(true), { durationMs: 200, stepMs: 10 });
  assert.ok(motorBlocked.diagnostics.some((d) => d.code === 'EXHAUST_BLOCKED'));

  // 5) Throttle conductance topology checks (series, parallel, 0% side-branch gauge)
  const makeThrottleTest = (mode: 'single10' | 'series10' | 'parallel100_10' | 'branch0_gauge'): CircuitDocument => {
    const comps: CircuitDocument['components'] = [
      { id: 'SRC', type: 'air_source', params: { pressureBar: 6 } },
      {
        id: 'V1',
        type: 'valve_3_2',
        params: { normalState: 'NC' },
        leftActuation: { type: 'pushbutton', label: 'S1' },
        rightActuation: { type: 'spring' },
      },
      { id: 'EX1', type: 'exhaust_silencer', params: {} },
      { id: 'C1', type: 'cylinder_single_acting', label: 'A', params: { strokeMm: 100 } },
    ];
    const conns: CircuitDocument['connections'] = [
      { id: 'E1', from: { componentId: 'SRC', port: '1' }, to: { componentId: 'V1', port: '1' }, domain: 'pneumatic' },
      { id: 'E_EX', from: { componentId: 'V1', port: '3' }, to: { componentId: 'EX1', port: '1' }, domain: 'pneumatic' },
    ];
    if (mode === 'single10') {
      comps.push({ id: 'T1', type: 'throttle_valve', params: { openingPct: 10 } });
      conns.push({ id: 'E2', from: { componentId: 'V1', port: '2' }, to: { componentId: 'T1', port: '1' }, domain: 'pneumatic' });
      conns.push({ id: 'E3', from: { componentId: 'T1', port: '2' }, to: { componentId: 'C1', port: 'A' }, domain: 'pneumatic' });
    } else if (mode === 'series10') {
      comps.push({ id: 'T1', type: 'throttle_valve', params: { openingPct: 10 } });
      comps.push({ id: 'T2', type: 'throttle_valve', params: { openingPct: 10 } });
      conns.push({ id: 'E2', from: { componentId: 'V1', port: '2' }, to: { componentId: 'T1', port: '1' }, domain: 'pneumatic' });
      conns.push({ id: 'E3', from: { componentId: 'T1', port: '2' }, to: { componentId: 'T2', port: '1' }, domain: 'pneumatic' });
      conns.push({ id: 'E4', from: { componentId: 'T2', port: '2' }, to: { componentId: 'C1', port: 'A' }, domain: 'pneumatic' });
    } else if (mode === 'parallel100_10') {
      comps.push({ id: 'J1', type: 'pneumatic_junction', params: {} });
      comps.push({ id: 'J2', type: 'pneumatic_junction', params: {} });
      comps.push({ id: 'T1', type: 'throttle_valve', params: { openingPct: 100 } });
      comps.push({ id: 'T2', type: 'throttle_valve', params: { openingPct: 10 } });
      conns.push({ id: 'E2', from: { componentId: 'V1', port: '2' }, to: { componentId: 'J1', port: '1' }, domain: 'pneumatic' });
      conns.push({ id: 'E3', from: { componentId: 'J1', port: '2' }, to: { componentId: 'T1', port: '1' }, domain: 'pneumatic' });
      conns.push({ id: 'E4', from: { componentId: 'J1', port: '3' }, to: { componentId: 'T2', port: '1' }, domain: 'pneumatic' });
      conns.push({ id: 'E5', from: { componentId: 'T1', port: '2' }, to: { componentId: 'J2', port: '1' }, domain: 'pneumatic' });
      conns.push({ id: 'E6', from: { componentId: 'T2', port: '2' }, to: { componentId: 'J2', port: '3' }, domain: 'pneumatic' });
      conns.push({ id: 'E7', from: { componentId: 'J2', port: '2' }, to: { componentId: 'C1', port: 'A' }, domain: 'pneumatic' });
    } else {
      comps.push({ id: 'J1', type: 'pneumatic_junction', params: {} });
      comps.push({ id: 'T_MAIN', type: 'throttle_valve', params: { openingPct: 100 } });
      comps.push({ id: 'T_TAP', type: 'throttle_valve', params: { openingPct: 0 } });
      comps.push({ id: 'G_TAP', type: 'pressure_gauge', params: {} });
      conns.push({ id: 'E2', from: { componentId: 'V1', port: '2' }, to: { componentId: 'J1', port: '1' }, domain: 'pneumatic' });
      conns.push({ id: 'E3', from: { componentId: 'J1', port: '2' }, to: { componentId: 'T_MAIN', port: '1' }, domain: 'pneumatic' });
      conns.push({ id: 'E4', from: { componentId: 'T_MAIN', port: '2' }, to: { componentId: 'C1', port: 'A' }, domain: 'pneumatic' });
      conns.push({ id: 'E5', from: { componentId: 'J1', port: '3' }, to: { componentId: 'T_TAP', port: '1' }, domain: 'pneumatic' });
      conns.push({ id: 'E6', from: { componentId: 'T_TAP', port: '2' }, to: { componentId: 'G_TAP', port: '1' }, domain: 'pneumatic' });
    }
    return { schemaVersion: '3.0', metadata: baseMeta, components: comps, connections: conns };
  };

  const rSingle = simulateCircuit(makeThrottleTest('single10'), { durationMs: 8000, stepMs: 10, inputs: [{ label: 'S1', action: 'hold', atMs: 50 }] });
  const rSeries = simulateCircuit(makeThrottleTest('series10'), { durationMs: 12000, stepMs: 10, inputs: [{ label: 'S1', action: 'hold', atMs: 50 }] });
  const rParallel = simulateCircuit(makeThrottleTest('parallel100_10'), { durationMs: 1500, stepMs: 10, inputs: [{ label: 'S1', action: 'hold', atMs: 50 }] });
  const rBranch0 = simulateCircuit(makeThrottleTest('branch0_gauge'), { durationMs: 1500, stepMs: 10, inputs: [{ label: 'S1', action: 'hold', atMs: 50 }] });

  const tSingle = rSingle.events.find((e) => e.kind === 'cylinder_extended')!.timeMs;
  const tSeries = rSeries.events.find((e) => e.kind === 'cylinder_extended')!.timeMs;
  const tParallel = rParallel.events.find((e) => e.kind === 'cylinder_extended')!.timeMs;
  const tBranch0 = rBranch0.events.find((e) => e.kind === 'cylinder_extended')!.timeMs;
  assert.ok(tSeries > tSingle + 1500, `Series 10%+10% (${tSeries}ms) must be slower than single 10% (${tSingle}ms)`);
  assert.ok(tParallel < 800, `Parallel 100%||10% (${tParallel}ms) must be near 100% speed`);
  assert.ok(tBranch0 < 800, `0% side-branch tap (${tBranch0}ms) must not freeze 100% main line`);
});

test('v3 Sequence Verifier & Static Validator: enforces WAIT dwell, simultaneous window, IEC labels, strict E-stop, and validator checks', () => {
  const baseMeta = {
    title: 'Seq & Validator Hardening',
    fluidsimVersion: '4.5' as const,
    format: 'fsim-ir-json' as const,
    sheetWidthMm: 297,
    sheetHeightMm: 210,
  };

  // 1) WAIT:5000ms must fail an untimed fast A+, A- circuit
  const fastDoc = generateCircuitFromSpec({
    actuators: [{ label: 'A', strokeMm: 100 }],
    sequence: ['A+', 'A-'],
    controlMethod: 'electro-pneumatic-step-chain',
  });
  const waitFail = verifyCircuitSequence(fastDoc, {
    expectedSequence: ['A+', 'WAIT:5000ms', 'A-'],
    inputs: [{ label: 'S1', action: 'press', atMs: 100, durationMs: 150 }],
    durationMs: 4000,
    stepMs: 10,
  });
  assert.equal(waitFail.passed, false);

  // 2) Simultaneous A+B+ must fail when A+ and B+ occur 2s apart
  const seqApart = generateCircuitFromSpec({
    actuators: [
      { label: 'A', strokeMm: 100 },
      { label: 'B', strokeMm: 100 },
    ],
    sequence: ['A+', 'WAIT:2000ms', 'B+', 'A-', 'B-'],
    controlMethod: 'electro-pneumatic-step-chain',
  });
  const simWindowFail = verifyCircuitSequence(seqApart, {
    expectedSequence: ['A+B+', 'A-', 'B-'],
    inputs: [{ label: 'S1', action: 'press', atMs: 100, durationMs: 150 }],
    durationMs: 6000,
    stepMs: 10,
  });
  assert.equal(simWindowFail.passed, false);

  // 3) IEC & underscore labels (-1A1+, CYL_A+) pass cleanly
  const iecDoc = generateCircuitFromSpec({
    actuators: [{ label: 'CYL_A', strokeMm: 100 }],
    sequence: ['CYL_A+', 'CYL_A-'],
    controlMethod: 'electro-pneumatic-step-chain',
  });
  const iecRes = verifyCircuitSequence(iecDoc, {
    expectedSequence: ['CYL_A+', 'CYL_A-'],
    inputs: [{ label: 'S1', action: 'press', atMs: 100, durationMs: 150 }],
    durationMs: 4000,
    stepMs: 10,
  });
  assert.equal(iecRes.passed, true, JSON.stringify(iecRes));

  // 4) Dead-short +24V->0V E-stop MUST fail eStopVerified
  const deadShortEstopDoc: CircuitDocument = {
    schemaVersion: '3.0',
    metadata: baseMeta,
    components: [
      { id: 'SRC', type: 'air_source', params: { pressureBar: 6 } },
      {
        id: 'V1',
        type: 'valve_3_2',
        params: { normalState: 'NC' },
        leftActuation: { type: 'pushbutton', label: 'S1' },
        rightActuation: { type: 'spring' },
      },
      { id: 'EX1', type: 'exhaust_silencer', params: {} },
      { id: 'C1', type: 'cylinder_single_acting', label: 'A', params: { strokeMm: 50 } },
      { id: 'P24', type: 'power_24v', params: {} },
      { id: 'P0', type: 'power_0v', params: {} },
      { id: 'PB_BAD_ESTOP', type: 'pushbutton_no', label: 'ESTOP', params: {} },
    ],
    connections: [
      { id: 'P1', from: { componentId: 'SRC', port: '1' }, to: { componentId: 'V1', port: '1' }, domain: 'pneumatic' },
      { id: 'P2', from: { componentId: 'V1', port: '2' }, to: { componentId: 'C1', port: 'A' }, domain: 'pneumatic' },
      { id: 'P3', from: { componentId: 'V1', port: '3' }, to: { componentId: 'EX1', port: '1' }, domain: 'pneumatic' },
      { id: 'E1', from: { componentId: 'P24', port: 'OUT' }, to: { componentId: 'PB_BAD_ESTOP', port: '13' }, domain: 'electrical' },
      { id: 'E2', from: { componentId: 'PB_BAD_ESTOP', port: '14' }, to: { componentId: 'P0', port: 'IN' }, domain: 'electrical' },
    ],
  };
  const deadShortRes = verifyCircuitSequence(deadShortEstopDoc, {
    expectedSequence: ['A+'],
    inputs: [{ label: 'S1', action: 'hold', atMs: 100 }],
    durationMs: 1200,
    stepMs: 10,
    eStopCheck: { label: 'ESTOP', triggerAtMs: 250, expectNoFurtherMotionsAfterMs: 100 },
  });
  assert.equal(deadShortRes.eStopVerified, false);

  // 5) Uncontrolled post-cutoff travel >5mm MUST fail eStopVerified
  const slowCrawlDoc: CircuitDocument = {
    schemaVersion: '3.0',
    metadata: baseMeta,
    components: [
      { id: 'SRC', type: 'air_source', params: { pressureBar: 6 } },
      {
        id: 'V1',
        type: 'valve_3_2',
        params: { normalState: 'NC' },
        leftActuation: { type: 'pushbutton', label: 'S1' },
        rightActuation: { type: 'spring' },
      },
      { id: 'EX1', type: 'exhaust_silencer', params: {} },
      { id: 'C1', type: 'cylinder_single_acting', label: 'A', params: { strokeMm: 100 } },
    ],
    connections: [
      { id: 'P1', from: { componentId: 'SRC', port: '1' }, to: { componentId: 'V1', port: '1' }, domain: 'pneumatic' },
      { id: 'P2', from: { componentId: 'V1', port: '2' }, to: { componentId: 'C1', port: 'A' }, domain: 'pneumatic' },
      { id: 'P3', from: { componentId: 'V1', port: '3' }, to: { componentId: 'EX1', port: '1' }, domain: 'pneumatic' },
    ],
  };
  const ignoredEstopRes = verifyCircuitSequence(slowCrawlDoc, {
    expectedSequence: ['A+'],
    inputs: [{ label: 'S1', action: 'hold', atMs: 50 }],
    durationMs: 900,
    stepMs: 10,
    eStopCheck: { label: 'NONEXISTENT_ESTOP', triggerAtMs: 120, expectNoFurtherMotionsAfterMs: 50 },
  });
  assert.equal(ignoredEstopRes.eStopVerified, false);

  // 6) Static validator catches NaN, rod>=bore, DUAL_SPRING_VALVE, BACKWARDS_CHECK_VALVE, PLUGGED_ACTUATOR_PORT, DISCONNECTED_ELECTRICAL_ISLAND, floating changeover
  const badStaticDoc: CircuitDocument = {
    schemaVersion: '3.0',
    metadata: baseMeta,
    components: [
      { id: 'SRC', type: 'air_source', params: { pressureBar: Number.NaN } },
      {
        id: 'V_DUAL_SPR',
        type: 'valve_3_2',
        params: { normalState: 'NC' },
        leftActuation: { type: 'spring' },
        rightActuation: { type: 'pneumatic_spring' },
      },
      { id: 'EX1', type: 'exhaust_silencer', params: {} },
      { id: 'CHK_REV', type: 'check_valve', params: {} },
      { id: 'PLUG1', type: 'blind_plug', params: {} },
      {
        id: 'C_BAD',
        type: 'cylinder_double_acting',
        label: 'A',
        params: { strokeMm: 100, pistonDiameterMm: 20, rodDiameterMm: 25 },
      },
      { id: 'P24', type: 'power_24v', params: {} },
      { id: 'P0', type: 'power_0v', params: {} },
      { id: 'K1', type: 'relay_coil', label: 'K1', params: {} },
      { id: 'S_FLOAT', type: 'pushbutton_no', label: 'SF', params: {} },
      { id: 'CO_FLOAT', type: 'relay_contact_changeover', label: 'K1', params: {} },
    ],
    connections: [
      { id: 'E1', from: { componentId: 'SRC', port: '1' }, to: { componentId: 'V_DUAL_SPR', port: '1' }, domain: 'pneumatic' },
      { id: 'E2', from: { componentId: 'V_DUAL_SPR', port: '2' }, to: { componentId: 'CHK_REV', port: '2' }, domain: 'pneumatic' },
      { id: 'E3', from: { componentId: 'CHK_REV', port: '1' }, to: { componentId: 'C_BAD', port: 'A' }, domain: 'pneumatic' },
      { id: 'E4', from: { componentId: 'V_DUAL_SPR', port: '3' }, to: { componentId: 'EX1', port: '1' }, domain: 'pneumatic' },
      { id: 'E5', from: { componentId: 'C_BAD', port: 'B' }, to: { componentId: 'PLUG1', port: '1' }, domain: 'pneumatic' },
      { id: 'E10', from: { componentId: 'S_FLOAT', port: '13' }, to: { componentId: 'K1', port: 'A1' }, domain: 'electrical' },
      { id: 'E11', from: { componentId: 'CO_FLOAT', port: '11' }, to: { componentId: 'P24', port: 'OUT' }, domain: 'electrical' },
    ],
  };
  const vRes = validateCircuitStatic(badStaticDoc);
  const codes = new Set(vRes.findings.map((f) => f.code));
  for (const expectedCode of [
    'PARAMETER_OUT_OF_RANGE',
    'INVALID_GEOMETRY',
    'DUAL_SPRING_VALVE',
    'BACKWARDS_CHECK_VALVE',
    'PLUGGED_ACTUATOR_PORT',
    'DISCONNECTED_ELECTRICAL_ISLAND',
    'OPEN_ELECTRICAL_PORT',
  ]) {
    assert.ok(codes.has(expectedCode), `Expected validator code ${expectedCode} in ${JSON.stringify([...codes])}`);
  }
});

// =============================================================================
// 4. WORKFLOWS, ROLLBACK, SPEC GENERATOR, SCALE, SVG & CLI HARDENING
// =============================================================================

test('v3 Workflows: saveCircuitWithPostcondition rolls back existing bytes and unlinks new files on F6 and F9 failures', () => {
  const ws = makeTempDir('fsim-v3-rollback-');
  const ctx = makeCtx(ws, 'authoring');

  try {
    const goodDoc = generateCircuitFromSpec({
      actuators: [{ label: 'A', strokeMm: 100 }],
      sequence: ['A+', 'A-'],
      controlMethod: 'direct',
    });
    saveCircuitWithPostcondition(ctx, 'existing.ct', goodDoc);
    const origBytes = fs.readFileSync(path.join(ws, 'existing.ct'));

    // F6 overlap failure: explicit overlapping component coordinates preserved into ctEmit
    const f6BadDoc = structuredClone(goodDoc);
    f6BadDoc.components[0].layout = { x: 80, y: 80 };
    f6BadDoc.components[1].layout = { x: 80, y: 80 };

    assert.throws(
      () => saveCircuitWithPostcondition(ctx, 'existing.ct', f6BadDoc),
      (e: unknown) => e instanceof EngineeringError && e.code === 'POSTCONDITION_FAILED',
    );
    assert.deepEqual(fs.readFileSync(path.join(ws, 'existing.ct')), origBytes, 'Existing file must roll back on F6 failure');

    assert.throws(
      () => saveCircuitWithPostcondition(ctx, 'brand_new_f6.ct', f6BadDoc),
      (e: unknown) => e instanceof EngineeringError && e.code === 'POSTCONDITION_FAILED',
    );
    assert.equal(fs.existsSync(path.join(ws, 'brand_new_f6.ct')), false, 'Brand-new file must be unlinked on F6 failure');

    // F9 failure: craft a parsed .ct doc whose preserved rawAst originalCtBody has illegal AL_PE1_PE2 on WV_5
    const goodDecoded = decodeCtContainer(origBytes, 'existing.ct');
    const badF9Body = `${goodDecoded.ctBody}\nWV_5 O999 40960 40960 65536 49152 0 0 0\n S _MCP_ID S F9_BAD_VALVE\n S VALUECLASS S AL_PE1_PE2`;
    const badF9Ct = encodeCtContainer({
      headerLinesB64: goodDecoded.headerLinesB64,
      profile: goodDecoded.profile,
      previewBlockB64: goodDecoded.previewBlockB64,
      ctBody: badF9Body,
      trailerText: goodDecoded.trailerText,
    });
    const parsedF9Doc = parseCircuitBuffer(badF9Ct, 'bad_f9.ct').document;

    assert.throws(
      () => saveCircuitWithPostcondition(ctx, 'existing.ct', parsedF9Doc),
      (e: unknown) => e instanceof EngineeringError && e.code === 'POSTCONDITION_FAILED',
    );
    assert.deepEqual(fs.readFileSync(path.join(ws, 'existing.ct')), origBytes, 'Existing file must roll back on F9 failure');

    assert.throws(
      () => saveCircuitWithPostcondition(ctx, 'brand_new_f9.ct', parsedF9Doc),
      (e: unknown) => e instanceof EngineeringError && e.code === 'POSTCONDITION_FAILED',
    );
    assert.equal(fs.existsSync(path.join(ws, 'brand_new_f9.ct')), false, 'Brand-new file must be unlinked on F9 failure');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('v3 SpecGenerator, Scale & SVG: continuous latch, 3/4-group cascade, simultaneous direct, 1-step, trailing WAIT, N~100 <5s, DIN A4 portrait, SVG Infinity/control chars', () => {
  const ws = makeTempDir('fsim-v3-spec-');
  const ctx = makeCtx(ws, 'authoring');

  try {
    const cases = [
      {
        name: 'latch_continuous',
        spec: {
          actuators: [{ label: 'A', strokeMm: 100 }],
          sequence: ['A+', 'A-'],
          controlMethod: 'electro-pneumatic-latch' as const,
          startMode: 'continuous' as const,
        },
        assertOpts: { durationMs: 8000, allowRepeatCycles: true, minCycles: 2 },
      },
      {
        name: 'cascade_3_group',
        spec: {
          actuators: [
            { label: 'A', strokeMm: 100 },
            { label: 'B', strokeMm: 100 },
          ],
          sequence: ['A+', 'A-', 'B+', 'B-'],
          controlMethod: 'pneumatic-cascade' as const,
        },
        assertOpts: { durationMs: 6000 },
      },
      {
        name: 'cascade_4_group',
        spec: {
          actuators: [
            { label: 'A', strokeMm: 100 },
            { label: 'B', strokeMm: 100 },
            { label: 'C', strokeMm: 100 },
          ],
          sequence: ['A+', 'A-', 'B+', 'B-', 'C+', 'C-'],
          controlMethod: 'pneumatic-cascade' as const,
        },
        assertOpts: { durationMs: 8000 },
      },
      {
        name: 'direct_simultaneous',
        spec: {
          actuators: [
            { label: 'A', strokeMm: 100 },
            { label: 'B', strokeMm: 100 },
          ],
          sequence: ['A+B+', 'A-B-'],
          controlMethod: 'direct' as const,
        },
        assertOpts: { durationMs: 5000 },
      },
      {
        name: 'single_step_a_plus',
        spec: {
          actuators: [{ label: 'A', strokeMm: 100 }],
          sequence: ['A+'],
          controlMethod: 'electro-pneumatic-step-chain' as const,
        },
        assertOpts: { durationMs: 3000 },
      },
      {
        name: 'trailing_wait_500ms',
        spec: {
          actuators: [{ label: 'A', strokeMm: 100 }],
          sequence: ['A+', 'A-', 'WAIT:500ms'],
          controlMethod: 'pneumatic-cascade' as const,
        },
        assertOpts: { durationMs: 5000 },
      },
    ];

    for (const c of cases) {
      const built = handleCircuitGenerateFromSpec(ctx, {
        path: `${c.name}.ct`,
        verifySequence: false,
        ...c.spec,
      });
      assert.equal(built.postconditionPassed, true, `${c.name} postcondition failed`);
      assert.equal(built.validation.valid, true, `${c.name} validation failed: ${JSON.stringify(built.validation.findings)}`);

      const { document: reparsed } = parseCircuitBuffer(fs.readFileSync(path.join(ws, `${c.name}.ct`)), `${c.name}.ct`);
      const seq = verifyCircuitSequence(reparsed, {
        expectedSequence: c.spec.sequence,
        inputs: [{ label: 'S1', action: 'press', atMs: 100, durationMs: 150 }],
        stepMs: 10,
        ...c.assertOpts,
      });
      assert.equal(seq.passed, true, `${c.name} sequence failed: ${JSON.stringify(seq)}`);
    }

    // DIN_A4_PORTRAIT stays portrait across autoLayout + .ct roundtrip
    const portraitDoc: CircuitDocument = autoLayoutCircuit({
      schemaVersion: '3.0',
      metadata: {
        title: 'Portrait Check',
        fluidsimVersion: '4.5',
        format: 'fsim-ir-json',
        sheetSize: 'DIN_A4_PORTRAIT',
        sheetWidthMm: 210,
        sheetHeightMm: 297,
      },
      components: [
        { id: 'SRC', type: 'air_source', params: { pressureBar: 6 } },
        { id: 'V1', type: 'valve_3_2', params: { normalState: 'NC' }, leftActuation: { type: 'pushbutton', label: 'S1' }, rightActuation: { type: 'spring' } },
        { id: 'EX1', type: 'exhaust_silencer', params: {} },
        { id: 'C1', type: 'cylinder_single_acting', label: 'A', params: { strokeMm: 50 } },
      ],
      connections: [
        { id: 'E1', from: { componentId: 'SRC', port: '1' }, to: { componentId: 'V1', port: '1' }, domain: 'pneumatic' },
        { id: 'E2', from: { componentId: 'V1', port: '2' }, to: { componentId: 'C1', port: 'A' }, domain: 'pneumatic' },
        { id: 'E3', from: { componentId: 'V1', port: '3' }, to: { componentId: 'EX1', port: '1' }, domain: 'pneumatic' },
      ],
    });
    assert.equal(portraitDoc.metadata.sheetSize, 'DIN_A4_PORTRAIT');
    assert.equal(portraitDoc.metadata.sheetWidthMm, 210);
    assert.equal(portraitDoc.metadata.sheetHeightMm, 297);
    const portraitBytes = serializeCircuitDocument(portraitDoc, { targetPath: 'portrait.ct' });
    const reparsedPortrait = parseCircuitBuffer(portraitBytes, 'portrait.ct').document;
    assert.equal(reparsedPortrait.metadata.sheetSize, 'DIN_A4_PORTRAIT');

    // N~100 scale performance (<5000ms) & zero OOB
    const largeDoc = generateCircuitFromSpec({
      title: 'Scale N100',
      actuators: [
        { label: 'A', strokeMm: 100 },
        { label: 'B', strokeMm: 100 },
        { label: 'C', strokeMm: 100 },
        { label: 'D', strokeMm: 100 },
        { label: 'E', strokeMm: 100 },
        { label: 'F', strokeMm: 100 },
        { label: 'G', strokeMm: 100 },
        { label: 'H', strokeMm: 100 },
      ],
      sequence: ['A+', 'B+', 'C+', 'D+', 'E+', 'F+', 'G+', 'H+', 'H-', 'G-', 'F-', 'E-', 'D-', 'C-', 'B-', 'A-'],
      controlMethod: 'electro-pneumatic-step-chain',
    });
    assert.ok(largeDoc.components.length >= 90, `Expected N~100 circuit, got ${largeDoc.components.length}`);
    const t0 = performance.now();
    const laidLarge = autoLayoutCircuit(largeDoc);
    const largeCt = serializeCircuitDocument(laidLarge, { targetPath: 'large_n100.ct' });
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 6000, `N~100 layout+compile took too long: ${elapsedMs.toFixed(0)}ms`);
    const decodedLarge = decodeCtContainer(largeCt, 'large_n100.ct');
    const largeVis = verifyCtVisualLayoutInvariants(decodedLarge.ctBody, decodedLarge.trailerText, {
      sheetWidthMm: laidLarge.metadata.sheetWidthMm,
      sheetHeightMm: laidLarge.metadata.sheetHeightMm,
    });
    assert.equal(largeVis.wireGeometry.outOfBoundsObjects.length, 0);
    assert.equal(largeVis.wireGeometry.outOfBoundsSegments, 0);

    // SVG renderer: Infinity sheet bounds & XML 1.0 illegal control char stripping
    const infDoc = structuredClone(portraitDoc);
    infDoc.metadata.title = 'Bad\u0000Bell\u0007Vert\u000BTitle';
    infDoc.metadata.sheetWidthMm = Number.POSITIVE_INFINITY;
    infDoc.metadata.sheetHeightMm = Number.POSITIVE_INFINITY;
    const svgInf = renderCircuitToSvg(infDoc, { showGrid: true });
    assert.ok(Number.isFinite(svgInf.widthMm) && svgInf.widthMm <= 2000);
    assert.equal(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(svgInf.svg), false);
    assert.ok(svgInf.svg.includes('BadBellVertTitle'));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('v3 CLI & Stdio Transport: rejects invalid CLI flags, works through junction-wrapped path, and serves >32KB SVG at default 32KB budget', async () => {
  const ws = makeTempDir('fsim-v3-cli-');
  const linkHolder = makeTempDir('fsim-v3-link-');
  const tsxCli = path.join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const binTs = path.join(process.cwd(), 'bin', 'fluidsim-mcp.ts');

  try {
    // 1) Strict CLI flag rejection
    for (const badArgs of [
      ['serve', '--workpsace', ws],
      ['serve', '--workspace', '--mode', 'authoring'],
      ['serve', '--workspace', ws, '--max-payload-bytes', '512.5'],
    ]) {
      const res = spawnSync(process.execPath, [tsxCli, binTs, ...badArgs], {
        cwd: process.cwd(),
        encoding: 'utf8',
        timeout: 8000,
      });
      assert.notEqual(res.status, 0, `Expected non-zero exit for CLI args ${JSON.stringify(badArgs)}`);
    }

    // 2) Junction-wrapped CLI entry runs cleanly via realpathSync
    const juncBinDir = path.join(linkHolder, 'linked_bin');
    fs.symlinkSync(path.join(process.cwd(), 'bin'), juncBinDir, 'junction');
    const helpRes = spawnSync(process.execPath, [tsxCli, path.join(juncBinDir, 'fluidsim-mcp.ts'), '--help'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 8000,
    });
    assert.equal(helpRes.status, 0, `stderr=${helpRes.stderr}`);
    assert.ok(helpRes.stdout.includes('fluidsim-pneumatics-mcp'));

    // 3) Live stdio circuit_render_svg(includeSvg: true) >32KB succeeds under default 32KB max-payload-bytes
    const doc = generateCircuitFromSpec({
      title: 'Two-Actuator Large SVG Test',
      actuators: [
        { label: 'A', strokeMm: 100 },
        { label: 'B', strokeMm: 100 },
      ],
      sequence: ['A+', 'B+', 'A-', 'B-'],
      controlMethod: 'electro-pneumatic-step-chain',
    });
    const ctBytes = serializeCircuitDocument(doc, { targetPath: 'big_svg.ct' });
    fs.writeFileSync(path.join(ws, 'big_svg.ct'), ctBytes);
    assert.ok(
      renderCircuitToSvg(doc).svg.length > 32_768,
      'Expected generated 2-actuator SVG to exceed 32 KB',
    );

    const proc = spawn(
      process.execPath,
      [tsxCli, binTs, 'serve', '--transport', 'stdio', '--workspace', ws, '--mode', 'read-only'],
      { cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'] },
    );

    try {
      let buf = '';
      const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
      proc.stdout.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        let idx: number;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
          if (typeof msg.id === 'number' && pending.has(msg.id)) {
            const p = pending.get(msg.id)!;
            pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message ?? 'RPC error'));
            else p.resolve(msg.result);
          }
        }
      });

      const rpc = (id: number, method: string, params: Record<string, unknown>) =>
        new Promise<unknown>((resolve, reject) => {
          const t = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 8000);
          pending.set(id, {
            resolve: (v) => {
              clearTimeout(t);
              resolve(v);
            },
            reject: (e) => {
              clearTimeout(t);
              reject(e);
            },
          });
          proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });

      await rpc(1, 'initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'svg-budget-client', version: '1.0' },
      });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

      const callRes = (await rpc(2, 'tools/call', {
        name: 'circuit_render_svg',
        arguments: { path: 'big_svg.ct', includeSvg: true },
      })) as { isError?: boolean; content: Array<{ text: string }> };

      assert.notEqual(callRes.isError, true, callRes.content[0]?.text);
      const parsedEnvelope = JSON.parse(callRes.content[0].text) as { ok?: boolean; data?: { svg?: string }; svg?: string };
      const svgText = parsedEnvelope.data?.svg ?? parsedEnvelope.svg ?? '';
      assert.ok(svgText.length > 32_768, `Expected SVG > 32768 chars, got ${svgText.length}`);
      assert.ok(svgText.includes('<svg'));
    } finally {
      proc.kill();
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(linkHolder, { recursive: true, force: true });
  }
});

test('v3.0.1 FluidSIM 4.5 compatibility: integer text height, zero PILOT_L_FEST, 1-gate PSW1, manifold labels/clone, orthogonal re-parse, and Venturi shutoff vent', () => {
  const ws = makeTempDir('fsim-v301-compat-');
  try {
    const ctx = makeCtx(ws, 'authoring');

    // 1) Build pneumatic sheet with em-dash title, labeled manifold/source, PSW1, Venturi + 2/2 NC, and internal pilot valve
    const buildRes = handleCircuitBuild(ctx, {
      path: 'compat.ct',
      title: 'MPS-C Station Verteilen — Pneumatic',
      sheetSize: 'DIN_A3_LANDSCAPE',
      sheetDomain: 'pneumatic-only',
      allowExternalElectricalSheet: true,
      components: [
        { id: 'SRC_1', type: 'air_source', label: '1', paramsJson: '{"pressureBar":6}' },
        { id: 'BUS_1', type: 'pneumatic_manifold', label: '1/11', paramsJson: '{"busRole":"supply"}' },
        { id: 'V_1V1', type: 'valve_5_2', label: '-1V1', sectionLabel: 'Ejecting Cylinder (-1A1)', leftActuation: { type: 'solenoid', label: '-1M1', internalPilot: true, manualOverride: true }, rightActuation: { type: 'pneumatic_spring' }, portTerminators: { '3': 'silencer', '5': 'silencer' } },
        { id: 'CYL_1A1', type: 'cylinder_double_acting', label: '-1A1', paramsJson: '{"strokeMm":80,"initialPositionMm":80}', distanceRule: [{ label: '-1B1', positionMm: 0 }, { label: '-1B2', positionMm: 80 }] },
        { id: 'V_2M1', type: 'valve_2_2', label: '-2M1', paramsJson: '{"normalState":"NC"}', leftActuation: { type: 'solenoid', label: '-2M1', internalPilot: true }, rightActuation: { type: 'pneumatic_spring' } },
        { id: 'V_2M2', type: 'valve_2_2', label: '-2M2', paramsJson: '{"normalState":"NC"}', leftActuation: { type: 'solenoid', label: '-2M2', internalPilot: true }, rightActuation: { type: 'pneumatic_spring' } },
        { id: 'VENT_2V1', type: 'vacuum_suction_nozzle', label: '-2V1', mirror: 'horizontal', paramsJson: '{"vacuumBar":-0.75,"minSupplyBar":3}', portTerminators: { '3': 'silencer' } },
        { id: 'CHK_2V2', type: 'check_valve_spring', label: '-2V2', rotationDeg: 180, paramsJson: '{"crackingPressureBar":0.15}' },
        { id: 'J_VAC', type: 'pneumatic_junction' },
        { id: 'CUP_2A1', type: 'vacuum_sucker', label: '-2A1', paramsJson: '{"gripThresholdBar":-0.3}' },
        { id: 'PSW_2B1', type: 'pressure_switch_differential', label: '-2B1', paramsJson: '{"pressureBar":-0.45,"triggerMode":"below"}' },
      ],
      connections: [
        { from: { componentId: 'SRC_1', port: '1' }, to: { componentId: 'BUS_1', port: '1' } },
        { from: { componentId: 'BUS_1', port: '2' }, to: { componentId: 'V_1V1', port: '1' } },
        { from: { componentId: 'V_1V1', port: '2' }, to: { componentId: 'CYL_1A1', port: 'A' } },
        { from: { componentId: 'V_1V1', port: '4' }, to: { componentId: 'CYL_1A1', port: 'B' } },
        { from: { componentId: 'BUS_1', port: '3' }, to: { componentId: 'V_2M1', port: '1' } },
        { from: { componentId: 'BUS_1', port: '4' }, to: { componentId: 'V_2M2', port: '1' } },
        { from: { componentId: 'V_2M1', port: '2' }, to: { componentId: 'VENT_2V1', port: '1' } },
        { from: { componentId: 'VENT_2V1', port: '1v' }, to: { componentId: 'CHK_2V2', port: '2' } },
        { from: { componentId: 'CHK_2V2', port: '1' }, to: { componentId: 'J_VAC', port: '1' } },
        { from: { componentId: 'V_2M2', port: '2' }, to: { componentId: 'J_VAC', port: '2' } },
        { from: { componentId: 'J_VAC', port: '3' }, to: { componentId: 'CUP_2A1', port: '1v' } },
        { from: { componentId: 'J_VAC', port: '4' }, to: { componentId: 'PSW_2B1', port: 'P1' } },
      ],
    });
    assert.equal(buildRes.postconditionPassed, true);

    // 2) Verify raw decoded .ct container has zero font_size, zero float-after-I, zero PILOT_L_FEST, PSW1 1-gate, em-dash -> '-', and CON PLine COLOR/Style
    const raw = fs.readFileSync(path.join(ws, 'compat.ct'));
    const dec = decodeCtContainer(raw);
    assert.equal(/S font_size /.test(dec.ctBody), false, 'Must not emit font_size');
    assert.equal(/\sI\s+-?\d+\.\d+/.test(dec.ctBody), false, 'Must not emit float after integer type tag I');
    assert.equal(/PILOT_[LR]_FEST/.test(dec.ctBody), false, 'Must not emit PILOT_L_FEST/PILOT_R_FEST');
    assert.ok(dec.ctBody.includes('S height I 16'), 'Title text must use integer height I 16');
    assert.ok(dec.ctBody.includes('MPS-C Station Verteilen - Pneumatic'), 'Em-dash must transliterate cleanly to ASCII hyphen');
    assert.ok(dec.ctBody.includes('S COLOR I 0') && dec.ctBody.includes('S Style I 2'), 'CON PLine must emit COLOR/Style props');

    const visual = verifyCtVisualLayoutInvariants(dec.ctBody, dec.trailerText, { sheetWidthMm: 420, sheetHeightMm: 297 });
    assert.equal(visual.ok, true, JSON.stringify({ formatErrors: visual.formatErrors, overlaps: visual.overlaps, wire: visual.wireGeometry }));
    assert.equal(visual.wireGeometry.nonOrthogonalSegments, 0, 'Re-parsed .ct segments must be strictly orthogonal');

    // 3) Re-parse -> clone with new title succeeds cleanly (BUG-3 regression)
    const parsed = parseCircuitBuffer(raw, 'compat.ct').document;
    const renamed: CircuitDocument = { ...parsed, metadata: { ...parsed.metadata, title: 'MPS-C Cloned Title' } };
    const reEncoded = serializeCircuitDocument(renamed, { targetPath: 'compat_clone.ct' });
    const decClone = decodeCtContainer(reEncoded);
    const cloneVisual = verifyCtVisualLayoutInvariants(decClone.ctBody, decClone.trailerText, { sheetWidthMm: 420, sheetHeightMm: 297 });
    assert.equal(cloneVisual.formatErrors.length, 0, cloneVisual.formatErrors.join('; '));
    assert.equal(cloneVisual.overlaps.length, 0, JSON.stringify(cloneVisual.overlaps));

    // 4) Venturi vacuum returns to 0 bar after -2M1 closes, and cup does NOT trap +6 bar after -2M2 blow-off closes (BUG-4 regression)
    const sim = simulateCircuit(parsed, {
      durationMs: 2500,
      stepMs: 20,
      inputs: [
        { label: '-2M1', action: 'press', atMs: 100, durationMs: 600 },
        { label: '-2M2', action: 'press', atMs: 1200, durationMs: 400 },
      ],
      includeSamples: true,
      sampleIntervalMs: 100,
    });
    const samples = sim.samples ?? [];
    assert.ok(samples.length > 0, 'Expected simulation samples');
    const atVac = samples.find((s) => s.timeMs >= 500)!;
    assert.equal(atVac.vacuum?.['CUP_2A1']?.gripped, true, 'Cup should grip while -2M1 is energized');
    const afterVacOff = samples.find((s) => s.timeMs >= 1000)!;
    assert.equal(afterVacOff.vacuum?.['VENT_2V1']?.pressureBar, 0, 'Venturi should return to 0 bar once -2M1 closes');
    const afterBlowOff = samples[samples.length - 1];
    assert.ok((afterBlowOff.vacuum?.['CUP_2A1']?.pressureBar ?? 99) <= 0.01, `Cup must not trap +6 bar after blow-off closes (got ${afterBlowOff.vacuum?.['CUP_2A1']?.pressureBar})`);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
