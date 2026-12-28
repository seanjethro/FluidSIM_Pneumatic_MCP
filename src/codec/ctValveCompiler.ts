/**
 * Authentic FluidSIM Pneumatics 4.5 Configurable Valve Compiler (WV_2, WV_3, WV_4, WV_5) (Level 5).
 *
 * Uses 0-based object declaration indices in `verifyCtValveSolverInvariants`
 * (matching FluidSIM `gate<N> # <parentIdx> <childIdx>` and `CON` indices), and handles
 * both canonical `'exhaust'` and legacy `'exhausted'` `valve_5_3.centerType`.
 */

import type { ComponentNode, ValveActuationSide } from '../core/circuit';
import type { SymPrimitive } from '../core/d4Transform';
import { computeValveGeometry, type FluidSimValveClass } from '../registry/valveGeometry';
import { getNumberProp, parseCtBodyAst } from './ctAst';

export type { FluidSimValveClass };

export interface CompiledValveSpec {
  cls: FluidSimValveClass;
  flipOffset: number;
  gdiFlags: number;
  bodyCount: 2 | 3;
  cvId: string;
  props: string[];
  symPrimitives: SymPrimitive[];
  conDescrProps: string[];
}

export interface ValveSolverInvariantReport {
  ok: boolean;
  checkedValves: number;
  checkedJunctions: number;
  valveErrors: Array<{ cls: string; objId: number; reason: string }>;
  junctionErrors: Array<{ cls: string; objId: number; gateCount: number; reason: string }>;
}

interface EncodedActuationSide {
  spring: boolean;
  pneuSpring: boolean;
  maCode: string;
  meCode: string;
  elPnCode: string;
  internalPilot: boolean;
  cvSpringBit: '0' | '1';
  cvMaTok: string;
  cvMeTok: string;
  cvElPnTok: string;
}

function encodeSide(
  side: ValveActuationSide | undefined,
  isLeft: boolean,
  defaultSpring = false,
): EncodedActuationSide {
  const prefix = isLeft ? 'AL' : 'AR';
  const none = isLeft ? 'ALN' : 'ARN';

  let spring = false;
  let pneuSpring = false;
  let maCode = none;
  let meCode = none;
  let elPnCode = none;
  let internalPilot = false;

  if (side) {
    switch (side.type) {
      case 'spring':
        spring = true;
        break;
      case 'pneumatic_spring':
        pneuSpring = true;
        if (side.springReturn === true) spring = true;
        break;
      case 'pushbutton':
        maCode = `${prefix}_MA5`;
        break;
      case 'detent':
        maCode = `${prefix}_MA4F`;
        break;
      case 'roller':
        meCode = `${prefix}_ME2`;
        break;
      case 'idle_return_roller':
        meCode = `${prefix}_ME3`;
        break;
      case 'pneumatic_pilot':
        elPnCode = `${prefix}_PE2`;
        break;
      case 'solenoid':
        elPnCode = `${prefix}_PE1`;
        if (side.internalPilot) internalPilot = true;
        break;
      case 'none':
      default:
        break;
    }

    if (side.manualOverride && maCode === none) {
      maCode = `${prefix}_MA1`;
    }
    if (side.springReturn === true || (defaultSpring && side.springReturn !== false)) {
      spring = true;
    }
  } else if (defaultSpring) {
    spring = true;
  }

  const stripPrefix = (code: string): string => {
    if (code === none) return 'N';
    return code.slice(2);
  };

  return {
    spring,
    pneuSpring,
    maCode,
    meCode,
    elPnCode,
    internalPilot,
    cvSpringBit: spring ? '1' : '0',
    cvMaTok: stripPrefix(maCode),
    cvMeTok: stripPrefix(meCode),
    cvElPnTok: stripPrefix(elPnCode),
  };
}

