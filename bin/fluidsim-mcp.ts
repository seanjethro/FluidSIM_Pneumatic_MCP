#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAccessMode, type AccessMode } from '../src/safety/accessMode';
import { DEFAULT_MAX_PAYLOAD_BYTES } from '../src/core/pagination';
import {
  SERVER_NAME,
  SERVER_VERSION,
  startHttpServer,
  startStdioServer,
} from '../src/mcp/server';
import { WorkspaceGuard } from '../src/safety/workspaceGuard';
import { handleFluidsimDoctor } from '../src/mcp/tools/workspaceTools';

export type ClientHost = 'vscode' | 'antigravity' | 'gemini-cli' | 'claude' | 'codex';

export function buildHostConfigSnippet(
  client: ClientHost,
  workspaceDir: string,
  mode: AccessMode = 'authoring',
  repoRoot?: string,
): string {
  const absWorkspace = path.resolve(workspaceDir);
  const resolvedRepoRoot = repoRoot
    ? path.resolve(repoRoot)
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const builtEntry = path.resolve(resolvedRepoRoot, 'dist', 'bin', 'fluidsim-mcp.js');
  const tsxCli = path.resolve(resolvedRepoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const tsEntry = path.resolve(resolvedRepoRoot, 'bin', 'fluidsim-mcp.ts');

  const command = 'node';
  const entryArgs = fs.existsSync(builtEntry) ? [builtEntry] : [tsxCli, tsEntry];
  const args = [...entryArgs, 'serve', '--workspace', absWorkspace, '--mode', mode];

  if (client === 'codex') {
    const escapedArgs = args.map((a) => JSON.stringify(a)).join(', ');
    return [
      '# Add to ~/.codex/config.toml',
      `[mcp_servers.${SERVER_NAME.replace(/-/g, '_')}]`,
      `command = ${JSON.stringify(command)}`,
      `args = [${escapedArgs}]`,
    ].join('\n');
  }

  if (client === 'vscode') {
    return JSON.stringify(
      {
        servers: {
          [SERVER_NAME]: {
            type: 'stdio',
            command,
            args,
          },
        },
      },
      null,
      2,
    );
  }

  return JSON.stringify(
    {
      mcpServers: {
        [SERVER_NAME]: {
          command,
          args,
        },
      },
    },
    null,
    2,
  );
}

interface ParsedFlags {
  values: Map<string, string>;
  bools: Set<string>;
}

function parseStrictFlags(
  args: readonly string[],
  spec: Record<string, 'string' | 'boolean'>,
): ParsedFlags {
  const values = new Map<string, string>();
  const bools = new Set<string>();

  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (!tok.startsWith('-')) {
      throw new Error(`Unexpected positional argument "${tok}".`);
    }

    const eqIdx = tok.indexOf('=');
    const flagName = eqIdx >= 0 ? tok.slice(0, eqIdx) : tok;
    const inlineVal = eqIdx >= 0 ? tok.slice(eqIdx + 1) : undefined;
    const kind = Object.prototype.hasOwnProperty.call(spec, flagName) ? spec[flagName] : undefined;
    if (!kind) {
      throw new Error(`Unknown flag "${flagName}".`);
    }

    if (kind === 'boolean') {
      if (inlineVal !== undefined) {
        if (inlineVal === 'true') bools.add(flagName);
        else if (inlineVal === 'false') bools.delete(flagName);
        else throw new Error(`Invalid boolean value "${inlineVal}" for flag ${flagName}.`);
      } else {
        bools.add(flagName);
      }
      continue;
    }

    if (inlineVal !== undefined) {
      if (inlineVal.length === 0) {
        throw new Error(`Flag ${flagName} requires a non-empty value.`);
      }
      values.set(flagName, inlineVal);
      continue;
    }

    const next = args[i + 1];
    if (next === undefined || next.startsWith('-')) {
      throw new Error(`Flag ${flagName} requires a value.`);
    }
    values.set(flagName, next);
    i++;
  }

  return { values, bools };
}

