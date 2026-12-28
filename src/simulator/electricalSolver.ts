import type { CircuitDocument, ComponentNode, ConnectionEdge } from '../core/circuit';
import { createNullProtoRecord, hasOwn } from '../core/safeMap';
import type { SimDiagnostic } from '../core/simulation';
import { normalizeCircuitTopology } from '../ir/lowerTopology';

export interface ElectricalState {
  coilOutputsByLabel: Record<string, boolean>;
  relayCoilById: Record<string, boolean>;
  solenoidsByLabel: Record<string, boolean>;
  solenoidsById: Record<string, boolean>;
  lampsById: Record<string, boolean>;
  timerElapsedMs: Record<string, number>;
  offDelayRemainingMs: Record<string, number>;
  timerWasPowered: Record<string, boolean>;
  counterCounts: Record<string, number>;
  counterPrevPulse: Record<string, boolean>;
  detentLatched: Record<string, boolean>;
}

function eKey(compId: string, port: string): string {
  return `${compId}::${port}`;
}

export function createInitialElectricalState(doc: CircuitDocument): ElectricalState {
  const { document: normDoc } = normalizeCircuitTopology(doc);
  const coilOutputsByLabel: Record<string, boolean> = createNullProtoRecord();
  const relayCoilById: Record<string, boolean> = createNullProtoRecord();
  const solenoidsByLabel: Record<string, boolean> = createNullProtoRecord();
  const solenoidsById: Record<string, boolean> = createNullProtoRecord();
  const lampsById: Record<string, boolean> = createNullProtoRecord();
  const timerElapsedMs: Record<string, number> = createNullProtoRecord();
  const offDelayRemainingMs: Record<string, number> = createNullProtoRecord();
  const timerWasPowered: Record<string, boolean> = createNullProtoRecord();
  const counterCounts: Record<string, number> = createNullProtoRecord();
  const counterPrevPulse: Record<string, boolean> = createNullProtoRecord();
  const detentLatched: Record<string, boolean> = createNullProtoRecord();

  for (const c of normDoc.components) {
    if (c.type === 'relay_coil') {
      relayCoilById[c.id] = false;
      if (c.label) coilOutputsByLabel[c.label] = false;
    } else if (c.type === 'timer_relay_on_delay' || c.type === 'timer_relay_off_delay') {
      relayCoilById[c.id] = false;
      timerElapsedMs[c.id] = 0;
      offDelayRemainingMs[c.id] = 0;
      timerWasPowered[c.id] = false;
      if (c.label) coilOutputsByLabel[c.label] = false;
    } else if (c.type === 'electrical_counter') {
      relayCoilById[c.id] = false;
      counterCounts[c.id] = 0;
      counterPrevPulse[c.id] = false;
      if (c.label) coilOutputsByLabel[c.label] = false;
    } else if (c.type === 'valve_solenoid') {
      solenoidsById[c.id] = false;
      if (c.label) solenoidsByLabel[c.label] = false;
    } else if (c.type === 'indicator_lamp') {
      lampsById[c.id] = false;
    } else if (c.type === 'switch_detent_no' || c.type === 'switch_detent_nc' || c.type === 'switch_detent_changeover') {
      detentLatched[c.id] = c.params.initialClosed === true;
    } else if ((c.type === 'pushbutton_no' || c.type === 'pushbutton_nc') && c.params.detent === true) {
      detentLatched[c.id] = false;
    }
  }

  return {
    coilOutputsByLabel,
    relayCoilById,
    solenoidsByLabel,
    solenoidsById,
    lampsById,
    timerElapsedMs,
    offDelayRemainingMs,
    timerWasPowered,
    counterCounts,
    counterPrevPulse,
    detentLatched,
  };
}

export interface ElectricalStaticTopology {
  components: ComponentNode[];
  rails24: ComponentNode[];
  rails0: ComponentNode[];
  wireAdj: Map<string, string[]>;
  relays: ComponentNode[];
  timersOn: ComponentNode[];
  timersOff: ComponentNode[];
  counters: ComponentNode[];
  solenoids: ComponentNode[];
  lamps: ComponentNode[];
  contacts: ComponentNode[];
}

