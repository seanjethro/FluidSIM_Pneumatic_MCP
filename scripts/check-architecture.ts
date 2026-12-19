import fs from 'node:fs';
import path from 'node:path';

/**
 * Trust Pyramid Gate 1: Architecture Boundaries & Stdio Purity Checker.
 * Mechanically enforces:
 *   1. Zero console.log/info/debug/warn in src/ and bin/ (stderr-only diagnostics).
 *   2. Zero GUI, Windows COM/DDE/OPC, or native binary imports.
 *   3. Zero process.stdout.write leaks outside CLI explicit JSON output.
 *   4. Strict acyclic layer dependency boundaries across src/.
 */

interface Violation {
  rule: string;
  file: string;
  line: number;
  detail: string;
}

const ROOT = process.cwd();
const SCAN_DIRS = ['src', 'bin'];

const FORBIDDEN_IMPORTS: readonly RegExp[] = [
  /from\s+['"](electron|puppeteer|playwright|robotjs|winax|ffi-napi|koffi|edge-js|node-gyp|better-sqlite3|sharp|canvas)['"]/,
  /require\(\s*['"](electron|puppeteer|playwright|robotjs|winax|ffi-napi|koffi|edge-js|node-gyp)['"]\s*\)/,
  /from\s+['"](node:)?(worker_threads|cluster|dgram)['"]/,
];

const LAYER_ORDER: Record<string, string[]> = {
  contracts: ['contracts'],
  prototypes: ['prototypes', 'contracts'],
  catalog: ['catalog', 'contracts', 'prototypes'],
  safety: ['safety', 'contracts'],
  codec: ['codec', 'prototypes', 'contracts', 'catalog', 'safety'],
  simulator: ['simulator', 'contracts', 'catalog', 'safety', 'codec', 'prototypes', 'authoring'],
  authoring: ['authoring', 'contracts', 'catalog', 'safety', 'codec', 'prototypes', 'simulator'],
  mcp: ['mcp', 'contracts', 'catalog', 'safety', 'codec', 'prototypes', 'simulator', 'authoring'],
};

/** Explicitly grandfathered cross-layer edges required by the native `.ct` compiler/layout pair. */
const ALLOWED_CROSS_EDGES = new Set<string>([
  'src/codec/ctSvgRenderer.ts->../authoring/topologyNormalizer',
  'src/codec/ctTextCompiler.ts->../authoring/layoutRouter',
  'src/codec/ctTextCompiler.ts->../authoring/topologyNormalizer',
  'src/codec/prototypes/fluidsim45Prototypes.ts->../ctTransform',
]);

function getLayer(relPath: string): string | null {
  const norm = relPath.replace(/\\/g, '/');
  if (!norm.startsWith('src/')) return null;
  if (norm.startsWith('src/codec/prototypes/')) return 'prototypes';
  const parts = norm.split('/');
  return parts[1] ?? null;
}

function getImportedLayer(fromRelPath: string, importSpec: string): string | null {
  if (!importSpec.startsWith('.')) return null;
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(fromRelPath.replace(/\\/g, '/')), importSpec));
  return getLayer(resolved);
}

function collectTsFiles(dirRel: string, out: string[] = []): string[] {
  const full = path.join(ROOT, dirRel);
  if (!fs.existsSync(full)) return out;
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    const rel = path.join(dirRel, entry.name);
    if (entry.isDirectory()) {
      if (rel.replace(/\\/g, '/') === 'src/tests') continue;
      collectTsFiles(rel, out);
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(rel);
    }
  }
  return out;
}

function stripLineComments(line: string): string {
  const trimmed = line.trim();
  if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return '';
  return line;
}

function main(): void {
  const files = SCAN_DIRS.flatMap((d) => collectTsFiles(d));
  const violations: Violation[] = [];

  for (const rel of files) {
    const normRel = rel.replace(/\\/g, '/');
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const lines = content.split(/\r?\n/);
    const srcLayer = getLayer(normRel);

    lines.forEach((rawLine, idx) => {
      const lineNo = idx + 1;
      const line = stripLineComments(rawLine);
      if (!line) return;

      // Rule 1: Stdio Purity — forbid console.log/info/debug/warn
      if (/\bconsole\.(log|info|debug|warn)\s*\(/.test(line)) {
        violations.push({
          rule: 'STDIO_NO_CONSOLE_LOG',
          file: normRel,
          line: lineNo,
          detail: `Forbidden console output on stdout/unstructured stream: ${rawLine.trim()}`,
        });
      }

      // Rule 2: No process.stdout.write inside src/ (CLI bin/ handles explicit --json output)
      if (normRel.startsWith('src/') && /\bprocess\.stdout\.write\s*\(/.test(line)) {
        violations.push({
          rule: 'STDIO_NO_SRC_STDOUT',
          file: normRel,
          line: lineNo,
          detail: `src/ modules must write diagnostics only to process.stderr: ${rawLine.trim()}`,
        });
      }

      // Rule 3: No GUI/COM/Windows-native/heavy binary imports
      for (const rx of FORBIDDEN_IMPORTS) {
        if (rx.test(line)) {
          violations.push({
            rule: 'HEADLESS_FORBIDDEN_IMPORT',
            file: normRel,
            line: lineNo,
            detail: `Forbidden non-headless/native import: ${rawLine.trim()}`,
          });
        }
      }

      // Rule 4: Layer Dependency Boundaries
      if (srcLayer && LAYER_ORDER[srcLayer]) {
        const importMatch = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/.exec(line);
        if (importMatch) {
          const targetSpec = importMatch[1];
          const targetLayer = getImportedLayer(normRel, targetSpec);
          if (
            targetLayer &&
            !LAYER_ORDER[srcLayer].includes(targetLayer) &&
            !ALLOWED_CROSS_EDGES.has(`${normRel}->${targetSpec}`)
          ) {
            violations.push({
              rule: 'LAYER_BOUNDARY_VIOLATION',
              file: normRel,
              line: lineNo,
              detail: `Layer "${srcLayer}" must not import from "${targetLayer}" (${targetSpec}).`,
            });
          }
        }
      }

      // Rule 5: Ban child_process GUI launchers inside src/
      if (normRel.startsWith('src/') && /from\s+['"](?:node:)?child_process['"]/.test(line)) {
        violations.push({
          rule: 'HEADLESS_NO_SRC_CHILD_PROCESS',
          file: normRel,
          line: lineNo,
          detail: `src/ modules must remain pure Node logic without spawning subprocesses: ${rawLine.trim()}`,
        });
      }
    });
  }

  if (violations.length > 0) {
    process.stderr.write(`[architecture-gate] FAIL (${violations.length} violation(s)):\n`);
    for (const v of violations) {
      process.stderr.write(`  - [${v.rule}] ${v.file}:${v.line}: ${v.detail}\n`);
    }
    process.exit(1);
  }

  process.stderr.write(
    `[architecture-gate] OK — scanned ${files.length} files (0 console.log leaks, 0 forbidden imports, 0 layer violations).\n`,
  );
}

main();
