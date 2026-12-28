import type { CircuitDocument, ComponentNode, ConnectionEdge } from '../../core/circuit';
import type { StaticValidationFinding } from '../../core/simulation';
import { getCatalogComponent, getPortDefinition } from '../../registry/fluidsim45Registry';

export function vPortKey(componentId: string, port: string): string {
  return `${componentId}::${port}`;
}

export function validateComponentsAndParameters(
  doc: CircuitDocument,
  findings: StaticValidationFinding[],
): { compById: Map<string, ComponentNode> } {
  const compById = new Map<string, ComponentNode>();

  for (const comp of doc.components) {
    if (compById.has(comp.id)) {
      findings.push({
        severity: 'error',
        category: 'InvalidTopology',
        code: 'DUPLICATE_COMPONENT_ID',
        message: `Duplicate component ID "${comp.id}".`,
        offendingIds: [comp.id],
        suggestedFix: `Ensure every component ID is unique (rename "${comp.id}").`,
      });
    } else {
      compById.set(comp.id, comp);
    }

    const def = getCatalogComponent(comp.type);
    if (!def) {
      findings.push({
        severity: 'error',
        category: 'InvalidTopology',
        code: 'UNKNOWN_COMPONENT_TYPE',
        message: `Unsupported component type "${comp.type}" on component "${comp.id}".`,
        offendingIds: [comp.id],
        suggestedFix: 'Run catalog_search to pick an exact supported Festo FluidSIM 4.5 component type.',
      });
      continue;
    }

    const paramSpecByKey = new Map(def.parameters.map((p) => [p.key, p]));
    for (const [key, val] of Object.entries(comp.params ?? {})) {
      const spec = paramSpecByKey.get(key);
      if (!spec) {
        findings.push({
          severity: 'warning',
          category: 'InvalidTopology',
          code: 'UNKNOWN_PARAMETER',
          message: `Unknown parameter "${key}" on ${comp.id} (${comp.type}).`,
          offendingIds: [comp.id],
          suggestedFix: `Remove unknown parameter "${key}" or inspect valid parameters with catalog_search.`,
        });
        continue;
      }

      if (spec.type === 'number') {
        if (typeof val !== 'number' || !Number.isFinite(val)) {
          findings.push({
            severity: 'error',
            category: 'InvalidTopology',
            code: 'PARAMETER_OUT_OF_RANGE',
            message: `Parameter "${key}" on ${comp.id} (${comp.type}) must be a finite number (got ${String(val)}).`,
            offendingIds: [comp.id],
            suggestedFix: `Set "${key}" to a finite number${spec.min !== undefined || spec.max !== undefined ? ` within [${spec.min ?? '-inf'}, ${spec.max ?? '+inf'}]` : ''}.`,
          });
        } else if (
          (spec.min !== undefined && val < spec.min) ||
          (spec.max !== undefined && val > spec.max)
        ) {
          findings.push({
            severity: 'error',
            category: 'InvalidTopology',
            code: 'PARAMETER_OUT_OF_RANGE',
            message: `Parameter "${key}"=${val} on ${comp.id} (${comp.type}) is out of range [${spec.min ?? '-inf'}, ${spec.max ?? '+inf'}].`,
            offendingIds: [comp.id],
            suggestedFix: `Clamp "${key}" to [${spec.min ?? '-inf'}, ${spec.max ?? '+inf'}].`,
          });
        }
      } else if (spec.type === 'boolean') {
        if (typeof val !== 'boolean') {
          findings.push({
            severity: 'error',
            category: 'InvalidTopology',
            code: 'PARAMETER_OUT_OF_RANGE',
            message: `Boolean parameter "${key}" on ${comp.id} must be true or false.`,
            offendingIds: [comp.id],
            suggestedFix: `Set "${key}" to true or false.`,
          });
        }
      } else if (spec.type === 'enum' && spec.enumValues) {
        const normalized =
          comp.type === 'valve_5_3' && key === 'centerType' && val === 'exhausted' ? 'exhaust' : val;
        if (typeof normalized !== 'string' || !spec.enumValues.includes(normalized)) {
          findings.push({
            severity: 'error',
            category: 'InvalidTopology',
            code: 'INVALID_ENUM_PARAMETER',
            message: `Parameter "${key}" on ${comp.id} (${comp.type}) has invalid value "${String(val)}"; allowed: [${spec.enumValues.join(', ')}].`,
            offendingIds: [comp.id],
            suggestedFix: `Set "${key}" to one of [${spec.enumValues.join(', ')}].`,
          });
        }
      }
    }

    if (comp.type === 'cylinder_double_acting') {
      const bore = typeof comp.params.pistonDiameterMm === 'number' ? comp.params.pistonDiameterMm : 20;
      const rod = typeof comp.params.rodDiameterMm === 'number' ? comp.params.rodDiameterMm : 8;
      if (Number.isFinite(bore) && Number.isFinite(rod) && rod >= bore) {
        findings.push({
          severity: 'error',
          category: 'PneumaticRuleViolation',
          code: 'INVALID_GEOMETRY',
          message: `Double-acting cylinder ${comp.id} has rodDiameterMm (${rod} mm) >= pistonDiameterMm (${bore} mm).`,
          offendingIds: [comp.id],
          suggestedFix: 'Set rodDiameterMm strictly smaller than pistonDiameterMm.',
        });
      }
    }
  }

  return { compById };
}

