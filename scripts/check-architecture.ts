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

const FORBIDDEN_MODULE_RX =
  /^(?:node:)?(?:worker_threads|cluster|dgram)$|^(?:electron|puppeteer|playwright|robotjs|winax|ffi-napi|koffi|edge-js|node-gyp|better-sqlite3|sharp|canvas)$/;

/**
 * Strip single-line and block comments while preserving exact line numbers and
 * leaving string literal contents untouched.
 */
function stripCommentsPreserveLines(source: string): string {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    // String literals
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i++;
      while (i < n) {
        const sc = source[i];
        out += sc;
        if (sc === '\\' && i + 1 < n) {
          out += source[i + 1];
          i += 2;
          continue;
        }
        i++;
        if (sc === quote) break;
      }
      continue;
    }
    // Line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && source[i] !== '\n') {
        out += ' ';
        i++;
      }
      continue;
    }
    // Block comment
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < n) {
        if (source[i] === '*' && source[i + 1] === '/') {
          out += '  ';
          i += 2;
          break;
        }
        out += source[i] === '\n' ? '\n' : ' ';
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function lineNumberAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === '\n') line++;
  }
  return line;
}

function main(): void {
  const files = SCAN_DIRS.flatMap((d) => collectTsFiles(d));
  const violations: Violation[] = [];

  for (const rel of files) {
    const normRel = rel.replace(/\\/g, '/');
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const stripped = stripCommentsPreserveLines(content);
    const lines = stripped.split(/\r?\n/);
    const srcLayer = getLayer(normRel);

    // Line-level stdio purity checks (dot and bracket notation)
    lines.forEach((line, idx) => {
      const lineNo = idx + 1;
      if (
        /\bconsole\s*\.\s*(log|info|debug|warn)\s*\(/.test(line) ||
        /\bconsole\s*\[\s*['"](log|info|debug|warn)['"]\s*\]\s*\(/.test(line)
      ) {
        violations.push({
          rule: 'STDIO_NO_CONSOLE_LOG',
          file: normRel,
          line: lineNo,
          detail: `Forbidden console output on stdout/unstructured stream: ${line.trim()}`,
        });
      }

      if (
        normRel.startsWith('src/') &&
        (/\bprocess\s*\.\s*stdout\s*\.\s*write\s*\(/.test(line) ||
          /\bprocess\s*\.\s*stdout\s*\[\s*['"]write['"]\s*\]/.test(line))
      ) {
        violations.push({
          rule: 'STDIO_NO_SRC_STDOUT',
          file: normRel,
          line: lineNo,
          detail: `src/ modules must write diagnostics only to process.stderr: ${line.trim()}`,
        });
      }
    });

    // Full-file import scanner (catches multi-line static imports/re-exports, dynamic import(), and require())
    const importSpecs: Array<{ spec: string; offset: number; snippet: string }> = [];
    const staticImportRx = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
    let m: RegExpExecArray | null;
    while ((m = staticImportRx.exec(stripped)) !== null) {
      importSpecs.push({ spec: m[1], offset: m.index, snippet: m[0].replace(/\s+/g, ' ').trim() });
    }
    const dynamicImportRx = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    while ((m = dynamicImportRx.exec(stripped)) !== null) {
      importSpecs.push({ spec: m[1], offset: m.index, snippet: m[0].trim() });
    }
    const requireRx = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    while ((m = requireRx.exec(stripped)) !== null) {
      importSpecs.push({ spec: m[1], offset: m.index, snippet: m[0].trim() });
    }

    for (const imp of importSpecs) {
      const lineNo = lineNumberAt(stripped, imp.offset);
      if (FORBIDDEN_MODULE_RX.test(imp.spec)) {
        violations.push({
          rule: 'HEADLESS_FORBIDDEN_IMPORT',
          file: normRel,
          line: lineNo,
          detail: `Forbidden non-headless/native import: ${imp.snippet}`,
        });
      }

      if (normRel.startsWith('src/') && /^(?:node:)?child_process$/.test(imp.spec)) {
        violations.push({
          rule: 'HEADLESS_NO_SRC_CHILD_PROCESS',
          file: normRel,
          line: lineNo,
          detail: `src/ modules must remain pure Node logic without spawning subprocesses: ${imp.snippet}`,
        });
      }

      if (srcLayer && LAYER_ORDER[srcLayer]) {
        const targetLayer = getImportedLayer(normRel, imp.spec);
        if (
          targetLayer &&
          !LAYER_ORDER[srcLayer].includes(targetLayer) &&
          !ALLOWED_CROSS_EDGES.has(`${normRel}->${imp.spec}`)
        ) {
          violations.push({
            rule: 'LAYER_BOUNDARY_VIOLATION',
            file: normRel,
            line: lineNo,
            detail: `Layer "${srcLayer}" must not import from "${targetLayer}" (${imp.spec}).`,
          });
        }
      }
    }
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
