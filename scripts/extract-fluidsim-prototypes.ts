#!/usr/bin/env node
/**
 * Offline FluidSIM 4.5 `sym/` Prototype Extractor & Registry Verifier.
 *
 * Usage:
 *   npx tsx scripts/extract-fluidsim-prototypes.ts --verify
 *   npx tsx scripts/extract-fluidsim-prototypes.ts --verify --sym-dir "C:\Program Files (x86)\Didactic\fl_sim_p4.en\sym"
 *   npx tsx scripts/extract-fluidsim-prototypes.ts --sym-dir "C:\Program Files (x86)\Didactic\fl_sim_p4.en\sym"
 */

import fs from 'node:fs';
import path from 'node:path';
import { decodeCtContainer, isFluidSimCtBuffer } from '../src/codec/ctBinaryCodec';
import { FS_UNIT_PER_MM } from '../src/core/d4Transform';
import {
  checkCatalogIntegrity,
  FLUIDSIM45_PROTOTYPES,
} from '../src/registry/fluidsim45Registry';

export interface ExtractedSymSummary {
  file: string;
  cls: string;
  widthMm: number;
  heightMm: number;
  rot: number;
  flip: number;
  gateCount: number;
  hasDxfPrimList: boolean;
  hasDxfPrimList2: boolean;
}

const PORT_CLASSES = new Set([
  'PConnection',
  'EConnection',
  'UEConnection',
  'UMConnection',
  'UPEConnection',
  'DConnection',
  'GConnection',
  'text',
  'CAD_RECT',
  'R_SCHALT',
]);

export function extractPrototypeFromCtBuffer(buf: Buffer, filePath: string): ExtractedSymSummary | null {
  if (!isFluidSimCtBuffer(buf)) return null;
  const decoded = decodeCtContainer(buf, filePath);
  const lines = decoded.ctBody.split('\n');

  interface ObjInfo {
    idx: number;
    cls: string;
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    rot: number;
    flip: number;
    hasDxf1: boolean;
    hasDxf2: boolean;
  }

  const objects: ObjInfo[] = [];
  const gatesByParentIdx = new Map<number, number>();
  let cur: ObjInfo | null = null;

  for (const ln of lines) {
    const m = ln.match(/^([A-Za-z0-9_+]+)\s+O(\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)/);
    if (m) {
      cur = {
        idx: objects.length,
        cls: m[1],
        x1: Number(m[3]),
        y1: Number(m[4]),
        x2: Number(m[5]),
        y2: Number(m[6]),
        rot: Number(m[7]),
        flip: Number(m[8]),
        hasDxf1: false,
        hasDxf2: false,
      };
      objects.push(cur);
      continue;
    }
    const g = ln.match(/^gate\d+\s+#\s+(\d+)\s+(\d+)/);
    if (g) {
      cur = null;
      const pid = Number(g[1]);
      gatesByParentIdx.set(pid, (gatesByParentIdx.get(pid) ?? 0) + 1);
      continue;
    }
    if (cur && ln.startsWith(' ')) {
      if (ln.includes('dxf_prim_list ')) cur.hasDxf1 = true;
      if (ln.includes('dxf_prim_list2 ')) cur.hasDxf2 = true;
    }
  }

  for (const obj of objects) {
    if (PORT_CLASSES.has(obj.cls)) continue;
    return {
      file: filePath,
      cls: obj.cls,
      widthMm: Math.round(((obj.x2 - obj.x1) / FS_UNIT_PER_MM) * 100) / 100,
      heightMm: Math.round(((obj.y2 - obj.y1) / FS_UNIT_PER_MM) * 100) / 100,
      rot: obj.rot,
      flip: obj.flip,
      gateCount: gatesByParentIdx.get(obj.idx) ?? 0,
      hasDxfPrimList: obj.hasDxf1,
      hasDxfPrimList2: obj.hasDxf2,
    };
  }
  const fallback = objects[0];
  if (!fallback) return null;
  return {
    file: filePath,
    cls: fallback.cls,
    widthMm: Math.round(((fallback.x2 - fallback.x1) / FS_UNIT_PER_MM) * 100) / 100,
    heightMm: Math.round(((fallback.y2 - fallback.y1) / FS_UNIT_PER_MM) * 100) / 100,
    rot: fallback.rot,
    flip: fallback.flip,
    gateCount: gatesByParentIdx.get(fallback.idx) ?? 0,
    hasDxfPrimList: fallback.hasDxf1,
    hasDxfPrimList2: fallback.hasDxf2,
  };
}

function walkCtFiles(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkCtFiles(full));
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.ct')) out.push(full);
  }
  return out.sort();
}