function getValveBodyCodes(comp: ComponentNode): {
  cls: FluidSimValveClass;
  description: string;
  bodyCount: 2 | 3;
  flipOffset: number;
  gdiFlags: number;
  leftState: string;
  rightState: string;
  midState?: string;
  leftBodyCv: string;
  rightBodyCv: string;
  midBodyCv?: string;
  offsets: string[];
  conDescrCount: number;
} {
  const vg = computeValveGeometry(comp);
  const isNormallyOpen =
    comp.params.normallyOpen === true || String(comp.params.normalState ?? '').toUpperCase() === 'NO';
  const leftOff = vg.leftOffsetInt;
  const midOff = vg.leftOffsetInt + vg.stepInt;
  const rightOff = vg.leftOffsetInt + 2 * vg.stepInt;

  switch (comp.type) {
    case 'valve_2_2': {
      const leftCode = isNormallyOpen ? 'C2B' : 'C2O';
      const rightCode = isNormallyOpen ? 'C2O' : 'C2B';
      return {
        cls: 'WV_2',
        description: '2/n Way Valve',
        bodyCount: 2,
        flipOffset: vg.flipOffset,
        gdiFlags: 1617923,
        leftState: `(1\t${leftCode})`,
        rightState: `(2\t${rightCode})`,
        leftBodyCv: leftCode.slice(1),
        rightBodyCv: rightCode.slice(1),
        offsets: [
          ' S OFFSET_(2tC4C) I 0',
          ` S OFFSET_(2t${rightCode}) I ${midOff}`,
          ' S OFFSET_(1tC4P) I 24',
          ` S OFFSET_(1t${leftCode}) I ${leftOff}`,
        ],
        conDescrCount: 8,
      };
    }
    case 'valve_3_2': {
      const leftCode = isNormallyOpen ? 'C3C' : 'C3P';
      const rightCode = isNormallyOpen ? 'C3P' : 'C3C';
      return {
        cls: 'WV_3',
        description: '3/n Way Valve',
        bodyCount: 2,
        flipOffset: vg.flipOffset,
        gdiFlags: 1617923,
        leftState: `(1\t${leftCode})`,
        rightState: `(2\t${rightCode})`,
        leftBodyCv: leftCode.slice(1),
        rightBodyCv: rightCode.slice(1),
        offsets: [
          ' S OFFSET_(2tC4C) I 0',
          ` S OFFSET_(2t${rightCode}) I ${midOff}`,
          ' S OFFSET_(1tC4P) I 24',
          ` S OFFSET_(1t${leftCode}) I ${leftOff}`,
        ],
        conDescrCount: 9,
      };
    }
    case 'valve_4_2':
      return {
        cls: 'WV_4',
        description: '4/n Way Valve',
        bodyCount: 2,
        flipOffset: vg.flipOffset,
        gdiFlags: 3102723,
        leftState: '(1\tC4CP)',
        rightState: '(2\tC4PC)',
        leftBodyCv: '4CP',
        rightBodyCv: '4PC',
        offsets: [
          ` S OFFSET_(1tC4CP) I ${leftOff}`,
          ` S OFFSET_(2tC4PC) I ${midOff}`,
          ' S OFFSET_(2tC4C) I 0',
          ' S OFFSET_(1tC4P) I 24',
        ],
        conDescrCount: 10,
      };
    case 'valve_5_3': {
      const centerType = String(comp.params.centerType ?? 'closed').toLowerCase();
      const midCode =
        centerType === 'exhaust' || centerType === 'exhausted' || centerType === 'open_exhaust'
          ? 'C5E'
          : centerType === 'pressurized'
            ? 'C5P'
            : 'C5B';
      return {
        cls: 'WV_5',
        description: '5/n Way Valve',
        bodyCount: 3,
        flipOffset: vg.flipOffset,
        gdiFlags: 3102723,
        leftState: '(1\tC5CPB)',
        midState: `(2\t${midCode})`,
        rightState: '(3\tC5PCB)',
        leftBodyCv: '5CPB',
        midBodyCv: midCode.slice(1),
        rightBodyCv: '5PCB',
        offsets: [
          ` S OFFSET_(1tC5CPB) I ${leftOff}`,
          ` S OFFSET_(2t${midCode}) I ${midOff}`,
          ` S OFFSET_(3tC5PCB) I ${rightOff}`,
          ' S OFFSET_(2tC4C) I 0',
          ' S OFFSET_(1tC4P) I 24',
        ],
        conDescrCount: 11,
      };
    }
    case 'valve_5_2':
    default:
      return {
        cls: 'WV_5',
        description: '5/n Way Valve',
        bodyCount: 2,
        flipOffset: vg.flipOffset,
        gdiFlags: 3102723,
        leftState: '(1\tC5CPB)',
        rightState: '(2\tC5PCB)',
        leftBodyCv: '5CPB',
        rightBodyCv: '5PCB',
        offsets: [
          ` S OFFSET_(1tC5CPB) I ${leftOff}`,
          ` S OFFSET_(2tC5PCB) I ${midOff}`,
          ' S OFFSET_(2tC4C) I 0',
          ' S OFFSET_(1tC4P) I 24',
        ],
        conDescrCount: 11,
      };
  }
}

