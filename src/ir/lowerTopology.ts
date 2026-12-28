/**
 * Canonical IR Topology Lowering & D4 Orientation Normalization (Level 2 — src/ir/).
 *
 * Lives strictly below routing, layout, codec, and simulator so there are ZERO layer cycles.
 * - Lowers named `nets[]` into deduplicated 3-gate T-junction trees
 * - Expands inline `portTerminators` into synthetic terminator nodes/edges
 * - Provides `lowerPortFanoutToJunctions` for single-wire-per-port enforcement
 * - Normalizes D4 orientation (`rotationDeg` / `mirror` / `flipped`) consistently
 */

import type {
  CircuitDocument,
  ComponentNode,
  ConnectionEdge,
  PortRef,
  PortTerminatorType,
} from '../core/circuit';
import {
  flippedCodeToMirror,
  mirrorToFlippedCode,
  normalizeRotationDeg,
} from '../core/d4Transform';
import { isForbiddenProtoKey } from '../core/safeMap';

export interface NormalizedCircuitView {
  /** Expanded graph ready for validator, simulator, layout, and `.ct` emission. */
  document: CircuitDocument;
  /** Map of `"componentId:port"` -> inline terminator type (for `.ct` embedding & inspection). */
  inlineTerminators: Map<string, PortTerminatorType>;
  /** Set of synthetic component IDs synthesized from `nets[]` or `portTerminators`. */
  syntheticComponentIds: Set<string>;
}

function makeUniqueId(base: string, used: Set<string>): string {
  let candidate = base;
  let i = 1;
  while (used.has(candidate)) {
    candidate = `${base}_${i++}`;
  }
  used.add(candidate);
  return candidate;
}

function portKey(ref: PortRef): string {
  return `${ref.componentId}:${ref.port}`;
}

/**
 * Normalizes a single ComponentNode's D4 orientation fields consistently.
 * Fixes legacy drift where `mirror: 'none'` kept stale `flipped: true`.
 */
export function normalizeComponentOrientation(comp: ComponentNode): ComponentNode {
  const rot = normalizeRotationDeg(comp.rotationDeg ?? comp.layout?.rotationDeg ?? 0);
  const flipCode = mirrorToFlippedCode(
    comp.mirror ?? comp.layout?.mirror,
    comp.mirror !== undefined ? undefined : (comp.flipped ?? comp.layout?.flipped),
  );
  const mirror = flippedCodeToMirror(flipCode);

  const out: ComponentNode = {
    ...comp,
    rotationDeg: rot !== 0 ? rot : comp.rotationDeg === 0 ? 0 : undefined,
    mirror: flipCode !== 0 ? mirror : comp.mirror === 'none' ? 'none' : undefined,
    flipped: flipCode !== 0 ? flipCode : undefined,
    layout: comp.layout
      ? {
          ...comp.layout,
          rotationDeg: rot,
          mirror: flipCode !== 0 ? mirror : undefined,
          flipped: flipCode !== 0 ? flipCode : undefined,
        }
      : undefined,
  };
  if (out.rotationDeg === undefined) delete out.rotationDeg;
  if (out.mirror === undefined) delete out.mirror;
  if (out.flipped === undefined) delete out.flipped;
  if (out.layout === undefined) delete out.layout;
  return out;
}

