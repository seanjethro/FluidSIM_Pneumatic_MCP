import type { CircuitDocument } from '../core/circuit';
import { EngineeringError } from '../core/errors';
import type {
  SequenceAssertion,
  SequenceVerificationResult,
  SimDiagnostic,
  SimEventRecord,
  SimResult,
} from '../core/simulation';
import { simulateCircuit } from './simulator';

type ParsedExpectedStep =
  | { kind: 'wait'; waitMs: number; raw: string }
  | { kind: 'motions'; tokens: string[]; raw: string };

function parseWaitDurationMs(raw: string): number | null {
  const m = raw.trim().match(/^(?:WAIT|DWELL|T)\s*[:=]?\s*([0-9]+(?:\.[0-9]+)?)\s*(ms|s)?$/i);
  if (!m) return null;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val < 0) return null;
  return (m[2] ?? 'ms').toLowerCase() === 's' ? Math.round(val * 1000) : Math.round(val);
}

/**
 * Splits a motion group string into normalized actuator motion tokens while
 * preserving IEC prefixes (`-1A1+`), underscores (`CYL_A+`), and simultaneous
 * concatenated tokens (`A+B+`, `-1A1+-2A1+`, `A- B-`).
 */
export function splitMotionTokens(rawStep: string): string[] {
  const out: string[] = [];
  for (const part of rawStep.split(/[\s,;]+/)) {
    const chunk = part.trim();
    if (!chunk) continue;
    // Match optional leading '-' followed by identifier chars ending in '+' or '-'
    const matches = chunk.match(/-?[A-Za-z0-9_]+?[+-]/g);
    if (matches && matches.join('') === chunk) {
      out.push(...matches);
    } else {
      out.push(chunk);
    }
  }
  return out;
}

function parseExpectedSteps(steps: readonly string[]): ParsedExpectedStep[] {
  const out: ParsedExpectedStep[] = [];
  for (const raw of steps) {
    const waitMs = parseWaitDurationMs(raw);
    if (waitMs !== null) {
      out.push({ kind: 'wait', waitMs, raw });
    } else {
      const tokens = splitMotionTokens(raw);
      if (tokens.length > 0) {
        out.push({ kind: 'motions', tokens, raw });
      }
    }
  }
  return out;
}

interface MotionWindow {
  token: string;
  startTimeMs: number;
  endTimeMs?: number;
}

function buildMotionWindows(events: readonly SimEventRecord[]): MotionWindow[] {
  const windows: MotionWindow[] = [];
  const active = new Map<string, MotionWindow>();
  for (const ev of events) {
    if (!ev.label) continue;
    if (ev.kind === 'cylinder_start_extend' || ev.kind === 'cylinder_start_retract') {
      // A distance switch can reverse a cylinder before it reaches the hard stop.
      const previous = active.get(ev.componentId);
      const token = ev.label + (ev.kind === 'cylinder_start_extend' ? '+' : '-');
      if (previous && previous.token !== token) previous.endTimeMs = ev.timeMs;
      const motion = { token, startTimeMs: ev.timeMs };
      windows.push(motion);
      active.set(ev.componentId, motion);
    } else if (ev.kind === 'cylinder_extended' || ev.kind === 'cylinder_retracted') {
      const motion = active.get(ev.componentId);
      if (motion?.token === ev.label + (ev.kind === 'cylinder_extended' ? '+' : '-')) {
        motion.endTimeMs = ev.timeMs;
        active.delete(ev.componentId);
      }
    }
  }
  return windows;
}

