/**
 * Canonical IR Topology Lowering & D4 Orientation Normalization (Level 2a — src/ir/).
 *
 * Lives strictly below codec, layout, and simulator so there are ZERO layer cycles.
 * Lowers named nets[] into 3-gate T-junction trees and inline portTerminators into
 * synthetic terminator nodes/edges while preventing duplicate endpoints, double-wiring
 * conflicts, and stale mirror/flipped orientation drift.
 */

import type {
  CircuitDocument,
  ComponentNode,
  ConnectionEdge,
  PortRef,
  PortTerminatorType,
} from '../contracts/circuit';
import {
  flippedCodeToMirror,
  mirrorToFlippedCode,
  normalizeRotationDeg,
} from '../contracts/d4Transform';

export interface NormalizedCircuitView {
  /** Expanded graph ready for validator, simulator, layout, and `.ct` emission. */
  document: CircuitDocument;
  /** Map of `"componentId:port"` -> inline terminator type (for `.ct` embedding & inspection). */
  inlineTerminators: Map<string, PortTerminatorType>;
  /** Set of synthetic component IDs synthesized from `nets[]` or `portTerminators`. */
  syntheticComponentIds: Set<string>;
}

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isForbiddenProtoKey(key: string): boolean {
  return FORBIDDEN_PROTO_KEYS.has(key);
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
 * Fixes v2 bug where `mirror: 'none'` kept stale `flipped: true`.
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
  options?: { expandTerminators?: boolean; expandNets?: boolean },
): NormalizedCircuitView {
  const expandTerminators = options?.expandTerminators ?? true;
  const expandNets = options?.expandNets ?? true;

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

  // Collect all ports belonging to declared nets first so inline portTerminators
  // never double-wire a port already participating in a net!
  const netPortKeys = new Set<string>();
  if (expandNets && doc.nets) {
    for (const net of doc.nets) {
      for (const ep of net.endpoints) {
        netPortKeys.add(portKey(ep));
      }
    }
  }

  // 1. Expand named shared nets[] FIRST into deduplicated 3-gate binary T-junction trees
  if (expandNets && doc.nets && doc.nets.length > 0) {
    for (const net of doc.nets) {
      // Deduplicate identical endpoints inside the same net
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
          components.push({
            id: synId,
            type: termType,
            params: {},
            rawMetadata: { _syntheticNetTerminator: true, _netId: net.id },
          });
          allEndpoints.push({ componentId: synId, port: '1' });
        }
      }

      if (allEndpoints.length < 2) continue;

      // Remove direct explicit edges between two endpoints of this net so lowering
      // never double-wires endpoints into both the direct edge and the T-junction tree.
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

      const junctionType = net.domain === 'pneumatic' ? 'pneumatic_junction' : 'electrical_junction';
      const numJ = allEndpoints.length - 2;
      const jIds: string[] = [];
      for (let i = 0; i < numJ; i++) {
        const jId = makeUniqueId(`__NETJ_${net.id}_${i + 1}`, usedCompIds);
        syntheticComponentIds.add(jId);
        jIds.push(jId);
        components.push({
          id: jId,
          type: junctionType,
          params: {},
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
    ...(!expandNets && _materializedNets ? { nets: _materializedNets } : {}),
    components,
    connections,
  };

  return {
    document: outDoc,
    inlineTerminators,
    syntheticComponentIds,
  };
}