function parseStrictInt(raw: string, flagName: string, min: number, max: number): number {
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new Error(`${flagName} must be a strict base-10 integer (got "${raw}").`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${flagName} must be an integer in [${min}, ${max}] (got "${raw}").`);
  }
  return n;
}

function printHelp(): void {
  process.stdout.write(
    [
      `${SERVER_NAME} v${SERVER_VERSION} — Headless Festo FluidSIM Pneumatics 4.5 MCP Server`,
      '',
      'Subcommands:',
      '  serve --workspace <dir> [--mode read-only|authoring] [--transport stdio|http] [--port 3000] [--host 127.0.0.1] [--auth-token <token>] [--init-workspace] [--max-payload-bytes 32768] [--backup]',
      '  doctor [--workspace <dir>] [--json]',
      '  print-config --client vscode|antigravity|gemini-cli|claude|codex --workspace <dir> [--mode authoring|read-only]',
      '',
    ].join('\n'),
  );
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const sub = argv[0];

  if (!sub || sub === '--help' || sub === '-h') {
    printHelp();
    return;
  }

  const currentFile = safeRealpath(fileURLToPath(import.meta.url));
  const repoRoot = currentFile.includes(`${path.sep}dist${path.sep}`)
    ? path.resolve(path.dirname(currentFile), '..', '..')
    : path.resolve(path.dirname(currentFile), '..');

  const rest = argv.slice(1);
  if (rest.includes('--help') || rest.includes('-h')) {
    printHelp();
    return;
  }

  if (sub === 'serve') {
    const parsed = parseStrictFlags(rest, {
      '--workspace': 'string',
      '--mode': 'string',
      '--transport': 'string',
      '--port': 'string',
      '--host': 'string',
      '--auth-token': 'string',
      '--max-payload-bytes': 'string',
      '--backup': 'boolean',
      '--init-workspace': 'boolean',
    });

    const workspaceArg = parsed.values.get('--workspace') ?? process.cwd();
    const mode = parseAccessMode(parsed.values.get('--mode') ?? 'read-only');
    const transport = parsed.values.get('--transport') ?? 'stdio';
    const maxBytesRaw = parsed.values.get('--max-payload-bytes');
    const maxPayloadBytes = maxBytesRaw
      ? parseStrictInt(maxBytesRaw, '--max-payload-bytes', 512, 10_485_760)
      : DEFAULT_MAX_PAYLOAD_BYTES;

    const commonOpts = {
      workspaceRoot: workspaceArg,
      accessMode: mode,
      maxPayloadBytes,
      createBackupOnOverwrite: parsed.bools.has('--backup'),
      initWorkspace: parsed.bools.has('--init-workspace'),
      repoRoot,
    };

    if (transport === 'http') {
      const portRaw = parsed.values.get('--port');
      const port = portRaw ? parseStrictInt(portRaw, '--port', 0, 65535) : 3000;
      const host = parsed.values.get('--host') ?? '127.0.0.1';
      const authToken = parsed.values.get('--auth-token') ?? process.env.FLUIDSIM_MCP_AUTH_TOKEN;

      const srv = await startHttpServer({
        ...commonOpts,
        host,
        port,
        ...(authToken ? { authToken } : {}),
      });
      let shuttingDown = false;
      const onSignal = (sig: NodeJS.Signals): void => {
        if (shuttingDown) return;
        shuttingDown = true;
        process.stderr.write(`[${SERVER_NAME}] Received ${sig}, shutting down HTTP server...\n`);
        void srv.close().finally(() => {
          process.exit(0);
        });
      };
      process.once('SIGINT', () => onSignal('SIGINT'));
      process.once('SIGTERM', () => onSignal('SIGTERM'));
      return;
    }

    if (transport !== 'stdio') {
      throw new Error(`--transport must be "stdio" or "http" (got "${transport}").`);
    }

    await startStdioServer(commonOpts);
    return;
  }

  if (sub === 'doctor') {
    const parsed = parseStrictFlags(rest, {
      '--workspace': 'string',
      '--json': 'boolean',
    });
    const workspaceArg = parsed.values.get('--workspace') ?? process.cwd();
    const guard = new WorkspaceGuard({ workspaceRoot: workspaceArg });
    const report = handleFluidsimDoctor({
      guard,
      accessMode: 'read-only',
      maxPayloadBytes: DEFAULT_MAX_PAYLOAD_BYTES,
      serverVersion: SERVER_VERSION,
      repoRoot,
    });
    if (parsed.bools.has('--json')) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(
        [
          `${SERVER_NAME} doctor: ${report.status.toUpperCase()}`,
          `  Node: ${report.nodeVersion} (${report.platform})`,
          `  Workspace: ${report.workspace.root} (writable=${report.workspace.writable})`,
          `  Catalog: ${report.catalog.count} components (${report.catalog.verifiedFluidsim45Count} verified FluidSIM 4.5 IDs, ok=${report.catalog.ok})`,
          `  IR Codec Self-Test: ${report.codec.irJsonRoundtripOk ? 'PASS' : 'FAIL'}`,
          `  Native .ct 4.5 Codec Self-Test: ${report.codec.nativeCt45RoundtripOk ? 'PASS' : 'FAIL'}`,
          `  Native .ct 4.5 Golden Fixtures: ${
            report.codec.nativeCt45Ready
              ? `READY (${report.codec.goldenFixturesPresent.length}/6 verified)`
              : `PENDING (${report.codec.goldenFixturesMissing.length} missing: ${report.codec.goldenFixturesMissing.join(', ')})`
          }`,
        ].join('\n') + '\n',
      );
    }
    if (report.status !== 'ok') {
      process.exitCode = 1;
    }
    return;
  }

  if (sub === 'print-config' || sub === 'install-config') {
    const parsed = parseStrictFlags(rest, {
      '--client': 'string',
      '--workspace': 'string',
      '--mode': 'string',
    });
    const client = (parsed.values.get('--client') ?? 'vscode') as ClientHost;
    const allowed: ClientHost[] = ['vscode', 'antigravity', 'gemini-cli', 'claude', 'codex'];
    if (!allowed.includes(client)) {
      throw new Error(`--client must be one of: ${allowed.join(', ')}`);
    }
    const workspaceArg = parsed.values.get('--workspace') ?? process.cwd();
    const mode = parseAccessMode(parsed.values.get('--mode') ?? 'authoring');
    process.stdout.write(`${buildHostConfigSnippet(client, workspaceArg, mode, repoRoot)}\n`);
    return;
  }

  process.stderr.write(`Unknown subcommand "${sub}". Run with --help for usage.\n`);
  process.exitCode = 1;
}

function safeRealpath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

const resolvedEntry =
  typeof process.argv[1] === 'string' && process.argv[1].length > 0
    ? safeRealpath(process.argv[1])
    : '';
const selfPath = safeRealpath(fileURLToPath(import.meta.url));
const isDirectExecution = resolvedEntry !== '' && resolvedEntry === selfPath;

if (isDirectExecution) {
  main().catch((err) => {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