function evaluateEStopBehavior(
  doc: CircuitDocument,
  assertion: SequenceAssertion,
  baseline: SimResult,
  durationMs: number,
  stepMs: number,
): { passed: boolean; diagnostics: SimDiagnostic[]; reason?: string } {
  const estop = assertion.eStopCheck!;
  const priorInputs = assertion.inputs.filter((inp) => inp.atMs < estop.triggerAtMs);
  const eInputs = [
    ...priorInputs,
    { label: estop.label, action: 'hold' as const, atMs: estop.triggerAtMs },
  ];

  const estopSim = simulateCircuit(doc, {
    durationMs,
    stepMs,
    inputs: eInputs,
    supplyPressureBar: assertion.supplyPressureBar,
    initialStateOverrides: assertion.initialStateOverrides,
    includeSamples: true,
    sampleIntervalMs: stepMs,
  });

  const extraDiags = [...estopSim.diagnostics];
  const fatalDiag = estopSim.diagnostics.find((d) => d.severity === 'error');
  if (fatalDiag) {
    return {
      passed: false,
      diagnostics: extraDiags,
      reason: `E-stop simulation emitted error ${fatalDiag.code}: ${fatalDiag.message}`,
    };
  }

  const graceMs = estop.expectNoFurtherMotionsAfterMs ?? 250;
  const cutoffMs = estop.triggerAtMs + graceMs;

  // Fail on any new actuator extension/sequence initiation or valve/solenoid activation well after E-stop trigger
  const lateSequenceStart = estopSim.events.find(
    (e) =>
      e.timeMs > cutoffMs &&
      (e.kind === 'cylinder_start_extend' ||
        e.kind === 'cylinder_extended' ||
        e.kind === 'cylinder_start_retract'),
  );
  if (lateSequenceStart) {
    return {
      passed: false,
      diagnostics: extraDiags,
      reason: `E-stop failed: actuator event "${lateSequenceStart.detail}" continued at t=${lateSequenceStart.timeMs}ms (after cutoff ${cutoffMs}ms).`,
    };
  }

  const lateControlSwitch = estopSim.events.find(
    (e) =>
      e.timeMs > estop.triggerAtMs + 60 &&
      e.kind === 'valve_switched' &&
      !e.detail.includes('switched left -> right') &&
      !e.detail.includes('-> center'),
  );
  if (lateControlSwitch) {
    return {
      passed: false,
      diagnostics: extraDiags,
      reason: `E-stop failed: valve kept advancing sequence ("${lateControlSwitch.detail}") at t=${lateControlSwitch.timeMs}ms.`,
    };
  }

  // Check quantitative actuator position displacement after cutoff (catches 80+ mm partial crushing travel
  // without false-failing safe monotonic spring-return retractions to home = 0mm)
  const samples = estopSim.samples ?? [];
  const cutoffIdx = samples.findIndex((s) => s.timeMs >= cutoffMs);
  if (cutoffIdx < 0 || cutoffIdx + 1 >= samples.length || samples.length !== estopSim.totalTicks) {
    return {
      passed: false,
      diagnostics: extraDiags,
      reason: 'E-stop unverified. Allow time after the cutoff and keep the simulation within the sample limit.',
    };
  }
  const baseSample = samples[cutoffIdx];
  const POST_ESTOP_TOLERANCE_MM = 5.0;
  const retractStartedSafelyBeforeCutoff = new Set<string>();
  for (const ev of estopSim.events) {
    if (ev.timeMs <= estop.triggerAtMs + 60 && ev.kind === 'cylinder_start_retract') {
      retractStartedSafelyBeforeCutoff.add(ev.componentId);
    }
  }

  for (let i = cutoffIdx + 1; i < samples.length; i++) {
    const prev = samples[i - 1];
    const cur = samples[i];
    for (const [cid, baseCyl] of Object.entries(baseSample.cylinders)) {
      const curCyl = cur.cylinders[cid];
      const prevCyl = prev.cylinders[cid];
      if (!curCyl || !prevCyl) continue;

      // Any positive outward motion > 5mm after cutoff is always unsafe
      const extendingDelta = curCyl.positionMm - baseCyl.positionMm;
      if (extendingDelta > POST_ESTOP_TOLERANCE_MM) {
        return {
          passed: false,
          diagnostics: extraDiags,
          reason: `E-stop failed: actuator ${cid} extended +${extendingDelta.toFixed(1)}mm after cutoff t=${cutoffMs}ms.`,
        };
      }

      // Retracting motion > 5mm after cutoff is only permitted if it is a safe spring-return triggered by E-stop moving monotonically toward 0
      const retractDelta = baseCyl.positionMm - curCyl.positionMm;
      if (retractDelta > POST_ESTOP_TOLERANCE_MM) {
        const safeReturn =
          retractStartedSafelyBeforeCutoff.has(cid) &&
          curCyl.positionMm <= prevCyl.positionMm + 0.05;
        if (!safeReturn) {
          return {
            passed: false,
            diagnostics: extraDiags,
            reason: `E-stop failed: actuator ${cid} moved -${retractDelta.toFixed(1)}mm under active sequence motion after cutoff t=${cutoffMs}ms.`,
          };
        }
      }
    }
  }

  // Compare identical input histories so omitting a later start cannot count as a stop.
  const control = priorInputs.length === assertion.inputs.length ? baseline : simulateCircuit(doc, {
    durationMs,
    stepMs,
    inputs: priorInputs,
    supplyPressureBar: assertion.supplyPressureBar,
    initialStateOverrides: assertion.initialStateOverrides,
  });
  const motionTrace = (sim: SimResult) => sim.events
    .filter((ev) => ev.timeMs >= estop.triggerAtMs && ev.kind.startsWith('cylinder_'))
    .map((ev) => `${ev.tick}:${ev.kind}:${ev.componentId}`);
  const stoppedEvents = new Set(motionTrace(estopSim));
  if (!control.completed || !motionTrace(control).some((event) => !stoppedEvents.has(event))) {
    return {
      passed: false,
      diagnostics: extraDiags,
      reason: `E-stop "${estop.label}" did not demonstrably interrupt motion. Check its label and trigger mid-cycle.`,
    };
  }
  return { passed: true, diagnostics: extraDiags };
}

