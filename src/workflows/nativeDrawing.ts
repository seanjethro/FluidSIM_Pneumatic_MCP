import type { CircuitDocument, ConnectionEdge, Point2D } from '../core/circuit';
import { computeSemanticFingerprint, getScalarProp, getNumberProp, parseCtBodyAst } from '../codec/ctAst';
import type { PlacedTextLabel } from '../routing/labelPlacer';

/** Native tap chains disappear during semantic import. Recover them, along with
 * actual text rectangles, only while the original drawing still matches the IR. */
export function readNativeDrawing(doc: CircuitDocument) {
  const sections = doc.rawAst?.preservedSections;
  const body = sections?.originalCtBody;
  if (doc.metadata.format !== 'fluidsim-4.5-ct' || typeof body !== 'string' ||
      !/^0 0 0 # 0 0 0 0 0 0$/m.test(body) ||
      sections?.originalSemanticFingerprint !== computeSemanticFingerprint(doc)) return;
  const ast = parseCtBodyAst(body);
  const title = ast.objects.find(o => o.cls === 'text' && getScalarProp(o.props, '_MCP_UNIT_PER_MM'));
  if (!title) return;
  const unit = getNumberProp(title.props, '_MCP_UNIT_PER_MM', 0);
  if (unit < 512) return;
  const ox = getNumberProp(title.props, '_MCP_ORIGIN_X', 0);
  const oy = getNumberProp(title.props, '_MCP_ORIGIN_Y', 0);
  const shift = getNumberProp(title.props, '_MCP_Y_SHIFT_MM', 0);
  const point = (x: number, y: number) => ({ x: (x - ox) / unit, y: (y - oy) / unit + shift });
  const labels: PlacedTextLabel[] = [];
  const taps = new Map<string, Point2D[]>();
  const terminalPoints = new Map<string, Point2D>();
  const bridges: ConnectionEdge[] = [];
  for (const o of ast.objects) {
    const owner = getScalarProp(o.props, '_MCP_LABEL_FOR');
    if (o.cls === 'text' && owner) {
      const { x, y } = point(o.x1, o.y1);
      const width = (o.x2 - o.x1) / unit, height = (o.y2 - o.y1) / unit;
      const section = getScalarProp(o.props, '_MCP_LABEL_KIND') === 'section';
      labels.push({ id: 'text' + o.idx, ownerId: owner, kind: section ? 'section' : 'designation',
        text: getScalarProp(o.props, 'text') ?? '', xMm: x, yMm: y, widthMm: width, heightMm: height,
        boxMm: { x, y, width, height }, fontSizeMm: section ? 3.6 : 2.8, hadObstacleOverlap: false, wireHitCount: 0 });
    }
    const center = point((o.x1 + o.x2) / 2, (o.y1 + o.y2) / 2);
    const bus = getScalarProp(o.props, '_MCP_MANIFOLD_ID') ?? getScalarProp(o.props, '_MCP_ELEC_RAIL_OWNER');
    if (bus || getScalarProp(o.props, '_MCP_AUTO_FANOUT')) {
      const key = bus ?? '';
      const list = taps.get(key) ?? [];
      list.push(center);
      taps.set(key, list);
    }
    const terminal = getScalarProp(o.props, '_MCP_PLUG_ID') ?? getScalarProp(o.props, '_MCP_EXH_ID');
    if (terminal) terminalPoints.set(terminal, center);
  }
  for (const c of ast.connections) {
    if (!getScalarProp(c.props, '_MCP_MANIFOLD_LINK') && !getScalarProp(c.props, '_MCP_AUTO_FANOUT_BRIDGE')) continue;
    const port = ast.objects[c.portObjA];
    if (!port) continue;
    const x = (port.x1 + port.x2) / 2, y = (port.y1 + port.y2) / 2;
    const waypoints: Point2D[] = [];
    for (const line of port.props) {
      const match = line.match(/^\s*L\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)$/);
      if (!match) continue;
      const p1 = point(x + Number(match[1]) - 5120, y + Number(match[2]) - 5120);
      const p2 = point(x + Number(match[3]) + 5120, y + Number(match[4]) + 5120);
      if (!waypoints.length) {
        waypoints.push(p1);
      } else {
        const last = waypoints[waypoints.length - 1];
        if (Math.abs(p1.x - last.x) > 1e-4 || Math.abs(p1.y - last.y) > 1e-4) {
          waypoints.push(p1);
        }
      }
      waypoints.push(p2);
    }
    if (waypoints.length > 1) bridges.push({ id: 'bridge/' + c.portObjA,
      from: {componentId: '', port: String(c.portObjA)}, to: {componentId: '', port: String(c.portObjB)},
      domain: c.kind === 'ELine' ? 'electrical' : 'pneumatic', waypoints });
  }
  return { labels, taps, bridges, terminalPoints };
}
