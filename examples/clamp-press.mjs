// Run with npm run demo. Every run gets its own directory and MCP server.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const path = 'clamp-press.ct';
const sequence = ['A+', 'B+', 'WAIT:500ms', 'B-', 'A-'];
const actuators = [{ label: 'A', strokeMm: 100 }, { label: 'B', strokeMm: 80 }];

mkdirSync('demo-output', { recursive: true });
const workspace = mkdtempSync(resolve('demo-output', 'run-'));
const client = new Client({ name: 'clamp-press-demo', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [
    resolve('dist/bin/fluidsim-mcp.js'), 'serve', '--workspace', workspace,
    '--mode', 'authoring', '--max-payload-bytes', '262144',
  ],
});

async function call(name, args = {}) {
  const result = await client.callTool({ name, arguments: { path, ...args } });
  const { ok, data, error } = JSON.parse(result.content[0].text);
  if (!ok) throw new Error(`${name} failed (${error.code}): ${error.message} ${error.suggestedFix}`);
  return data;
}

try {
  await client.connect(transport);
  const circuit = await call('circuit_generate_from_spec', {
    title: 'Clamp and press', actuators, sequence,
    controlMethod: 'electro-pneumatic-step-chain', verifySequence: true,
  });
  console.log(`Built ${path} with ${circuit.componentCount} components and ${circuit.connectionCount} connections.`);

  // Check the saved .ct and report drawing quality separately from motion.
  const check = await call('circuit_validate');
  const preview = await call('circuit_render_svg');
  writeFileSync(join(workspace, 'schematic.svg'), preview.svg, { flag: 'wx' });
  const layout = check.layoutReview;
  console.log(`Validation: ${check.errorCount} errors, ${check.warningCount} warnings`);
  console.log(`Layout: ${layout.status} (${layout.crossings} crossings). ${layout.nextAction}`);
  if (!check.valid || !circuit.postconditionPassed || layout.status === 'blocked') {
    throw new Error(JSON.stringify({ findings: check.findings, layout }, null, 2));
  }

  const verification = circuit.sequenceVerification;
  if (!verification.passed) throw new Error(JSON.stringify(verification, null, 2));
  console.log(`Sequence: PASS  ${sequence.join('  ')}  (${verification.cycleTimeMs} ms)`);

  // Replay the same S1 input as the generator and save a position trace.
  const sim = await call('circuit_simulate', {
    inputs: [{ label: 'S1', action: 'press', atMs: 100, durationMs: 150 }],
    durationMs: 4000, stepMs: 10, includeSamples: true, sampleIntervalMs: 50,
    maxBytes: 262144,
  });
  if (!sim.completed || sim.samplesTruncated || !sim.samples?.length) {
    throw new Error('The simulation did not return a complete position trace.');
  }
  const rows = sim.samples.map(({ timeMs, cylinders }) =>
    [timeMs, cylinders.CYL_A.positionMm, cylinders.CYL_B.positionMm].join(','));
  writeFileSync(join(workspace, 'motion.csv'), ['time_ms,A_mm,B_mm', ...rows, ''].join('\n'), { flag: 'wx' });
  console.log(`Open schematic.svg, motion.csv or ${path} in:\n${workspace}`);
} finally {
  await client.close();
}