export function verifyCircuitSequence(
  doc: CircuitDocument,
  assertion: SequenceAssertion,
): SequenceVerificationResult {
  const steps = Array.isArray(assertion.expectedSequence) ? assertion.expectedSequence : [];
  const parsedSteps = parseExpectedSteps(steps);
  if (!parsedSteps.some((step) => step.kind === 'motions') || parsedSteps.length !== steps.length) {
    throw new EngineeringError({
      category: 'InvalidTopology',
      code: 'EMPTY_EXPECTED_SEQUENCE',
      message: 'expectedSequence requires at least one motion and no empty steps.',
      offendingIds: [],
      suggestedFix: 'Provide expectedSequence such as ["A+", "A-"].',
    });
  }
  if (assertion.maxCycleMs !== undefined && (typeof assertion.maxCycleMs !== 'number' || !Number.isFinite(assertion.maxCycleMs) || assertion.maxCycleMs <= 0)) {
    throw new EngineeringError({
      category: 'InvalidTopology',
      code: 'INVALID_SIM_OPTIONS',
      message: 'maxCycleMs must be a positive finite number.',
      offendingIds: [],
      suggestedFix: 'Set maxCycleMs > 0 in milliseconds.',
    });
  }
  if (assertion.eStopCheck) {
    if (!assertion.eStopCheck.label || typeof assertion.eStopCheck.label !== 'string' || assertion.eStopCheck.label.trim().length === 0) {
      throw new EngineeringError({
        category: 'InvalidTopology',
        code: 'INVALID_SIM_OPTIONS',
        message: 'eStopCheck.label must be a non-empty string.',
        offendingIds: [],
        suggestedFix: 'Set eStopCheck.label (e.g. "ESTOP").',
      });
    }
    if (typeof assertion.eStopCheck.triggerAtMs !== 'number' || !Number.isFinite(assertion.eStopCheck.triggerAtMs) || assertion.eStopCheck.triggerAtMs < 0) {
      throw new EngineeringError({
        category: 'InvalidTopology',
        code: 'INVALID_SIM_OPTIONS',
        message: 'eStopCheck.triggerAtMs must be a finite number >= 0.',
        offendingIds: [],
        suggestedFix: 'Set eStopCheck.triggerAtMs >= 0.',
      });
    }
  }

  const durationMs = assertion.durationMs ?? 5000;
  const stepMs = assertion.stepMs ?? 10;

  const sim = simulateCircuit(doc, {
    durationMs,
    stepMs,
    inputs: assertion.inputs,
    supplyPressureBar: assertion.supplyPressureBar,
    initialStateOverrides: assertion.initialStateOverrides,
  });

  const allDiagnostics: SimDiagnostic[] = [...sim.diagnostics];
  const windows = buildMotionWindows(sim.events);

  let passed = sim.completed && !sim.diagnostics.some((d) => d.severity === 'error');
  let mismatchIndex: number | null = null;
  let failureSummary: string | undefined;
  let cyclesObserved = 0;
  let cycleTimeMs: number | null = null;

  if (!passed) {
    failureSummary = sim.diagnostics
      .filter((d) => d.severity === 'error')
      .map((d) => `${d.code}: ${d.message}`)
      .join(' | ');
  }

  const verifySingleCycle = (
    startCursor: number,
    startTimeMs = 0,
  ): { ok: boolean; nextCursor: number; cycleEndTimeMs: number | null; failIdx: number; reason?: string; incomplete?: boolean } => {
    let cursor = startCursor;
    let cycleEndTimeMs = startTimeMs;

    for (let sIdx = 0; sIdx < parsedSteps.length; sIdx++) {
      const step = parsedSteps[sIdx];
      if (step.kind === 'wait') {
        const nextStart = windows[cursor]?.startTimeMs ?? (sim.totalTicks - 1) * stepMs;
        const observedDwell = nextStart - cycleEndTimeMs;
        if (observedDwell < step.waitMs * 0.7) {
          return {
            ok: false,
            incomplete: cursor === windows.length,
            nextCursor: cursor,
            cycleEndTimeMs: null,
            failIdx: sIdx,
            reason: `Dwell step "${step.raw}" failed: expected >=${Math.round(step.waitMs * 0.7)}ms dwell, observed ${Math.round(observedDwell)}ms.`,
          };
        }
        cycleEndTimeMs += Math.min(observedDwell, step.waitMs);
        continue;
      }

      const need = step.tokens.length;
      const slice = sim.observedSequence.slice(cursor, cursor + need);
      if (slice.length < need) {
        const pending = [...step.tokens];
        const incomplete = slice.every((token) => {
          const index = pending.indexOf(token);
          if (index < 0) return false;
          pending.splice(index, 1);
          return true;
        });
        return {
          ok: false,
          nextCursor: cursor,
          cycleEndTimeMs: null,
          failIdx: sIdx,
          incomplete,
          reason: `Step[${sIdx}] expected "${step.raw}", but circuit produced only ${sim.observedSequence.length} motion events (stalled or waiting on sensor/valve).`,
        };
      }

      const sliceWindows = windows.slice(cursor, cursor + need);
      const expectedSorted = [...step.tokens].sort();
      const observedSorted = [...slice].sort();

      if (expectedSorted.join(',') !== observedSorted.join(',')) {
        return {
          ok: false,
          nextCursor: cursor,
          cycleEndTimeMs: null,
          failIdx: sIdx,
          reason: `Sequence mismatch at step[${sIdx}]: expected "${step.raw}", observed "${slice.join(',')}".`,
        };
      }

      // Check true concurrency for simultaneous motion groups (e.g. A+B+)
      if (need >= 2) {
        const minStart = Math.min(...sliceWindows.map((w) => w.startTimeMs));
        const maxStart = Math.max(...sliceWindows.map((w) => w.startTimeMs));
        const disjoint = sliceWindows.some((w) => w.endTimeMs !== undefined && w.endTimeMs < maxStart);
        if (disjoint || maxStart - minStart > 450) {
          return {
            ok: false,
            nextCursor: cursor,
            cycleEndTimeMs: null,
            failIdx: sIdx,
            reason: disjoint
              ? `Simultaneous step[${sIdx}] "${step.raw}" failed because the strokes did not overlap.`
              : `Simultaneous step[${sIdx}] "${step.raw}" ran sequentially (${Math.round(maxStart - minStart)}ms skew > 450ms tolerance).`,
          };
        }
      }

      for (const motion of sliceWindows) {
        if (motion.endTimeMs === undefined) {
          return {
            ok: false,
            nextCursor: cursor,
            cycleEndTimeMs: null,
            failIdx: sIdx,
            incomplete: true,
            reason: `Step[${sIdx}] "${motion.token}" did not complete. Check the stroke or increase durationMs.`,
          };
        }
        cycleEndTimeMs = Math.max(cycleEndTimeMs, motion.endTimeMs);
      }
      cursor += need;
    }

    return { ok: true, nextCursor: cursor, cycleEndTimeMs, failIdx: -1 };
  };

  if (passed) {
    if (assertion.allowRepeatCycles) {
      let cursor = 0;
      const minCycles = assertion.minCycles ?? 1;
      let startTimeMs = 0;
      while (cursor < windows.length) {
        const res = verifySingleCycle(cursor, startTimeMs);
        if (!res.ok) {
          if (!res.incomplete || cyclesObserved === 0) {
            passed = false;
            mismatchIndex = res.failIdx;
            failureSummary = res.reason;
          }
          break;
        }
        cyclesObserved++;
        if (cyclesObserved === 1 && res.cycleEndTimeMs !== null) {
          cycleTimeMs = res.cycleEndTimeMs;
        }
        startTimeMs = res.cycleEndTimeMs ?? startTimeMs;
        cursor = res.nextCursor;
      }

      if (passed && cyclesObserved < minCycles) {
        passed = false;
        mismatchIndex = parsedSteps.length - 1;
        failureSummary = `Expected at least ${minCycles} continuous cycle(s), observed ${cyclesObserved} (events: [${sim.observedSequence.join(', ')}]).`;
      }
    } else {
      const res = verifySingleCycle(0);
      if (!res.ok) {
        passed = false;
        mismatchIndex = res.failIdx;
        failureSummary = res.reason;
      } else if (sim.observedSequence.length > res.nextCursor) {
        passed = false;
        mismatchIndex = parsedSteps.length;
        failureSummary = `Extra unexpected motion(s) occurred after expected sequence: [${sim.observedSequence.slice(res.nextCursor).join(', ')}].`;
      } else {
        cyclesObserved = 1;
        cycleTimeMs = res.cycleEndTimeMs;
      }
    }
  }

  if (passed && assertion.maxCycleMs !== undefined && cycleTimeMs !== null && cycleTimeMs > assertion.maxCycleMs) {
    passed = false;
    failureSummary = `Cycle completed in ${cycleTimeMs}ms, exceeding maxCycleMs=${assertion.maxCycleMs}ms.`;
  }

  let eStopVerified: boolean | undefined;
  if (assertion.eStopCheck) {
    const eRes = evaluateEStopBehavior(doc, assertion, sim, durationMs, stepMs);
    for (const d of eRes.diagnostics) {
      if (!allDiagnostics.some((x) => x.code === d.code && x.tick === d.tick)) {
        allDiagnostics.push(d);
      }
    }
    eStopVerified = eRes.passed;
    if (!eRes.passed) {
      passed = false;
      failureSummary = failureSummary ? `${failureSummary} | ${eRes.reason}` : eRes.reason;
    }
  }

  return {
    passed,
    expectedSequence: assertion.expectedSequence,
    observedSequence: sim.observedSequence,
    mismatchIndex,
    cycleTimeMs,
    cyclesObserved,
    eStopVerified,
    failureSummary,
    diagnostics: allDiagnostics,
    events: sim.events,
    finalState: sim.finalState,
  };
}
