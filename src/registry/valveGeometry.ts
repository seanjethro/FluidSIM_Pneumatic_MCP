/**
 * Single Source of Truth (SSOT) for dynamic Festo FluidSIM 4.5 directional valve
 * bounding boxes, actuation wing widths, gate positions, col7 flip offsets, and
 * OFFSET_* values (Level 1 — strictly depends only on `core/`).
 *
 * Verified empirically across all 31 distinct WV_* configurations in 473 official
 * FluidSIM-P 4.5 `.ct` and `sym/*.ct` files (`cv2`, `cv3`, `cv4`, `me1`, `pn3`,
 * `el1`, `el3`, `el5`, `el6`, `el7`, `demo_01..04`, `TP202_12l`, `Grafcet18`).
 */

import type { ComponentNode, ValveActuationSide } from '../core/circuit';
import type { PortNormal, PortRole } from '../core/catalog';
import { FS_UNIT_PER_MM } from '../core/d4Transform';

export type FluidSimValveClass = 'WV_2' | 'WV_3' | 'WV_4' | 'WV_5';

export interface ValveGateGeometry {
  gateIndex: number;
  portName: string;
  connClass: 'PConnection';
  role: PortRole;
  offsetMm: { x: number; y: number };
  normal: PortNormal;
}

export interface ValveGeometry {
  cls: FluidSimValveClass;
  is53: boolean;
  boxW: 8 | 12;
  numBoxes: 2 | 3;
  leftWingMm: 0 | 6 | 12;
  rightWingMm: 0 | 6 | 12;
  widthMm: number;
  heightMm: 12;
  bodyStartXMm: number;
  restBoxXMm: number;
  isInitialLeft: boolean;
  flipOffset: number;
  leftOffsetInt: number;
  stepInt: -24 | -36;
  leftUeMm: { x: number; y: number };
  rightUeMm: { x: number; y: number };
  gates: readonly ValveGateGeometry[];
}

const DIRECTIONAL_VALVE_TYPES = new Set([
  'valve_2_2',
  'valve_3_2',
  'valve_4_2',
  'valve_5_2',
  'valve_5_3',
]);

export function isDirectionalValveType(type: string): boolean {
  return DIRECTIONAL_VALVE_TYPES.has(type);
}

function hasVisibleActuation(side: ValveActuationSide | undefined): boolean {
  return Boolean(side && side.type !== 'none');
}

function sideWingWidthMm(side: ValveActuationSide | undefined, is53: boolean): 0 | 6 | 12 {
  if (side?.type === 'solenoid' && side.internalPilot) {
    return 12;
  }
  if (hasVisibleActuation(side) || is53) {
    return 6;
  }
  return 0;
}

/**
 * Computes exact FluidSIM 4.5 dynamic valve geometry for `WV_2`, `WV_3`, `WV_4`, `WV_5`.
 */
