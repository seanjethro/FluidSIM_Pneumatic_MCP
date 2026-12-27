import type { CircuitDocument, ComponentNode } from '../core/circuit';
import { transformBox } from '../core/d4Transform';
import { getFluidSim45Prototype } from '../registry/fluidsim45Registry';
import { symbolPort, symbolRotation } from '../routing/schematicGeometry';

type Link = { node: ComponentNode; port: string; peerPort: string };
const terminal = (n: ComponentNode) => ['blind_plug', 'exhaust_silencer'].includes(n.type);
const valve = (n: ComponentNode) => /^valve_[2345]_[23]$/.test(n.type);
const size = (n: ComponentNode) => {
  const s = getFluidSim45Prototype(n.type)!.sizeMm;
  return transformBox(s.width, s.height, symbolRotation(n));
};
const round = (n: number) => Number(n.toFixed(2));
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const name = (n: ComponentNode) => n.group || n.label || n.id;
const byName = (a: ComponentNode, b: ComponentNode) => name(a).localeCompare(name(b), 'en', { numeric: true }) ||
  (a.label || a.id).localeCompare(b.label || b.id, 'en', { numeric: true });

/**
 * Alternative to the general layered drawing. Discover independent working branches
 * by removing common supply and exhaust nodes. Place each level at a fixed distance
 * from the valve row, following connected port centres instead of symbol centres.
 * Never partially apply a candidate if a column is too narrow or a device is unknown.
 */