export function validateConnectionsAndGraph(
  doc: CircuitDocument,
  compById: Map<string, ComponentNode>,
  findings: StaticValidationFinding[],
): {
  validEdges: ConnectionEdge[];
  connectedPorts: Set<string>;
  portAdjacency: Map<string, string[]>;
} {
  const edgeIds = new Set<string>();
  const seenPortPairs = new Map<string, string>();
  const validEdges: ConnectionEdge[] = [];
  const connectedPorts = new Set<string>();
  const portAdjacency = new Map<string, string[]>();

  const addPortEdge = (a: string, b: string): void => {
    let la = portAdjacency.get(a);
    if (!la) {
      la = [];
      portAdjacency.set(a, la);
    }
    la.push(b);
    let lb = portAdjacency.get(b);
    if (!lb) {
      lb = [];
      portAdjacency.set(b, lb);
    }
    lb.push(a);
  };

  for (const edge of doc.connections) {
    if (edgeIds.has(edge.id)) {
      findings.push({
        severity: 'error',
        category: 'InvalidTopology',
        code: 'DUPLICATE_EDGE_ID',
        message: `Duplicate connection edge ID "${edge.id}".`,
        offendingIds: [edge.id],
        suggestedFix: `Assign a unique ID to edge "${edge.id}".`,
      });
    }
    edgeIds.add(edge.id);

    const fromComp = compById.get(edge.from.componentId);
    const toComp = compById.get(edge.to.componentId);
    if (!fromComp || !toComp) {
      findings.push({
        severity: 'error',
        category: 'InvalidTopology',
        code: 'DANGLING_CONNECTION',
        message: `Edge "${edge.id}" references a missing component (${edge.from.componentId} -> ${edge.to.componentId}).`,
        offendingIds: [edge.id, edge.from.componentId, edge.to.componentId],
        suggestedFix: `Remove edge "${edge.id}" or add the missing component before connecting.`,
      });
      continue;
    }

    if (edge.from.componentId === edge.to.componentId && edge.from.port === edge.to.port) {
      findings.push({
        severity: 'error',
        category: 'InvalidTopology',
        code: 'SELF_LOOP_CONNECTION',
        message: `Edge "${edge.id}" connects port ${edge.from.componentId}.${edge.from.port} to itself.`,
        offendingIds: [edge.id, edge.from.componentId],
        suggestedFix: `Disconnect self-loop edge "${edge.id}".`,
      });
      continue;
    }

    const fromPort = getPortDefinition(fromComp.type, edge.from.port);
    const toPort = getPortDefinition(toComp.type, edge.to.port);
    if (!fromPort || !toPort) {
      findings.push({
        severity: 'error',
        category: 'InvalidTopology',
        code: 'INVALID_PORT_REFERENCE',
        message: `Edge "${edge.id}" references an invalid port (${fromComp.id}.${edge.from.port} -> ${toComp.id}.${edge.to.port}).`,
        offendingIds: [edge.id, fromComp.id, toComp.id],
        suggestedFix: 'Check valid port names with catalog_search and reconnect using exact ISO 1219 / IEC port names.',
      });
      continue;
    }

    if (fromPort.domain !== toPort.domain || edge.domain !== fromPort.domain) {
      findings.push({
        severity: 'error',
        category: 'InvalidTopology',
        code: 'CROSS_DOMAIN_CONNECTION',
        message: `Edge "${edge.id}" mixes domains: ${fromComp.id}.${fromPort.name} (${fromPort.domain}) -> ${toComp.id}.${toPort.name} (${toPort.domain}).`,
        offendingIds: [edge.id, fromComp.id, toComp.id],
        suggestedFix: 'Keep pneumatic hoses strictly between pneumatic ports and electrical wires between electrical ports.',
      });
      continue;
    }

    const fk = vPortKey(fromComp.id, fromPort.name);
    const tk = vPortKey(toComp.id, toPort.name);
    const pairKey = fk < tk ? `${fk}<->${tk}` : `${tk}<->${fk}`;
    const prevEdgeId = seenPortPairs.get(pairKey);
    if (prevEdgeId) {
      findings.push({
        severity: 'warning',
        category: 'InvalidTopology',
        code: 'DUPLICATE_CONNECTION',
        message: `Edge "${edge.id}" duplicates existing connection "${prevEdgeId}" between ${fromComp.id}.${fromPort.name} and ${toComp.id}.${toPort.name}.`,
        offendingIds: [edge.id, prevEdgeId],
        suggestedFix: `Disconnect duplicate edge "${edge.id}".`,
      });
    } else {
      seenPortPairs.set(pairKey, edge.id);
    }

    validEdges.push(edge);
    connectedPorts.add(fk);
    connectedPorts.add(tk);
    addPortEdge(fk, tk);
  }

  return { validEdges, connectedPorts, portAdjacency };
}

function findDirectPilotDriver(
  valveId: string,
  pilotPort: string,
  edges: ConnectionEdge[],
  compById: Map<string, ComponentNode>,
): ComponentNode | undefined {
  for (const e of edges) {
    if (e.domain !== 'pneumatic') continue;
    if (e.to.componentId === valveId && e.to.port === pilotPort) {
      return compById.get(e.from.componentId);
    }
    if (e.from.componentId === valveId && e.from.port === pilotPort) {
      return compById.get(e.to.componentId);
    }
  }
  return undefined;
}

function isFedDirectlyFromAirSource(
  compId: string,
  edges: ConnectionEdge[],
  compById: Map<string, ComponentNode>,
): boolean {
  const seen = new Set<string>([compId]);
  const q: Array<{ id: string; port: string }> = [{ id: compId, port: '1' }];
  while (q.length > 0) {
    const cur = q.shift()!;
    for (const e of edges) {
      if (e.domain !== 'pneumatic') continue;
      let other: { componentId: string; port: string } | null = null;
      if (e.from.componentId === cur.id && e.from.port === cur.port) other = e.to;
      else if (e.to.componentId === cur.id && e.to.port === cur.port) other = e.from;
      if (!other) continue;
      const oc = compById.get(other.componentId);
      if (!oc) continue;
      if (oc.type === 'air_source') return true;
      if (
        (oc.type === 'air_service_unit' || oc.type === 'pneumatic_junction' || oc.type === 'pressure_regulator') &&
        !seen.has(oc.id)
      ) {
        seen.add(oc.id);
        q.push({ id: oc.id, port: '1' });
      }
    }
  }
  return false;
}

