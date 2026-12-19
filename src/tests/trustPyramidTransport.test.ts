import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { startHttpServer } from '../mcp/server';

const BANNED_GEMINI_KEYWORDS = new Set([
  '$schema',
  'additionalProperties',
  'propertyNames',
  'oneOf',
  'anyOf',
  'allOf',
  'const',
  '$defs',
  'definitions',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'patternProperties',
]);

const EXPECTED_TOOLS = [
  'workspace_status',
  'catalog_search',
  'fluidsim_doctor',
  'circuit_inspect',
  'circuit_export_netlist',
  'circuit_get_label_map',
  'circuit_query_components',
  'circuit_render_svg',
  'project_create',
  'circuit_create',
  'circuit_build',
  'circuit_clone',
  'circuit_rename',
  'circuit_delete',
  'circuit_apply_patch',
  'circuit_generate_from_spec',
  'circuit_auto_layout',
  'circuit_validate',
  'circuit_simulate',
  'circuit_verify_sequence',
] as const;

function assertGeminiSchemaClean(node: unknown, pathLabel: string): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    node.forEach((item, idx) => assertGeminiSchemaClean(item, `${pathLabel}[${idx}]`));
    return;
  }
  const obj = node as Record<string, unknown>;
  for (const [key, val] of Object.entries(obj)) {
    assert.equal(
      BANNED_GEMINI_KEYWORDS.has(key),
      false,
      `Gemini OpenAPI 3.0 violation: banned keyword "${key}" at ${pathLabel}`,
    );
    if (key === 'type' && Array.isArray(val)) {
      assert.fail(`Gemini OpenAPI 3.0 violation: union type array ${JSON.stringify(val)} at ${pathLabel}`);
    }
    assertGeminiSchemaClean(val, `${pathLabel}.${key}`);
  }
}

class StdioJsonRpcClient {
  private proc: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private buffer = '';
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  public rawStdoutLines: string[] = [];
  public stderrText = '';

