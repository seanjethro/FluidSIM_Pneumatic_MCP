import crypto from 'node:crypto';
import path from 'node:path';
import type http from 'node:http';
import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, isInitializeRequest, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { EngineeringError, errResult, okResult } from '../core/errors';
import { assertPayloadBudget, DEFAULT_MAX_PAYLOAD_BYTES } from '../core/pagination';
import { enforceToolPolicy, TOOL_POLICIES } from '../safety/policyCatalog';
import type { AccessMode } from '../safety/accessMode';
import { WorkspaceGuard } from '../safety/workspaceGuard';
import type { McpToolContext } from './tools/context';
import {
  catalogSearchInputShape,
  circuitApplyPatchInputShape,
  circuitAutoLayoutInputShape,
  circuitBuildInputShape,
  circuitCloneInputShape,
  circuitCreateInputShape,
  circuitDeleteInputShape,
  circuitExportNetlistInputShape,
  circuitGenerateFromSpecInputShape,
  circuitGetLabelMapInputShape,
  circuitInspectInputShape,
  circuitQueryComponentsInputShape,
  circuitRenameInputShape,
  circuitRenderSvgInputShape,
  circuitSimulateInputShape,
  circuitValidateInputShape,
  circuitVerifySequenceInputShape,
  fluidsimDoctorInputShape,
  projectCreateInputShape,
  workspaceStatusInputShape,
} from './toolSchemas';
import {
  handleCatalogSearch,
  handleFluidsimDoctor,
  handleWorkspaceStatus,
} from './tools/workspaceTools';
import {
  handleCircuitExportNetlist,
  handleCircuitGetLabelMap,
  handleCircuitInspect,
  handleCircuitQueryComponents,
  handleCircuitRenderSvg,
} from './tools/readTools';
import {
  handleCircuitApplyPatch,
  handleCircuitAutoLayout,
  handleCircuitBuild,
  handleCircuitClone,
  handleCircuitCreate,
  handleCircuitDelete,
  handleCircuitGenerateFromSpec,
  handleCircuitRename,
  handleProjectCreate,
} from './tools/authorTools';
import {
  handleCircuitSimulate,
  handleCircuitValidate,
  handleCircuitVerifySequence,
} from './tools/verifyTools';

export const SERVER_NAME = 'fluidsim-pneumatics-mcp';
export const SERVER_VERSION = '3.0.0';

export interface CreateServerOptions {
  workspaceRoot: string;
  accessMode?: AccessMode;
  maxPayloadBytes?: number;
  createBackupOnOverwrite?: boolean;
  repoRoot?: string;
  initWorkspace?: boolean;
}

export interface StartHttpServerOptions extends CreateServerOptions {
  host?: string;
  port?: number;
  sessionTtlMs?: number;
  maxSessions?: number;
  authToken?: string;
  allowedOrigins?: string[];
  maxRequestsPerMinute?: number;
}

function isLoopbackHost(host: string): boolean {
  const norm = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return norm === '127.0.0.1' || norm === 'localhost' || norm === '::1';
}

function extractHostnameFromHeader(hostHeader: string): string {
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    return closeIdx > 1 ? trimmed.slice(1, closeIdx) : trimmed;
  }
  const colonIdx = trimmed.indexOf(':');
  return colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed;
}