export function normalizeCircuitTopology(
  doc: CircuitDocument,
  options?: { expandTerminators?: boolean; expandNets?: boolean; preserveNetsOnDocument?: boolean },
): NormalizedCircuitView {
  const expandTerminators = options?.expandTerminators ?? true;
  const expandNets = options?.expandNets ?? true;
  const preserveNetsOnDocument = options?.preserveNetsOnDocument ?? false;

  const components: ComponentNode[] = doc.components.map(normalizeComponentOrientation);
  const connections: ConnectionEdge[] = doc.connections.map((e) => ({
    ...e,
    from: { ...e.from },
    to: { ...e.to },
    ...(e.waypoints ? { waypoints: e.waypoints.map((w) => ({ ...w })) } : {}),
  }));

  const usedCompIds = new Set<string>(components.map((c) => c.id));
  const usedEdgeIds = new Set<string>(connections.map((e) => e.id));
  const syntheticComponentIds = new Set<string>();
  const inlineTerminators = new Map<string, PortTerminatorType>();

  const existingEdgeKeySet = new Set<string>();
  const edgeKey = (a: PortRef, b: PortRef): string => {
    const ka = portKey(a);
    const kb = portKey(b);
    return ka < kb ? `${ka}<->${kb}` : `${kb}<->${ka}`;
  };
  for (const e of connections) {
    existingEdgeKeySet.add(edgeKey(e.from, e.to));
  }

  const netPortKeys = new Set<string>();
  if (expandNets && doc.nets) {
    for (const net of doc.nets) {
      for (const ep of net.endpoints) {
        netPortKeys.add(portKey(ep));
      }
    }
  }

  // 1. Expand named shared nets[] FIRST into deduplicated 3-gate binary T-junction trees (strictly idempotent)
  if (expandNets && doc.nets && doc.nets.length > 0) {
    const prevLayoutById = new Map<string, ComponentNode['layout']>();
    for (const c of components) {
      if (c.layout) prevLayoutById.set(c.id, c.layout);
    }
    const activeNetIds = new Set(doc.nets.map((n) => n.id));
    const removedSynIds = new Set<string>();
    for (let i = components.length - 1; i >= 0; i--) {
      const c = components[i];
      const meta = c.rawMetadata;
      if (
        meta &&
        (meta._syntheticNetJunction === true || meta._syntheticNetTerminator === true) &&
        typeof meta._netId === 'string' &&
        activeNetIds.has(meta._netId)
      ) {
        removedSynIds.add(c.id);
        usedCompIds.delete(c.id);
        components.splice(i, 1);
      }
    }
    if (removedSynIds.size > 0 || connections.some((e) => e.netId && activeNetIds.has(e.netId))) {
      for (let i = connections.length - 1; i >= 0; i--) {
        const e = connections[i];
        if (
          (e.netId && activeNetIds.has(e.netId)) ||
          removedSynIds.has(e.from.componentId) ||
          removedSynIds.has(e.to.componentId)
        ) {
          connections.splice(i, 1);
        }
      }
      usedEdgeIds.clear();
      existingEdgeKeySet.clear();
      for (const e of connections) {
        usedEdgeIds.add(e.id);
        existingEdgeKeySet.add(edgeKey(e.from, e.to));
      }
    }

    for (const net of doc.nets) {
      const seenEp = new Set<string>();
      const allEndpoints: PortRef[] = [];
      for (const ep of net.endpoints) {
        const k = portKey(ep);
        if (!seenEp.has(k)) {
          seenEp.add(k);
          allEndpoints.push({ componentId: ep.componentId, port: ep.port });
        }
      }

      if (net.domain === 'pneumatic' && net.terminators && net.terminators.length > 0) {
        for (let tIdx = 0; tIdx < net.terminators.length; tIdx++) {
          const termType = net.terminators[tIdx];
          if (termType !== 'exhaust_silencer' && termType !== 'blind_plug') continue;
          const synId = makeUniqueId(`__NETTERM_${net.id}_${tIdx + 1}`, usedCompIds);
          syntheticComponentIds.add(synId);
          const prevLayout = prevLayoutById.get(synId);
          components.push({
            id: synId,
            type: termType,
            params: {},
            ...(prevLayout ? { layout: prevLayout } : {}),
            rawMetadata: { _syntheticNetTerminator: true, _netId: net.id },
          });
          allEndpoints.push({ componentId: synId, port: '1' });
        }
      }

      if (allEndpoints.length < 2) continue;

      if (allEndpoints.length >= 3) {
        for (let idx = connections.length - 1; idx >= 0; idx--) {
          const e = connections[idx];
          if (seenEp.has(portKey(e.from)) && seenEp.has(portKey(e.to))) {
            existingEdgeKeySet.delete(edgeKey(e.from, e.to));
            connections.splice(idx, 1);
          }
        }
      }

      if (allEndpoints.length === 2) {
        const [a, b] = allEndpoints;
        const k = edgeKey(a, b);
        if (!existingEdgeKeySet.has(k)) {
          const eid = makeUniqueId(`__E_NET_${net.id}_1`, usedEdgeIds);
          connections.push({
            id: eid,
            from: a,
            to: b,
            domain: net.domain,
            netId: net.id,
          });
          existingEdgeKeySet.add(k);
        }
        continue;
      }

      const junctionType =
        net.domain === 'pneumatic'
          ? 'pneumatic_junction'
          : net.domain === 'digital'
            ? 'digital_junction'
            : net.domain === 'grafcet'
              ? 'grafcet_junction'
              : 'electrical_junction';
      const numJ = allEndpoints.length - 2;
      const jIds: string[] = [];
      for (let i = 0; i < numJ; i++) {
        const jId = makeUniqueId(`__NETJ_${net.id}_${i + 1}`, usedCompIds);
        syntheticComponentIds.add(jId);
        jIds.push(jId);
        const prevLayout = prevLayoutById.get(jId);
        components.push({
          id: jId,
          type: junctionType,
          params: {},
          ...(prevLayout ? { layout: prevLayout } : {}),
          rawMetadata: {
            _syntheticNetJunction: true,
            _netId: net.id,
            _netName: net.name ?? net.id,
            _netTapIndex: i,
          },
        });
      }

      const addNetEdge = (from: PortRef, to: PortRef, idx: number): void => {
        const k = edgeKey(from, to);
        if (existingEdgeKeySet.has(k)) return;
        const eid = makeUniqueId(`__E_NET_${net.id}_${idx}`, usedEdgeIds);
        connections.push({
          id: eid,
          from,
          to,
          domain: net.domain,
          netId: net.id,
        });
        existingEdgeKeySet.add(k);
      };

      let eCounter = 1;
      addNetEdge(allEndpoints[0], { componentId: jIds[0], port: '1' }, eCounter++);
      for (let i = 0; i < numJ; i++) {
        addNetEdge(allEndpoints[i + 1], { componentId: jIds[i], port: '3' }, eCounter++);
        if (i < numJ - 1) {
          addNetEdge(
            { componentId: jIds[i], port: '2' },
            { componentId: jIds[i + 1], port: '1' },
            eCounter++,
          );
        }
      }
      addNetEdge({ componentId: jIds[numJ - 1], port: '2' }, allEndpoints[allEndpoints.length - 1], eCounter++);
    }
  }

  // 2. Expand inline portTerminators (only if port is not already connected by an edge or net)
  for (const comp of doc.components) {
    if (!comp.portTerminators) continue;
    for (const [portName, termType] of Object.entries(comp.portTerminators)) {
      if (isForbiddenProtoKey(portName)) continue;
      if (termType !== 'exhaust_silencer' && termType !== 'blind_plug') continue;
      const pk = `${comp.id}:${portName}`;
      inlineTerminators.set(pk, termType);

      if (!expandTerminators) continue;
      if (netPortKeys.has(pk)) continue;

      const alreadyConnected = connections.some(
        (e) =>
          (e.from.componentId === comp.id && e.from.port === portName) ||
          (e.to.componentId === comp.id && e.to.port === portName),
      );
      if (alreadyConnected) continue;

      const synId = makeUniqueId(
        `__TERM_${comp.id}_${portName}_${termType === 'blind_plug' ? 'PLUG' : 'EXH'}`,
        usedCompIds,
      );
      syntheticComponentIds.add(synId);
      components.push({
        id: synId,
        type: termType,
        params: {},
        group: comp.group,
        rawMetadata: { _syntheticInlineTerminator: true, _parentCompId: comp.id, _parentPort: portName },
      });
      const eid = makeUniqueId(`__E_TERM_${comp.id}_${portName}`, usedEdgeIds);
      const edge: ConnectionEdge = {
        id: eid,
        from: { componentId: comp.id, port: portName },
        to: { componentId: synId, port: '1' },
        domain: 'pneumatic',
      };
      connections.push(edge);
      existingEdgeKeySet.add(edgeKey(edge.from, edge.to));
    }
  }

  const { nets: _materializedNets, ...docWithoutNets } = doc;
  const outDoc: CircuitDocument = {
    ...docWithoutNets,
    ...((!expandNets || preserveNetsOnDocument) && _materializedNets ? { nets: _materializedNets } : {}),
    components,
    connections,
  };

  return {
    document: outDoc,
    inlineTerminators,
    syntheticComponentIds,
  };
}