export function buildValveSymPrimitives(comp: ComponentNode): SymPrimitive[] {
  const vg = computeValveGeometry(comp);
  const { is53, boxW, numBoxes, bodyStartXMm: bx0 } = vg;
  const totalBoxesW = boxW * numBoxes;
  const by0 = 2;
  const by1 = 10;
  const primitives: SymPrimitive[] = [];

  for (let i = 0; i < numBoxes; i++) {
    primitives.push({
      kind: 'rect',
      x1: bx0 + i * boxW,
      y1: by0,
      x2: bx0 + (i + 1) * boxW,
      y2: by1,
    });
  }

  const drawBottomT = (tx: number): void => {
    primitives.push({ kind: 'line', x1: tx - 0.667, y1: by1 - 2, x2: tx + 0.667, y2: by1 - 2 });
    primitives.push({ kind: 'line', x1: tx, y1: by1 - 2, x2: tx, y2: by1 });
  };
  const drawTopT = (tx: number): void => {
    primitives.push({ kind: 'line', x1: tx - 0.667, y1: by0 + 2, x2: tx + 0.667, y2: by0 + 2 });
    primitives.push({ kind: 'line', x1: tx, y1: by0, x2: tx, y2: by0 + 2 });
  };
  const drawUpArrow = (ax: number, yStart = by1): void => {
    primitives.push({ kind: 'line', x1: ax, y1: yStart, x2: ax, y2: by0 });
    primitives.push({
      kind: 'poly',
      points: [
        { x: ax, y: by0 },
        { x: ax - 0.667, y: by0 + 2.667 },
        { x: ax + 0.667, y: by0 + 2.667 },
      ],
      fill: true,
    });
  };
  const drawDownArrow = (ax: number): void => {
    primitives.push({ kind: 'line', x1: ax, y1: by0, x2: ax, y2: by1 });
    primitives.push({
      kind: 'poly',
      points: [
        { x: ax, y: by1 },
        { x: ax + 0.667, y: by1 - 2.667 },
        { x: ax - 0.667, y: by1 - 2.667 },
      ],
      fill: true,
    });
  };

  const isNO =
    comp.params.normallyOpen === true || String(comp.params.normalState ?? '').toUpperCase() === 'NO';

  if (comp.type === 'valve_2_2') {
    // Official cv2.ct geometry: single centered flow/block path at x0 + 4 aligned with ports 1 & 2
    const drawPass2 = (x0: number): void => drawUpArrow(x0 + 4);
    const drawBlock2 = (x0: number): void => {
      drawTopT(x0 + 4);
      drawBottomT(x0 + 4);
    };
    if (isNO) {
      drawBlock2(bx0);
      drawPass2(bx0 + boxW);
    } else {
      drawPass2(bx0);
      drawBlock2(bx0 + boxW);
    }
  } else if (comp.type === 'valve_3_2') {
    // Official el1.ct / me1.ct geometry: port 1/2 at x0 + 2, exhaust port 3 at x0 + 6
    const drawPass3 = (x0: number): void => {
      drawUpArrow(x0 + 2);
      drawBottomT(x0 + 6);
    };
    const drawExhaust3 = (x0: number): void => {
      drawBottomT(x0 + 2);
      primitives.push({ kind: 'line', x1: x0 + 6, y1: by1, x2: x0 + 2, y2: by0 });
      primitives.push({
        kind: 'poly',
        points: [
          { x: x0 + 6, y: by1 },
          { x: x0 + 5.399, y: by1 - 2.68 },
          { x: x0 + 4.213, y: by1 - 2.094 },
        ],
        fill: true,
      });
    };
    if (isNO) {
      drawExhaust3(bx0);
      drawPass3(bx0 + boxW);
    } else {
      drawPass3(bx0);
      drawExhaust3(bx0 + boxW);
    }
  } else if (comp.type === 'valve_5_2' || is53) {
    // Official el3.ct / el5.ct / pn3.ct / TP202_12l.ct 12 mm ISO 1219 boxes
    const drawLeftFlow12 = (x0: number): void => {
      drawDownArrow(x0 + 10);
      primitives.push({ kind: 'line', x1: x0 + 6, y1: by1, x2: x0 + 2, y2: by0 });
      primitives.push({
        kind: 'poly',
        points: [
          { x: x0 + 2, y: by0 },
          { x: x0 + 2.596, y: by0 + 2.683 },
          { x: x0 + 3.788, y: by0 + 2.087 },
        ],
        fill: true,
      });
      drawBottomT(x0 + 2);
    };
    const drawRightFlow12 = (x0: number): void => {
      drawDownArrow(x0 + 2);
      primitives.push({ kind: 'line', x1: x0 + 6, y1: by1, x2: x0 + 10, y2: by0 });
      primitives.push({
        kind: 'poly',
        points: [
          { x: x0 + 10, y: by0 },
          { x: x0 + 9.404, y: by0 + 2.683 },
          { x: x0 + 8.211, y: by0 + 2.087 },
        ],
        fill: true,
      });
      drawBottomT(x0 + 10);
    };

    drawLeftFlow12(bx0);
    if (is53) {
      const mx0 = bx0 + boxW;
      const centerType = String(comp.params.centerType ?? 'closed').toLowerCase();
      if (centerType === 'exhaust' || centerType === 'exhausted' || centerType === 'open_exhaust') {
        drawDownArrow(mx0 + 2);
        drawDownArrow(mx0 + 10);
        drawBottomT(mx0 + 6);
      } else if (centerType === 'pressurized') {
        const yMid = (by0 + by1) / 2;
        primitives.push({ kind: 'line', x1: mx0 + 6, y1: by1, x2: mx0 + 6, y2: yMid });
        primitives.push({ kind: 'line', x1: mx0 + 2, y1: yMid, x2: mx0 + 10, y2: yMid });
        drawUpArrow(mx0 + 2, yMid);
        drawUpArrow(mx0 + 10, yMid);
        drawBottomT(mx0 + 2);
        drawBottomT(mx0 + 10);
      } else {
        drawTopT(mx0 + 2);
        drawTopT(mx0 + 10);
        drawBottomT(mx0 + 2);
        drawBottomT(mx0 + 6);
        drawBottomT(mx0 + 10);
      }
      drawRightFlow12(bx0 + 2 * boxW);
    } else {
      drawRightFlow12(bx0 + boxW);
    }
  } else {
    // valve_4_2 — official cv4.ct 8 mm boxes: parallel arrows left, crossed arrows right
    const lx0 = bx0;
    drawUpArrow(lx0 + 2);
    drawDownArrow(lx0 + 6);
    const rx0 = bx0 + boxW;
    primitives.push({ kind: 'line', x1: rx0 + 2, y1: by1, x2: rx0 + 6, y2: by0 });
    primitives.push({
      kind: 'poly',
      points: [
        { x: rx0 + 6, y: by0 },
        { x: rx0 + 5.404, y: by0 + 2.683 },
        { x: rx0 + 4.211, y: by0 + 2.087 },
      ],
      fill: true,
    });
    primitives.push({ kind: 'line', x1: rx0 + 2, y1: by0, x2: rx0 + 6, y2: by1 });
    primitives.push({
      kind: 'poly',
      points: [
        { x: rx0 + 6, y: by1 },
        { x: rx0 + 5.404, y: by1 - 2.683 },
        { x: rx0 + 4.211, y: by1 - 2.087 },
      ],
      fill: true,
    });
  }

  // Official FluidSIM 4.5 7-segment mechanical spring zigzag (width=4mm, amplitude=+-1.833mm)
  const drawSpringZigzag = (ox: number, dir: -1 | 1, cy: number, stackedTop: boolean): void => {
    primitives.push({ kind: 'line', x1: ox, y1: cy, x2: ox + dir * 0.333, y2: cy - 1.833 });
    primitives.push({ kind: 'line', x1: ox + dir * 0.333, y1: cy - 1.833, x2: ox + dir * 1, y2: cy + 1.833 });
    primitives.push({ kind: 'line', x1: ox + dir * 1, y1: cy + 1.833, x2: ox + dir * 1.667, y2: cy - 1.833 });
    primitives.push({ kind: 'line', x1: ox + dir * 1.667, y1: cy - 1.833, x2: ox + dir * 2.333, y2: cy + 1.833 });
    primitives.push({ kind: 'line', x1: ox + dir * 2.333, y1: cy + 1.833, x2: ox + dir * 3, y2: cy - 1.833 });
    primitives.push({ kind: 'line', x1: ox + dir * 3, y1: cy - 1.833, x2: ox + dir * 3.667, y2: cy + 1.833 });
    primitives.push({ kind: 'line', x1: ox + dir * 3.667, y1: cy + 1.833, x2: ox + dir * 4, y2: cy });
    if (stackedTop) {
      primitives.push({ kind: 'line', x1: ox, y1: cy - 1.833, x2: ox, y2: by0 });
      primitives.push({ kind: 'line', x1: ox, y1: by0, x2: ox - dir * 4, y2: by0 });
    }
  };

  // Official TP202_12l.ct pneumatic-spring box [─<|] (6 mm wide, y=6..10)
  const drawPneumaticSpringBox = (ox: number, dir: -1 | 1): void => {
    const x1 = Math.min(ox, ox + dir * 6);
    const x2 = Math.max(ox, ox + dir * 6);
    primitives.push({ kind: 'rect', x1, y1: 6, x2, y2: 10 });
    primitives.push({ kind: 'line', x1: ox + dir * 6, y1: 6, x2: ox + dir * 3.333, y2: 8 });
    primitives.push({ kind: 'line', x1: ox + dir * 3.333, y1: 8, x2: ox + dir * 6, y2: 10 });
    primitives.push({ kind: 'line', x1: ox + dir * 3.333, y1: 8, x2: ox, y2: 8 });
  };

  const drawManualOverride = (ox: number, dir: -1 | 1, outerXOff: number): void => {
    const stemX = ox + dir * outerXOff;
    const barX = ox + dir * (outerXOff + 3.6);
    const railEndX = ox + dir * (outerXOff - 0.133);
    primitives.push({ kind: 'line', x1: ox, y1: 6, x2: stemX, y2: 6 });
    primitives.push({ kind: 'line', x1: stemX, y1: 6, x2: stemX, y2: 2.833 });
    primitives.push({ kind: 'line', x1: barX, y1: 2.533, x2: barX, y2: 5.733 });
    primitives.push({ kind: 'line', x1: railEndX, y1: 3.333, x2: barX, y2: 3.333 });
    primitives.push({ kind: 'line', x1: railEndX, y1: 4.933, x2: barX, y2: 4.933 });
  };

  const drawSideActuation = (side: ValveActuationSide | undefined, isLeft: boolean): void => {
    const edgeX = isLeft ? bx0 : bx0 + totalBoxesW;
    const dir: -1 | 1 = isLeft ? -1 : 1;

    // 5/3 centering springs or explicit combined springReturn stacked above bottom actuation
    const hasBottomAct = Boolean(side && side.type !== 'none' && side.type !== 'spring');
    const drawTopSpring =
      (is53 && (!side || side.springReturn !== false)) ||
      (hasBottomAct && side?.springReturn === true);
    if (drawTopSpring) {
      drawSpringZigzag(edgeX, dir, 1.333, true);
    }

    if (!side || side.type === 'none') return;

    if (side.type === 'spring') {
      if (!is53) drawSpringZigzag(edgeX, dir, 8, false);
      return;
    }

    if (side.type === 'pneumatic_spring') {
      drawPneumaticSpringBox(edgeX, dir);
      return;
    }

    if (side.type === 'solenoid') {
      if (side.internalPilot) {
        // Official el1.ct / el3.ct / TP202_12l.ct 12 mm piloted solenoid + optional |= override
        const pilX1 = Math.min(edgeX, edgeX + dir * 6);
        const pilX2 = Math.max(edgeX, edgeX + dir * 6);
        primitives.push({ kind: 'rect', x1: pilX1, y1: 6, x2: pilX2, y2: 10 });
        primitives.push({ kind: 'line', x1: edgeX + dir * 6, y1: 6, x2: edgeX + dir * 3.333, y2: 8 });
        primitives.push({ kind: 'line', x1: edgeX + dir * 3.333, y1: 8, x2: edgeX + dir * 6, y2: 10 });
        const solX1 = Math.min(edgeX + dir * 6, edgeX + dir * 12);
        const solX2 = Math.max(edgeX + dir * 6, edgeX + dir * 12);
        primitives.push({ kind: 'rect', x1: solX1, y1: 6, x2: solX2, y2: 10 });
        primitives.push({ kind: 'line', x1: edgeX + dir * 8, y1: 6, x2: edgeX + dir * 10, y2: 10 });
        if (side.manualOverride) {
          drawManualOverride(edgeX, dir, 6);
        }
      } else {
        // Official demo_07.ct 6 mm non-piloted solenoid + optional |= override above
        const solX1 = Math.min(edgeX, edgeX + dir * 6);
        const solX2 = Math.max(edgeX, edgeX + dir * 6);
        primitives.push({ kind: 'rect', x1: solX1, y1: 6, x2: solX2, y2: 10 });
        primitives.push({ kind: 'line', x1: edgeX + dir * 2, y1: 6, x2: edgeX + dir * 4, y2: 10 });
        if (side.manualOverride) {
          const barX = edgeX + dir * 5.667;
          primitives.push({ kind: 'line', x1: barX, y1: 2.533, x2: barX, y2: 5.733 });
          primitives.push({ kind: 'line', x1: edgeX, y1: 3.333, x2: barX, y2: 3.333 });
          primitives.push({ kind: 'line', x1: edgeX, y1: 4.933, x2: barX, y2: 4.933 });
        }
      }
      return;
    }

    if (side.type === 'pneumatic_pilot') {
      // Official pn3.ct 6 mm pilot chamber [▷]
      primitives.push({ kind: 'line', x1: edgeX + dir * 6, y1: 8, x2: edgeX + dir * 4.333, y2: 8 });
      primitives.push({ kind: 'line', x1: edgeX + dir * 4.333, y1: 6.667, x2: edgeX + dir * 4.333, y2: 9.333 });
      primitives.push({ kind: 'line', x1: edgeX + dir * 4.333, y1: 6.667, x2: edgeX + dir * 2.333, y2: 8 });
      primitives.push({ kind: 'line', x1: edgeX + dir * 2.333, y1: 8, x2: edgeX + dir * 4.333, y2: 9.333 });
      primitives.push({ kind: 'line', x1: edgeX + dir * 2.333, y1: 8, x2: edgeX, y2: 8 });
      return;
    }

    if (side.type === 'pushbutton' || side.type === 'detent') {
      const endX = edgeX + dir * 5.667;
      primitives.push({ kind: 'line', x1: edgeX, y1: 7, x2: endX, y2: 7 });
      primitives.push({ kind: 'line', x1: edgeX, y1: 9, x2: endX, y2: 9 });
      primitives.push({ kind: 'line', x1: endX, y1: 6, x2: endX, y2: 10 });
      if (side.type === 'detent') {
        primitives.push({ kind: 'line', x1: edgeX + dir * 2.333, y1: 7, x2: edgeX + dir * 3, y2: 8.333 });
        primitives.push({ kind: 'line', x1: edgeX + dir * 3, y1: 8.333, x2: edgeX + dir * 3.667, y2: 7 });
      }
      return;
    }

    if (side.type === 'roller' || side.type === 'idle_return_roller') {
      primitives.push({ kind: 'line', x1: edgeX, y1: 8, x2: edgeX + dir * 3.6, y2: 8 });
      primitives.push({ kind: 'circle', cx: edgeX + dir * 4.8, cy: 8, r: 1.2 });
    }
  };

  drawSideActuation(comp.leftActuation, true);
  drawSideActuation(comp.rightActuation, false);

  return primitives;
}