export function validatePneumaticRules(
  doc: CircuitDocument,
  compById: Map<string, ComponentNode>,
  validEdges: ConnectionEdge[],
  connectedPorts: Set<string>,
  portAdjacency: Map<string, string[]>,
  findings: StaticValidationFinding[],
): void {
  const pneumaticComps = doc.components.filter((c) => {
    const def = getCatalogComponent(c.type);
    return def && (def.domain === 'pneumatic' || def.domain === 'hybrid');
  });

  const airSources = doc.components.filter((c) => c.type === 'air_source');
  const pneumaticWorkComps = pneumaticComps.filter((c) => {
    const def = getCatalogComponent(c.type);
    return (
      c.type !== 'air_source' &&
      c.type !== 'exhaust_silencer' &&
      c.type !== 'pneumatic_junction' &&
      c.type !== 'pneumatic_manifold' &&
      c.type !== 'blind_plug' &&
      def?.category !== 'misc_annotation' &&
      def?.category !== 'pneumatic_valve_group'
    );
  });
  const hasNativePresetOnly =
    pneumaticWorkComps.length > 0 &&
    pneumaticWorkComps.every((c) => {
      const d = getCatalogComponent(c.type);
      return d?.fluidsim45IdVerified === true && c.type.startsWith('valve_') && c.type.endsWith('_configurable');
    });
  if (pneumaticWorkComps.length > 0 && airSources.length === 0 && !hasNativePresetOnly) {
    findings.push({
      severity: 'error',
      category: 'PneumaticRuleViolation',
      code: 'MISSING_AIR_SOURCE',
      message: 'Circuit contains pneumatic valves/actuators but has no compressed air_source.',
      offendingIds: pneumaticWorkComps.map((c) => c.id),
      suggestedFix: 'Add an "air_source" component (6.0 bar) and connect port 1 to the pneumatic supply manifold or valve port 1.',
    });
  }

  for (const comp of pneumaticComps) {
    const def = getCatalogComponent(comp.type);
    if (!def) continue;

    const isSymmetricDistributor =
      comp.type === 'pneumatic_junction' || comp.type === 'pneumatic_manifold';
    const wiredPortCount = isSymmetricDistributor
      ? def.ports.filter((p) => connectedPorts.has(vPortKey(comp.id, p.name))).length
      : 0;

    if (!isSymmetricDistributor || wiredPortCount < 2) {
      for (const p of def.ports) {
        if (!p.required) continue;
        const pk = vPortKey(comp.id, p.name);
        if (!connectedPorts.has(pk)) {
          if (p.role === 'exhaust') {
            findings.push({
              severity: 'error',
              category: 'PneumaticRuleViolation',
              code: 'MISSING_EXHAUST_TERMINATOR',
              message: `Exhaust port "${p.name}" on ${comp.id} (${comp.type}) is open with no exhaust_silencer terminator.`,
              offendingIds: [comp.id],
              suggestedFix: `Add an "exhaust_silencer" component and connect it to ${comp.id}.${p.name}.`,
            });
          } else {
            findings.push({
              severity: 'error',
              category: 'PneumaticRuleViolation',
              code: 'OPEN_PNEUMATIC_PORT',
              message: `Required pneumatic ${p.role} port "${p.name}" on ${comp.id} (${comp.type}) is unconnected.`,
              offendingIds: [comp.id],
              suggestedFix: `Connect ${comp.id}.${p.name} to the appropriate pneumatic line, supply, or actuator port.`,
            });
          }
        }
      }
    }

    if (comp.type === 'pressure_switch_pew' || comp.type === 'pressure_switch_differential') {
      const hasP1 = connectedPorts.has(vPortKey(comp.id, 'P1'));
      const hasP2 = connectedPorts.has(vPortKey(comp.id, 'P2'));
      if (!hasP1 && !hasP2) {
        findings.push({
          severity: 'error',
          category: 'PneumaticRuleViolation',
          code: 'OPEN_PNEUMATIC_PORT',
          message: `Pressure switch ${comp.id} (${comp.type}) has neither P1 nor P2 connected.`,
          offendingIds: [comp.id],
          suggestedFix: `Connect ${comp.id}.P1 (or ${comp.id}.P2 for vacuum sensing) to the pneumatic line.`,
        });
      }
    }

    if (def.supportsActuationConfig) {
      const leftPilotPort = comp.type === 'valve_3_2' || comp.type === 'valve_2_2' ? '12' : '14';
      const rightPilotPort = comp.type === 'valve_3_2' || comp.type === 'valve_2_2' ? '10' : '12';
      if (comp.leftActuation?.type === 'pneumatic_pilot' && !connectedPorts.has(vPortKey(comp.id, leftPilotPort))) {
        findings.push({
          severity: 'error',
          category: 'PneumaticRuleViolation',
          code: 'UNCONNECTED_PILOT_PORT',
          message: `Valve ${comp.id} has leftActuation="pneumatic_pilot" but pilot port "${leftPilotPort}" is unconnected.`,
          offendingIds: [comp.id],
          suggestedFix: `Connect a pilot signal line to ${comp.id}.${leftPilotPort}.`,
        });
      }
      if (comp.rightActuation?.type === 'pneumatic_pilot' && !connectedPorts.has(vPortKey(comp.id, rightPilotPort))) {
        findings.push({
          severity: 'error',
          category: 'PneumaticRuleViolation',
          code: 'UNCONNECTED_PILOT_PORT',
          message: `Valve ${comp.id} has rightActuation="pneumatic_pilot" but pilot port "${rightPilotPort}" is unconnected.`,
          offendingIds: [comp.id],
          suggestedFix: `Connect a pilot signal line to ${comp.id}.${rightPilotPort}.`,
        });
      }
      if (
        (!comp.leftActuation || comp.leftActuation.type === 'none') &&
        (!comp.rightActuation || comp.rightActuation.type === 'none')
      ) {
        findings.push({
          severity: 'error',
          category: 'PneumaticRuleViolation',
          code: 'UNACTUATED_VALVE',
          message: `Directional valve ${comp.id} (${comp.type}) has neither leftActuation nor rightActuation configured.`,
          offendingIds: [comp.id],
          suggestedFix: `Configure leftActuation and rightActuation on ${comp.id}.`,
        });
      }
      if (
        (comp.leftActuation?.type === 'spring' || comp.leftActuation?.type === 'pneumatic_spring') &&
        (comp.rightActuation?.type === 'spring' || comp.rightActuation?.type === 'pneumatic_spring')
      ) {
        findings.push({
          severity: 'error',
          category: 'PneumaticRuleViolation',
          code: 'DUAL_SPRING_VALVE',
          message: `Directional valve ${comp.id} has spring/pneumatic_spring on BOTH sides and has no active actuator to switch.`,
          offendingIds: [comp.id],
          suggestedFix: `Replace one side of ${comp.id} with solenoid, pneumatic_pilot, pushbutton, or roller actuation.`,
        });
      }
    }

    if (comp.type === 'pneumatic_junction' || comp.type === 'digital_junction' || comp.type === 'grafcet_junction') {
      const wiredCount = ['1', '2', '3', '4'].filter((pn) => connectedPorts.has(vPortKey(comp.id, pn))).length;
      if (wiredCount < 2) {
        findings.push({
          severity: 'warning',
          category: 'PneumaticRuleViolation',
          code: 'DANGLING_JUNCTION',
          message: `Junction ${comp.id} has only ${wiredCount} connected port(s).`,
          offendingIds: [comp.id],
          suggestedFix: `Connect at least 2 lines to ${comp.id} or remove it.`,
        });
      }
    } else if (comp.type === 'pneumatic_manifold') {
      const wiredCount = ['1', '2', '3', '4', '5', '6', '7', '8'].filter((pn) =>
        connectedPorts.has(vPortKey(comp.id, pn)),
      ).length;
      if (wiredCount < 2) {
        findings.push({
          severity: 'warning',
          category: 'PneumaticRuleViolation',
          code: 'DANGLING_JUNCTION',
          message: `Pneumatic manifold ${comp.id} has only ${wiredCount} connected port(s).`,
          offendingIds: [comp.id],
          suggestedFix: `Connect at least 2 pneumatic lines/plugs to ${comp.id} or remove it.`,
        });
      }
    }
  }

  // Check plugged actuator working chambers (e.g. cylinder connected to blind_plug)
  for (const e of validEdges) {
    if (e.domain !== 'pneumatic') continue;
    const fc = compById.get(e.from.componentId);
    const tc = compById.get(e.to.componentId);
    if (!fc || !tc) continue;
    const checkPair = (cyl: ComponentNode, port: string, other: ComponentNode) => {
      if (
        (cyl.type === 'cylinder_single_acting' ||
          cyl.type === 'cylinder_double_acting' ||
          cyl.type === 'cylinder_rodless' ||
          cyl.type === 'swivel_drive') &&
        (port === 'A' || port === 'B') &&
        other.type === 'blind_plug'
      ) {
        findings.push({
          severity: 'error',
          category: 'PneumaticRuleViolation',
          code: 'PLUGGED_ACTUATOR_PORT',
          message: `Actuator ${cyl.id}.${port} is terminated into blind_plug ${other.id}, isolating the chamber.`,
          offendingIds: [cyl.id, other.id],
          suggestedFix: `Connect ${cyl.id}.${port} to a directional valve working port instead of blind_plug.`,
        });
      }
    };
    checkPair(fc, e.from.port, tc);
    checkPair(tc, e.to.port, fc);
  }

  // Check cylinder chamber A shorted to B
  const pneuDirectGraph = new Map<string, Set<string>>();
  const linkDirect = (a: string, b: string): void => {
    if (!pneuDirectGraph.has(a)) pneuDirectGraph.set(a, new Set());
    if (!pneuDirectGraph.has(b)) pneuDirectGraph.set(b, new Set());
    pneuDirectGraph.get(a)!.add(b);
    pneuDirectGraph.get(b)!.add(a);
  };
  for (const e of validEdges) {
    if (e.domain !== 'pneumatic') continue;
    linkDirect(vPortKey(e.from.componentId, e.from.port), vPortKey(e.to.componentId, e.to.port));
  }
  for (const c of pneumaticComps) {
    if (c.type === 'pneumatic_junction') {
      linkDirect(vPortKey(c.id, '1'), vPortKey(c.id, '2'));
      linkDirect(vPortKey(c.id, '1'), vPortKey(c.id, '3'));
      linkDirect(vPortKey(c.id, '1'), vPortKey(c.id, '4'));
    } else if (c.type === 'pneumatic_manifold') {
      for (const pn of ['2', '3', '4', '5', '6', '7', '8']) {
        linkDirect(vPortKey(c.id, '1'), vPortKey(c.id, pn));
      }
    }
  }
  for (const c of pneumaticComps) {
    if (
      c.type !== 'cylinder_double_acting' &&
      c.type !== 'cylinder_rodless' &&
      c.type !== 'swivel_drive'
    ) {
      continue;
    }
    const start = vPortKey(c.id, 'A');
    const target = vPortKey(c.id, 'B');
    const seen = new Set<string>([start]);
    const q = [start];
    let shorted = false;
    while (q.length > 0) {
      const u = q.shift()!;
      if (u === target) {
        shorted = true;
        break;
      }
      for (const v of pneuDirectGraph.get(u) ?? []) {
        if (!seen.has(v)) {
          seen.add(v);
          q.push(v);
        }
      }
    }
    if (shorted) {
      findings.push({
        severity: 'error',
        category: 'PneumaticRuleViolation',
        code: 'PNEUMATIC_CHAMBER_SHORT',
        message: `Double-acting actuator ${c.id} has chambers A and B shorted together.`,
        offendingIds: [c.id],
        suggestedFix: `Connect ${c.id}.A and ${c.id}.B to separate directional valve ports (4 and 2).`,
      });
    }
  }

  // Pneumatic supply reachability BFS + backwards check valve detection
  if (airSources.length > 0) {
    const visitedPorts = new Set<string>();
    const queue: string[] = [];
    for (const src of airSources) {
      const k = vPortKey(src.id, '1');
      visitedPorts.add(k);
      queue.push(k);
    }
    while (queue.length > 0) {
      const curr = queue.shift()!;
      for (const next of portAdjacency.get(curr) ?? []) {
        if (!visitedPorts.has(next)) {
          visitedPorts.add(next);
          queue.push(next);
        }
      }
      const [cid, pname] = curr.split('::');
      const comp = compById.get(cid);
      if (!comp) continue;
      const forwardPorts: string[] = [];
      if (
        comp.type === 'air_service_unit' ||
        comp.type === 'pressure_regulator' ||
        comp.type === 'pressure_relief_valve'
      ) {
        if (pname === '1') forwardPorts.push('2');
      } else if (comp.type === 'pneumatic_junction') {
        forwardPorts.push('1', '2', '3', '4');
      } else if (comp.type === 'pneumatic_manifold') {
        forwardPorts.push('1', '2', '3', '4', '5', '6', '7', '8');
      } else if (
        comp.type === 'flow_control_one_way' ||
        comp.type === 'throttle_valve' ||
        comp.type === 'air_filter' ||
        comp.type === 'air_reservoir' ||
        comp.type === 'nozzle' ||
        comp.type === 'orifice'
      ) {
        if (pname === '1') forwardPorts.push('2');
        if (pname === '2') forwardPorts.push('1');
      } else if (
        comp.type === 'check_valve' ||
        comp.type === 'check_valve_spring' ||
        comp.type === 'check_valve_pilot_open'
      ) {
        if (pname === '1') forwardPorts.push('2');
        if (comp.type === 'check_valve_pilot_open' && pname === '2' && connectedPorts.has(vPortKey(cid, '12'))) {
          forwardPorts.push('1');
        }
      } else if (comp.type === 'quick_exhaust_valve') {
        if (pname === '1') forwardPorts.push('2');
      } else if (comp.type === 'shuttle_valve_or' || comp.type === 'dual_pressure_valve_and') {
        if (pname === '1' || pname === '1_2') forwardPorts.push('2');
      } else if (
        comp.type === 'valve_2_2' ||
        comp.type === 'valve_3_2' ||
        comp.type === 'time_delay_valve' ||
        comp.type === 'pressure_sequence_valve'
      ) {
        if (pname === '1') forwardPorts.push('2');
      } else if (comp.type === 'vacuum_suction_nozzle') {
        if (pname === '1') forwardPorts.push('1v');
      } else if (comp.type === 'valve_4_2' || comp.type === 'valve_5_2' || comp.type === 'valve_5_3') {
        if (pname === '1') forwardPorts.push('2', '4');
      }

      for (const fp of forwardPorts) {
        const fk = vPortKey(cid, fp);
        if (!visitedPorts.has(fk)) {
          visitedPorts.add(fk);
          queue.push(fk);
        }
      }
    }

    for (const comp of pneumaticComps) {
      if (
        comp.type === 'valve_2_2' ||
        comp.type === 'valve_3_2' ||
        comp.type === 'valve_4_2' ||
        comp.type === 'valve_5_2' ||
        comp.type === 'valve_5_3' ||
        comp.type === 'time_delay_valve' ||
        comp.type === 'pressure_sequence_valve' ||
        comp.type === 'vacuum_suction_nozzle'
      ) {
        const supplyKey = vPortKey(comp.id, '1');
        if (connectedPorts.has(supplyKey) && !visitedPorts.has(supplyKey)) {
          findings.push({
            severity: 'error',
            category: 'PneumaticRuleViolation',
            code: 'UNREACHABLE_AIR_SUPPLY',
            message: `Supply port 1 on ${comp.id} (${comp.type}) has no pneumatic path back to an air_source.`,
            offendingIds: [comp.id],
            suggestedFix: `Connect ${comp.id}.1 to the compressed air_source or an active cascade supply line.`,
          });
        }
      }

      if (comp.type === 'check_valve' || comp.type === 'check_valve_spring') {
        const p1Reach = visitedPorts.has(vPortKey(comp.id, '1'));
        const p2Reach = visitedPorts.has(vPortKey(comp.id, '2'));
        const p2FedFromVenturi = (portAdjacency.get(vPortKey(comp.id, '2')) ?? []).some((nbr) => {
          const cid = nbr.split('::')[0];
          return compById.get(cid)?.type === 'vacuum_suction_nozzle' && nbr.endsWith('::1v');
        });
        if (!p1Reach && p2Reach && !p2FedFromVenturi) {
          findings.push({
            severity: 'error',
            category: 'PneumaticRuleViolation',
            code: 'BACKWARDS_CHECK_VALVE',
            message: `Check valve ${comp.id} is oriented backwards (supply reaches port 2 while port 1 is downstream, blocking forward flow).`,
            offendingIds: [comp.id],
            suggestedFix: `Swap ports 1 and 2 on check valve ${comp.id} so forward free-flow runs 1 -> 2.`,
          });
        }
      }
    }
  }

  // Static opposing-pilot risk warning on bistable pneumatic valves
  for (const comp of doc.components) {
    if (comp.type !== 'valve_5_2' && comp.type !== 'valve_4_2') continue;
    if (
      comp.leftActuation?.type === 'pneumatic_pilot' &&
      comp.rightActuation?.type === 'pneumatic_pilot'
    ) {
      const leftDriver = findDirectPilotDriver(comp.id, '14', validEdges, compById);
      const rightDriver = findDirectPilotDriver(comp.id, '12', validEdges, compById);
      if (
        leftDriver?.leftActuation?.type === 'roller' &&
        rightDriver?.leftActuation?.type === 'roller'
      ) {
        const leftFedDirect = isFedDirectlyFromAirSource(leftDriver.id, validEdges, compById);
        const rightFedDirect = isFedDirectlyFromAirSource(rightDriver.id, validEdges, compById);
        if (leftFedDirect && rightFedDirect) {
          findings.push({
            severity: 'warning',
            category: 'PneumaticRuleViolation',
            code: 'STATIC_OPPOSING_PILOT_RISK',
            message: `Bistable valve ${comp.id} has both pilots driven by constant-supply roller valves, risking opposing-pilot lockup.`,
            offendingIds: [comp.id, leftDriver.id, rightDriver.id],
            suggestedFix: 'Use cascade group supply lines, idle-return rollers, or electro-pneumatic control.',
          });
        }
      }
    }
  }
}

