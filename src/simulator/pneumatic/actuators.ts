import { clamp, pKey } from './topology';
import type { NetworkSolveResult } from './flowNetwork';
import type { PneumaticMotionEvent, PneumaticState, PneumaticStaticTopology } from './types';
import type { SimDiagnostic } from '../../core/simulation';

const NOMINAL_MAX_SPEED_MM_S = 240;
const NOMINAL_MAX_SWIVEL_DEG_S = 360;

export function evaluateCylinderMarkers(
  topology: PneumaticStaticTopology,
  state: PneumaticState,
  tick: number,
  timeMs: number,
  events: PneumaticMotionEvent[],
  emitEvents: boolean,
): void {
  state.activeSensorLabels.clear();

  for (const c of topology.cylinders) {
    const cs = state.cylinders[c.id];
    if (!cs) continue;

    const dir: 'extending' | 'retracting' | 'idle' =
      cs.velocityMmPerS > 0.5
        ? 'extending'
        : cs.velocityMmPerS < -0.5
          ? 'retracting'
          : 'idle';

    const prevSet = new Set(cs.activeMarkers);
    const nextMarkers: string[] = [];

    for (const m of c.distanceRule ?? []) {
      const tol = m.toleranceMm ?? 2;
      const winStart = m.beginMm !== undefined ? m.beginMm : m.positionMm - tol;
      const winEnd = m.endMm !== undefined ? m.endMm : m.positionMm + tol;
      state.sensorDirectionByLabel[m.label] = dir;
      if (cs.positionMm >= winStart - 0.5 && cs.positionMm <= winEnd + 0.5) {
        nextMarkers.push(m.label);
        state.activeSensorLabels.add(m.label);
        if (emitEvents && !prevSet.has(m.label)) {
          events.push({
            tick,
            timeMs,
            kind: 'sensor_triggered',
            componentId: c.id,
            label: m.label,
            detail: `Sensor ${m.label} triggered on ${c.id} at ${cs.positionMm.toFixed(1)}${cs.unit}`,
          });
        }
      }
    }
    cs.activeMarkers = nextMarkers;
  }
}

