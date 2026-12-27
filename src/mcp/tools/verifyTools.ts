import type {
  SequenceAssertion,
  SimInitialStateOverrides,
  SimInputEvent,
  SimSnapshot,
} from '../../core/simulation';
import type { McpToolContext } from './context';
import { loadCircuitFromWorkspace } from './context';
import { validateCircuitStatic } from '../../simulator/validator';
import { collectCtVisualFindings } from '../../workflows/postconditionVerifier';
import { reviewDocument } from '../../workflows/layoutReview';
import { simulateCircuit } from '../../simulator/simulator';
import { verifyCircuitSequence } from '../../simulator/sequenceVerifier';
import { paginateWithBudget } from '../../core/pagination';
import { EngineeringError } from '../../core/errors';

function parseJsonObject<T>(raw: string | undefined, code: string, label: string): T | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Expected a JSON object');
    }
    return parsed as T;
  } catch (err) {
    throw new EngineeringError({
      category: 'InvalidTopology',
      code,
      message: `Invalid ${label} JSON: ${err instanceof Error ? err.message : String(err)}`,
      offendingIds: [],
      suggestedFix: `Provide a valid JSON object string for ${label}.`,
    });
  }
}

export function handleCircuitValidate(
  ctx: McpToolContext,
  args: { path: string; allowExternalElectricalSheet?: boolean },
) {
  const { document, relativePath } = loadCircuitFromWorkspace(ctx, args.path);
  const report = validateCircuitStatic(document, {
    allowExternalElectricalSheet: args.allowExternalElectricalSheet,
  });
  const rawBytes = ctx.guard.readFileBuffer(relativePath);
  const visual = collectCtVisualFindings(
    rawBytes,
    document.metadata.sheetWidthMm,
    document.metadata.sheetHeightMm,
  );
  const findings = [...report.findings, ...visual.findings];
  const layoutReview = reviewDocument(document, visual);
  const errorCount = findings.filter((f) => f.severity === 'error').length;
  return {
    path: relativePath,
    valid: errorCount === 0 && visual.f9SolverOk,
    f9SolverOk: visual.f9SolverOk,
    visualLayoutOk: layoutReview.status !== 'blocked',
    layoutReview,
    errorCount,
    warningCount: findings.filter((f) => f.severity === 'warning').length,
    findings,
  };
}

export function handleCircuitSimulate(
  ctx: McpToolContext,
  args: {
    path: string;
    inputs?: SimInputEvent[];
    durationMs?: number;
    stepMs?: number;
    includeSamples?: boolean;
    sampleIntervalMs?: number;
    sampleLimit?: number;
    supplyPressureBar?: number;
    timeFactor?: number;
    initialStateOverridesJson?: string;
    initialSnapshotJson?: string;
    includeSnapshot?: boolean;
    cursor?: string;
    limit?: number;
    maxBytes?: number;
  },
) {
  const { document, relativePath } = loadCircuitFromWorkspace(ctx, args.path);
  const initialStateOverrides = parseJsonObject<SimInitialStateOverrides>(
    args.initialStateOverridesJson,
    'INVALID_INITIAL_STATE_OVERRIDES',
    'initialStateOverridesJson',
  );
  const initialSnapshot = parseJsonObject<SimSnapshot>(
    args.initialSnapshotJson,
    'INVALID_SIM_SNAPSHOT',
    'initialSnapshotJson',
  );

  const sim = simulateCircuit(document, {
    inputs: args.inputs,
    durationMs: args.durationMs,
    stepMs: args.stepMs,
    includeSamples: args.includeSamples,
    sampleIntervalMs: args.sampleIntervalMs,
    supplyPressureBar: args.supplyPressureBar,
    timeFactor: args.timeFactor,
    initialStateOverrides,
    initialSnapshot,
    includeSnapshot: args.includeSnapshot,
  });

  const effectiveMaxBytes = Math.min(ctx.maxPayloadBytes, args.maxBytes ?? ctx.maxPayloadBytes);
  const eventsBudget = sim.samples ? Math.max(2048, Math.floor(effectiveMaxBytes * 0.45)) : effectiveMaxBytes;
  const pagedEvents = paginateWithBudget(
    sim.events,
    {
      cursor: args.cursor,
      limit: args.limit ?? 100,
      maxBytes: eventsBudget,
    },
    eventsBudget,
  );

  let samplesPayload:
    | { samples: NonNullable<typeof sim.samples>; samplesTotal: number; samplesTruncated: boolean }
    | undefined;
  if (sim.samples) {
    const samplesBudget = Math.max(2048, Math.floor(effectiveMaxBytes * 0.45));
    const pagedSamples = paginateWithBudget(
      sim.samples,
      {
        limit: args.sampleLimit ?? 100,
        maxBytes: samplesBudget,
      },
      samplesBudget,
    );
    samplesPayload = {
      samples: pagedSamples.items,
      samplesTotal: sim.samples.length,
      samplesTruncated: pagedSamples.page.nextCursor !== null,
    };
  }

  return {
    path: relativePath,
    completed: sim.completed,
    durationMs: sim.durationMs,
    stepMs: sim.stepMs,
    totalTicks: sim.totalTicks,
    timeFactor: sim.timeFactor,
    observedSequence: sim.observedSequence,
    diagnostics: sim.diagnostics,
    finalState: sim.finalState,
    ...(sim.stateDiagramSummary ? { stateDiagramSummary: sim.stateDiagramSummary } : {}),
    events: pagedEvents.items,
    eventsPage: pagedEvents.page,
    ...(samplesPayload ?? {}),
    ...(sim.snapshot ? { snapshot: sim.snapshot } : {}),
  };
}

export function handleCircuitVerifySequence(
  ctx: McpToolContext,
  args: SequenceAssertion & { path: string; initialStateOverridesJson?: string },
) {
  const { document, relativePath } = loadCircuitFromWorkspace(ctx, args.path);
  const initialStateOverrides =
    args.initialStateOverrides ??
    parseJsonObject<SimInitialStateOverrides>(
      args.initialStateOverridesJson,
      'INVALID_INITIAL_STATE_OVERRIDES',
      'initialStateOverridesJson',
    );
  const result = verifyCircuitSequence(document, {
    expectedSequence: args.expectedSequence,
    inputs: args.inputs,
    durationMs: args.durationMs,
    stepMs: args.stepMs,
    supplyPressureBar: args.supplyPressureBar,
    initialStateOverrides,
    maxCycleMs: args.maxCycleMs,
    allowRepeatCycles: args.allowRepeatCycles,
    minCycles: args.minCycles,
    eStopCheck: args.eStopCheck,
  });

  return {
    path: relativePath,
    ...result,
  };
}