function timingSafeTokenMatch(expected: string, provided: string): boolean {
  const a = crypto.createHash('sha256').update(expected, 'utf8').digest();
  const b = crypto.createHash('sha256').update(provided, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * Recursively sanitizes JSON Schema emitted by Zod/MCP SDK so every tool definition
 * strictly conforms to Gemini / Google AI Studio / Antigravity OpenAPI 3.0 subset:
 * - Zero `$schema`, `additionalProperties`, `propertyNames`, `oneOf`, `anyOf`, `allOf`, `const`, `$defs`
 * - Zero union `type` arrays (e.g. `["string", "null"]` -> `"string"`)
 */
export function sanitizeGeminiJsonSchema(node: unknown): Record<string, unknown> {
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    return { type: 'object', properties: {} };
  }
  const src = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  for (const [key, val] of Object.entries(src)) {
    if (
      key === '$schema' ||
      key === 'additionalProperties' ||
      key === 'propertyNames' ||
      key === 'oneOf' ||
      key === 'anyOf' ||
      key === 'allOf' ||
      key === '$defs' ||
      key === 'definitions' ||
      key === 'exclusiveMinimum' ||
      key === 'exclusiveMaximum' ||
      key === 'patternProperties'
    ) {
      continue;
    }

    if (key === 'const') {
      out.enum = [val];
      if (!out.type) {
        if (typeof val === 'string') out.type = 'string';
        else if (typeof val === 'number') out.type = 'number';
        else if (typeof val === 'boolean') out.type = 'boolean';
      }
      continue;
    }

    if (key === 'type') {
      if (Array.isArray(val)) {
        const primary = val.find((t) => t !== 'null') ?? 'string';
        out.type = primary;
      } else {
        out.type = val;
      }
      continue;
    }

    if (key === 'properties' && val && typeof val === 'object' && !Array.isArray(val)) {
      const cleanProps: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(val as Record<string, unknown>)) {
        cleanProps[pk] = sanitizeGeminiJsonSchema(pv);
      }
      out.properties = cleanProps;
      continue;
    }

    if (key === 'items') {
      if (Array.isArray(val)) {
        out.items = sanitizeGeminiJsonSchema(val[0]);
      } else {
        out.items = sanitizeGeminiJsonSchema(val);
      }
      continue;
    }

    out[key] = val;
  }

  if (out.type === 'object' && !out.properties) {
    out.properties = {};
  }

  return out;
}

