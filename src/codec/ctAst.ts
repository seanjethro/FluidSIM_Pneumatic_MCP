/**
 * Pure FluidSIM 4.5 `.ct` Text Body AST Parser, Scalar Sanitizer & Metadata Preserver (Level 5).
 *
 * Isolates raw `.ct` AST structures and injection-safe Latin-1 text serialization helpers
 * away from component import/emit logic.
 */

import crypto from 'node:crypto';
import type { CircuitDocument } from '../core/circuit';
import type { CtCompressionProfile } from './ctBinaryCodec';

export interface RawCtObject {
  /** 0-based declaration index inside the `.ct` body (`ast.objects[idx]`). */
  idx: number;
  cls: string;
  /** Numeric token from `O<objId>` in header (does NOT necessarily equal `idx`). */
  objId: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  rot: number;
  flip: number;
  flags: number;
  headerLine: string;
  props: string[];
}

export interface RawCtGate {
  gateNum: number;
  parentId: number;
  childId: number;
  rawLine: string;
}

export interface RawCtConnection {
  kind: 'PLine' | 'ELine' | 'DLine' | 'GLine' | 'line';
  portObjA: number;
  portObjB: number;
  rawLine: string;
  props: string[];
}

export interface ParsedCtBodyAst {
  preambleLines: string[];
  objects: RawCtObject[];
  gates: RawCtGate[];
  connections: RawCtConnection[];
  otherLines: string[];
}

export interface PreservedCtSections {
  kind: 'fluidsim-4.5-ct';
  headerLinesB64: string[];
  profile: CtCompressionProfile;
  previewBlockB64: string;
  fsPreviewBlock?: string;
  coPreviewBlockB64?: string;
  previewOrder?: Array<'fs' | 'co'>;
  trailerText: string;
  preservedDsdBlock?: string;
  preservedBinBlockB64?: string;
  originalCtBody: string;
  originalSemanticFingerprint: string;
  preservedDecorativeObjects?: string[];
}

/**
 * Sanitizes a scalar string emitted on a `.ct` line so it can NEVER break `.ct`
 * line framing or inject synthetic sections (`\r`, `\n`, `\0`, or Latin-1 high-byte
 * truncation such as `U+010A` (`Ċ`) -> `0x0A`).
 */
export function sanitizeCtTextScalar(raw: unknown): string {
  const s = String(raw ?? '');
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const cp = s.codePointAt(i)!;
    if (cp > 0xffff) {
      i++; // skip surrogate pair low unit
      continue;
    }
    if (cp === 0x0a || cp === 0x0d || cp === 0x00) {
      out += ' ';
      continue;
    }
    if (cp < 0x20 || cp === 0x7f) {
      continue;
    }
    if (cp <= 0xff) {
      out += ch;
    } else if (cp === 0x2013 || cp === 0x2014 || cp === 0x2212) {
      out += '-';
    } else if (cp === 0x2018 || cp === 0x2019) {
      out += "'";
    } else if (cp === 0x201c || cp === 0x201d) {
      out += '"';
    } else if (cp === 0x2192) {
      out += '->';
    } else if (cp === 0x2190) {
      out += '<-';
    } else {
      // Fold common diacritics or replace unsupported code points cleanly
      const folded = ch.normalize('NFKD').replace(/[^\x20-\xff]/g, '');
      out += folded.length > 0 ? folded : '?';
    }
  }
  return out.replace(/\s+/g, ' ').trim();
}

export function extractDsdBlock(trailerText: string): string | undefined {
  const m = trailerText.match(/(^|\n)BEGINDSD\r?\n([\s\S]*?)(\r?\nENDDSD\r?\n|\r?\nENDDSD$)/);
  if (!m) return undefined;
  return m[2].length > 0 ? m[2] : undefined;
}

export function extractBinBlock(trailerText: string): string | undefined {
  const idx = trailerText.indexOf('BEGINBIN\n');
  const idxCr = idx < 0 ? trailerText.indexOf('BEGINBIN\r\n') : idx;
  if (idxCr < 0) return undefined;
  const endToken = 'ENDBIN';
  const endIdx = trailerText.indexOf(endToken, idxCr);
  if (endIdx < 0) return undefined;
  const startBody = trailerText.indexOf('\n', idxCr) + 1;
  const content = trailerText.slice(startBody, endIdx);
  return content.length > 0 ? content : undefined;
}