function main(): void {
  const args = process.argv.slice(2);
  const symDirIdx = args.indexOf('--sym-dir');
  const symDir = symDirIdx >= 0 && args[symDirIdx + 1] ? path.resolve(args[symDirIdx + 1]) : null;
  const verifyMode = args.includes('--verify');

  if (symDir && !verifyMode) {
    const files = walkCtFiles(symDir);
    const summaries: ExtractedSymSummary[] = [];
    for (const f of files) {
      const s = extractPrototypeFromCtBuffer(fs.readFileSync(f), path.relative(symDir, f));
      if (s) summaries.push(s);
    }
    process.stdout.write(JSON.stringify({ symDir, extractedCount: summaries.length, prototypes: summaries }, null, 2) + '\n');
    return;
  }

  const integrity = checkCatalogIntegrity();
  const issues: string[] = [...integrity.issues];
  const entries = Object.values(FLUIDSIM45_PROTOTYPES);

  if (symDir) {
    if (!fs.existsSync(symDir)) {
      issues.push(`sym-dir does not exist: ${symDir}`);
    } else {
      const registeredSymSources = new Set(
        entries
          .filter((e) => e.symSource.startsWith('sym/'))
          .map((e) => e.symSource.slice(4).toLowerCase()),
      );
      for (const fullFile of walkCtFiles(symDir)) {
        const relFile = path.relative(symDir, fullFile).replace(/\\/g, '/').toLowerCase();
        if (!registeredSymSources.has(relFile)) {
          issues.push(`Uncovered official FluidSIM 4.5 sym file: "${relFile}"`);
        }
      }
      for (const e of entries) {
        if (e.symSource.startsWith('builtin:') || e.symSource.startsWith('inline:')) continue;
        if (e.isMacro) {
          const relUnderSym = e.symSource.startsWith('sym/') ? e.symSource.slice(4) : e.symSource;
          if (!fs.existsSync(path.join(symDir, relUnderSym))) {
            issues.push(`${e.catalogType}: missing macro symSource file "${e.symSource}"`);
          }
          continue;
        }
        const relUnderSym = e.symSource.startsWith('sym/') ? e.symSource.slice(4) : e.symSource;
        const fullSymPath = path.join(symDir, relUnderSym);
        if (!fs.existsSync(fullSymPath)) {
          issues.push(`${e.catalogType}: missing symSource file "${e.symSource}"`);
          continue;
        }
        const extracted = extractPrototypeFromCtBuffer(fs.readFileSync(fullSymPath), e.symSource);
        if (!extracted) {
          issues.push(`${e.catalogType}: could not extract symbol from "${e.symSource}"`);
          continue;
        }
        if (extracted.cls !== e.fluidsimClass) {
          issues.push(`${e.catalogType}: class mismatch ${e.fluidsimClass} !== ${extracted.cls} in ${e.symSource}`);
        }
        const expectedGateCount = e.nativeSymGateCount ?? e.gates.length;
        if (extracted.gateCount !== expectedGateCount) {
          issues.push(`${e.catalogType}: gateCount mismatch ${expectedGateCount} !== ${extracted.gateCount} in ${e.symSource}`);
        }
        if (e.usesDxfSym !== extracted.hasDxfPrimList) {
          issues.push(`${e.catalogType}: usesDxfSym=${e.usesDxfSym} !== ${extracted.hasDxfPrimList} in ${e.symSource}`);
        }
        if (Boolean(e.usesDxfSym2) !== extracted.hasDxfPrimList2) {
          issues.push(`${e.catalogType}: usesDxfSym2=${Boolean(e.usesDxfSym2)} !== ${extracted.hasDxfPrimList2} in ${e.symSource}`);
        }
        if (Math.abs(e.sizeMm.width - extracted.widthMm) > 0.15 || Math.abs(e.sizeMm.height - extracted.heightMm) > 0.15) {
          issues.push(
            `${e.catalogType}: sizeMm ${e.sizeMm.width}x${e.sizeMm.height} !== ${extracted.widthMm}x${extracted.heightMm} in ${e.symSource}`,
          );
        }

        // Exact gate coordinate, order & connClass parity + verbatim BEGINSYM parity
        const dec = decodeCtContainer(fs.readFileSync(fullSymPath), e.symSource);
        const lines = dec.ctBody.split('\n');
        const objs: Array<{ idx: number; cls: string; x1: number; y1: number; x2: number; y2: number; props: string[] }> = [];
        const gateLinks: Array<{ gn: number; pid: number; cid: number }> = [];
        let curObj: (typeof objs)[number] | null = null;
        for (const ln of lines) {
          const om = ln.match(/^([A-Za-z0-9_+]+)\s+O(\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)/);
          if (om) {
            curObj = { idx: objs.length, cls: om[1], x1: Number(om[3]), y1: Number(om[4]), x2: Number(om[5]), y2: Number(om[6]), props: [] };
            objs.push(curObj);
            continue;
          }
          const gm = ln.match(/^gate(\d+)\s+#\s+(\d+)\s+(\d+)/);
          if (gm) {
            curObj = null;
            gateLinks.push({ gn: Number(gm[1]), pid: Number(gm[2]), cid: Number(gm[3]) });
            continue;
          }
          if (curObj && ln.startsWith(' ')) curObj.props.push(ln);
        }
        const hostObj = objs.find((o) => o.cls === e.fluidsimClass);
        const isValveCls = !e.nativeVerbatim && ['WV_2', 'WV_3', 'WV_4', 'WV_5'].includes(e.fluidsimClass);
        if (hostObj) {
          const hostGates = gateLinks.filter((g) => g.pid === hostObj.idx);
          for (const rg of e.gates) {
            if (isValveCls && rg.role === 'pilot') continue;
            if (!hostGates.some((g) => g.gn === rg.gateIndex)) {
              if (e.nativeSymGateCount !== undefined && rg.gateIndex > e.nativeSymGateCount) continue;
              issues.push(`${e.catalogType}: missing gate${rg.gateIndex} (port=${rg.portName}) in ${e.symSource}`);
              continue;
            }
            const hg = hostGates.find((g) => g.gn === rg.gateIndex)!;
            const child = objs[hg.cid];
            if (!child) continue;
            if (child.cls !== rg.connClass) {
              issues.push(`${e.catalogType}: gate${rg.gateIndex} connClass ${rg.connClass} !== ${child.cls} in ${e.symSource}`);
            }
            const dx = Math.round((((child.x1 + child.x2) / 2 - hostObj.x1) / FS_UNIT_PER_MM) * 100) / 100;
            const dy = Math.round((((child.y1 + child.y2) / 2 - hostObj.y1) / FS_UNIT_PER_MM) * 100) / 100;
            if (Math.abs(rg.offsetMm.x - dx) > 0.15 || Math.abs(rg.offsetMm.y - dy) > 0.15) {
              issues.push(
                `${e.catalogType}: gate${rg.gateIndex} (port=${rg.portName}) offset (${rg.offsetMm.x},${rg.offsetMm.y}) !== (${dx},${dy}) in ${e.symSource}`,
              );
            }
          }

          if (!isValveCls && e.usesDxfSym) {
            const symMap = new Map<number, string[]>();
            let inSym = false;
            let curSym = -1;
            for (const rawLn of dec.trailerText.split(/\r?\n/)) {
              const t = rawLn.trim();
              if (t === 'BEGINSYM') { inSym = true; continue; }
              if (t === 'ENDSYM') { inSym = false; curSym = -1; continue; }
              if (!inSym || !t) continue;
              const sm = t.match(/^SYM\s+(\d+)$/);
              if (sm) { curSym = Number(sm[1]); symMap.set(curSym, []); continue; }
              if (curSym >= 0) symMap.get(curSym)!.push(t);
            }
            const joined = hostObj.props.join('\n');
            const m1 = joined.match(/S dxf_prim_list V (\d+)/);
            const m2 = joined.match(/S dxf_prim_list2 V (\d+)/);
            const off1 = m1 ? (symMap.get(Number(m1[1])) ?? []) : [];
            const off2 = m2 ? (symMap.get(Number(m2[1])) ?? []) : [];
            const sym1Lines = e.nativeSymLists?.[0] ?? e.nativeSymLines1;
            const sym2Lines = e.nativeSymLists?.[1] ?? e.nativeSymLines2;
            if (!sym1Lines || sym1Lines.length !== off1.length) {
              issues.push(
                `${e.catalogType}: nativeSymLines1 count ${sym1Lines?.length ?? 0} !== ${off1.length} in ${e.symSource}`,
              );
            }
            if (e.usesDxfSym2 && (!sym2Lines || sym2Lines.length !== off2.length)) {
              issues.push(
                `${e.catalogType}: nativeSymLines2 count ${sym2Lines?.length ?? 0} !== ${off2.length} in ${e.symSource}`,
              );
            }
          }
        }
      }
    }
  }

  const verifiedCount = entries.filter((e) => e.verified).length;
  const ok = issues.length === 0 && verifiedCount === entries.length;
  process.stdout.write(
    JSON.stringify(
      {
        status: ok ? 'ok' : 'fail',
        totalPrototypes: entries.length,
        verifiedPrototypes: verifiedCount,
        issues,
        classes: entries.map((e) => ({
          catalogType: e.catalogType,
          fluidsimClass: e.fluidsimClass,
          sizeMm: e.sizeMm,
          gates: e.gates.length,
          symSource: e.symSource,
        })),
      },
      null,
      2,
    ) + '\n',
  );
  if (!ok) {
    process.exitCode = 1;
  }
}

const isCli =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  path.basename(process.argv[1]).startsWith('extract-fluidsim-prototypes');

if (isCli) {
  main();
}