export function createFluidsimMcpServer(options: CreateServerOptions): {
  server: McpServer;
  context: McpToolContext;
} {
  const guard = new WorkspaceGuard({
    workspaceRoot: options.workspaceRoot,
    createBackupOnOverwrite: options.createBackupOnOverwrite ?? false,
  });

  const context: McpToolContext = {
    guard,
    accessMode: options.accessMode ?? 'read-only',
    maxPayloadBytes: options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES,
    serverVersion: SERVER_VERSION,
    repoRoot: options.repoRoot ?? process.cwd(),
  };

  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  }, {
    instructions: [
      'Plan by function. Use catalog_search for exact ports. Give each actuator branch one stable group, one short sectionLabel and distinct device and signal tags.',
      'Use named nets for shared connections and inline portTerminators. Leave coordinates and optional rotations to the layout engine unless the design specifies them.',
      'Read layoutReview on every generated or edited file. A valid simulation alone does not establish drawing quality.',
      'For blocked drawings, correct the named defects and retry. Preview existing files with circuit_auto_layout(dryRun=true) before applying a redraw.',
      'For review, inspect the listed crossings and long routes in circuit_render_svg. Preserve topology and port identities. Validate and simulate the saved file before delivery.',
    ].join(' '),
  });

  const executeTool = <TArgs, TData>(
    toolName: string,
    args: TArgs,
    fn: (ctx: McpToolContext, a: TArgs) => TData,
  ) => {
    try {
      const policy = enforceToolPolicy(toolName, context.accessMode);
      const data = fn(context, args);
      const envelope = okResult(data);
      const effectiveCap =
        context.maxPayloadBytes >= 32_768
          ? Math.max(context.maxPayloadBytes, policy.defaultMaxPayloadBytes)
          : context.maxPayloadBytes;
      const budget = Math.min(effectiveCap, policy.defaultMaxPayloadBytes);
      const requestedBudget =
        typeof (args as { maxBytes?: unknown })?.maxBytes === 'number'
          ? Math.min(effectiveCap, Math.max(512, (args as { maxBytes: number }).maxBytes))
          : budget;
      assertPayloadBudget(envelope, requestedBudget, toolName);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(envelope) }],
      };
    } catch (err) {
      const failure = errResult(err);
      return {
        isError: true,
        content: [{ type: 'text' as const, text: JSON.stringify(failure) }],
      };
    }
  };

  // Group A: Workspace & Self-Diagnostics
  server.tool(
    'workspace_status',
    TOOL_POLICIES.workspace_status.description,
    workspaceStatusInputShape,
    async (args) => executeTool('workspace_status', args, handleWorkspaceStatus),
  );

  server.tool(
    'catalog_search',
    TOOL_POLICIES.catalog_search.description,
    catalogSearchInputShape,
    async (args) => executeTool('catalog_search', args, handleCatalogSearch),
  );

  server.tool(
    'fluidsim_doctor',
    TOOL_POLICIES.fluidsim_doctor.description,
    fluidsimDoctorInputShape,
    async () => executeTool('fluidsim_doctor', {}, (ctx) => handleFluidsimDoctor(ctx)),
  );

  // Group B: Semantic Inspection
  server.tool(
    'circuit_inspect',
    TOOL_POLICIES.circuit_inspect.description,
    circuitInspectInputShape,
    async (args) => executeTool('circuit_inspect', args, handleCircuitInspect),
  );

  server.tool(
    'circuit_export_netlist',
    TOOL_POLICIES.circuit_export_netlist.description,
    circuitExportNetlistInputShape,
    async (args) => executeTool('circuit_export_netlist', args, handleCircuitExportNetlist),
  );

  server.tool(
    'circuit_get_label_map',
    TOOL_POLICIES.circuit_get_label_map.description,
    circuitGetLabelMapInputShape,
    async (args) => executeTool('circuit_get_label_map', args, handleCircuitGetLabelMap),
  );

  server.tool(
    'circuit_query_components',
    TOOL_POLICIES.circuit_query_components.description,
    circuitQueryComponentsInputShape,
    async (args) => executeTool('circuit_query_components', args, handleCircuitQueryComponents),
  );

  server.tool(
    'circuit_render_svg',
    TOOL_POLICIES.circuit_render_svg.description,
    circuitRenderSvgInputShape,
    async (args) => executeTool('circuit_render_svg', args, handleCircuitRenderSvg),
  );

  // Group C: Headless Authoring & Project Lifecycle
  server.tool(
    'project_create',
    TOOL_POLICIES.project_create.description,
    projectCreateInputShape,
    async (args) => executeTool('project_create', args, handleProjectCreate),
  );

  server.tool(
    'circuit_create',
    TOOL_POLICIES.circuit_create.description,
    circuitCreateInputShape,
    async (args) => executeTool('circuit_create', args, handleCircuitCreate),
  );

  server.tool(
    'circuit_build',
    TOOL_POLICIES.circuit_build.description,
    circuitBuildInputShape,
    async (args) => executeTool('circuit_build', args, handleCircuitBuild),
  );

  server.tool(
    'circuit_clone',
    TOOL_POLICIES.circuit_clone.description,
    circuitCloneInputShape,
    async (args) => executeTool('circuit_clone', args, handleCircuitClone),
  );

  server.tool(
    'circuit_rename',
    TOOL_POLICIES.circuit_rename.description,
    circuitRenameInputShape,
    async (args) => executeTool('circuit_rename', args, handleCircuitRename),
  );

  server.tool(
    'circuit_delete',
    TOOL_POLICIES.circuit_delete.description,
    circuitDeleteInputShape,
    async (args) => executeTool('circuit_delete', args, handleCircuitDelete),
  );

  server.tool(
    'circuit_apply_patch',
    TOOL_POLICIES.circuit_apply_patch.description,
    circuitApplyPatchInputShape,
    async (args) => executeTool('circuit_apply_patch', args, handleCircuitApplyPatch),
  );

  server.tool(
    'circuit_generate_from_spec',
    TOOL_POLICIES.circuit_generate_from_spec.description,
    circuitGenerateFromSpecInputShape,
    async (args) => executeTool('circuit_generate_from_spec', args, handleCircuitGenerateFromSpec),
  );

  server.tool(
    'circuit_auto_layout',
    TOOL_POLICIES.circuit_auto_layout.description,
    circuitAutoLayoutInputShape,
    async (args) => executeTool('circuit_auto_layout', args, handleCircuitAutoLayout),
  );

  // Group D: Verification & Headless Simulation
  server.tool(
    'circuit_validate',
    TOOL_POLICIES.circuit_validate.description,
    circuitValidateInputShape,
    async (args) => executeTool('circuit_validate', args, handleCircuitValidate),
  );

  server.tool(
    'circuit_simulate',
    TOOL_POLICIES.circuit_simulate.description,
    circuitSimulateInputShape,
    async (args) => executeTool('circuit_simulate', args, handleCircuitSimulate),
  );

  server.tool(
    'circuit_verify_sequence',
    TOOL_POLICIES.circuit_verify_sequence.description,
    circuitVerifySequenceInputShape,
    async (args) => executeTool('circuit_verify_sequence', args, handleCircuitVerifySequence),
  );

  // Wrap tools/list handler to strip non-Gemini JSON Schema keywords ($schema, additionalProperties, etc.)
  const internalHandlers = (
    server.server as unknown as {
      _requestHandlers?: Map<string, (req: unknown, extra: unknown) => Promise<unknown>>;
    }
  )._requestHandlers;
  const originalListTools = internalHandlers?.get('tools/list');
  if (originalListTools) {
    server.server.setRequestHandler(ListToolsRequestSchema, async (req, extra) => {
      const result = (await originalListTools(req, extra)) as {
        tools: Array<{ inputSchema?: Record<string, unknown>; [k: string]: unknown }>;
      };
      return {
        ...result,
        tools: result.tools.map((tool) => ({
          ...tool,
          ...(tool.inputSchema ? { inputSchema: sanitizeGeminiJsonSchema(tool.inputSchema) } : {}),
        })),
      };
    });
  }

  // Ensure MCP SDK input-validation / unknown-tool errors return crisp structured JSON envelopes
  const originalCallTool = internalHandlers?.get('tools/call');
  if (originalCallTool) {
    server.server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
      const toolName = (req as { params?: { name?: unknown } })?.params?.name;
      const result = (await originalCallTool(req, extra)) as {
        isError?: boolean;
        content?: Array<{ type: string; text?: string }>;
        [k: string]: unknown;
      };
      if (result?.isError && Array.isArray(result.content) && result.content[0]?.type === 'text') {
        const txt = result.content[0].text ?? '';
        let alreadyStructured = false;
        try {
          const parsed = JSON.parse(txt) as { ok?: unknown; error?: unknown };
          if (parsed && parsed.ok === false && parsed.error && typeof parsed.error === 'object') {
            alreadyStructured = true;
          }
        } catch {
          alreadyStructured = false;
        }
        if (!alreadyStructured) {
          const cleanMsg = txt.replace(/^MCP error -?\d+:\s*/i, '').trim() || 'Invalid tool arguments.';
          const isUnknown = /Tool .+ not found/i.test(cleanMsg);
          const failure = errResult(
            new EngineeringError({
              category: isUnknown ? 'AccessDenied' : 'InvalidTopology',
              code: isUnknown ? 'UNKNOWN_TOOL' : 'INVALID_TOOL_ARGUMENTS',
              message: cleanMsg,
              offendingIds: typeof toolName === 'string' && toolName ? [toolName] : [],
              suggestedFix: isUnknown
                ? 'Call tools/list to inspect available fluidsim-pneumatics-mcp tools.'
                : 'Check required parameters and types in the tool schema and retry.',
            }),
          );
          return {
            ...result,
            isError: true,
            content: [{ type: 'text' as const, text: JSON.stringify(failure) }],
          };
        }
      }
      return result;
    });
  }

  return { server, context };
}

