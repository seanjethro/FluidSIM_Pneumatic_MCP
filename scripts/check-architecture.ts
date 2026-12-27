import fs from 'node:fs';
import path from 'node:path';

/**
 * Trust Pyramid Gate 1 (v3): Monotonic 9-Level DAG + Tarjan SCC + Stdio Purity Checker.
 * Mechanically enforces:
 *   1. Zero console.* stdout writes in src/ and bin/ (console.error / process.stderr only).
 *   2. Zero process.stdout.write leaks outside CLI explicit output in bin/.
 *   3. Zero GUI, Windows COM/DDE/OPC, subprocess (in src/), or native binary imports.
 *   4. Zero @/ path aliases that bypass relative layer resolution.
 *   5. Strictly acyclic 9-level architecture with ZERO grandfathered exemptions and ZERO Tarjan SCC > 1.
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
  core: ['core'],
  registry: ['registry', 'core'],
  ir: ['ir', 'core', 'registry'],
  routing: ['routing', 'core', 'registry'],
  layout: ['layout', 'core', 'registry', 'ir', 'routing'],
  safety: ['safety', 'core'],
  codec: ['codec', 'core', 'registry', 'ir', 'routing', 'layout'],
  simulator: ['simulator', 'core', 'registry', 'ir'],
  workflows: ['workflows', 'core', 'registry', 'ir', 'routing', 'layout', 'safety', 'codec', 'simulator'],
  mcp: ['mcp', 'core', 'registry', 'ir', 'routing', 'layout', 'safety', 'codec', 'simulator', 'workflows'],
};

const FORBIDDEN_MODULE_RX =
  /^(?:node:)?(?:worker_threads|cluster|dgram)$|^(?:electron|puppeteer|playwright|robotjs|winax|ffi-napi|koffi|edge-js|node-gyp|better-sqlite3|sharp|canvas)$/;

const STDOUT_CONSOLE_METHODS =
  'log|info|debug|warn|dir|table|count|countReset|time|timeLog|timeEnd|group|groupCollapsed|groupEnd|trace|assert';
const CONSOLE_DOT_RX = new RegExp(`\\bconsole\\s*\\.\\s*(?:${STDOUT_CONSOLE_METHODS})\\s*\\(`);
const CONSOLE_BRACKET_RX = new RegExp(`\\bconsole\\s*\\[\\s*['"](?:${STDOUT_CONSOLE_METHODS})['"]\\s*\\]\\s*\\(`);

function getLayer(relPath: string): string | null {
  const norm = relPath.replace(/\\/g, '/');
  if (!norm.startsWith('src/')) return null;
  const parts = norm.split('/');
  return parts[1] ?? null;
}

function resolveRelativeTsFile(fromRelPath: string, importSpec: string, knownFiles: Set<string>): string | null {
  if (!importSpec.startsWith('.')) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRelPath), importSpec));
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.mts`,
    path.posix.join(base, 'index.ts'),
  ];
  for (const c of candidates) {
    if (knownFiles.has(c)) return c;
  }
  return base;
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

/**
 * Strip single-line and block comments while preserving line numbers and accurately
 * skipping string literals, template literals, and regex literals (e.g. regex containing star-slash sequences).
 */