export function alignBranches(doc: CircuitDocument, width: number, height: number): boolean {
  if (doc.connections.some(e => e.domain !== 'pneumatic') ||
      doc.components.some(c => !getFluidSim45Prototype(c.type))) return false;
  const nodes = structuredClone(doc.components);
  const byId = new Map(nodes.map(c => [c.id, c]));
  const links = new Map(nodes.map(n => [n, [] as Link[]]));
  for (const e of doc.connections) {
    const a = byId.get(e.from.componentId), b = byId.get(e.to.componentId);
    if (!a || !b) return false;
    links.get(a)!.push({ node: b, port: e.from.port, peerPort: e.to.port });
    links.get(b)!.push({ node: a, port: e.to.port, peerPort: e.from.port });
  }
  const adjacent = (n: ComponentNode) => links.get(n)!;
  const feeds = nodes.filter(n => n.type === 'pneumatic_junction' &&
    adjacent(n).some(l => ['air_source','air_service_unit'].includes(l.node.type)));
  if (feeds.length > 1) return false;
  const supply = (n: ComponentNode) => ['air_source', 'air_service_unit', 'pneumatic_manifold'].includes(n.type) ||
    feeds.includes(n);
  const pilotTarget = (n: ComponentNode) => adjacent(n).find(l => l.port === '2' && valve(l.node) && ['12','14'].includes(l.peerPort));
  const pending = new Set(nodes.filter(n => !terminal(n) && !supply(n)));
  const groups: ComponentNode[][] = [];
  for (const n of pending) {
    const group = [n];
    pending.delete(n);
    for (const member of group) {
      for (const { node } of adjacent(member)) if (pending.delete(node)) group.push(node);
    }
    if (!group.some(valve)) return false;
    groups.push(group.sort(byName));
  }
  const key = (group: ComponentNode[]) => group.find(c => c.group) ??
    group.find(c => /^(cylinder_|swivel_drive|vacuum_sucker|air_motor)/.test(c.type)) ?? group[0];
  groups.sort((a, b) => byName(key(a), key(b)));
  const span = (width - 36) / groups.length;
  if (!groups.length || span < 64) return false;
  const level = new Map<ComponentNode, number>();
  const rows = groups.map(group => {
    const queue = group.filter(valve);
    for (const n of queue) level.set(n, 0);
    for (const n of queue) {
      for (const { node } of adjacent(n)) {
        if (supply(node) || terminal(node) || level.has(node)) continue;
        level.set(node, level.get(n)! + 1);
        queue.push(node);
      }
    }
    const result: ComponentNode[][] = [];
    for (const n of group) (result[level.get(n)!] ??= []).push(n);
    return result;
  });
  const buses = nodes.filter(n => n.type === 'pneumatic_manifold');
  const sources = nodes.filter(n => n.type === 'air_source');
  const services = nodes.filter(n => n.type === 'air_service_unit');
  if (sources.length > 1 || services.length > 1 || buses.length > 2) return false;
  const depth = Math.max(...level.values());
  const start = nodes.some(n => n.sectionLabel) ? 59 : 43;
  const valveY = height - (buses.length > 1 ? 103 : 90);
  const rowPitch = (valveY - start) / Math.max(1, depth);
  if (rowPitch < 23) return false;
  const place = (n: ComponentNode, x: number, y: number, center?: number) => {
    n.layout = { x: round(x), y: round(y), rotationDeg: n.rotationDeg ?? 0,
      ...(n.sectionLabel && center !== undefined ? { sectionCenterMm: center } : {}) };
  };
  const worldX = (node: ComponentNode, port: string) => node.layout!.x + symbolPort(node, port).x;
  for (const [i, column] of rows.entries()) {
    const cx = 18 + span * (i + 0.5);
    for (const [k, row] of column.entries()) {
      const pitch = Math.min(54, (span - 8) / row.length);
      const positions = row.map(n => {
        const lower = adjacent(n).filter(l => level.get(l.node) === k - 1);
        const upper = adjacent(n).filter(l => level.get(l.node) === k + 1);
        // Orient unspecified in-line devices along the flow of the branch.
        if (lower.length === 1 && upper.length === 1 && n.rotationDeg === undefined && !n.mirror &&
            ['check_valve_spring', 'check_valve', 'throttle_valve', 'air_filter', 'flow_control_one_way'].includes(n.type)) {
          const a = symbolPort(n, lower[0].port), b = symbolPort(n, upper[0].port);
          const rotation = a.x < b.x ? 90 : a.x > b.x ? 270 : a.y < b.y ? 180 : 0;
          if (rotation) n.rotationDeg = rotation;
        }
        const pilot = pilotTarget(n);
        const axis = lower.length ? mean(lower.map(l => worldX(l.node, l.peerPort))) :
          pilot ? cx + Math.sign(symbolPort(pilot.node, pilot.peerPort).x - size(pilot.node).w / 2) : cx;
        const anchors = lower.length ? lower : upper;
        const dx = anchors.length ? mean(anchors.map(l => symbolPort(n, l.port).x)) :
          valve(n) ? symbolPort(n, '1').x : size(n).w / 2;
        return { n, axis, dx };
      }).sort((a, b) => a.axis - b.axis || byName(a.n, b.n));
      // When ports fan out within a narrow valve body, spread devices symmetrically.
      const spread = positions.some((p, j) => j > 0 &&
        p.axis - p.dx < positions[j - 1].axis - positions[j - 1].dx + size(positions[j - 1].n).w + 13);
      for (const [j, { n, axis, dx }] of positions.entries()) {
        const x = (spread ? cx + (j - (row.length - 1) / 2) * pitch : axis) - dx;
        const y = valveY - k * (valveY - start) / Math.max(1, column.length - 1) + (pilotTarget(n) ? 17 : 0);
        if (x < cx - span / 2 - 2 || x + size(n).w > cx + span / 2 + 2) return false;
        place(n, x, y, cx);
      }
    }
  }

  const railY = valveY + 41;
  const service = services[0];
  if (service) place(service, 28, railY + 3);
  if (sources[0]) place(sources[0], service ? 12 : 22, railY + (service ? 24 : 19));
  if (feeds[0]) place(feeds[0], width / 2 - 2, railY - 2);
  const exhaust = (n: ComponentNode) => n.params.busRole === 'exhaust' ||
    adjacent(n).some(l => valve(l.node) && ['3', '5'].includes(l.peerPort));
  buses.sort((a,b) => Number(exhaust(a)) - Number(exhaust(b)));
  for (const [i, bus] of buses.entries()) {
    let end = width - 21;
    const taps = adjacent(bus).map(l => {
      const x = terminal(l.node) ? end : worldX(l.node, l.peerPort);
      if (terminal(l.node)) end -= 13;
      return { x, port: l.port };
    }).sort((a, b) => a.x - b.x);
    if (taps.length < 2 || taps.some((t, j) => j > 0 && t.x - taps[j - 1].x < 6)) return false;
    const origin = round((taps[0].x + taps[taps.length - 1].x - size(bus).w) / 2);
    place(bus, origin, railY + i * 24 - size(bus).h / 2);
    bus.layout!.tapOffsetsMm = Object.fromEntries(taps.map(t => [t.port, round(t.x - origin)]));
  }
  // Inline terminators have no separate symbol in FluidSIM. Give them stable IR positions.
  for (const [i, n] of nodes.filter(terminal).entries()) {
    if (adjacent(n).length !== 1) return false;
    place(n, 78 + 14 * i, height - 28);
  }
  for (const [i, n] of nodes.entries()) {
    if (!n.layout || n.layout.x + size(n).w > width - 10 || n.layout.y + size(n).h > height - 15) return false;
    for (const m of nodes.slice(i + 1)) {
      if (!m.layout) return false;
      if (n.layout.x < m.layout.x + size(m).w + 6 && m.layout.x < n.layout.x + size(n).w + 6 &&
          n.layout.y < m.layout.y + size(m).h + 6 && m.layout.y < n.layout.y + size(n).h + 6) return false;
    }
  }
  for (const [i, n] of nodes.entries()) Object.assign(doc.components[i], n);
  return true;
}
