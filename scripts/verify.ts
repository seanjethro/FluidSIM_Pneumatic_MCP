import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/**
 * Unified Trust Pyramid Verification Runner (`npm run verify`).
 * Executes all 8 gates directly via `process.execPath` with `shell: false`
 * (cross-platform on Windows + POSIX even with spaces in install paths).
 */

interface GateStep {
  name: string;
  args: string[];
  checkDoctorJson?: boolean;
}

const ROOT = process.cwd();
const TSC_CLI = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
const ESBUILD_CLI = path.join(ROOT, 'node_modules', 'esbuild', 'bin', 'esbuild');
const TSX_CLI = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

const testFiles = fs
  .readdirSync(path.join(ROOT, 'src', 'tests'))
  .filter((f) => f.endsWith('.test.ts'))
  .sort()
  .map((f) => path.join('src', 'tests', f));

const GATES: readonly GateStep[] = [
  {
    name: 'Typecheck (tsc --noEmit)',
    args: [TSC_CLI, '--noEmit'],
  },
  {
    name: 'Bundle Build (esbuild)',
    args: [
      ESBUILD_CLI,
      'bin/fluidsim-mcp.ts',
      '--bundle',
      '--platform=node',
      '--format=esm',
      '--packages=external',
      '--outfile=dist/bin/fluidsim-mcp.js',
    ],
  },
  {
    name: 'Gate 1: Architecture, Tarjan SCC & Stdio Purity',
    args: [TSX_CLI, 'scripts/check-architecture.ts'],
  },
  {
    name: 'Prototype Verification',
    args: [TSX_CLI, 'scripts/extract-fluidsim-prototypes.ts', '--verify'],
  },
  {
    name: 'Golden .ct Integrity',
    args: [TSX_CLI, 'scripts/inspect-ct.ts', '--check-golden'],
  },
  {
    name: 'Tests + Gates 2-5 + Hardening & Simulation Parity',
    args: [TSX_CLI, '--test', ...testFiles],
  },
  {
    name: 'Doctor Self-Test (source)',
    args: [TSX_CLI, 'bin/fluidsim-mcp.ts', 'doctor', '--json'],
    checkDoctorJson: true,
  },
  {
    name: 'Doctor Self-Test (dist)',
    args: ['dist/bin/fluidsim-mcp.js', 'doctor', '--json'],
    checkDoctorJson: true,
  },
];

const results: Array<{ name: string; ok: boolean; durationMs: number }> = [];
let failed = false;

for (const gate of GATES) {
  const start = Date.now();
  process.stderr.write(`\n[verify] >>> ${gate.name}\n`);
  const res = spawnSync(process.execPath, gate.args, {
    cwd: ROOT,
    shell: false,
    stdio: gate.checkDoctorJson ? ['ignore', 'pipe', 'inherit'] : 'inherit',
    encoding: gate.checkDoctorJson ? 'utf8' : undefined,
  });
  const durationMs = Date.now() - start;
  let ok = res.status === 0 && !res.error;

  if (gate.checkDoctorJson && ok) {
    try {
      const parsed = JSON.parse(String(res.stdout ?? '')) as { status?: string };
      if (parsed.status !== 'ok') {
        ok = false;
        process.stderr.write(`[verify] doctor reported non-ok status: ${parsed.status}\n`);
      } else {
        process.stdout.write(`${String(res.stdout ?? '').trim()}\n`);
      }
    } catch (err) {
      ok = false;
      process.stderr.write(
        `[verify] Failed to parse doctor JSON output: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  } else if (res.error) {
    process.stderr.write(`[verify] Spawn error: ${res.error.message}\n`);
  }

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