function stripCommentsPreserveLines(source: string): string {
  let out = '';
  let i = 0;
  const n = source.length;
  let canStartRegex = true;

  const isIdentChar = (c: string): boolean => /[A-Za-z0-9_$]/.test(c);

  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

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
      canStartRegex = false;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && source[i] !== '\n') {
        out += ' ';
        i++;
      }
      continue;
    }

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

    if (ch === '/' && canStartRegex) {
      // Scan regex literal so `/*` inside character class or pattern doesn't open a fake block comment
      out += '/';
      i++;
      let inClass = false;
      while (i < n && source[i] !== '\n') {
        const rc = source[i];
        out += rc;
        if (rc === '\\' && i + 1 < n && source[i + 1] !== '\n') {
          out += source[i + 1];
          i += 2;
          continue;
        }
        if (rc === '[') inClass = true;
        else if (rc === ']' && inClass) inClass = false;
        else if (rc === '/' && !inClass) {
          i++;
          while (i < n && /[a-z]/i.test(source[i])) {
            out += source[i];
            i++;
          }
          break;
        }
        i++;
      }
      canStartRegex = false;
      continue;
    }

    if (ch === '\n' || ch === '\r' || ch === ' ' || ch === '\t') {
      out += ch;
      i++;
      continue;
    }

    if (isIdentChar(ch)) {
      let end = i + 1;
      while (end < n && isIdentChar(source[end])) end++;
      const word = source.slice(i, end);
      out += word;
      i = end;
      canStartRegex =
        word === 'return' ||
        word === 'throw' ||
        word === 'case' ||
        word === 'typeof' ||
        word === 'void' ||
        word === 'delete' ||
        word === 'await' ||
        word === 'yield' ||
        word === 'in' ||
        word === 'of' ||
        word === 'else';
      continue;
    }

    out += ch;
    canStartRegex = '([{:;,=!?&|+-*%^~<>'.includes(ch);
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

function findSccs(nodes: readonly string[], edges: ReadonlyMap<string, Set<string>>): string[][] {
  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];

  const strongConnect = (v: string): void => {
    indices.set(v, index);
    lowlink.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);

    for (const w of edges.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const comp: string[] = [];
      let w = '';
      do {
        w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
      } while (w !== v);
      if (comp.length > 1 || (comp.length === 1 && edges.get(v)?.has(v))) {
        sccs.push(comp);
      }
    }
  };

  for (const n of nodes) {
    if (!indices.has(n)) strongConnect(n);
  }
  return sccs;
}

function main(): void {
  const files = SCAN_DIRS.flatMap((d) => collectTsFiles(d)).map((f) => f.replace(/\\/g, '/'));
  const knownFiles = new Set(files);
  const violations: Violation[] = [];
  const fileGraph = new Map<string, Set<string>>();

  for (const normRel of files) {
    fileGraph.set(normRel, new Set<string>());
    const content = fs.readFileSync(path.join(ROOT, normRel), 'utf8');
    const stripped = stripCommentsPreserveLines(content);
    const lines = stripped.split(/\r?\n/);
    const srcLayer = getLayer(normRel);

    lines.forEach((line, idx) => {
      const lineNo = idx + 1;
      if (CONSOLE_DOT_RX.test(line) || CONSOLE_BRACKET_RX.test(line)) {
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
      if (imp.spec.startsWith('@/')) {
        violations.push({
          rule: 'FORBIDDEN_PATH_ALIAS',
          file: normRel,
          line: lineNo,
          detail: `Forbidden @/ path alias (use explicit relative imports): ${imp.snippet}`,
        });
        continue;
      }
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

      const resolvedTarget = resolveRelativeTsFile(normRel, imp.spec, knownFiles);
      if (resolvedTarget && knownFiles.has(resolvedTarget)) {
        fileGraph.get(normRel)!.add(resolvedTarget);
      }

      if (srcLayer && LAYER_ORDER[srcLayer] && resolvedTarget) {
        const targetLayer = getLayer(resolvedTarget);
        if (targetLayer && !LAYER_ORDER[srcLayer].includes(targetLayer)) {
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

  const sccs = findSccs(files, fileGraph);
  for (const scc of sccs) {
    violations.push({
      rule: 'FILE_CYCLE_DETECTED',
      file: scc[0],
      line: 1,
      detail: `Strongly connected runtime dependency cycle detected (${scc.length} files): ${scc.join(' <-> ')}`,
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
    `[architecture-gate] OK — scanned ${files.length} files (0 console leaks, 0 forbidden imports, 0 layer violations, 0 Tarjan SCC cycles).\n`,
  );
}

main();