/**
 * Lowers any multi-wire port fanout (degree > 1) into explicit 3-gate
 * `pneumatic_junction` / `electrical_junction` chains so layout, wire routing,
 * and FluidSIM `.ct` emission share an identical single-wire-per-port graph.
 */
export function lowerPortFanoutToJunctions(doc: CircuitDocument): {
  document: CircuitDocument;
  autoJunctionIds: Set<string>;
} {
  const components = doc.components.map((c) => ({ ...c, params: { ...c.params } }));
  const connections = doc.connections.map((e) => ({
    ...e,
    from: { ...e.from },
    to: { ...e.to },
    ...(e.waypoints ? { waypoints: e.waypoints.map((w) => ({ ...w })) } : {}),
  }));

  const usedCompIds = new Set<string>(components.map((c) => c.id));
  const usedEdgeIds = new Set<string>(connections.map((e) => e.id));
  const compById = new Map(components.map((c) => [c.id, c]));
  const autoJunctionIds = new Set<string>();

  const incident = new Map<string, Array<{ idx: number; end: 'from' | 'to' }>>();
  connections.forEach((e, idx) => {
    const kFrom = portKey(e.from);
    const lFrom = incident.get(kFrom) ?? [];
    lFrom.push({ idx, end: 'from' });
    incident.set(kFrom, lFrom);

    const kTo = portKey(e.to);
    const lTo = incident.get(kTo) ?? [];
    lTo.push({ idx, end: 'to' });
    incident.set(kTo, lTo);
  });

  for (const [pk, refs] of incident.entries()) {
    if (refs.length <= 1) continue;
    const colon = pk.lastIndexOf(':');
    const compId = pk.slice(0, colon);
    const portName = pk.slice(colon + 1);
    const host = compById.get(compId);
    const domain = connections[refs[0].idx].domain;
    const jType =
      domain === 'electrical'
        ? 'electrical_junction'
        : domain === 'digital'
          ? 'digital_junction'
          : domain === 'grafcet'
            ? 'grafcet_junction'
            : 'pneumatic_junction';

    let upstream: PortRef = { componentId: compId, port: portName };
    for (let k = 0; k < refs.length - 1; k++) {
      const jId = makeUniqueId(`__FANOUT_${compId}_${portName}_${k + 1}`, usedCompIds);
      autoJunctionIds.add(jId);
      const jNode: ComponentNode = {
        id: jId,
        type: jType,
        ...(host?.group ? { group: host.group } : {}),
        params: {},
        rawMetadata: {
          _autoFanoutJunction: true,
          _fanoutOwner: pk,
          _fanoutIndex: k,
        },
      };
      components.push(jNode);
      compById.set(jId, jNode);

      const bridgeId = makeUniqueId(`__E_FANOUT_${compId}_${portName}_${k + 1}`, usedEdgeIds);
      connections.push({
        id: bridgeId,
        from: upstream,
        to: { componentId: jId, port: '1' },
        domain,
        rawMetadata: { _autoFanoutBridge: true, _fanoutOwner: pk },
      });

      const ref = refs[k];
      connections[ref.idx][ref.end] = { componentId: jId, port: '3' };
      upstream = { componentId: jId, port: '2' };
    }

    const lastRef = refs[refs.length - 1];
    connections[lastRef.idx][lastRef.end] = upstream;
  }

  return {
    document: {
      ...doc,
      components,
      connections,
    },
    autoJunctionIds,
  };
}
