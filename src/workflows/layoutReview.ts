import type { CircuitDocument } from '../core/circuit';
import { EngineeringError } from '../core/errors';
import { serializeCircuitDocument } from '../codec/ctSerializer';
import { parseCircuitBuffer } from '../codec/ctParser';
import { verifyCodecRoundtrip } from '../codec/ctRoundtripGuard';
import { autoLayoutCircuit } from '../layout/layoutRouter';
import { collectCtVisualFindings } from './postconditionVerifier';
import { renderCircuitToSvg, type SvgLayoutDiagnostics } from './svgRenderer';

type Strategy = 'current' | 'layered' | 'aligned' | 'spaced';
type NativeCheck = Pick<ReturnType<typeof collectCtVisualFindings>, 'ok' | 'findings'>;

/** A numeric score must never offset a collision. Crossings at right angles are
 * permitted but require inspection. Keep the summary small enough for MCP. */
export function layoutReview(d: SvgLayoutDiagnostics, native: NativeCheck) {
  const blockers = [
    ...(!native.ok ? ['NATIVE_GEOMETRY'] : []),
    ...(d.componentOverlaps ? ['COMPONENT_OVERLAP'] : []),
    ...(d.wireThroughComponent ? ['WIRE_THROUGH_BODY'] : []),
    ...(d.wireOverlaps ? ['SUPERIMPOSED_LINES'] : []),
    ...(d.diagonalSegments ? ['DIAGONAL_LINE'] : []),
    ...(d.outOfBoundsCount ? ['OUT_OF_BOUNDS'] : []),
    ...(d.labelOverlaps ? ['LABEL_OVERLAP'] : []),
  ];
  const status = blockers.length ? 'blocked' : d.wireCrossings || d.detours || d.labelWireHits ? 'review' : 'pass';
  const examples = [...native.findings.map(f => f.message), ...d.details].sort((a,b) =>
    Number(/^(Crossing|Long route)/.test(a)) - Number(/^(Crossing|Long route)/.test(b)));
  return {
    status, blockers, examples: examples.slice(0, 6).map(s => s.slice(0, 180)),
    labelWireHits: d.labelWireHits,
    crossings: d.wireCrossings, bends: d.bendCount, detours: d.detours,
    lengthMm: d.totalWireLengthMm,
    nextAction: status === 'blocked'
      ? 'Hold delivery. Preview circuit_auto_layout with dryRun. Check the named branches, group tags and port orientations.'
      : status === 'review'
        ? 'Inspect circuit_render_svg. Check crossings for unintended junctions and trace long routes before delivery.'
        : 'Inspect circuit_render_svg and verify the intended sequence before delivery.',
  };
}

export function reviewDocument(doc: CircuitDocument, native: NativeCheck) {
  return layoutReview(renderCircuitToSvg(doc).diagnostics, native);
}

type Review = ReturnType<typeof layoutReview>;
function cost(review: Review) {
  return review.labelWireHits * 25 + review.crossings * 12 + review.detours * 8 + review.bends * 2 + review.lengthMm / 50;
}

/** Evaluate the serialized target, including native gate expansion. No trial
 * touches disk. Editing an existing sheet keeps its placement unless a redraw
 * was requested or the incremental drawing cannot pass the geometry checks. */
export function planLayout(input: CircuitDocument, path: string, mode: 'build' | 'patch' | 'redraw' | 'fixed') {
  const ct = path.toLowerCase().endsWith('.ct');
  const candidates: Array<{ strategy: Strategy; document: CircuitDocument; review: Review }> = [];
  const failures: unknown[] = [];
  const seen = new Set<string>();
  const strategies: Strategy[] = mode === 'build' ? [] : ['current'];
  if (mode !== 'fixed') {
    strategies.push('layered');
    if (!input.connections.some(e => e.domain === 'electrical')) strategies.push('aligned');
    strategies.push('spaced');
  }
  for (const strategy of strategies) {
    try {
      const document = strategy === 'current' ? input :
        autoLayoutCircuit(input, { strategy, skipRouting: ct, incremental: false });
      const key = JSON.stringify(document.components.map(c => [c.layout, c.rotationDeg, c.mirror]));
      if (strategy !== 'current' && seen.has(key)) continue;
      if (strategy !== 'current') seen.add(key);
      const bytes = serializeCircuitDocument(document, { targetPath: path });
      verifyCodecRoundtrip(document, bytes, path);
      const readback = parseCircuitBuffer(bytes, path).document;
      const native = collectCtVisualFindings(bytes, readback.metadata.sheetWidthMm, readback.metadata.sheetHeightMm);
      const review = reviewDocument(readback, native);
      candidates.push({ strategy, document, review });
      if (review.status !== 'blocked' && (mode === 'patch' || (mode === 'build' && review.status === 'pass' && review.bends === 0))) break;
    } catch (err) {
      failures.push(err);
    }
  }
  if (!candidates.length) throw failures[0];
  const best = candidates.slice().sort((a,b) =>
    a.review.blockers.length - b.review.blockers.length ||
    Number(a.review.status === 'review') - Number(b.review.status === 'review') ||
    cost(a.review) - cost(b.review))[0];
  return {
    ...best,
    comparison: candidates.map(({ strategy, review }) => ({
      strategy, status: review.status, crossings: review.crossings, bends: review.bends,
      detours: review.detours, lengthMm: review.lengthMm,
    })),
  };
}

export function requireCleanLayout(plan: ReturnType<typeof planLayout>) {
  if (plan.review.status !== 'blocked') return;
  throw new EngineeringError({
    category: 'PostconditionFailed', code: 'LAYOUT_BLOCKED',
    message: 'Drawing was not saved. ' + plan.review.blockers.join(', ') + '. ' + (plan.review.examples[0] ?? ''),
    suggestedFix: 'Separate independent branches with group tags, use one sectionLabel per group, shorten crowded tags and check rotations. Retry without changing the connections.',
    offendingIds: [], details: { layoutReview: plan.review, comparison: plan.comparison },
  });
}
