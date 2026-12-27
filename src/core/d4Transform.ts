/**
 * Unified D4 Dihedral Orientation Algebra for Festo FluidSIM Pneumatics 4.5 (Level 0).
 *
 * FluidSIM 4.5 supports all 8 elements of D4:
 *   rot ∈ {0, 90, 180, 270} (counter-clockwise degrees)
 *   followed by FLIPPED ∈ {0: none, 1: horizontal, 2: vertical, 3: both (H+V)}.
 */

import type { FluidSimFlippedCode, MirrorMode } from './circuit';
import type { PortNormal } from './catalog';

export type RotationDeg = 0 | 90 | 180 | 270;

export interface RectMm {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const FS_UNIT_PER_MM = 3072;

export function normalizeRotationDeg(raw?: number): RotationDeg {
  if (raw === undefined || raw === null || !Number.isFinite(raw)) return 0;
  const mod = ((Math.round(raw) % 360) + 360) % 360;
  if (mod === 90 || mod === 180 || mod === 270) return mod;
  return 0;
}

export function mirrorToFlippedCode(
  mirror?: MirrorMode,
  flipped?: boolean | number,
): FluidSimFlippedCode {
  if (mirror) {
    switch (mirror) {
      case 'horizontal':
        return 1;
      case 'vertical':
        return 2;
      case 'both':
        return 3;
      case 'none':
      default:
        return 0;
    }
  }
  if (flipped === true || flipped === 1) return 1;
  if (flipped === 2) return 2;
  if (flipped === 3) return 3;
  return 0;
}

export function flippedCodeToMirror(code: FluidSimFlippedCode | boolean | number | undefined): MirrorMode {
  if (code === true || code === 1) return 'horizontal';
  if (code === 2) return 'vertical';
  if (code === 3) return 'both';
  return 'none';
}

export function isHorizontalFlipped(code: FluidSimFlippedCode): boolean {
  return code === 1 || code === 3;
}

export function isVerticalFlipped(code: FluidSimFlippedCode): boolean {
  return code === 2 || code === 3;
}

export function transformBox(
  baseW: number,
  baseH: number,
  rot: RotationDeg,
  _flipped: FluidSimFlippedCode = 0,
): { w: number; h: number } {
  if (rot === 90 || rot === 270) {
    return { w: baseH, h: baseW };
  }
  return { w: baseW, h: baseH };
}

export function transformPoint(
  x: number,
  y: number,
  baseW: number,
  baseH: number,
  rot: RotationDeg,
  flipped: FluidSimFlippedCode = 0,
): { x: number; y: number } {
  let rx = x;
  let ry = y;
  let boxW = baseW;
  let boxH = baseH;

  if (rot === 90) {
    rx = y;
    ry = baseW - x;
    boxW = baseH;
    boxH = baseW;
  } else if (rot === 180) {
    rx = baseW - x;
    ry = baseH - y;
  } else if (rot === 270) {
    rx = baseH - y;
    ry = x;
    boxW = baseH;
    boxH = baseW;
  }

  if (isHorizontalFlipped(flipped)) {
    rx = boxW - rx;
  }
  if (isVerticalFlipped(flipped)) {
    ry = boxH - ry;
  }

  return { x: rx, y: ry };
}

export function transformNormal(
  normal: PortNormal,
  rot: RotationDeg,
  flipped: FluidSimFlippedCode = 0,
): PortNormal {
  let dx = normal === 'E' ? 1 : normal === 'W' ? -1 : 0;
  let dy = normal === 'S' ? 1 : normal === 'N' ? -1 : 0;

  if (rot === 90) {
    const nx = dy;
    const ny = -dx;
    dx = nx;
    dy = ny;
  } else if (rot === 180) {
    dx = -dx;
    dy = -dy;
  } else if (rot === 270) {
    const nx = -dy;
    const ny = dx;
    dx = nx;
    dy = ny;
  }

  if (isHorizontalFlipped(flipped)) dx = -dx;
  if (isVerticalFlipped(flipped)) dy = -dy;

  if (dx > 0) return 'E';
  if (dx < 0) return 'W';
  if (dy > 0) return 'S';
  return 'N';
}

export function normalToUnitVector(normal: PortNormal): { dx: number; dy: number } {
  switch (normal) {
    case 'N':
      return { dx: 0, dy: -1 };
    case 'S':
      return { dx: 0, dy: 1 };
    case 'E':
      return { dx: 1, dy: 0 };
    case 'W':
      return { dx: -1, dy: 0 };
  }
}

export type SymPrimitive =
  | { kind: 'line'; x1: number; y1: number; x2: number; y2: number; width?: number; style?: number }
  | { kind: 'rect'; x1: number; y1: number; x2: number; y2: number; fill?: boolean }
  | { kind: 'circle'; cx: number; cy: number; r: number; fill?: boolean }
  | {
      kind: 'arc';
      cx: number;
      cy: number;
      r: number;
      startDeg: number;
      endDeg: number;
    }
  | { kind: 'poly'; points: ReadonlyArray<{ x: number; y: number }>; fill?: boolean };

function normalizeAngleDeg(deg: number): number {
  const m = ((deg % 360) + 360) % 360;
  return Math.round(m * 100) / 100;
}

function transformArcAngles(
  startDeg: number,
  endDeg: number,
  rot: RotationDeg,
  flipped: FluidSimFlippedCode,
): { startDeg: number; endDeg: number } {
  let a1 = normalizeAngleDeg(startDeg + rot);
  let a2 = normalizeAngleDeg(endDeg + rot);

  const flipH = isHorizontalFlipped(flipped);
  const flipV = isVerticalFlipped(flipped);
  if (flipH) {
    a1 = normalizeAngleDeg(180 - a1);
    a2 = normalizeAngleDeg(180 - a2);
  }
  if (flipV) {
    a1 = normalizeAngleDeg(360 - a1);
    a2 = normalizeAngleDeg(360 - a2);
  }

  const isOddReflection = flipH !== flipV;
  if (isOddReflection) {
    return { startDeg: a2, endDeg: a1 };
  }
  return { startDeg: a1, endDeg: a2 };
}

export function transformSymPrimitivesMm(
  primitives: readonly SymPrimitive[],
  baseWMm: number,
  baseHMm: number,
  rot: RotationDeg,
  flipped: FluidSimFlippedCode = 0,
): SymPrimitive[] {
  const pt = (x: number, y: number) => transformPoint(x, y, baseWMm, baseHMm, rot, flipped);
  const out: SymPrimitive[] = [];

  for (const p of primitives) {
    if (p.kind === 'line') {
      const a = pt(p.x1, p.y1);
      const b = pt(p.x2, p.y2);
      out.push({ kind: 'line', x1: a.x, y1: a.y, x2: b.x, y2: b.y, width: p.width, style: p.style });
    } else if (p.kind === 'rect') {
      const c1 = pt(p.x1, p.y1);
      const c2 = pt(p.x2, p.y2);
      out.push({
        kind: 'rect',
        x1: Math.min(c1.x, c2.x),
        y1: Math.min(c1.y, c2.y),
        x2: Math.max(c1.x, c2.x),
        y2: Math.max(c1.y, c2.y),
        fill: p.fill,
      });
    } else if (p.kind === 'circle') {
      const c = pt(p.cx, p.cy);
      out.push({ kind: 'circle', cx: c.x, cy: c.y, r: p.r, fill: p.fill });
    } else if (p.kind === 'arc') {
      const c = pt(p.cx, p.cy);
      const ang = transformArcAngles(p.startDeg, p.endDeg, rot, flipped);
      out.push({ kind: 'arc', cx: c.x, cy: c.y, r: p.r, startDeg: ang.startDeg, endDeg: ang.endDeg });
    } else if (p.kind === 'poly') {
      out.push({
        kind: 'poly',
        points: p.points.map((q) => pt(q.x, q.y)),
        fill: p.fill,
      });
    }
  }
  return out;
}

export function encodeSymPrimitivesToFluidSimLines(
  primitives: readonly SymPrimitive[],
  unitPerMm = FS_UNIT_PER_MM,
): string[] {
  const s = (v: number): number => Math.round(v * unitPerMm);
  const lines: string[] = [];

  for (const p of primitives) {
    if (p.kind === 'line') {
      if (p.style && p.style !== 0) {
        const dx = p.x2 - p.x1;
        const dy = p.y2 - p.y1;
        const len = Math.hypot(dx, dy);
        if (len > 1e-4) {
          const dashMm = 1.2;
          const gapMm = 0.8;
          const step = dashMm + gapMm;
          for (let d = 0; d < len; d += step) {
            const t0 = d / len;
            const t1 = Math.min(1, (d + dashMm) / len);
            lines.push(
              `1 ${s(p.x1 + dx * t0)} ${s(p.y1 + dy * t0)} ${s(p.x1 + dx * t1)} ${s(p.y1 + dy * t1)}`,
            );
          }
        }
      } else {
        lines.push(`1 ${s(p.x1)} ${s(p.y1)} ${s(p.x2)} ${s(p.y2)}`);
      }
    } else if (p.kind === 'rect') {
      const x1 = s(p.x1);
      const y1 = s(p.y1);
      const x2 = s(p.x2);
      const y2 = s(p.y2);
      if (p.fill) {
        lines.push(`5 ${x1} ${y1} ${x2} ${y1} ${x2} ${y2} ${x1} ${y2} 0`);
      } else {
        lines.push(`1 ${x1} ${y1} ${x2} ${y1}`);
        lines.push(`1 ${x2} ${y1} ${x2} ${y2}`);
        lines.push(`1 ${x2} ${y2} ${x1} ${y2}`);
        lines.push(`1 ${x1} ${y2} ${x1} ${y1}`);
      }
    } else if (p.kind === 'circle') {
      const cx = s(p.cx);
      const cy = s(p.cy);
      const r = Math.max(1, s(p.r));
      lines.push(`3 ${cx} ${cy} ${r} 0 2`);
    } else if (p.kind === 'arc') {
      const cx = s(p.cx);
      const cy = s(p.cy);
      const r = Math.max(1, s(p.r));
      const a1 = Math.round(normalizeAngleDeg(p.startDeg) * 1024);
      const a2 = Math.round(normalizeAngleDeg(p.endDeg) * 1024);
      lines.push(`4 ${cx} ${cy} ${r} ${a1} ${a2} 0 0 2`);
    } else if (p.kind === 'poly' && p.points.length >= 2) {
      if (p.fill && p.points.length === 3) {
        const [a, b, c] = p.points;
        lines.push(`5 ${s(a.x)} ${s(a.y)} ${s(b.x)} ${s(b.y)} ${s(c.x)} ${s(c.y)} ${s(c.x)} ${s(c.y)} 0`);
      } else if (p.fill && p.points.length === 4) {
        const [a, b, c, d] = p.points;
        lines.push(`5 ${s(a.x)} ${s(a.y)} ${s(b.x)} ${s(b.y)} ${s(c.x)} ${s(c.y)} ${s(d.x)} ${s(d.y)} 0`);
      } else if (p.fill && p.points.length > 4) {
        const a = p.points[0];
        for (let i = 1; i < p.points.length - 1; i++) {
          const b = p.points[i];
          const c = p.points[i + 1];
          lines.push(`5 ${s(a.x)} ${s(a.y)} ${s(b.x)} ${s(b.y)} ${s(c.x)} ${s(c.y)} ${s(c.x)} ${s(c.y)} 0`);
        }
      } else {
        for (let i = 0; i < p.points.length; i++) {
          const a = p.points[i];
          const b = p.points[(i + 1) % p.points.length];
          lines.push(`1 ${s(a.x)} ${s(a.y)} ${s(b.x)} ${s(b.y)}`);
        }
      }
    }
  }
  return lines;
}

/**
 * Scales verbatim FluidSIM 4.5 BEGINSYM lines (opcodes 1..7) from canonical
 * 3072 units/mm to `unitPerMm`. Preserves colors, styles, widths, arc angles,
 * and opcode-7 text payloads untouched.
 */
export function scaleFluidSimSymLines(
  lines: readonly string[],
  unitPerMm = FS_UNIT_PER_MM,
): string[] {
  if (unitPerMm === FS_UNIT_PER_MM) {
    return [...lines];
  }
  const ratio = unitPerMm / FS_UNIT_PER_MM;
  const sc = (tok: string): string => String(Math.round(Number(tok) * ratio));
  const scR = (tok: string): string => String(Math.max(1, Math.round(Number(tok) * ratio)));

  return lines.map((raw) => {
    const trimmed = raw.trim();
    const parts = trimmed.split(/\s+/);
    const op = parts[0];
    if (op === '1' && parts.length >= 5) {
      return `1 ${sc(parts[1])} ${sc(parts[2])} ${sc(parts[3])} ${sc(parts[4])}`;
    }
    if (op === '2' && parts.length >= 8) {
      return `2 ${sc(parts[1])} ${sc(parts[2])} ${sc(parts[3])} ${sc(parts[4])} ${parts.slice(5).join(' ')}`;
    }
    if ((op === '3' || op === '6') && parts.length >= 6) {
      return `${op} ${sc(parts[1])} ${sc(parts[2])} ${scR(parts[3])} ${parts.slice(4).join(' ')}`;
    }
    if (op === '4' && parts.length >= 9) {
      return `4 ${sc(parts[1])} ${sc(parts[2])} ${scR(parts[3])} ${parts.slice(4).join(' ')}`;
    }
    if (op === '5' && parts.length >= 10) {
      const coords = parts.slice(1, 9).map(sc).join(' ');
      return `5 ${coords} ${parts.slice(9).join(' ')}`;
    }
    if (op === '7' && parts.length >= 3) {
      const rest = trimmed.replace(/^7\s+-?\d+\s+-?\d+/, '');
      return `7 ${sc(parts[1])} ${sc(parts[2])}${rest}`;
    }
    return trimmed;
  });
}