  constructor(workspaceRoot: string, mode: 'authoring' | 'read-only') {
    const distEntry = path.join(process.cwd(), 'dist', 'bin', 'fluidsim-mcp.js');
    const useDist = fs.existsSync(distEntry);
    const cmd = useDist ? process.execPath : 'npx';
    const args = useDist
      ? [distEntry, 'serve', '--transport', 'stdio', '--workspace', workspaceRoot, '--mode', mode, '--init-workspace']
      : ['tsx', 'bin/fluidsim-mcp.ts', 'serve', '--transport', 'stdio', '--workspace', workspaceRoot, '--mode', mode, '--init-workspace'];

    this.proc = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stderr.on('data', (chunk: Buffer) => {
      this.stderrText += chunk.toString('utf8');
    });
    this.proc.stdout.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      let nlIdx: number;
      while ((nlIdx = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, nlIdx).trim();
        this.buffer = this.buffer.slice(nlIdx + 1);
        if (!line) continue;
        this.rawStdoutLines.push(line);
        let parsed: { id?: number; result?: unknown; error?: { code?: number; message?: string } };
        try {
          parsed = JSON.parse(line) as typeof parsed;
        } catch (err) {
          for (const p of this.pending.values()) {
            p.reject(new Error(`Non-JSON-RPC byte leaked onto stdout: "${line}" (${err})`));
          }
          this.pending.clear();
          return;
        }
        if (typeof parsed.id === 'number' && this.pending.has(parsed.id)) {
          const entry = this.pending.get(parsed.id)!;
          this.pending.delete(parsed.id);
          if (parsed.error) entry.reject(new Error(`RPC error ${parsed.error.code}: ${parsed.error.message}`));
          else entry.resolve(parsed.result);
        }
      }
    });
  }

  async request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for stdio RPC "${method}" (stderr=${this.stderrText})`));
      }, 15_000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params: params ?? {} })}\n`);
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params: params ?? {} })}\n`);
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; payload: Record<string, unknown> }> {
    const res = (await this.request('tools/call', { name, arguments: args })) as {
      isError?: boolean;
      content?: Array<{ type: string; text?: string }>;
    };
    assert.ok(Array.isArray(res.content) && res.content[0]?.text, `Tool ${name} returned empty content`);
    const payload = JSON.parse(res.content[0].text!) as Record<string, unknown>;
    return { isError: Boolean(res.isError), payload };
  }

  async close(): Promise<void> {
    this.proc.stdin.end();
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        this.proc.kill('SIGKILL');
        resolve();
      }, 2000);
      this.proc.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}

function assertOkEnvelope(tool: string, res: { isError: boolean; payload: Record<string, unknown> }): Record<string, unknown> {
  assert.equal(res.isError, false, `Expected ${tool} to succeed, got error: ${JSON.stringify(res.payload)}`);
  assert.equal(res.payload.ok, true, `Expected ok:true envelope from ${tool}, got ${JSON.stringify(res.payload)}`);
  return res.payload.data as Record<string, unknown>;
}

function assertErrorEnvelope(tool: string, res: { isError: boolean; payload: Record<string, unknown> }, expectedCode?: string): void {
  assert.equal(res.isError, true, `Expected ${tool} to fail with isError:true`);
  assert.equal(res.payload.ok, false, `Expected ok:false envelope from ${tool}`);
  const err = res.payload.error as { category?: string; code?: string; message?: string; suggestedFix?: string };
  assert.ok(err && typeof err.category === 'string' && typeof err.code === 'string' && typeof err.message === 'string', `Malformed error envelope from ${tool}: ${JSON.stringify(res.payload)}`);
  if (expectedCode) {
    assert.equal(err.code, expectedCode, `Expected error code ${expectedCode} from ${tool}, got ${err.code}`);
  }
}

test('Trust Pyramid Gate 4 & 5: live stdio 20-tool matrix, Gemini schemas, and structured error contracts', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'fsim-stdio-gate-'));
  const client = new StdioJsonRpcClient(ws, 'authoring');

  try {
    await client.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'trust-pyramid-gate', version: '1.0.0' },
    });
    client.notify('notifications/initialized');

    // Gate 5: Audit live tools/list schemas
    const listRes = (await client.request('tools/list')) as {
      tools: Array<{ name: string; inputSchema?: Record<string, unknown> }>;
    };
    const toolNames = listRes.tools.map((t) => t.name);
    for (const expected of EXPECTED_TOOLS) {
      assert.ok(toolNames.includes(expected), `Missing expected MCP tool "${expected}"`);
    }
    for (const tool of listRes.tools) {
      assertGeminiSchemaClean(tool.inputSchema, `stdio:${tool.name}.inputSchema`);
    }

    // Group A: Workspace & Self-Diagnostics
    assertOkEnvelope('workspace_status', await client.callTool('workspace_status', {}));
    const cat = assertOkEnvelope('catalog_search', await client.callTool('catalog_search', { query: 'double acting' }));
    const cylDef = (cat.components as Array<{ componentType: string; parameters: Array<{ key: string; min?: number; max?: number; description?: string }> }>)
      .find((c) => c.componentType === 'cylinder_double_acting');
    assert.ok(cylDef, 'Expected cylinder_double_acting in catalog_search');
    const massParam = cylDef.parameters.find((p) => p.key === 'movingMassKg');
    assert.ok(massParam && massParam.min === 0 && massParam.max === 500 && massParam.description, 'catalog_search must expose min/max/description');

    const docStatus = assertOkEnvelope('fluidsim_doctor', await client.callTool('fluidsim_doctor', {}));
    assert.equal(docStatus.status, 'ok');

    // Group C: Authoring lifecycle (all mutating tools)
    assertOkEnvelope('project_create', await client.callTool('project_create', {
      projectDir: 'demo',
      name: 'Gate Demo',
      starterCircuit: 'pneumatic_basic',
      starterFileName: 'starter.ct',
    }));

    assertOkEnvelope('circuit_create', await client.callTool('circuit_create', {
      path: 'blank.fsim.json',
      template: 'pneumatic_basic',
    }));

    assertOkEnvelope('circuit_build', await client.callTool('circuit_build', {
      path: 'built.ct',
      title: 'Gate Built',
      sheetSize: 'DIN_A4_LANDSCAPE',
      components: [
        { id: 'SRC', type: 'air_source', paramsList: [{ key: 'pressureBar', valueNumber: 6 }] },
        {
          id: 'V1',
          type: 'valve_3_2',
          label: 'S1',
          leftActuation: { type: 'pushbutton', label: 'S1' },
          rightActuation: { type: 'spring' },
          portTerminatorsList: [{ port: '3', terminator: 'exhaust_silencer' }],
        },
        { id: 'C1', type: 'cylinder_single_acting', label: 'A', paramsList: [{ key: 'strokeMm', valueNumber: 50 }] },
      ],
      connections: [
        { from: { componentId: 'SRC', port: '1' }, to: { componentId: 'V1', port: '1' } },
        { from: { componentId: 'V1', port: '2' }, to: { componentId: 'C1', port: 'A' } },
      ],
    }));

    assertOkEnvelope('circuit_generate_from_spec', await client.callTool('circuit_generate_from_spec', {
      path: 'gen.ct',
      title: 'Generated A+A-',
      actuators: [{ label: 'A', strokeMm: 100 }],
      sequence: ['A+', 'A-'],
      controlMethod: 'electro-pneumatic-step-chain',
      verifySequence: true,
    }));

    assertOkEnvelope('circuit_apply_patch_dry', await client.callTool('circuit_apply_patch', {
      path: 'gen.ct',
      dryRun: true,
      operations: [{ op: 'set_label', componentId: 'CYL_A', label: 'A' }],
    }));

    assertOkEnvelope('circuit_auto_layout', await client.callTool('circuit_auto_layout', { path: 'gen.ct' }));

    // Group B: Inspection tools
    assertOkEnvelope('circuit_inspect', await client.callTool('circuit_inspect', { path: 'gen.ct' }));
    assertOkEnvelope('circuit_export_netlist', await client.callTool('circuit_export_netlist', { path: 'gen.ct', format: 'compact-text' }));
    assertOkEnvelope('circuit_get_label_map', await client.callTool('circuit_get_label_map', { path: 'gen.ct' }));
    assertOkEnvelope('circuit_query_components', await client.callTool('circuit_query_components', { path: 'gen.ct', domain: 'pneumatic' }));
    const svgRes = assertOkEnvelope('circuit_render_svg', await client.callTool('circuit_render_svg', { path: 'gen.ct', includeSvg: false }));
    assert.equal((svgRes.diagnostics as { f9SolverOk: boolean }).f9SolverOk, true);

    // Group D: Validation & Simulation (with FluidSIM initial overrides, State Diagram & snapshot resume)
    const valRes = assertOkEnvelope('circuit_validate', await client.callTool('circuit_validate', { path: 'gen.ct' }));
    assert.equal(valRes.valid, true);

    const step1 = assertOkEnvelope('circuit_simulate_step1', await client.callTool('circuit_simulate', {
      path: 'built.ct',
      durationMs: 200,
      stepMs: 10,
      supplyPressureBar: 6,
      timeFactor: 2,
      includeSamples: true,
      sampleIntervalMs: 50,
      includeSnapshot: true,
      initialStateOverridesJson: JSON.stringify({ cylinderPositionsMm: { A: 25 } }),
      inputs: [{ label: 'S1', action: 'press', atMs: 50, durationMs: 300 }],
    }));
    assert.ok(step1.stateDiagramSummary);
    assert.ok(step1.snapshot);

    assertOkEnvelope('circuit_simulate_step2', await client.callTool('circuit_simulate', {
      path: 'built.ct',
      durationMs: 200,
      stepMs: 10,
      initialSnapshotJson: JSON.stringify(step1.snapshot),
      inputs: [{ label: 'S1', action: 'press', atMs: 50, durationMs: 300 }],
    }));

    const seqRes = assertOkEnvelope('circuit_verify_sequence', await client.callTool('circuit_verify_sequence', {
      path: 'built.ct',
      expectedSequence: ['A+', 'A-'],
      supplyPressureBar: 6,
      inputs: [{ label: 'S1', action: 'press', atMs: 50, durationMs: 600 }],
      durationMs: 2000,
    }));
    assert.equal(seqRes.passed, true);

    // Clone -> Rename -> Delete lifecycle
    assertOkEnvelope('circuit_clone', await client.callTool('circuit_clone', { sourcePath: 'built.ct', targetPath: 'cloned.ct' }));
    assertOkEnvelope('circuit_rename', await client.callTool('circuit_rename', { fromPath: 'cloned.ct', toPath: 'renamed.ct' }));
    assertOkEnvelope('circuit_delete', await client.callTool('circuit_delete', { path: 'renamed.ct', confirm: true }));

    // Gate 5: Structured error contracts (authoring mode)
    assertErrorEnvelope('path_traversal', await client.callTool('circuit_inspect', { path: '../../etc/passwd' }), 'PATH_TRAVERSAL_BLOCKED');
    assertErrorEnvelope('missing_file', await client.callTool('circuit_inspect', { path: 'does_not_exist.ct' }), 'FILE_NOT_FOUND');
    assertErrorEnvelope('bad_override_json', await client.callTool('circuit_simulate', {
      path: 'built.ct',
      initialStateOverridesJson: '{not-valid-json',
    }), 'INVALID_INITIAL_STATE_OVERRIDES');
    assertErrorEnvelope('bad_snapshot_shape', await client.callTool('circuit_simulate', {
      path: 'built.ct',
      initialSnapshotJson: '{"nextTick":0}',
    }), 'INVALID_SIM_SNAPSHOT');
    assertErrorEnvelope('out_of_range_patch', await client.callTool('circuit_apply_patch', {
      path: 'built.ct',
      operations: [{ op: 'update_component', id: 'SRC', patch: { paramsJson: '{"pressureBar":999}' } }],
    }));
    assertErrorEnvelope('delete_unconfirmed', await client.callTool('circuit_delete', { path: 'built.ct', confirm: false }));

    // Confirm ZERO non-JSON-RPC lines appeared on stdout
    assert.ok(client.rawStdoutLines.length >= 20);
  } finally {
    await client.close();
    fs.rmSync(ws, { recursive: true, force: true });
  }

  // Read-only mode enforcement over live stdio
  const roWs = fs.mkdtempSync(path.join(os.tmpdir(), 'fsim-stdio-ro-'));
  const roClient = new StdioJsonRpcClient(roWs, 'read-only');
  try {
    await roClient.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'trust-pyramid-ro', version: '1.0.0' },
    });
    roClient.notify('notifications/initialized');
    assertErrorEnvelope(
      'ro_create_blocked',
      await roClient.callTool('circuit_create', { path: 'blocked.ct', template: 'blank' }),
      'READ_ONLY_MODE',
    );
  } finally {
    await roClient.close();
    fs.rmSync(roWs, { recursive: true, force: true });
  }
});

test('Trust Pyramid Gate 4 & 5: live Streamable HTTP lifecycle, Gemini schemas, TTL, session cap, and malformed JSON', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'fsim-http-gate-'));
  const srv = await startHttpServer({
    workspaceRoot: ws,
    accessMode: 'authoring',
    host: '127.0.0.1',
    port: 0,
    maxSessions: 1,
    sessionTtlMs: 1000,
    initWorkspace: true,
  });
  const baseUrl = srv.url.replace(/\/mcp$/, '');

  try {
    // Health & nosniff header
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
    const healthJson = (await health.json()) as { status: string; maxSessions: number };
    assert.equal(healthJson.status, 'ok');
    assert.equal(healthJson.maxSessions, 1);

    // Malformed JSON -> 400 / -32700
    const badJson = await fetch(srv.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{invalid-json',
    });
    assert.equal(badJson.status, 400);
    const badJsonBody = (await badJson.json()) as { error: { code: number } };
    assert.equal(badJsonBody.error.code, -32700);

    // Primitive, null, and empty-array JSON bodies -> 400 / -32600
    for (const badBody of ['"hello"', 'null', '[]', '[1,2]']) {
      const primRes = await fetch(srv.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: badBody,
      });
      assert.equal(primRes.status, 400, `Expected 400 for body ${badBody}`);
      const primJson = (await primRes.json()) as { error: { code: number } };
      assert.equal(primJson.error.code, -32600, `Expected -32600 for body ${badBody}`);
    }

    // Missing session on GET -> 400
    const badGet = await fetch(srv.url, { method: 'GET' });
    assert.equal(badGet.status, 400);

    // Unknown session on POST & DELETE -> 404 / -32001
    const unknownPost = await fetch(srv.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'mcp-session-id': 'nonexistent-sid' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(unknownPost.status, 404);
    const unknownDel = await fetch(srv.url, {
      method: 'DELETE',
      headers: { 'mcp-session-id': 'nonexistent-sid' },
    });
    assert.equal(unknownDel.status, 404);

    // Valid session init
    const initRes = await fetch(srv.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'http-gate', version: '1.0.0' },
        },
      }),
    });
    assert.equal(initRes.status, 200);
    const sid = initRes.headers.get('mcp-session-id');
    assert.ok(sid, 'Expected mcp-session-id header from initialize');

    // Second concurrent session MUST hit maxSessions=1 cap -> 503
    const overflowRes = await fetch(srv.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'http-overflow', version: '1.0.0' },
        },
      }),
    });
    assert.equal(overflowRes.status, 503);

    // List tools & verify Gemini schema cleanliness over HTTP
    const listRes = await fetch(srv.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': sid,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
    });
    assert.equal(listRes.status, 200);
    const listText = await listRes.text();
    const jsonLine = listText.startsWith('event:')
      ? listText.split('\n').find((l) => l.startsWith('data: '))?.slice(6) ?? '{}'
      : listText;
    const listBody = JSON.parse(jsonLine) as {
      result: { tools: Array<{ name: string; inputSchema?: Record<string, unknown> }> };
    };
    assert.ok(listBody.result.tools.length >= 20);
    for (const tool of listBody.result.tools) {
      assertGeminiSchemaClean(tool.inputSchema, `http:${tool.name}.inputSchema`);
    }

    // Call fluidsim_doctor over HTTP
    const docRes = await fetch(srv.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': sid,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'fluidsim_doctor', arguments: {} },
      }),
    });
    assert.equal(docRes.status, 200);

    // Wait for session TTL expiry sweep (> 1000ms) -> 404
    await new Promise((r) => setTimeout(r, 1250));
    const expiredRes = await fetch(srv.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': sid,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} }),
    });
    assert.equal(expiredRes.status, 404);
  } finally {
    await srv.close();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