export function compileFluidSim45Valve(comp: ComponentNode): CompiledValveSpec {
  const body = getValveBodyCodes(comp);
  const isCenter = body.bodyCount === 3;
  const left = encodeSide(comp.leftActuation, true, isCenter);
  const right = encodeSide(comp.rightActuation, false, isCenter);

  const flow =
    typeof comp.params.nominalFlowLMin === 'number' && Number.isFinite(comp.params.nominalFlowLMin)
      ? comp.params.nominalFlowLMin
      : 300;

  const initialState = String(comp.params.initialState ?? 'right').toLowerCase();
  const isInitialLeft = initialState === 'left';

  const posReset = isCenter
    ? body.midState!
    : isInitialLeft
      ? body.leftState
      : body.rightState;
  const posResetIdx = isCenter ? '2' : isInitialLeft ? '0' : '1';

  const valueClass = isCenter
    ? `${body.leftState} ${body.midState} ${body.rightState}`
    : `${body.leftState} ${body.rightState}`;

  const cvId = isCenter
    ? `${right.cvSpringBit}${right.cvMaTok}${right.cvMeTok}${right.cvElPnTok}${left.cvSpringBit}${left.cvMaTok}${left.cvMeTok}${left.cvElPnTok}${posResetIdx}${body.rightBodyCv}${body.midBodyCv}${body.leftBodyCv}`
    : `${right.cvSpringBit}${right.cvMaTok}${right.cvMeTok}${right.cvElPnTok}${left.cvSpringBit}${left.cvMaTok}${left.cvMeTok}${left.cvElPnTok}${posResetIdx}${body.rightBodyCv}${body.leftBodyCv}`;

  const confL = left.internalPilot ? 1 : left.pneuSpring ? 3 : 0;
  const confR = right.internalPilot ? 1 : right.pneuSpring ? 3 : 0;

  const props: string[] = [
    ...body.offsets,
    ' S description_FEST B T',
    ` S description S ${body.description}`,
    ' S PNEU_SPRING_R_FEST B T',
    ` S PNEU_SPRING_R S ${right.pneuSpring ? 'TRUE' : 'FALSE'}`,
    ' S SPRING_L_FEST B T',
    ` S SPRING_L S ${left.spring ? 'TRUE' : 'FALSE'}`,
    ' S SPRING_R_FEST B T',
    ` S SPRING_R S ${right.spring ? 'TRUE' : 'FALSE'}`,
    ' S DOMINANT_FEST B T',
    ' S DOMINANT F 1',
    ' S AFL_FEST B T',
    ' S AFL F 10',
    ' S AFR_FEST B T',
    ' S AFR F 10',
    ` S BODY_COUNT I ${body.bodyCount}`,
    ' S SWITCHED_POS_R_FEST B T',
    ` S SWITCHED_POS_R S ${body.rightState}`,
    ...(body.midState
      ? [' S SWITCHED_POS_M_FEST B T', ` S SWITCHED_POS_M S ${body.midState}`]
      : []),
    ' S ACTUATION_R_EL_PN_FEST B T',
    ` S ACTUATION_R_EL_PN S ${right.elPnCode}`,
    ...(right.internalPilot ? [' S PILOT_R B T'] : []),
    ' S ACTUATION_R_ME_FEST B T',
    ` S ACTUATION_R_ME S ${right.meCode}`,
    ` S CONF_L I ${confL}`,
    ' S ACTUATION_R_MA_FEST B T',
    ` S ACTUATION_R_MA S ${right.maCode}`,
    ' S ACTUATION_L_EL_PN_FEST B T',
    ` S ACTUATION_L_EL_PN S ${left.elPnCode}`,
    ...(left.internalPilot ? [' S PILOT_L B T'] : []),
    ' S ACTUATION_L_ME_FEST B T',
    ` S ACTUATION_L_ME S ${left.meCode}`,
    ' S ACTUATION_L_MA_FEST B T',
    ` S ACTUATION_L_MA S ${left.maCode}`,
    ` S CONF_R I ${confR}`,
    ' S CV_ID_FEST B T',
    ` S CV_ID S ${cvId}`,
    ' S SWITCHED_POS_FEST B T',
    ` S SWITCHED_POS S ${body.leftState}`,
    ' S VALUECLASS_FEST B T',
    ` S VALUECLASS S ${valueClass}`,
    ' S POS_RESET_FEST B T',
    ` S POS_RESET S ${posReset}`,
    ' S DIR_FEST B T',
    ' S DIR S NA',
    ' S NN_FLOW_FEST B T',
    ` S NN_FLOW F ${flow}`,
    ' S POS_FEST B T',
    ` S POS S ${posReset}`,
    ' S DIR2_FEST B T',
    ' S DIR2 S NA',
    ' S PNEU_SPRING_L_FEST B T',
    ` S PNEU_SPRING_L S ${left.pneuSpring ? 'TRUE' : 'FALSE'}`,
  ];

  const conDescrProps: string[] = [];
  // Catalog port numbers are offset from the hose centres. These are the
  // unscaled descriptor offsets from TP101 B_4_20, Grafcet18 and golden 01.
  const offsets: Record<string, number[][]> = {
    WV_2: [[-10,-4],[12,4]],
    WV_3: [[-10,-4],[-10,4],[12,4]],
    WV_4: [[-10,-4],[12,-4],[-10,4],[12,4]],
    WV_5: [[-10,-4],[12,-4],[-10,4],[7,12],[12,4]],
  };
  const positions = [...offsets[body.cls], [-17,-9], [19,-9]];
  for (let i = 1; i <= body.conDescrCount; i++) {
    const [x,y] = positions[i - 1] ?? [0,0];
    conDescrProps.push(` F con_descr${i} x_offset I ${x}`);
    conDescrProps.push(` F con_descr${i} y_offset I ${y}`);
  }

  return {
    cls: body.cls,
    flipOffset: body.flipOffset,
    gdiFlags: body.gdiFlags,
    bodyCount: body.bodyCount,
    cvId,
    props,
    symPrimitives: buildValveSymPrimitives(comp),
    conDescrProps,
  };
}