export function parseCtBodyAst(ctBody: string): ParsedCtBodyAst {
  const preambleLines: string[] = [];
  const objects: RawCtObject[] = [];
  const gates: RawCtGate[] = [];
  const connections: RawCtConnection[] = [];
  const otherLines: string[] = [];

  const lines = ctBody.length > 0 ? ctBody.split(/\r?\n/) : [];
  let curObj: RawCtObject | null = null;
  let curCon: RawCtConnection | null = null;

  for (const line of lines) {
    if (line.length === 0) continue;

    if (line.startsWith(' ') || line.startsWith('L ')) {
      if (curObj) {
        curObj.props.push(line);
      } else if (curCon) {
        curCon.props.push(line);
      } else {
        otherLines.push(line);
      }
      continue;
    }

    curObj = null;
    curCon = null;

    const objMatch = line.match(
      /^([A-Za-z0-9_+]+)\s+O(\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)(.*)$/,
    );
    if (objMatch) {
      curObj = {
        idx: objects.length,
        cls: objMatch[1],
        objId: Number(objMatch[2]),
        x1: Number(objMatch[3]),
        y1: Number(objMatch[4]),
        x2: Number(objMatch[5]),
        y2: Number(objMatch[6]),
        rot: Number(objMatch[7]),
        flip: Number(objMatch[8]),
        flags: Number(objMatch[9]),
        headerLine: line,
        props: [],
      };
      objects.push(curObj);
      continue;
    }

    const gateMatch = line.match(/^gate(\d+)\s+#\s+(\d+)\s+(\d+)$/);
    if (gateMatch) {
      gates.push({
        gateNum: Number(gateMatch[1]),
        parentId: Number(gateMatch[2]),
        childId: Number(gateMatch[3]),
        rawLine: line,
      });
      continue;
    }

    const conMatch = line.match(/^CON\s+(PLine|ELine|DLine|GLine|SLine)\s+(\d+)\s+(\d+)(?:\s.*)?$/);
    if (conMatch) {
      const k = conMatch[1];
      curCon = {
        kind:
          k === 'PLine'
            ? 'PLine'
            : k === 'DLine'
              ? 'DLine'
              : k === 'GLine'
                ? 'GLine'
                : 'ELine',
        portObjA: Number(conMatch[2]),
        portObjB: Number(conMatch[3]),
        rawLine: line,
        props: [],
      };
      connections.push(curCon);
      continue;
    }

    const legacyLineMatch = line.match(/^line\s+(\d+)\s+(\d+)$/);
    if (legacyLineMatch) {
      curCon = {
        kind: 'line',
        portObjA: Number(legacyLineMatch[1]),
        portObjB: Number(legacyLineMatch[2]),
        rawLine: line,
        props: [],
      };
      connections.push(curCon);
      continue;
    }

    if (objects.length === 0 && gates.length === 0 && connections.length === 0) {
      preambleLines.push(line);
    } else {
      otherLines.push(line);
    }
  }

  return { preambleLines, objects, gates, connections, otherLines };
}

export function getScalarProp(props: readonly string[], key: string): string | undefined {
  for (const p of props) {
    const trimmed = p.trim();
    if (!trimmed.startsWith('S ')) continue;
    const rest = trimmed.slice(2);
    if (!rest.startsWith(`${key} `)) continue;
    const afterKey = rest.slice(key.length + 1);
    const sp = afterKey.indexOf(' ');
    if (sp < 0) continue;
    return afterKey.slice(sp + 1).trim();
  }
  return undefined;
}

export function getBoolProp(props: readonly string[], key: string): boolean {
  const val = getScalarProp(props, key);
  if (!val) return false;
  const up = val.toUpperCase();
  return up === 'T' || up === 'TRUE' || up === '1';
}

export function getNumberProp(props: readonly string[], key: string, fallback: number): number {
  const raw = getScalarProp(props, key);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

export function getCompLabelProp(props: readonly string[]): string | undefined {
  const designation = getScalarProp(props, '_MCP_DESIGNATION');
  if (designation) return designation;
  const lbl = getScalarProp(props, 'label');
  if (lbl && lbl.trim().length > 0) return lbl.trim();
  const des = getScalarProp(props, 'DES');
  if (des && des.trim().length > 0) return des.trim();
  const name = getScalarProp(props, 'NAME');
  if (name && name.trim().length > 0) return name.trim();
  return undefined;
}

export function computeSemanticFingerprint(
  doc: Pick<CircuitDocument, 'metadata' | 'components' | 'connections'>,
): string {
  const canonical = {
    title: doc.metadata.title,
    sheetWidthMm: doc.metadata.sheetWidthMm,
    sheetHeightMm: doc.metadata.sheetHeightMm,
    sheetDomain: doc.metadata.sheetDomain ?? null,
    allowExternalElectricalSheet: doc.metadata.allowExternalElectricalSheet ?? false,
    components: doc.components.map((c) => ({
      id: c.id,
      type: c.type,
      label: c.label ?? null,
        // Reusing preserved bytes after a redraw silently discarded every position edit.
        layout: c.layout ?? null,
        group: c.group ?? null,
        sectionLabel: c.sectionLabel ?? null,
      params: c.params,
      rotationDeg: c.rotationDeg ?? c.layout?.rotationDeg ?? 0,
      flipped: c.flipped ?? c.layout?.flipped ?? 0,
      mirror: c.mirror ?? null,
      leftActuation: c.leftActuation ?? null,
      rightActuation: c.rightActuation ?? null,
      distanceRule: c.distanceRule ?? null,
      portTerminators: c.portTerminators ?? null,
    })),
    connections: doc.connections.map((e) => ({
      id: e.id,
      from: e.from,
      to: e.to,
      domain: e.domain,
        waypoints: e.waypoints ?? null,
    })),
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}