export function stepActuatorsAndMotors(
  topology: PneumaticStaticTopology,
  state: PneumaticState,
  net: NetworkSolveResult,
  stepMs: number,
  tick: number,
  timeMs: number,
  events: PneumaticMotionEvent[],
  diagnostics: SimDiagnostic[],
): void {
  const dt = stepMs / 1000;

  for (const c of topology.cylinders) {
    const cs = state.cylinders[c.id];
    if (!cs) continue;
    const isSwivel = c.type === 'swivel_drive';

    const boreMm = typeof c.params.pistonDiameterMm === 'number' ? c.params.pistonDiameterMm : 20;
    const rodMm = typeof c.params.rodDiameterMm === 'number' ? c.params.rodDiameterMm : 8;
    const areaCapMm2 = Math.PI * (boreMm / 2) * (boreMm / 2);
    const areaRodMm2 = Math.max(20, areaCapMm2 - Math.PI * (rodMm / 2) * (rodMm / 2));
    const extLoadN = typeof c.params.externalLoadN === 'number' ? c.params.externalLoadN : 0;
    const externalLoadNm = typeof c.params.externalLoadNm === 'number' ? c.params.externalLoadNm : 0;
    const ratedTorqueNm = typeof c.params.torqueNm === 'number' ? c.params.torqueNm : 5.0;
    const movingMassKg = typeof c.params.movingMassKg === 'number' ? Math.max(0, c.params.movingMassKg) : 0;
    const mountingAngleDeg = typeof c.params.mountingAngleDeg === 'number' ? c.params.mountingAngleDeg : 0;
    const staticFriction = typeof c.params.staticFriction === 'number' ? Math.max(0, c.params.staticFriction) : 0;
    const slidingFriction = typeof c.params.slidingFriction === 'number' ? Math.max(0, c.params.slidingFriction) : 0;
    const internalLeakage = typeof c.params.internalLeakageLMinMpa === 'number' ? Math.max(0, c.params.internalLeakageLMinMpa) : 0;
    const hasCushioning = c.params.cushioning === true;

    const pARaw = Math.max(0, net.getPortPressure(pKey(c.id, 'A')));
    const pBRaw =
      c.type === 'cylinder_single_acting' ? 0 : Math.max(0, net.getPortPressure(pKey(c.id, 'B')));

    const leakFrac = internalLeakage > 0 ? Math.min(0.65, internalLeakage * 0.03) : 0;
    const pA = pARaw * (1 - leakFrac) + pBRaw * leakFrac * 0.35;
    const pB = pBRaw * (1 - leakFrac) + pARaw * leakFrac * 0.35;

    const angleRad = (mountingAngleDeg * Math.PI) / 180;
    const gravityLoadN = movingMassKg > 0 ? movingMassKg * 9.81 * Math.sin(angleRad) : 0;
    const normalForceN = Math.max(
      15,
      movingMassKg * 9.81 * Math.abs(Math.cos(angleRad)) + Math.abs(extLoadN) * 0.25 + 15,
    );
    const isCurrentlyMoving = Math.abs(cs.velocityMmPerS) > 1;
    const frictionCoeff = isCurrentlyMoving ? slidingFriction : staticFriction;
    const frictionForceN = frictionCoeff > 0 ? frictionCoeff * normalForceN : 0;

    let netForceN = 0;
    let speedFactor = 1.0;
    let exhaustBlocked = false;
    const stallThreshold = isSwivel ? 0.05 : 5;

    const fillA = net.computeChamberFlowFactor(c.id, 'A', 'fill');
    const exhA = net.computeChamberFlowFactor(c.id, 'A', 'exhaust');
    const fillB =
      c.type === 'cylinder_single_acting'
        ? { factor: 0, hasExhaustPath: true }
        : net.computeChamberFlowFactor(c.id, 'B', 'fill');
    const exhB =
      c.type === 'cylinder_single_acting'
        ? { factor: 0, hasExhaustPath: true }
        : net.computeChamberFlowFactor(c.id, 'B', 'exhaust');

    const supA = net.canSupplyNodes.has(pKey(c.id, 'A'));
    const supB = c.type === 'cylinder_single_acting' ? false : net.canSupplyNodes.has(pKey(c.id, 'B'));

    if (c.type === 'cylinder_single_acting') {
      const springN = typeof c.params.springForceN === 'number' ? c.params.springForceN : 25;
      const rawDriveN = pA * 0.1 * areaCapMm2 - springN - extLoadN - gravityLoadN;
      netForceN =
        frictionForceN > 0
          ? Math.abs(rawDriveN) <= frictionForceN
            ? 0
            : rawDriveN - Math.sign(rawDriveN) * frictionForceN
          : rawDriveN;
      if (netForceN > 5) {
        speedFactor = fillA.factor;
      } else if (netForceN < -5) {
        if (!exhA.hasExhaustPath && !supA) exhaustBlocked = true;
        speedFactor = exhA.factor;
      }
    } else if (isSwivel) {
      const driveTorqueNm = ((pA - pB) / 6.0) * ratedTorqueNm;
      const rawTorqueNm = driveTorqueNm - externalLoadNm - gravityLoadN * 0.02;
      const frictionTorqueNm = frictionCoeff > 0 ? frictionCoeff * ratedTorqueNm * 0.15 : 0;
      netForceN =
        frictionTorqueNm > 0
          ? Math.abs(rawTorqueNm) <= frictionTorqueNm
            ? 0
            : rawTorqueNm - Math.sign(rawTorqueNm) * frictionTorqueNm
          : rawTorqueNm;
      if (netForceN > stallThreshold) {
        if (!exhB.hasExhaustPath && supA && !supB) exhaustBlocked = true;
        speedFactor = Math.min(fillA.factor, exhB.factor);
      } else if (netForceN < -stallThreshold) {
        if (!exhA.hasExhaustPath && supB && !supA) exhaustBlocked = true;
        speedFactor = Math.min(fillB.factor, exhA.factor);
      }
    } else {
      const rawDriveN = pA * 0.1 * areaCapMm2 - pB * 0.1 * areaRodMm2 - extLoadN - gravityLoadN;
      netForceN =
        frictionForceN > 0
          ? Math.abs(rawDriveN) <= frictionForceN
            ? 0
            : rawDriveN - Math.sign(rawDriveN) * frictionForceN
          : rawDriveN;

      if (netForceN > 5) {
        if (!exhB.hasExhaustPath && supA && !supB) exhaustBlocked = true;
        speedFactor = Math.min(fillA.factor, exhB.factor);
      } else if (netForceN < -5) {
        if (!exhA.hasExhaustPath && supB && !supA) exhaustBlocked = true;
        speedFactor = Math.min(fillB.factor, exhA.factor);
      }
    }

    let refForceN = isSwivel ? Math.max(0.1, ratedTorqueNm) : Math.max(50, 6.0 * 0.1 * areaCapMm2);
    let speedScale = 1.0;
    if (c.type === 'cylinder_single_acting' && netForceN < 0) {
      const springN = typeof c.params.springForceN === 'number' ? c.params.springForceN : 25;
      refForceN = Math.max(15, springN);
      speedScale = 0.7;
    }

    const wantsExtend = netForceN > stallThreshold && cs.positionMm < cs.strokeMm - 0.1;
    const wantsRetract = netForceN < -stallThreshold && cs.positionMm > 0.1;
    const blockedWhileMoving = exhaustBlocked && (wantsExtend || wantsRetract);

    if (blockedWhileMoving && !cs.exhaustBlockedReported) {
      cs.exhaustBlockedReported = true;
      diagnostics.push({
        severity: 'error',
        category: 'PneumaticRuleViolation',
        code: 'EXHAUST_BLOCKED',
        tick,
        timeMs,
        message: `Actuator ${c.id} (${cs.label}) stalled because opposite chamber exhaust is blocked at t=${timeMs}ms.`,
        offendingIds: [c.id],
        suggestedFix: 'Connect valve exhaust ports 3/5 through an exhaust_silencer to atmosphere.',
      });
    }

    const pBCheck = c.type === 'cylinder_single_acting' ? 0 : Math.max(0, net.getPortPressure(pKey(c.id, 'B')));
    const tryingExtend = pARaw >= 1.5 && pBCheck < 0.5 && cs.positionMm < cs.strokeMm - 0.1;
    const tryingRetract = pBCheck >= 1.5 && pARaw < 0.5 && cs.positionMm > 0.1;
    const hasResistanceFactor = isSwivel
      ? externalLoadNm > 0 || gravityLoadN !== 0 || frictionCoeff > 0 || leakFrac > 0
      : extLoadN > 0 || gravityLoadN !== 0 || frictionForceN > 0 || leakFrac > 0;
    const stalledByLoad =
      hasResistanceFactor &&
      ((tryingExtend && netForceN <= stallThreshold) || (tryingRetract && netForceN >= -stallThreshold));

    if (stalledByLoad && !cs.overloadStallReported) {
      cs.overloadStallReported = true;
      diagnostics.push({
        severity: 'error',
        category: 'PneumaticRuleViolation',
        code: 'ACTUATOR_STALLED_OVERLOAD',
        tick,
        timeMs,
        message: `Actuator ${c.id} (${cs.label}) stalled under overload/friction at t=${timeMs}ms (insufficient pneumatic ${isSwivel ? 'torque' : 'force'}).`,
        offendingIds: [c.id],
        suggestedFix: isSwivel
          ? 'Increase swivel_drive torqueNm, raise air_source pressureBar, or reduce externalLoadNm.'
          : 'Increase cylinder pistonDiameterMm, raise air_source pressureBar, or reduce load/friction.',
      });
    } else if (!stalledByLoad) {
      cs.overloadStallReported = false;
    }

    let velocity = 0;
    if (!exhaustBlocked && Math.abs(netForceN) > stallThreshold && speedFactor > 0) {
      const forceRatio = Math.min(1.5, Math.abs(netForceN) / refForceN);
      const maxSpeed = isSwivel ? NOMINAL_MAX_SWIVEL_DEG_S : NOMINAL_MAX_SPEED_MM_S;
      let targetVelocity = Math.sign(netForceN) * maxSpeed * speedScale * forceRatio * speedFactor;

      if (hasCushioning && cs.strokeMm > 0) {
        const cushionZone = cs.strokeMm * 0.1;
        const distToStop = targetVelocity > 0 ? cs.strokeMm - cs.positionMm : cs.positionMm;
        if (distToStop >= 0 && distToStop < cushionZone) {
          const damp = 0.35 + 0.65 * (distToStop / cushionZone);
          targetVelocity *= damp;
        }
      }

      if (movingMassKg > 0) {
        const tauSec = clamp(0.02 + movingMassKg * 0.004, 0.02, 0.25);
        const alpha = dt / (tauSec + dt);
        velocity = cs.velocityMmPerS + (targetVelocity - cs.velocityMmPerS) * alpha;
      } else {
        velocity = targetVelocity;
      }
    }

    const prevPos = cs.positionMm;
    const nextPos = clamp(prevPos + velocity * dt, 0, cs.strokeMm);
    const actualVel = (nextPos - prevPos) / dt;
    cs.positionMm = nextPos;
    cs.velocityMmPerS = actualVel;

    const motionState: 'idle' | 'extending' | 'retracting' =
      actualVel > 0.5 ? 'extending' : actualVel < -0.5 ? 'retracting' : 'idle';

    if (motionState === 'extending' && cs.lastMotionState !== 'extending') {
      events.push({
        tick,
        timeMs,
        kind: 'cylinder_start_extend',
        componentId: c.id,
        label: cs.label,
        detail: `${cs.label}+ started extending (${prevPos.toFixed(1)}${cs.unit})`,
      });
    } else if (motionState === 'retracting' && cs.lastMotionState !== 'retracting') {
      events.push({
        tick,
        timeMs,
        kind: 'cylinder_start_retract',
        componentId: c.id,
        label: cs.label,
        detail: `${cs.label}- started retracting (${prevPos.toFixed(1)}${cs.unit})`,
      });
    }
    cs.lastMotionState = motionState;

    if (nextPos >= cs.strokeMm - 0.1) {
      if (cs.lastEndReached !== 'extended') {
        cs.lastEndReached = 'extended';
        events.push({
          tick,
          timeMs,
          kind: 'cylinder_extended',
          componentId: c.id,
          label: cs.label,
          detail: `${cs.label}+ extended cleanly (${cs.strokeMm}${cs.unit})`,
        });
      }
    } else if (nextPos <= 0.1) {
      if (cs.lastEndReached !== 'retracted') {
        cs.lastEndReached = 'retracted';
        events.push({
          tick,
          timeMs,
          kind: 'cylinder_retracted',
          componentId: c.id,
          label: cs.label,
          detail: `${cs.label}- retracted cleanly (0${cs.unit})`,
        });
      }
    } else {
      cs.lastEndReached = 'mid';
    }
  }

  // Re-evaluate all distance rule sensors immediately after piston motion
  evaluateCylinderMarkers(topology, state, tick, timeMs, events, true);

  // Step pneumatic air motors (`air_motor` with ports 'A' and 'B')
  for (const m of topology.airMotors) {
    const ms = state.airMotors[m.id];
    if (!ms) continue;
    const pA = Math.max(0, net.getPortPressure(pKey(m.id, 'A')));
    const pB = Math.max(0, net.getPortPressure(pKey(m.id, 'B')));
    const bidirectional = m.params.bidirectional !== false;
    const disp = typeof m.params.displacementCm3 === 'number' && m.params.displacementCm3 > 0
      ? m.params.displacementCm3
      : 10;

    const exhB = net.computeChamberFlowFactor(m.id, 'B', 'exhaust');
    const exhA = net.computeChamberFlowFactor(m.id, 'A', 'exhaust');
    const diff = pA - pB;
    const nominalBaseRpm = (3000 * (10 / disp));

    if (diff > 0.3) {
      if (pB < 0.1 && !exhB.hasExhaustPath) {
        ms.rpm = 0;
        ms.direction = 'stopped';
        if (!ms.exhaustBlockedReported) {
          ms.exhaustBlockedReported = true;
          diagnostics.push({
            severity: 'error',
            category: 'PneumaticRuleViolation',
            code: 'EXHAUST_BLOCKED',
            tick,
            timeMs,
            message: `Air motor ${m.id} (${ms.label}) port B exhaust blocked at t=${timeMs}ms.`,
            offendingIds: [m.id],
            suggestedFix: 'Route air_motor port B exhaust cleanly through an exhaust_silencer.',
          });
        }
      } else {
        const flow = Math.min(
          net.computeChamberFlowFactor(m.id, 'A', 'fill').factor,
          exhB.factor > 0 ? exhB.factor : 1.0,
        );
        ms.rpm = Math.round(nominalBaseRpm * (diff / 6.0) * flow);
        ms.direction = ms.rpm > 0 ? 'cw' : 'stopped';
      }
    } else if (diff < -0.3 && bidirectional) {
      if (pA < 0.1 && !exhA.hasExhaustPath) {
        ms.rpm = 0;
        ms.direction = 'stopped';
        if (!ms.exhaustBlockedReported) {
          ms.exhaustBlockedReported = true;
          diagnostics.push({
            severity: 'error',
            category: 'PneumaticRuleViolation',
            code: 'EXHAUST_BLOCKED',
            tick,
            timeMs,
            message: `Air motor ${m.id} (${ms.label}) port A exhaust blocked at t=${timeMs}ms.`,
            offendingIds: [m.id],
            suggestedFix: 'Route air_motor port A exhaust cleanly through an exhaust_silencer.',
          });
        }
      } else {
        const flow = Math.min(
          net.computeChamberFlowFactor(m.id, 'B', 'fill').factor,
          exhA.factor > 0 ? exhA.factor : 1.0,
        );
        ms.rpm = Math.round(nominalBaseRpm * (Math.abs(diff) / 6.0) * flow);
        ms.direction = ms.rpm > 0 ? 'ccw' : 'stopped';
      }
    } else {
      ms.rpm = 0;
      ms.direction = 'stopped';
    }
  }
}