export async function startStdioServer(options: CreateServerOptions): Promise<void> {
  const { server, context } = createFluidsimMcpServer(options);
  context.guard.ensureRootExists({
    createIfMissing: context.accessMode === 'authoring',
  });

  const transport = new StdioServerTransport();
  // Strictly log diagnostics to stderr so stdout carries pure JSON-RPC frames
  process.stderr.write(
    `[${SERVER_NAME}] v${SERVER_VERSION} ready on stdio (workspace=${context.guard.root}, mode=${context.accessMode}, maxPayloadBytes=${context.maxPayloadBytes})\n`,
  );
  await server.connect(transport);
}

export async function startHttpServer(options: StartHttpServerOptions): Promise<{
  httpServer: http.Server;
  url: string;
  close: () => Promise<void>;
}> {
  const accessMode = options.accessMode ?? 'read-only';
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 3000;
  const authToken = options.authToken ?? process.env.FLUIDSIM_MCP_AUTH_TOKEN;

  if (!isLoopbackHost(host) && accessMode === 'authoring' && !authToken) {
    throw new EngineeringError({
      category: 'AccessDenied',
      code: 'INSECURE_HTTP_BIND',
      message: `Refusing unauthenticated HTTP authoring server on non-loopback host "${host}". Pass --auth-token (or FLUIDSIM_MCP_AUTH_TOKEN) or bind to 127.0.0.1.`,
      offendingIds: [host],
      suggestedFix: 'Bind --host 127.0.0.1 or set an explicit authentication bearer token.',
    });
  }

  const guard = new WorkspaceGuard({
    workspaceRoot: options.workspaceRoot,
    createBackupOnOverwrite: options.createBackupOnOverwrite ?? false,
  });
  guard.ensureRootExists({
    createIfMissing: accessMode === 'authoring',
  });

  const sessionTtlMs = Math.max(1000, options.sessionTtlMs ?? 30 * 60 * 1000);
  const maxSessions = Math.max(1, options.maxSessions ?? 128);
  const maxRequestsPerMinute = Math.max(10, options.maxRequestsPerMinute ?? 600);
  const allowedOriginSet = new Set(options.allowedOrigins ?? []);
  const rateBuckets = new Map<string, number[]>();

  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });

  // DNS-rebinding Host + Origin protection and optional Bearer authentication + rate limit
  app.use((req, res, next) => {
    if (isLoopbackHost(host)) {
      const hostHeader = req.headers.host;
      if (typeof hostHeader === 'string' && hostHeader.length > 0) {
        const hostname = extractHostnameFromHeader(hostHeader);
        if (!isLoopbackHost(hostname)) {
          res.status(403).json({
            jsonrpc: '2.0',
            error: { code: -32003, message: `Forbidden Host header "${hostname}" (DNS rebinding protection).` },
            id: null,
          });
          return;
        }
      }
    }

    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin.length > 0) {
      let allowedOrigin = allowedOriginSet.has(origin);
      if (!allowedOrigin) {
        try {
          const parsedOrigin = new URL(origin);
          if (
            (parsedOrigin.protocol === 'http:' || parsedOrigin.protocol === 'https:') &&
            isLoopbackHost(parsedOrigin.hostname)
          ) {
            allowedOrigin = true;
          }
        } catch {
          allowedOrigin = false;
        }
      }
      if (!allowedOrigin) {
        res.status(403).json({
          jsonrpc: '2.0',
          error: { code: -32003, message: `Forbidden Origin header "${origin}".` },
          id: null,
        });
        return;
      }
    }

    if (req.path === '/health') {
      next();
      return;
    }

    if (authToken) {
      const authHeader = req.headers.authorization;
      const provided =
        typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
          ? authHeader.slice(7).trim()
          : '';
      if (!provided || !timingSafeTokenMatch(authToken, provided)) {
        res.status(401).json({
          jsonrpc: '2.0',
          error: { code: -32002, message: 'Unauthorized: missing or invalid Bearer token.' },
          id: null,
        });
        return;
      }
    }

    const ipKey = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const cutoff = now - 60_000;
    const recent = (rateBuckets.get(ipKey) ?? []).filter((ts) => ts >= cutoff);
    if (recent.length >= maxRequestsPerMinute) {
      res.status(429).json({
        jsonrpc: '2.0',
        error: { code: -32005, message: 'Too many requests; rate limit exceeded.' },
        id: null,
      });
      return;
    }
    recent.push(now);
    rateBuckets.set(ipKey, recent);

    next();
  });

  app.use(express.json({ strict: false, limit: '4mb' }));
  app.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      if (err && typeof err === 'object') {
        const e = err as { type?: string; status?: number; message?: string };
        if (e.type === 'entity.too.large' || e.status === 413) {
          res.status(413).json({
            jsonrpc: '2.0',
            error: { code: -32600, message: 'Request payload exceeds 4 MB limit.' },
            id: null,
          });
          return;
        }
        if (e.type === 'entity.parse.failed' || err instanceof SyntaxError || e.status === 400) {
          res.status(400).json({
            jsonrpc: '2.0',
            error: { code: -32700, message: 'Parse error: malformed JSON request body.' },
            id: null,
          });
          return;
        }
      }
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal HTTP JSON-RPC server error.' },
        id: null,
      });
    },
  );

  const sessions = new Map<
    string,
    { server: McpServer; transport: StreamableHTTPServerTransport; lastActivityMs: number }
  >();
  let activeStatelessRequests = 0;

  const isSessionExpired = (entry: { lastActivityMs: number }, now = Date.now()): boolean =>
    now - entry.lastActivityMs >= sessionTtlMs;

  const expireSingleSession = (sid: string): void => {
    const entry = sessions.get(sid);
    if (!entry) return;
    sessions.delete(sid);
    void entry.transport.close();
    void entry.server.close();
  };

  const sweepExpiredSessions = (): void => {
    const now = Date.now();
    for (const [sid, entry] of sessions.entries()) {
      if (isSessionExpired(entry, now)) {
        expireSingleSession(sid);
      }
    }
  };
  const sweepIntervalMs = Math.min(60_000, Math.max(1000, Math.floor(sessionTtlMs / 2)));
  const sweepTimer = setInterval(sweepExpiredSessions, sweepIntervalMs);
  sweepTimer.unref();

  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      name: SERVER_NAME,
      version: SERVER_VERSION,
      transport: 'streamable-http',
      accessMode,
      workspaceConfigured: true,
      workspaceBasename: path.basename(guard.root) || '.',
      activeSessions: sessions.size,
      maxSessions,
    });
  });

  app.post('/mcp', async (req, res) => {
    try {
      const body = req.body;
      const isPlainObj = (v: unknown): boolean => v !== null && typeof v === 'object' && !Array.isArray(v);
      const validBody =
        isPlainObj(body) ||
        (Array.isArray(body) && body.length > 0 && body.length <= 20 && body.every(isPlainObj));
      if (!validBody) {
        res.status(400).json({
          jsonrpc: '2.0',
          error: {
            code: -32600,
            message: 'Invalid Request: body must be a JSON-RPC object or non-empty batch of at most 20 objects.',
          },
          id: null,
        });
        return;
      }

      const sessionIdHeader = req.headers['mcp-session-id'];
      const sessionId = Array.isArray(sessionIdHeader) ? sessionIdHeader[0] : sessionIdHeader;

      if (sessionId && sessions.has(sessionId)) {
        const entry = sessions.get(sessionId)!;
        if (isSessionExpired(entry)) {
          expireSingleSession(sessionId);
          res.status(404).json({
            jsonrpc: '2.0',
            error: { code: -32001, message: `Expired MCP session ID: ${sessionId}` },
            id: null,
          });
          return;
        }
        entry.lastActivityMs = Date.now();
        await entry.transport.handleRequest(req, res, body);
        return;
      }

      if (!sessionId && isInitializeRequest(body)) {
        sweepExpiredSessions();
        if (sessions.size + activeStatelessRequests >= maxSessions) {
          res.status(503).json({
            jsonrpc: '2.0',
            error: {
              code: -32000,
              message: `Server session limit reached (${maxSessions} active MCP sessions).`,
            },
            id: null,
          });
          return;
        }
        const { server } = createFluidsimMcpServer(options);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          onsessioninitialized: (sid) => {
            sessions.set(sid, { server, transport, lastActivityMs: Date.now() });
          },
        });
        transport.onclose = () => {
          if (transport.sessionId) {
            sessions.delete(transport.sessionId);
          }
          void server.close();
        };
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
        return;
      }

      if (sessionId && !sessions.has(sessionId)) {
        res.status(404).json({
          jsonrpc: '2.0',
          error: { code: -32001, message: `Unknown MCP session ID: ${sessionId}` },
          id: null,
        });
        return;
      }

      // Stateless fallback for direct JSON-RPC POST without session header (also subject to maxSessions)
      sweepExpiredSessions();
      if (sessions.size + activeStatelessRequests >= maxSessions) {
        res.status(503).json({
          jsonrpc: '2.0',
          error: {
            code: -32000,
            message: `Server session limit reached (${maxSessions} active MCP requests).`,
          },
          id: null,
        });
        return;
      }
      activeStatelessRequests++;
      const { server } = createFluidsimMcpServer(options);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });
      res.on('close', () => {
        void transport.close();
        void server.close();
      });
      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
      } finally {
        activeStatelessRequests = Math.max(0, activeStatelessRequests - 1);
      }
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : String(err),
          },
          id: null,
        });
      }
    }
  });

  app.get('/mcp', async (req, res) => {
    try {
      const sessionIdHeader = req.headers['mcp-session-id'];
      const sessionId = Array.isArray(sessionIdHeader) ? sessionIdHeader[0] : sessionIdHeader;
      if (!sessionId || !sessions.has(sessionId)) {
        res.status(400).json({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Missing or invalid mcp-session-id header for GET /mcp SSE stream.' },
          id: null,
        });
        return;
      }
      const entry = sessions.get(sessionId)!;
      if (isSessionExpired(entry)) {
        expireSingleSession(sessionId);
        res.status(404).json({
          jsonrpc: '2.0',
          error: { code: -32001, message: `Expired MCP session ID: ${sessionId}` },
          id: null,
        });
        return;
      }
      entry.lastActivityMs = Date.now();
      await entry.transport.handleRequest(req, res);
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
          id: null,
        });
      }
    }
  });

  app.delete('/mcp', async (req, res) => {
    try {
      const sessionIdHeader = req.headers['mcp-session-id'];
      const sessionId = Array.isArray(sessionIdHeader) ? sessionIdHeader[0] : sessionIdHeader;
      if (!sessionId || !sessions.has(sessionId)) {
        res.status(404).json({
          jsonrpc: '2.0',
          error: { code: -32001, message: 'Unknown mcp-session-id for DELETE /mcp.' },
          id: null,
        });
        return;
      }
      const entry = sessions.get(sessionId)!;
      if (isSessionExpired(entry)) {
        expireSingleSession(sessionId);
        res.status(404).json({
          jsonrpc: '2.0',
          error: { code: -32001, message: `Expired MCP session ID: ${sessionId}` },
          id: null,
        });
        return;
      }
      await entry.transport.handleRequest(req, res);
      sessions.delete(sessionId);
      await entry.transport.close();
      await entry.server.close();
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
          id: null,
        });
      }
    }
  });

  const httpServer = await new Promise<http.Server>((resolve, reject) => {
    const srv = app.listen(port, host, () => resolve(srv));
    srv.on('error', reject);
  });
  httpServer.headersTimeout = 15_000;
  httpServer.requestTimeout = 30_000;
  httpServer.keepAliveTimeout = 10_000;

  const addr = httpServer.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const url = `http://${host}:${actualPort}/mcp`;

  process.stderr.write(
    `[${SERVER_NAME}] v${SERVER_VERSION} ready on Streamable HTTP (${url}, workspace=${guard.root}, mode=${accessMode})\n`,
  );

  const close = async (): Promise<void> => {
    clearInterval(sweepTimer);
    for (const entry of sessions.values()) {
      await entry.transport.close();
      await entry.server.close();
    }
    sessions.clear();
    await new Promise<void>((resolve, reject) => {
      httpServer.close((err) => (err ? reject(err) : resolve()));
    });
  };

  return { httpServer, url, close };
}