export function buildElectricalStaticTopology(doc: CircuitDocument): ElectricalStaticTopology {
  const { document: normDoc } = normalizeCircuitTopology(doc);
  const electricalEdges: ConnectionEdge[] = normDoc.connections.filter((e) => e.domain === 'electrical');
  const wireAdj = new Map<string, string[]>();
  const link = (a: string, b: string): void => {
    let la = wireAdj.get(a);
    if (!la) {
      la = [];
      wireAdj.set(a, la);
    }
    la.push(b);
    let lb = wireAdj.get(b);
    if (!lb) {
      lb = [];
      wireAdj.set(b, lb);
    }
    lb.push(a);
  };

  for (const e of electricalEdges) {
    link(eKey(e.from.componentId, e.from.port), eKey(e.to.componentId, e.to.port));
  }
  for (const c of normDoc.components) {
    if (c.type === 'electrical_junction') {
      const ports = ['1', '2', '3', '4'];
      for (let i = 0; i < ports.length; i++) {
        for (let j = i + 1; j < ports.length; j++) {
          link(eKey(c.id, ports[i]), eKey(c.id, ports[j]));
        }
      }
    }
  }

  return {
    components: normDoc.components,
    rails24: normDoc.components.filter((c) => c.type === 'power_24v'),
    rails0: normDoc.components.filter((c) => c.type === 'power_0v'),
    wireAdj,
    relays: normDoc.components.filter((c) => c.type === 'relay_coil'),
    timersOn: normDoc.components.filter((c) => c.type === 'timer_relay_on_delay'),
    timersOff: normDoc.components.filter((c) => c.type === 'timer_relay_off_delay'),
    counters: normDoc.components.filter((c) => c.type === 'electrical_counter'),
    solenoids: normDoc.components.filter((c) => c.type === 'valve_solenoid'),
    lamps: normDoc.components.filter((c) => c.type === 'indicator_lamp'),
    contacts: normDoc.components.filter(
      (c) =>
        c.type === 'pushbutton_no' ||
        c.type === 'pushbutton_nc' ||
        c.type === 'pushbutton_changeover' ||
        c.type === 'switch_detent_no' ||
        c.type === 'switch_detent_nc' ||
        c.type === 'switch_detent_changeover' ||
        c.type === 'pressure_converter_pe' ||
        c.type === 'limit_switch_no' ||
        c.type === 'limit_switch_nc' ||
        c.type === 'proximity_switch_magnetic' ||
        c.type === 'relay_contact_no' ||
        c.type === 'relay_contact_nc' ||
        c.type === 'relay_contact_changeover',
    ),
  };
}

export interface ElectricalTickInput {
  topology: ElectricalStaticTopology;
  state: ElectricalState;
  stepMs: number;
  tick: number;
  timeMs: number;
  activeSensorLabels: Set<string>;
  heldInputs: Set<string>;
  justPressedInputs: Set<string>;
}

export interface ElectricalTickOutput {
  diagnostics: SimDiagnostic[];
  chatterAborted: boolean;
  shortCircuitAborted: boolean;
}