export function computeValveGeometry(comp: ComponentNode): ValveGeometry {
  const is53 = comp.type === 'valve_5_3';
  const is5Way = comp.type === 'valve_5_2' || is53;
  const boxW: 8 | 12 = is5Way ? 12 : 8;
  const numBoxes: 2 | 3 = is53 ? 3 : 2;

  const leftWingMm = sideWingWidthMm(comp.leftActuation, is53);
  const rightWingMm = sideWingWidthMm(comp.rightActuation, is53);
  const widthMm = leftWingMm + numBoxes * boxW + rightWingMm;
  const heightMm = 12;

  const initialState = String(comp.params.initialState ?? 'right').toLowerCase();
  const isInitialLeft = !is53 && initialState === 'left';
  const restBoxXMm = isInitialLeft ? leftWingMm : leftWingMm + boxW;

  const flipOffset = isInitialLeft
    ? boxW === 12
      ? 12288 - FS_UNIT_PER_MM * leftWingMm
      : 24576 - FS_UNIT_PER_MM * leftWingMm
    : boxW === 12
      ? -12288 - FS_UNIT_PER_MM * leftWingMm
      : -FS_UNIT_PER_MM * leftWingMm;

  const leftOffsetInt = 24 - 3 * leftWingMm;
  const stepInt: -24 | -36 = boxW === 12 ? -36 : -24;

  let cls: FluidSimValveClass;
  let gates: ValveGateGeometry[];

  switch (comp.type) {
    case 'valve_2_2':
      cls = 'WV_2';
      gates = [
        { gateIndex: 1, portName: '2', connClass: 'PConnection', role: 'working', offsetMm: { x: restBoxXMm + 4, y: 0 }, normal: 'N' },
        { gateIndex: 2, portName: '1', connClass: 'PConnection', role: 'supply', offsetMm: { x: restBoxXMm + 4, y: 12 }, normal: 'S' },
        { gateIndex: 3, portName: '12', connClass: 'PConnection', role: 'pilot', offsetMm: { x: 0, y: 8 }, normal: 'W' },
        { gateIndex: 4, portName: '10', connClass: 'PConnection', role: 'pilot', offsetMm: { x: widthMm, y: 8 }, normal: 'E' },
      ];
      break;
    case 'valve_3_2':
      cls = 'WV_3';
      gates = [
        { gateIndex: 1, portName: '2', connClass: 'PConnection', role: 'working', offsetMm: { x: restBoxXMm + 2, y: 0 }, normal: 'N' },
        { gateIndex: 2, portName: '1', connClass: 'PConnection', role: 'supply', offsetMm: { x: restBoxXMm + 2, y: 12 }, normal: 'S' },
        { gateIndex: 3, portName: '3', connClass: 'PConnection', role: 'exhaust', offsetMm: { x: restBoxXMm + 6, y: 12 }, normal: 'S' },
        { gateIndex: 4, portName: '12', connClass: 'PConnection', role: 'pilot', offsetMm: { x: 0, y: 8 }, normal: 'W' },
        { gateIndex: 5, portName: '10', connClass: 'PConnection', role: 'pilot', offsetMm: { x: widthMm, y: 8 }, normal: 'E' },
      ];
      break;
    case 'valve_4_2':
      cls = 'WV_4';
      gates = [
        { gateIndex: 1, portName: '4', connClass: 'PConnection', role: 'working', offsetMm: { x: restBoxXMm + 2, y: 0 }, normal: 'N' },
        { gateIndex: 2, portName: '2', connClass: 'PConnection', role: 'working', offsetMm: { x: restBoxXMm + 6, y: 0 }, normal: 'N' },
        { gateIndex: 3, portName: '1', connClass: 'PConnection', role: 'supply', offsetMm: { x: restBoxXMm + 2, y: 12 }, normal: 'S' },
        { gateIndex: 4, portName: '3', connClass: 'PConnection', role: 'exhaust', offsetMm: { x: restBoxXMm + 6, y: 12 }, normal: 'S' },
        { gateIndex: 5, portName: '14', connClass: 'PConnection', role: 'pilot', offsetMm: { x: 0, y: 8 }, normal: 'W' },
        { gateIndex: 6, portName: '12', connClass: 'PConnection', role: 'pilot', offsetMm: { x: widthMm, y: 8 }, normal: 'E' },
      ];
      break;
    case 'valve_5_3':
    case 'valve_5_2':
    default:
      cls = 'WV_5';
      gates = [
        { gateIndex: 1, portName: '4', connClass: 'PConnection', role: 'working', offsetMm: { x: restBoxXMm + 2, y: 0 }, normal: 'N' },
        { gateIndex: 2, portName: '2', connClass: 'PConnection', role: 'working', offsetMm: { x: restBoxXMm + 10, y: 0 }, normal: 'N' },
        { gateIndex: 3, portName: '5', connClass: 'PConnection', role: 'exhaust', offsetMm: { x: restBoxXMm + 2, y: 12 }, normal: 'S' },
        { gateIndex: 4, portName: '1', connClass: 'PConnection', role: 'supply', offsetMm: { x: restBoxXMm + 6, y: 12 }, normal: 'S' },
        { gateIndex: 5, portName: '3', connClass: 'PConnection', role: 'exhaust', offsetMm: { x: restBoxXMm + 10, y: 12 }, normal: 'S' },
        { gateIndex: 6, portName: '14', connClass: 'PConnection', role: 'pilot', offsetMm: { x: 0, y: 8 }, normal: 'W' },
        { gateIndex: 7, portName: '12', connClass: 'PConnection', role: 'pilot', offsetMm: { x: widthMm, y: 8 }, normal: 'E' },
      ];
      break;
  }

  return {
    cls,
    is53,
    boxW,
    numBoxes,
    leftWingMm,
    rightWingMm,
    widthMm,
    heightMm,
    bodyStartXMm: leftWingMm,
    restBoxXMm,
    isInitialLeft,
    flipOffset,
    leftOffsetInt,
    stepInt,
    leftUeMm: { x: 0, y: 8 },
    rightUeMm: { x: widthMm, y: 8 },
    gates,
  };
}