const REQUIRED_VALVE_SOLVER_PROPS = [
  'S CV_ID S ',
  'S VALUECLASS S ',
  'S POS S ',
  'S POS_RESET S ',
  'S SWITCHED_POS S ',
  'S SWITCHED_POS_R S ',
  'S OFFSET_',
  'S DOMINANT F ',
  'S AFL F ',
  'S AFR F ',
  'S DIR S ',
  'S DIR2 S ',
  'S CONF_L I ',
  'S CONF_R I ',
  'S BODY_COUNT I ',
] as const;

export function verifyCtValveSolverInvariants(ctBody: string): ValveSolverInvariantReport {
  const ast = parseCtBodyAst(ctBody);
  const gatesByParentIdx = new Map<number, number[]>();
  for (const g of ast.gates) {
    const arr = gatesByParentIdx.get(g.parentId) ?? [];
    arr.push(g.childId);
    gatesByParentIdx.set(g.parentId, arr);
  }
  const connectedPorts = new Set<number>();
  for (const con of ast.connections) {
    connectedPorts.add(con.portObjA);
    connectedPorts.add(con.portObjB);
  }

  const EXPECTED_VALVE_GATES: Record<string, number> = {
    WV_2: 8,
    WV_3: 9,
    WV_4: 10,
    WV_5: 11,
  };

  const valveErrors: ValveSolverInvariantReport['valveErrors'] = [];
  const junctionErrors: ValveSolverInvariantReport['junctionErrors'] = [];
  let checkedValves = 0;
  let checkedJunctions = 0;

  for (const obj of ast.objects) {
    if (obj.cls === 'WV_2' || obj.cls === 'WV_3' || obj.cls === 'WV_4' || obj.cls === 'WV_5') {
      const joined = obj.props.join('\n');
      // Verbatim official sym/*.ct preset valves & composite macro members carry native FluidSIM state verbatim
      if (joined.includes('S _MCP_NATIVE_VERBATIM B T') || joined.includes('S _MCP_MACRO_MEMBER S ')) {
        continue;
      }
      checkedValves++;
      for (const req of REQUIRED_VALVE_SOLVER_PROPS) {
        if (!joined.includes(req)) {
          valveErrors.push({
            cls: obj.cls,
            objId: obj.objId,
            reason: `Missing mandatory FluidSIM 4.5 solver property "${req.trim()}" (causes F9 Error 692).`,
          });
        }
      }
      if (joined.includes('AL_PE1_PE2') || joined.includes('AR_PE1_PE2')) {
        valveErrors.push({
          cls: obj.cls,
          objId: obj.objId,
          reason: 'Invalid actuation token AL_PE1_PE2 / AR_PE1_PE2 (must be AL_PE1/AR_PE1 + PILOT_L/R B T).',
        });
      }
      const allowedFlipOffsets = new Set([0, 6144, -12288, -18432, -24576, -30720, -36864, -49152, -55296]);
      if (!allowedFlipOffsets.has(obj.flip)) {
        valveErrors.push({
          cls: obj.cls,
          objId: obj.objId,
          reason: `Invalid header col7 flipOffset ${obj.flip} on ${obj.cls} (expected FluidSIM 4.5 offset in {0, 6144, -18432, -30720, -36864, -49152}; mirror must use S FLIPPED I <n>).`,
        });
      }
      const posM1 = joined.match(/S SWITCHED_POS S \(1\t([^)]+)\)/);
      const posM2 = joined.match(/S SWITCHED_POS_R S \(2\t([^)]+)\)/);
      if (posM1 && !joined.includes(`S OFFSET_(1t${posM1[1]}) I `)) {
        valveErrors.push({
          cls: obj.cls,
          objId: obj.objId,
          reason: `Missing OFFSET_(1t${posM1[1]}) matching SWITCHED_POS on ${obj.cls}.`,
        });
      }
      if (posM2 && !joined.includes(`S OFFSET_(2t${posM2[1]}) I `)) {
        valveErrors.push({
          cls: obj.cls,
          objId: obj.objId,
          reason: `Missing OFFSET_(2t${posM2[1]}) matching SWITCHED_POS_R on ${obj.cls}.`,
        });
      }
      const gates = gatesByParentIdx.get(obj.idx) ?? [];
      const expectedGates = EXPECTED_VALVE_GATES[obj.cls];
      if (gates.length > 0 && gates.length !== expectedGates) {
        valveErrors.push({
          cls: obj.cls,
          objId: obj.objId,
          reason: `Valve ${obj.cls} emitted ${gates.length} gates (expected ${expectedGates}: pneumatic + 2 UEConnection + 2 UMConnection).`,
        });
      }
    }

    if (obj.cls === 'PTriconnection' || obj.cls === 'ETriconnection') {
      checkedJunctions++;
      const gates = gatesByParentIdx.get(obj.idx) ?? [];
      const hasBogusHiddenGate = gates.some((gid) => {
        const child = ast.objects[gid];
        return child?.props.some((p) => p.includes('S state INT 4')) ?? false;
      });
      if (hasBogusHiddenGate) {
        junctionErrors.push({
          cls: obj.cls,
          objId: obj.objId,
          gateCount: gates.length,
          reason: 'Emits bogus hidden 4th gate with "S state INT 4"; FluidSIM 4.5 T-junctions must have 3 gates.',
        });
      } else if (gates.length > 4 || (gates.length > 0 && gates.length < 3)) {
        junctionErrors.push({
          cls: obj.cls,
          objId: obj.objId,
          gateCount: gates.length,
          reason: `Unexpected gate count ${gates.length} on ${obj.cls} (expected 3, or 4 when all 4 wired).`,
        });
      } else if (gates.length === 4 && !connectedPorts.has(gates[3])) {
        junctionErrors.push({
          cls: obj.cls,
          objId: obj.objId,
          gateCount: gates.length,
          reason: `4th gate on ${obj.cls} is unconnected; emit 3 gates (gate1..gate3) instead.`,
        });
      }
    }
  }

  return {
    ok: valveErrors.length === 0 && junctionErrors.length === 0,
    checkedValves,
    checkedJunctions,
    valveErrors,
    junctionErrors,
  };
}
