import { spawnSync } from 'node:child_process';

/**
 * Unified Trust Pyramid Verification Runner (`npm run verify`).
 * Chains all deterministic verification gates in fail-fast order:
 *   1. TypeScript strict typecheck
 *   2. Production bundle build (esbuild)
 *   3. Gate 1: Architecture boundaries & stdio purity
 *   4. Prototype catalog self-consistency
 *   5. Golden FluidSIM 4.5 .ct fixture integrity
 *   6. Unit + Gate 2 (LZ/container fuzz) + Gate 3 (exhaustive F9/D4)
 *      + Gate 4 (live stdio/HTTP tool matrix) + Gate 5 (Gemini schemas/errors)
 *      + FluidSIM 4.5 simulation parity tests
 *   7. Doctor self-test (source & built dist bundle)
 */

interface GateStep {
  name: string;
  cmd: string;
  args: string[];
}

const GATES: readonly GateStep[] = [
  { name: 'Typecheck (tsc --noEmit)', cmd: 'npm', args: ['run', 'typecheck'] },
  { name: 'Bundle Build (esbuild)', cmd: 'npm', args: ['run', 'build'] },
  { name: 'Gate 1: Architecture & Stdio Purity', cmd: 'npx', args: ['tsx', 'scripts/check-architecture.ts'] },
  { name: 'Prototype Verification', cmd: 'npx', args: ['tsx', 'scripts/extract-fluidsim-prototypes.ts', '--verify'] },
  { name: 'Golden .ct Integrity', cmd: 'npx', args: ['tsx', 'scripts/inspect-ct.ts', '--check-golden'] },
  { name: 'Tests + Gates 2-5 + Simulation Parity', cmd: 'npm', args: ['test'] },
  { name: 'Doctor Self-Test (source)', cmd: 'npx', args: ['tsx', 'bin/fluidsim-mcp.ts', 'doctor', '--json'] },
  { name: 'Doctor Self-Test (dist)', cmd: process.execPath, args: ['dist/bin/fluidsim-mcp.js', 'doctor', '--json'] },
];

const results: Array<{ name: string; ok: boolean; durationMs: number }> = [];
let failed = false;

for (const gate of GATES) {
  const start = Date.now();
  process.stderr.write(`\n[verify] >>> ${gate.name}\n`);
  const res = spawnSync(gate.cmd, gate.args, {
    stdio: 'inherit',
    shell: process.platform === 'win32' && gate.cmd !== process.execPath,
  });
  const durationMs = Date.now() - start;
  const ok = res.status === 0;
  results.push({ name: gate.name, ok, durationMs });
  if (!ok) {
    failed = true;
    process.stderr.write(`[verify] FAIL at "${gate.name}" (exit=${res.status}, ${durationMs}ms)\n`);
    break;
  }
}

process.stderr.write('\n[verify] ===== TRUST PYRAMID SUMMARY =====\n');
for (const r of results) {
  process.stderr.write(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name} (${(r.durationMs / 1000).toFixed(2)}s)\n`);
}

if (failed) {
  process.exit(1);
}
process.stderr.write(`[verify] ALL ${results.length} GATES PASSED.\n`);