export function validateCrossReferencesAndElectrical(
  doc: CircuitDocument,
  validEdges: ConnectionEdge[],
  connectedPorts: Set<string>,
  findings: StaticValidationFinding[],
  allowExternalElectricalSheet: boolean,
): void {
  const distanceMarkers = new Map<string, string[]>();
  const pressureSwitchLabels = new Map<string, string[]>();
  const coilLabels = new Map<string, string[]>();
  const solenoidLabels = new Map<string, string[]>();
  const valveSolenoidRefs = new Map<string, string[]>();

  for (const comp of doc.components) {
    if (comp.distanceRule) {
      const maxSpan =
        comp.type === 'swivel_drive'
          ? typeof comp.params.maxAngleDeg === 'number'
            ? comp.params.maxAngleDeg
            : 180
          : typeof comp.params.strokeMm === 'number'
            ? comp.params.strokeMm
            : comp.type === 'cylinder_single_acting'
              ? 50
              : comp.type === 'cylinder_rodless'
                ? 200
                : 100;
      const unit = comp.type === 'swivel_drive' ? 'deg' : 'mm';
      for (const m of comp.distanceRule) {
        const list = distanceMarkers.get(m.label) ?? [];
        list.push(comp.id);
        distanceMarkers.set(m.label, list);
        if (!Number.isFinite(m.positionMm) || m.positionMm < 0 || m.positionMm > maxSpan) {
          findings.push({
            severity: 'error',
            category: 'PneumaticRuleViolation',
            code: 'DISTANCE_RULE_OUT_OF_STROKE',
            message: `Distance-rule marker "${m.label}" (${m.positionMm} ${unit}) on ${comp.id} exceeds valid span [0, ${maxSpan}].`,
            offendingIds: [comp.id],
            suggestedFix: `Set marker "${m.label}" positionMm within [0, ${maxSpan}].`,
          });
        }
        if (m.beginMm !== undefined && (!Number.isFinite(m.beginMm) || m.beginMm < 0 || m.beginMm > maxSpan)) {
          findings.push({
            severity: 'error',
            category: 'PneumaticRuleViolation',
            code: 'DISTANCE_RULE_OUT_OF_STROKE',
            message: `Distance-rule marker "${m.label}" beginMm=${m.beginMm} ${unit} on ${comp.id} exceeds valid span [0, ${maxSpan}].`,
            offendingIds: [comp.id],
            suggestedFix: `Set marker "${m.label}" beginMm within [0, ${maxSpan}].`,
          });
        }
        if (m.endMm !== undefined && (!Number.isFinite(m.endMm) || m.endMm < 0 || m.endMm > maxSpan)) {
          findings.push({
            severity: 'error',
            category: 'PneumaticRuleViolation',
            code: 'DISTANCE_RULE_OUT_OF_STROKE',
            message: `Distance-rule marker "${m.label}" endMm=${m.endMm} ${unit} on ${comp.id} exceeds valid span [0, ${maxSpan}].`,
            offendingIds: [comp.id],
            suggestedFix: `Set marker "${m.label}" endMm within [0, ${maxSpan}].`,
          });
        }
        if (
          m.beginMm !== undefined &&
          m.endMm !== undefined &&
          Number.isFinite(m.beginMm) &&
          Number.isFinite(m.endMm) &&
          m.beginMm > m.endMm
        ) {
          findings.push({
            severity: 'error',
            category: 'PneumaticRuleViolation',
            code: 'INVALID_DISTANCE_RULE_WINDOW',
            message: `Distance-rule marker "${m.label}" on ${comp.id} has inverted window beginMm=${m.beginMm} > endMm=${m.endMm}.`,
            offendingIds: [comp.id],
            suggestedFix: `Ensure beginMm <= endMm for marker "${m.label}".`,
          });
        }
        if (m.toleranceMm !== undefined && (!Number.isFinite(m.toleranceMm) || m.toleranceMm <= 0)) {
          findings.push({
            severity: 'error',
            category: 'PneumaticRuleViolation',
            code: 'INVALID_DISTANCE_RULE_WINDOW',
            message: `Distance-rule marker "${m.label}" on ${comp.id} has invalid toleranceMm=${m.toleranceMm}.`,
            offendingIds: [comp.id],
            suggestedFix: `Set a positive finite toleranceMm for marker "${m.label}".`,
          });
        }
      }
    }

    if (
      (comp.type === 'pressure_switch_differential' || comp.type === 'pressure_switch_pew') &&
      comp.label
    ) {
      const list = pressureSwitchLabels.get(comp.label) ?? [];
      list.push(comp.id);
      pressureSwitchLabels.set(comp.label, list);
    }

    if (
      comp.type === 'relay_coil' ||
      comp.type === 'timer_relay_on_delay' ||
      comp.type === 'timer_relay_off_delay' ||
      comp.type === 'electrical_counter'
    ) {
      if (!comp.label) {
        findings.push({
          severity: 'error',
          category: 'ElectricalRuleViolation',
          code: 'UNLABELED_COIL',
          message: `Coil component "${comp.id}" (${comp.type}) has no label (e.g., K1, T1, C1).`,
          offendingIds: [comp.id],
          suggestedFix: `Assign a unique label to "${comp.id}" using set_label.`,
        });
      } else {
        const list = coilLabels.get(comp.label) ?? [];
        list.push(comp.id);
        coilLabels.set(comp.label, list);
      }
    }

    if (comp.type === 'valve_solenoid') {
      if (!comp.label) {
        findings.push({
          severity: 'error',
          category: 'ElectricalRuleViolation',
          code: 'UNLABELED_SOLENOID',
          message: `Valve solenoid "${comp.id}" has no label (e.g., Y1).`,
          offendingIds: [comp.id],
          suggestedFix: `Set label on "${comp.id}" to match a directional valve solenoid pilot (e.g., Y1).`,
        });
      } else {
        const list = solenoidLabels.get(comp.label) ?? [];
        list.push(comp.id);
        solenoidLabels.set(comp.label, list);
      }
    }

    if (comp.leftActuation?.type === 'solenoid' && comp.leftActuation.label) {
      const list = valveSolenoidRefs.get(comp.leftActuation.label) ?? [];
      list.push(comp.id);
      valveSolenoidRefs.set(comp.leftActuation.label, list);
    }
    if (comp.rightActuation?.type === 'solenoid' && comp.rightActuation.label) {
      const list = valveSolenoidRefs.get(comp.rightActuation.label) ?? [];
      list.push(comp.id);
      valveSolenoidRefs.set(comp.rightActuation.label, list);
    }
  }

  for (const [label, ids] of distanceMarkers.entries()) {
    if (ids.length > 1) {
      findings.push({
        severity: 'error',
        category: 'PneumaticRuleViolation',
        code: 'DUPLICATE_DISTANCE_RULE_LABEL',
        message: `Distance-rule marker label "${label}" is defined multiple times on: ${ids.join(', ')}.`,
        offendingIds: ids,
        suggestedFix: 'Use unique distance-rule labels per cylinder.',
      });
    }
  }

  for (const [label, ids] of coilLabels.entries()) {
    if (ids.length > 1) {
      findings.push({
        severity: 'error',
        category: 'ElectricalRuleViolation',
        code: 'DUPLICATE_COIL_LABEL',
        message: `Relay/timer/counter coil label "${label}" is duplicated across: ${ids.join(', ')}.`,
        offendingIds: ids,
        suggestedFix: 'Give each coil a unique label (e.g. K1, K2).',
      });
    }
  }

  for (const [label, ids] of solenoidLabels.entries()) {
    if (ids.length > 1) {
      findings.push({
        severity: 'error',
        category: 'ElectricalRuleViolation',
        code: 'DUPLICATE_SOLENOID_LABEL',
        message: `Solenoid label "${label}" appears on multiple electrical coils: ${ids.join(', ')}.`,
        offendingIds: ids,
        suggestedFix: `Keep a single valve_solenoid "${label}".`,
      });
    }
    if (!valveSolenoidRefs.has(label)) {
      findings.push({
        severity: 'error',
        category: 'ElectricalRuleViolation',
        code: 'ORPHANED_SOLENOID',
        message: `Electrical solenoid "${label}" (${ids.join(', ')}) has no matching pneumatic valve pilot.`,
        offendingIds: ids,
        suggestedFix: `Set leftActuation or rightActuation on the target directional valve to label "${label}".`,
      });
    }
  }

  if (!allowExternalElectricalSheet) {
    for (const [label, valveIds] of valveSolenoidRefs.entries()) {
      if (!solenoidLabels.has(label)) {
        findings.push({
          severity: 'error',
          category: 'ElectricalRuleViolation',
          code: 'UNBOUND_VALVE_SOLENOID',
          message: `Valve(s) ${valveIds.join(', ')} reference solenoid "${label}", but no electrical valve_solenoid "${label}" exists.`,
          offendingIds: valveIds,
          suggestedFix: `Add valve_solenoid "${label}" or set allowExternalElectricalSheet=true.`,
        });
      }
    }
  }

  for (const comp of doc.components) {
    if (
      comp.type === 'limit_switch_no' ||
      comp.type === 'limit_switch_nc' ||
      comp.type === 'proximity_switch_magnetic' ||
      comp.type === 'pressure_converter_pe'
    ) {
      if (!comp.label || (!distanceMarkers.has(comp.label) && !pressureSwitchLabels.has(comp.label))) {
        findings.push({
          severity: 'error',
          category: 'ElectricalRuleViolation',
          code: 'ORPHANED_SENSOR_BINDING',
          message: `Sensor "${comp.id}" (${comp.type}) references label "${comp.label ?? '<none>'}", which is not defined on any actuator distanceRule or pressure switch.`,
          offendingIds: [comp.id],
          suggestedFix: `Add marker "${comp.label ?? 'a1'}" via set_distance_rule.`,
        });
      }
    }

    if (
      comp.type === 'relay_contact_no' ||
      comp.type === 'relay_contact_nc' ||
      comp.type === 'relay_contact_changeover'
    ) {
      if (!comp.label || (!coilLabels.has(comp.label) && !pressureSwitchLabels.has(comp.label))) {
        findings.push({
          severity: 'error',
          category: 'ElectricalRuleViolation',
          code: 'ORPHANED_RELAY_CONTACT',
          message: `Relay contact "${comp.id}" references coil/switch "${comp.label ?? '<none>'}", which does not exist.`,
          offendingIds: [comp.id],
          suggestedFix: `Add a relay/timer/counter/pressure switch labeled "${comp.label ?? 'K1'}".`,
        });
      }
    }

    for (const side of [comp.leftActuation, comp.rightActuation]) {
      if (side && (side.type === 'roller' || side.type === 'idle_return_roller')) {
        if (!side.label || !distanceMarkers.has(side.label)) {
          findings.push({
            severity: 'error',
            category: 'PneumaticRuleViolation',
            code: 'ORPHANED_ROLLER_SENSOR',
            message: `Valve "${comp.id}" has ${side.type} actuation referencing "${side.label ?? '<none>'}", missing from any cylinder distanceRule.`,
            offendingIds: [comp.id],
            suggestedFix: `Add distance-rule marker "${side.label ?? 'a1'}" on the corresponding cylinder.`,
          });
        }
      }
    }
  }

  // Electrical ladder validation
  const electricalComps = doc.components.filter((c) => getCatalogComponent(c.type)?.domain === 'electrical');
  if (electricalComps.length === 0) return;

  const rails24 = electricalComps.filter((c) => c.type === 'power_24v');
  const rails0 = electricalComps.filter((c) => c.type === 'power_0v');

  if (rails24.length === 0) {
    findings.push({
      severity: 'error',
      category: 'ElectricalRuleViolation',
      code: 'MISSING_24V_RAIL',
      message: 'Circuit contains electrical components but has no +24V power_24v rail.',
      offendingIds: electricalComps.map((c) => c.id),
      suggestedFix: 'Add a "power_24v" component and wire its OUT port to the top of your ladder rungs.',
    });
  }
  if (rails0.length === 0) {
    findings.push({
      severity: 'error',
      category: 'ElectricalRuleViolation',
      code: 'MISSING_0V_RAIL',
      message: 'Circuit contains electrical components but has no 0V power_0v return rail.',
      offendingIds: electricalComps.map((c) => c.id),
      suggestedFix: 'Add a "power_0v" component and wire coil A2 / lamp X2 terminals to its IN port.',
    });
  }

  const allSwitchGraph = new Map<string, Set<string>>();
  const restClosedGraph = new Map<string, Set<string>>();
  const link = (g: Map<string, Set<string>>, a: string, b: string): void => {
    if (!g.has(a)) g.set(a, new Set());
    if (!g.has(b)) g.set(b, new Set());
    g.get(a)!.add(b);
    g.get(b)!.add(a);
  };

  for (const e of validEdges) {
    if (e.domain !== 'electrical') continue;
    const a = vPortKey(e.from.componentId, e.from.port);
    const b = vPortKey(e.to.componentId, e.to.port);
    link(allSwitchGraph, a, b);
    link(restClosedGraph, a, b);
  }

  for (const c of electricalComps) {
    if (c.type === 'electrical_junction') {
      const ports = ['1', '2', '3', '4'];
      for (let i = 0; i < ports.length; i++) {
        for (let j = i + 1; j < ports.length; j++) {
          const a = vPortKey(c.id, ports[i]);
          const b = vPortKey(c.id, ports[j]);
          link(allSwitchGraph, a, b);
          link(restClosedGraph, a, b);
        }
      }
    } else if (
      c.type === 'pushbutton_no' ||
      c.type === 'limit_switch_no' ||
      c.type === 'relay_contact_no'
    ) {
      link(allSwitchGraph, vPortKey(c.id, '13'), vPortKey(c.id, '14'));
    } else if (
      c.type === 'pushbutton_nc' ||
      c.type === 'limit_switch_nc' ||
      c.type === 'relay_contact_nc'
    ) {
      link(allSwitchGraph, vPortKey(c.id, '11'), vPortKey(c.id, '12'));
      link(restClosedGraph, vPortKey(c.id, '11'), vPortKey(c.id, '12'));
    } else if (c.type === 'proximity_switch_magnetic') {
      link(allSwitchGraph, vPortKey(c.id, '13'), vPortKey(c.id, '14'));
      if (c.params.normalState === 'NC') {
        link(restClosedGraph, vPortKey(c.id, '13'), vPortKey(c.id, '14'));
      }
    } else if (c.type === 'switch_detent_no') {
      link(allSwitchGraph, vPortKey(c.id, '3'), vPortKey(c.id, '4'));
    } else if (c.type === 'switch_detent_nc') {
      link(allSwitchGraph, vPortKey(c.id, '1'), vPortKey(c.id, '2'));
      link(restClosedGraph, vPortKey(c.id, '1'), vPortKey(c.id, '2'));
    } else if (c.type === 'switch_detent_changeover' || c.type === 'pushbutton_changeover') {
      link(allSwitchGraph, vPortKey(c.id, '1'), vPortKey(c.id, '2'));
      link(allSwitchGraph, vPortKey(c.id, '1'), vPortKey(c.id, '4'));
      link(restClosedGraph, vPortKey(c.id, '1'), vPortKey(c.id, '2'));
    } else if (c.type === 'pressure_converter_pe') {
      link(allSwitchGraph, vPortKey(c.id, '1'), vPortKey(c.id, '3'));
    } else if (c.type === 'relay_contact_changeover') {
      link(allSwitchGraph, vPortKey(c.id, '11'), vPortKey(c.id, '12'));
      link(allSwitchGraph, vPortKey(c.id, '11'), vPortKey(c.id, '14'));
      link(restClosedGraph, vPortKey(c.id, '11'), vPortKey(c.id, '12'));
    }
  }

  const bfs = (graph: Map<string, Set<string>>, seeds: string[]): Set<string> => {
    const seen = new Set<string>(seeds);
    const q = [...seeds];
    while (q.length > 0) {
      const u = q.shift()!;
      for (const v of graph.get(u) ?? []) {
        if (!seen.has(v)) {
          seen.add(v);
          q.push(v);
        }
      }
    }
    return seen;
  };

  const seeds24 = rails24.map((r) => vPortKey(r.id, 'OUT'));
  const seeds0 = rails0.map((r) => vPortKey(r.id, 'IN'));

  const reachFrom24Rest = bfs(restClosedGraph, seeds24);
  if (seeds0.some((s) => reachFrom24Rest.has(s))) {
    findings.push({
      severity: 'error',
      category: 'ElectricalRuleViolation',
      code: 'DIRECT_SHORT_CIRCUIT',
      message: 'Direct short-circuit path detected between +24V and 0V rails without a coil/lamp load.',
      offendingIds: [...rails24.map((r) => r.id), ...rails0.map((r) => r.id)],
      suggestedFix: 'Insert a relay_coil, valve_solenoid, or indicator_lamp load in series before connecting to 0V.',
    });
  }

  const reachFrom24Any = bfs(allSwitchGraph, seeds24);
  const reachFrom0Any = bfs(allSwitchGraph, seeds0);

  for (const c of electricalComps) {
    const loadPorts: Array<[string, string]> = [];
    if (
      c.type === 'relay_coil' ||
      c.type === 'valve_solenoid' ||
      c.type === 'timer_relay_on_delay' ||
      c.type === 'timer_relay_off_delay' ||
      c.type === 'electrical_counter'
    ) {
      loadPorts.push(['A1', 'A2']);
    } else if (c.type === 'indicator_lamp') {
      loadPorts.push(['X1', 'X2']);
    }

    for (const [pIn, pOut] of loadPorts) {
      const kIn = vPortKey(c.id, pIn);
      const kOut = vPortKey(c.id, pOut);
      const inCan24 = reachFrom24Any.has(kIn);
      const outCan0 = reachFrom0Any.has(kOut);
      const swappedOk = reachFrom24Any.has(kOut) && reachFrom0Any.has(kIn);

      if (!outCan0 && !swappedOk) {
        findings.push({
          severity: 'error',
          category: 'ElectricalRuleViolation',
          code: 'MISSING_0V_RETURN',
          message: `Electrical load "${c.id}" (${c.label ?? c.type}) has no return path from terminal ${pOut} to the 0V rail.`,
          offendingIds: [c.id],
          suggestedFix: `Connect ${c.id}.${pOut} to power_0v.IN.`,
        });
      }
      if (!inCan24 && !swappedOk) {
        findings.push({
          severity: 'error',
          category: 'ElectricalRuleViolation',
          code: 'UNREACHABLE_ELECTRICAL_RUNG',
          message: `Electrical load "${c.id}" (${c.label ?? c.type}) cannot be energized from +24V rail through terminal ${pIn}.`,
          offendingIds: [c.id],
          suggestedFix: `Wire ${c.id}.${pIn} through switches/contacts back to power_24v.OUT.`,
        });
      }
    }
  }

  // Detect floating / disconnected electrical islands completely cut off from 24V and 0V rails
  if (rails24.length > 0 && rails0.length > 0) {
    const islandGraph = new Map<string, Set<string>>();
    for (const [u, vs] of allSwitchGraph.entries()) {
      for (const v of vs) link(islandGraph, u, v);
    }
    for (const c of electricalComps) {
      if (
        c.type === 'relay_coil' ||
        c.type === 'valve_solenoid' ||
        c.type === 'timer_relay_on_delay' ||
        c.type === 'timer_relay_off_delay' ||
        c.type === 'electrical_counter'
      ) {
        link(islandGraph, vPortKey(c.id, 'A1'), vPortKey(c.id, 'A2'));
      } else if (c.type === 'indicator_lamp') {
        link(islandGraph, vPortKey(c.id, 'X1'), vPortKey(c.id, 'X2'));
      } else if (c.type === 'pressure_converter_pe') {
        link(islandGraph, vPortKey(c.id, '1'), vPortKey(c.id, '2'));
      }
    }
    const connectedToRails = bfs(islandGraph, [...seeds24, ...seeds0]);
    for (const c of electricalComps) {
      if (c.type === 'power_24v' || c.type === 'power_0v') continue;
      const def = getCatalogComponent(c.type);
      if (!def) continue;
      const hasAnyEdge = def.ports.some((p) => connectedPorts.has(vPortKey(c.id, p.name)));
      const anyOnRails = def.ports.some((p) => connectedToRails.has(vPortKey(c.id, p.name)));
      if (hasAnyEdge && !anyOnRails) {
        findings.push({
          severity: 'error',
          category: 'ElectricalRuleViolation',
          code: 'DISCONNECTED_ELECTRICAL_ISLAND',
          message: `Electrical component "${c.id}" (${c.label ?? c.type}) belongs to an isolated electrical island unreachable from +24V or 0V rails.`,
          offendingIds: [c.id],
          suggestedFix: 'Connect the electrical branch between power_24v.OUT and power_0v.IN.',
        });
      }
    }
  }

  for (const c of electricalComps) {
    if (c.type === 'electrical_junction') {
      const wiredCount = ['1', '2', '3', '4'].filter((pn) => connectedPorts.has(vPortKey(c.id, pn))).length;
      if (wiredCount < 2) {
        findings.push({
          severity: 'warning',
          category: 'ElectricalRuleViolation',
          code: 'DANGLING_JUNCTION',
          message: `Electrical junction ${c.id} has only ${wiredCount} connected port(s).`,
          offendingIds: [c.id],
          suggestedFix: `Connect at least 2 wires to ${c.id} or remove it.`,
        });
      }
    } else if (
      c.type === 'pushbutton_no' ||
      c.type === 'limit_switch_no' ||
      c.type === 'proximity_switch_magnetic' ||
      c.type === 'relay_contact_no'
    ) {
      if (!connectedPorts.has(vPortKey(c.id, '13')) || !connectedPorts.has(vPortKey(c.id, '14'))) {
        findings.push({
          severity: 'warning',
          category: 'ElectricalRuleViolation',
          code: 'OPEN_ELECTRICAL_PORT',
          message: `Electrical switch/contact "${c.id}" (${c.label ?? c.type}) has an unconnected terminal (13 or 14).`,
          offendingIds: [c.id],
          suggestedFix: `Wire both terminals 13 and 14 of "${c.id}" into a ladder rung.`,
        });
      }
    } else if (
      c.type === 'pushbutton_nc' ||
      c.type === 'limit_switch_nc' ||
      c.type === 'relay_contact_nc'
    ) {
      if (!connectedPorts.has(vPortKey(c.id, '11')) || !connectedPorts.has(vPortKey(c.id, '12'))) {
        findings.push({
          severity: 'warning',
          category: 'ElectricalRuleViolation',
          code: 'OPEN_ELECTRICAL_PORT',
          message: `Electrical NC switch/contact "${c.id}" (${c.label ?? c.type}) has an unconnected terminal (11 or 12).`,
          offendingIds: [c.id],
          suggestedFix: `Wire both terminals 11 and 12 of "${c.id}" into a ladder rung.`,
        });
      }
    } else if (c.type === 'switch_detent_no') {
      if (!connectedPorts.has(vPortKey(c.id, '3')) || !connectedPorts.has(vPortKey(c.id, '4'))) {
        findings.push({
          severity: 'warning',
          category: 'ElectricalRuleViolation',
          code: 'OPEN_ELECTRICAL_PORT',
          message: `Electrical detent switch "${c.id}" (${c.label ?? c.type}) has an unconnected terminal (3 or 4).`,
          offendingIds: [c.id],
          suggestedFix: `Wire both terminals 3 and 4 of "${c.id}" into a ladder rung.`,
        });
      }
    } else if (c.type === 'switch_detent_nc') {
      if (!connectedPorts.has(vPortKey(c.id, '1')) || !connectedPorts.has(vPortKey(c.id, '2'))) {
        findings.push({
          severity: 'warning',
          category: 'ElectricalRuleViolation',
          code: 'OPEN_ELECTRICAL_PORT',
          message: `Electrical NC detent switch "${c.id}" (${c.label ?? c.type}) has an unconnected terminal (1 or 2).`,
          offendingIds: [c.id],
          suggestedFix: `Wire both terminals 1 and 2 of "${c.id}" into a ladder rung.`,
        });
      }
    } else if (c.type === 'switch_detent_changeover' || c.type === 'pushbutton_changeover') {
      const has1 = connectedPorts.has(vPortKey(c.id, '1'));
      const has2 = connectedPorts.has(vPortKey(c.id, '2'));
      const has4 = connectedPorts.has(vPortKey(c.id, '4'));
      if (!has1 || (!has2 && !has4)) {
        findings.push({
          severity: 'warning',
          category: 'ElectricalRuleViolation',
          code: 'OPEN_ELECTRICAL_PORT',
          message: `Changeover switch "${c.id}" (${c.label ?? c.type}) is floating (requires common 1 and throw 2/4).`,
          offendingIds: [c.id],
          suggestedFix: `Wire common terminal 1 and at least one of 2 or 4 on "${c.id}".`,
        });
      }
    } else if (c.type === 'pressure_converter_pe') {
      if (
        !connectedPorts.has(vPortKey(c.id, '1')) ||
        !connectedPorts.has(vPortKey(c.id, '2')) ||
        !connectedPorts.has(vPortKey(c.id, '3'))
      ) {
        findings.push({
          severity: 'warning',
          category: 'ElectricalRuleViolation',
          code: 'OPEN_ELECTRICAL_PORT',
          message: `P/E converter "${c.id}" (${c.label ?? c.type}) requires 24V (1), 0V (2), and output (3) wired.`,
          offendingIds: [c.id],
          suggestedFix: `Connect pin 1 to +24V, pin 2 to 0V, and pin 3 to the downstream load on "${c.id}".`,
        });
      }
    } else if (c.type === 'relay_contact_changeover') {
      const has11 = connectedPorts.has(vPortKey(c.id, '11'));
      const has12 = connectedPorts.has(vPortKey(c.id, '12'));
      const has14 = connectedPorts.has(vPortKey(c.id, '14'));
      if (!has11 || (!has12 && !has14)) {
        findings.push({
          severity: 'warning',
          category: 'ElectricalRuleViolation',
          code: 'OPEN_ELECTRICAL_PORT',
          message: `Changeover contact "${c.id}" (${c.label ?? c.type}) is floating (requires common 11 and throw 12/14).`,
          offendingIds: [c.id],
          suggestedFix: `Wire common terminal 11 and at least one of 12 or 14 on "${c.id}".`,
        });
      }
    }
  }
}