export function stepElectricalSolver(input: ElectricalTickInput): ElectricalTickOutput {
  const { topology, state, stepMs, tick, timeMs, activeSensorLabels, heldInputs, justPressedInputs } = input;
  const diagnostics: SimDiagnostic[] = [];

  if (topology.rails24.length === 0 && topology.rails0.length === 0) {
    return { diagnostics, chatterAborted: false, shortCircuitAborted: false };
  }

  for (const c of topology.contacts) {
    if (
      c.type === 'switch_detent_no' ||
      c.type === 'switch_detent_nc' ||
      c.type === 'switch_detent_changeover' ||
      ((c.type === 'pushbutton_no' || c.type === 'pushbutton_nc') && c.params.detent === true)
    ) {
      const lbl = c.label ?? c.id;
      if (justPressedInputs.has(lbl) || justPressedInputs.has(c.id)) {
        state.detentLatched[c.id] = !state.detentLatched[c.id];
      }
    }
  }

  const isCoilLabelActive = (lbl: string | undefined): boolean =>
    Boolean(lbl && hasOwn(state.coilOutputsByLabel, lbl) && state.coilOutputsByLabel[lbl]);

  const evaluateClosedEdges = (): Array<[string, string]> => {
    const edges: Array<[string, string]> = [];
    for (const c of topology.contacts) {
      const lbl = c.label ?? c.id;
      if (c.type === 'pushbutton_no') {
        const pressed = c.params.detent === true ? Boolean(state.detentLatched[c.id]) : heldInputs.has(lbl) || heldInputs.has(c.id);
        if (pressed) edges.push([eKey(c.id, '13'), eKey(c.id, '14')]);
      } else if (c.type === 'pushbutton_nc') {
        const pressed = c.params.detent === true ? Boolean(state.detentLatched[c.id]) : heldInputs.has(lbl) || heldInputs.has(c.id);
        if (!pressed) edges.push([eKey(c.id, '11'), eKey(c.id, '12')]);
      } else if (c.type === 'switch_detent_no') {
        if (state.detentLatched[c.id]) edges.push([eKey(c.id, '3'), eKey(c.id, '4')]);
      } else if (c.type === 'switch_detent_nc') {
        if (!state.detentLatched[c.id]) edges.push([eKey(c.id, '1'), eKey(c.id, '2')]);
      } else if (c.type === 'switch_detent_changeover') {
        if (state.detentLatched[c.id]) {
          edges.push([eKey(c.id, '1'), eKey(c.id, '4')]);
        } else {
          edges.push([eKey(c.id, '1'), eKey(c.id, '2')]);
        }
      } else if (c.type === 'pushbutton_changeover') {
        const pressed = heldInputs.has(lbl) || heldInputs.has(c.id);
        if (pressed) {
          edges.push([eKey(c.id, '1'), eKey(c.id, '4')]);
        } else {
          edges.push([eKey(c.id, '1'), eKey(c.id, '2')]);
        }
      } else if (c.type === 'limit_switch_no') {
        if (activeSensorLabels.has(lbl)) edges.push([eKey(c.id, '13'), eKey(c.id, '14')]);
      } else if (c.type === 'pressure_converter_pe') {
        if (c.label && activeSensorLabels.has(c.label)) edges.push([eKey(c.id, '1'), eKey(c.id, '3')]);
      } else if (c.type === 'limit_switch_nc') {
        if (!activeSensorLabels.has(lbl)) edges.push([eKey(c.id, '11'), eKey(c.id, '12')]);
      } else if (c.type === 'proximity_switch_magnetic') {
        const active = activeSensorLabels.has(lbl);
        const isClosed = c.params.normalState === 'NC' ? !active : active;
        if (isClosed) edges.push([eKey(c.id, '13'), eKey(c.id, '14')]);
      } else if (c.type === 'relay_contact_no') {
        if (c.label && (isCoilLabelActive(c.label) || activeSensorLabels.has(c.label))) {
          edges.push([eKey(c.id, '13'), eKey(c.id, '14')]);
        }
      } else if (c.type === 'relay_contact_nc') {
        if (!c.label || (!isCoilLabelActive(c.label) && !activeSensorLabels.has(c.label))) {
          edges.push([eKey(c.id, '11'), eKey(c.id, '12')]);
        }
      } else if (c.type === 'relay_contact_changeover') {
        const active = Boolean(c.label && (isCoilLabelActive(c.label) || activeSensorLabels.has(c.label)));
        if (active) {
          edges.push([eKey(c.id, '11'), eKey(c.id, '14')]);
        } else {
          edges.push([eKey(c.id, '11'), eKey(c.id, '12')]);
        }
      }
    }
    return edges;
  };

  const bfsReach = (seeds: string[], closedEdges: Array<[string, string]>): Set<string> => {
    const dynAdj = new Map<string, string[]>();
    for (const [a, b] of closedEdges) {
      let la = dynAdj.get(a);
      if (!la) {
        la = [];
        dynAdj.set(a, la);
      }
      la.push(b);
      let lb = dynAdj.get(b);
      if (!lb) {
        lb = [];
        dynAdj.set(b, lb);
      }
      lb.push(a);
    }

    const visited = new Set<string>(seeds);
    const q = [...seeds];
    while (q.length > 0) {
      const u = q.shift()!;
      for (const v of topology.wireAdj.get(u) ?? []) {
        if (!visited.has(v)) {
          visited.add(v);
          q.push(v);
        }
      }
      for (const v of dynAdj.get(u) ?? []) {
        if (!visited.has(v)) {
          visited.add(v);
          q.push(v);
        }
      }
    }
    return visited;
  };

  const seeds24 = topology.rails24.map((r) => eKey(r.id, 'OUT'));
  const seeds0 = topology.rails0.map((r) => eKey(r.id, 'IN'));

  const solveLadderFixedPoint = (): {
    reach24: Set<string>;
    reach0: Set<string>;
    chatterAborted: boolean;
    shortCircuitAborted: boolean;
  } => {
    const stateHistory = new Set<string>();
    const MAX_ITER = 16;

    for (let iter = 0; iter < MAX_ITER; iter++) {
      const closed = evaluateClosedEdges();
      const reach24 = bfsReach(seeds24, closed);
      const reach0 = bfsReach(seeds0, closed);

      if (seeds0.some((s) => reach24.has(s))) {
        diagnostics.push({
          severity: 'error',
          category: 'ElectricalRuleViolation',
          code: 'LIVE_SHORT_CIRCUIT',
          tick,
          timeMs,
          message: `Live 24V -> 0V short-circuit path closed at t=${timeMs}ms!`,
          offendingIds: [...topology.rails24.map((r) => r.id), ...topology.rails0.map((r) => r.id)],
          suggestedFix: 'Ensure every branch from 24V to 0V passes through a coil, solenoid, or indicator lamp.',
        });
        return { reach24, reach0, chatterAborted: false, shortCircuitAborted: true };
      }

      let changed = false;
      for (const r of topology.relays) {
        const powered =
          (reach24.has(eKey(r.id, 'A1')) && reach0.has(eKey(r.id, 'A2'))) ||
          (reach24.has(eKey(r.id, 'A2')) && reach0.has(eKey(r.id, 'A1')));
        if (state.relayCoilById[r.id] !== powered) {
          state.relayCoilById[r.id] = powered;
          if (r.label) state.coilOutputsByLabel[r.label] = powered;
          changed = true;
        }
      }

      for (const s of topology.solenoids) {
        const powered =
          (reach24.has(eKey(s.id, 'A1')) && reach0.has(eKey(s.id, 'A2'))) ||
          (reach24.has(eKey(s.id, 'A2')) && reach0.has(eKey(s.id, 'A1')));
        state.solenoidsById[s.id] = powered;
        if (s.label) state.solenoidsByLabel[s.label] = powered;
      }

      for (const l of topology.lamps) {
        state.lampsById[l.id] =
          (reach24.has(eKey(l.id, 'X1')) && reach0.has(eKey(l.id, 'X2'))) ||
          (reach24.has(eKey(l.id, 'X2')) && reach0.has(eKey(l.id, 'X1')));
      }

      if (!changed) {
        return { reach24, reach0, chatterAborted: false, shortCircuitAborted: false };
      }

      const sig = topology.relays.map((r) => (state.relayCoilById[r.id] ? '1' : '0')).join('');
      if (stateHistory.has(sig)) {
        diagnostics.push({
          severity: 'error',
          category: 'ElectricalRuleViolation',
          code: 'RELAY_OSCILLATION_CHATTER',
          tick,
          timeMs,
          message: `Electrical relay oscillation / chatter detected at t=${timeMs}ms (a relay coil is opening its own supply in a zero-delay loop).`,
          offendingIds: topology.relays.filter((r) => state.relayCoilById[r.id]).map((r) => r.id),
          suggestedFix: 'Break the direct self-interrupting NC feedback path or insert a time delay.',
        });
        return { reach24, reach0, chatterAborted: true, shortCircuitAborted: false };
      }
      stateHistory.add(sig);
    }

    const closed = evaluateClosedEdges();
    return {
      reach24: bfsReach(seeds24, closed),
      reach0: bfsReach(seeds0, closed),
      chatterAborted: false,
      shortCircuitAborted: false,
    };
  };

  let solved = solveLadderFixedPoint();
  if (solved.chatterAborted || solved.shortCircuitAborted) {
    return {
      diagnostics,
      chatterAborted: solved.chatterAborted,
      shortCircuitAborted: solved.shortCircuitAborted,
    };
  }

  let timerOrCounterFlipped = false;

  // On-delay timers (TON): rising-edge tick arms timerWasPowered without prematurely firing at 0ms
  for (const t of topology.timersOn) {
    const delayMs = typeof t.params.delayMs === 'number' ? t.params.delayMs : 1000;
    const powered =
      (solved.reach24.has(eKey(t.id, 'A1')) && solved.reach0.has(eKey(t.id, 'A2'))) ||
      (solved.reach24.has(eKey(t.id, 'A2')) && solved.reach0.has(eKey(t.id, 'A1')));
    state.relayCoilById[t.id] = powered;
    const wasPowered = Boolean(state.timerWasPowered[t.id]);
    state.timerWasPowered[t.id] = powered;

    if (powered) {
      if (wasPowered) {
        state.timerElapsedMs[t.id] = Math.min(delayMs + 5000, (state.timerElapsedMs[t.id] ?? 0) + stepMs);
      } else {
        // First tick coil becomes powered: elapsed starts at 0 so delayMs is honored accurately
        state.timerElapsedMs[t.id] = state.timerElapsedMs[t.id] ?? 0;
      }
    } else {
      state.timerElapsedMs[t.id] = 0;
    }

    const nextOut = powered && (state.timerElapsedMs[t.id] ?? 0) >= delayMs;
    if (t.label && isCoilLabelActive(t.label) !== nextOut) {
      state.coilOutputsByLabel[t.label] = nextOut;
      timerOrCounterFlipped = true;
    }
  }

  // Off-delay timers (TOFF): output turns on immediately when powered; counts down after drop
  for (const t of topology.timersOff) {
    const delayMs = typeof t.params.delayMs === 'number' ? t.params.delayMs : 1000;
    const powered =
      (solved.reach24.has(eKey(t.id, 'A1')) && solved.reach0.has(eKey(t.id, 'A2'))) ||
      (solved.reach24.has(eKey(t.id, 'A2')) && solved.reach0.has(eKey(t.id, 'A1')));
    state.relayCoilById[t.id] = powered;
    const wasPowered = Boolean(state.timerWasPowered[t.id]);
    state.timerWasPowered[t.id] = powered;

    if (powered) {
      state.offDelayRemainingMs[t.id] = delayMs;
    } else if (wasPowered) {
      // Falling-edge tick keeps full delayMs remaining before decrementing on subsequent ticks
      state.offDelayRemainingMs[t.id] = delayMs;
    } else {
      state.offDelayRemainingMs[t.id] = Math.max(0, (state.offDelayRemainingMs[t.id] ?? 0) - stepMs);
    }

    const nextOut = powered || (state.offDelayRemainingMs[t.id] ?? 0) > 0;
    if (t.label && isCoilLabelActive(t.label) !== nextOut) {
      state.coilOutputsByLabel[t.label] = nextOut;
      timerOrCounterFlipped = true;
    }
  }

  // Preset up/down counters
  for (const cnt of topology.counters) {
    const preset = typeof cnt.params.presetCount === 'number' ? Math.max(1, Math.round(cnt.params.presetCount)) : 3;
    const pulse =
      (solved.reach24.has(eKey(cnt.id, 'A1')) && solved.reach0.has(eKey(cnt.id, 'A2'))) ||
      (solved.reach24.has(eKey(cnt.id, 'A2')) && solved.reach0.has(eKey(cnt.id, 'A1')));
    const reset =
      (solved.reach24.has(eKey(cnt.id, 'R1')) && solved.reach0.has(eKey(cnt.id, 'R2'))) ||
      (solved.reach24.has(eKey(cnt.id, 'R2')) && solved.reach0.has(eKey(cnt.id, 'R1')));
    state.relayCoilById[cnt.id] = pulse;

    const prevPulse = Boolean(state.counterPrevPulse[cnt.id]);
    if (reset) {
      state.counterCounts[cnt.id] = 0;
    } else if (pulse && !prevPulse) {
      state.counterCounts[cnt.id] = (state.counterCounts[cnt.id] ?? 0) + 1;
    }
    state.counterPrevPulse[cnt.id] = pulse;

    const nextOut = (state.counterCounts[cnt.id] ?? 0) >= preset;
    if (cnt.label && isCoilLabelActive(cnt.label) !== nextOut) {
      state.coilOutputsByLabel[cnt.label] = nextOut;
      timerOrCounterFlipped = true;
    }
  }

  if (timerOrCounterFlipped) {
    solved = solveLadderFixedPoint();
    if (solved.chatterAborted || solved.shortCircuitAborted) {
      return {
        diagnostics,
        chatterAborted: solved.chatterAborted,
        shortCircuitAborted: solved.shortCircuitAborted,
      };
    }
  }

  return { diagnostics, chatterAborted: false, shortCircuitAborted: false };
}
