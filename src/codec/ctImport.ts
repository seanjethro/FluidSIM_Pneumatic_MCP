/**
 * FluidSIM 4.5 `.ct` Text Body -> Canonical IR v3 Importer (Level 5).
 *
 * Fixes all v2 parser defects:
 * - Strict 0-based object declaration index lookups (`obj.idx`)
 * - Zero `-32 mm` Y-coordinate drift across roundtrips via `_MCP_Y_SHIFT_MM`
 * - Accurate `EX3` (silencer) vs `EX1 + closed` (blind plug) vs `EX4` (open exhaust)
 * - Accurate Windows BGR `sig_color` decoding for `indicator_lamp` (`red=255`, `blue=16711680`)
 * - Registry-driven gate-to-port mapping (prevents `1<->2` swaps on `TimerClosedP`/`PPC`)
 * - Preserves `PEW`, `pressure_relief_valve`, standalone terminators, `BEGINDSD`, `COPREVIEW`, and decorative objects
 * - Collapses `_MCP_AUTO_FANOUT` junction chains cleanly back to multi-fanout host endpoints
 */

import type {
  CircuitDocument,
  ComponentNode,
  ConnectionEdge,
  DistanceRuleMarker,
  FluidSimFlippedCode,
  ValveActuationSide,
} from '../core/circuit';
import { FS_UNIT_PER_MM, flippedCodeToMirror } from '../core/d4Transform';
import { isForbiddenProtoKey } from '../core/safeMap';
import { getFluidSim45Prototype } from '../registry/fluidsim45Registry';
import {
  computeSemanticFingerprint,
  extractBinBlock,
  extractDsdBlock,
  getBoolProp,
  getCompLabelProp,
  getNumberProp,
  getScalarProp,
  parseCtBodyAst,
  type PreservedCtSections,
  type RawCtGate,
  type RawCtObject,
} from './ctAst';
import type { DecodedCtContainer } from './ctBinaryCodec';

function normalizeRotation(rot: number): 0 | 90 | 180 | 270 {
  const norm = ((Math.round(rot / 90) * 90) % 360 + 360) % 360;
  if (norm === 90 || norm === 180 || norm === 270) return norm;
  return 0;
}

function mapValveActuationSide(
  props: readonly string[],
  side: 'L' | 'R',
  solenoidLabel?: string,
  rollerLabel?: string,
): ValveActuationSide {
  const springKey = side === 'L' ? 'SPRING_L' : 'SPRING_R';
  const pneuSpringKey = side === 'L' ? 'PNEU_SPRING_L' : 'PNEU_SPRING_R';
  const elPnKey = side === 'L' ? 'ACTUATION_L_EL_PN' : 'ACTUATION_R_EL_PN';
  const meKey = side === 'L' ? 'ACTUATION_L_ME' : 'ACTUATION_R_ME';
  const maKey = side === 'L' ? 'ACTUATION_L_MA' : 'ACTUATION_R_MA';
  const intPilotKey = side === 'L' ? '_MCP_INT_PILOT_L' : '_MCP_INT_PILOT_R';

  const spring = getBoolProp(props, springKey);
  const pneuSpring = getBoolProp(props, pneuSpringKey);
  const elPn = getScalarProp(props, elPnKey) ?? '';
  const me = getScalarProp(props, meKey) ?? '';
  const ma = getScalarProp(props, maKey) ?? '';
  const hasManual = Boolean(ma && !ma.endsWith('N'));
  const pilotKey = side === 'L' ? 'PILOT_L' : 'PILOT_R';
  const hasIntPilot =
    getBoolProp(props, intPilotKey) ||
    getBoolProp(props, pilotKey) ||
    elPn.includes('PE3') ||
    (elPn.includes('PE1') && elPn.includes('PE2'));

  if (elPn.includes('PE1') || solenoidLabel) {
    return {
      type: 'solenoid',
      ...(solenoidLabel ? { label: solenoidLabel } : {}),
      ...(hasManual ? { manualOverride: true } : {}),
      ...(hasIntPilot ? { internalPilot: true } : {}),
    };
  }
  if (elPn.includes('PE2')) {
    return {
      type: 'pneumatic_pilot',
      ...(hasManual ? { manualOverride: true } : {}),
    };
  }
  if ((me && !me.endsWith('N')) || rollerLabel) {
    if (me.includes('ME3')) {
      return { type: 'idle_return_roller', ...(rollerLabel ? { label: rollerLabel } : {}) };
    }
    return { type: 'roller', ...(rollerLabel ? { label: rollerLabel } : {}) };
  }
  if (hasManual) {
    if (ma.includes('4F')) {
      return { type: 'detent' };
    }
    return { type: 'pushbutton' };
  }
  if (pneuSpring) {
    return {
      type: 'pneumatic_spring',
      ...(spring ? { springReturn: true } : {}),
    };
  }
  if (spring) {
    return { type: 'spring' };
  }
  return { type: 'none' };
}

function gateNumberToPortName(type: string, gateNum: number): string | undefined {
  // SSOT lookup from official FluidSIM 4.5 prototype registry
  const proto = getFluidSim45Prototype(type);
  const protoGate = proto?.gates.find((g) => g.gateIndex === gateNum);
  if (protoGate?.portName) {
    return protoGate.portName;
  }

  // Fallback for multi-gate junctions (up to 8 ports on manifolds)
  if (type === 'pneumatic_junction' || type === 'electrical_junction') {
    return gateNum >= 1 && gateNum <= 4 ? String(gateNum) : undefined;
  }
  if (type === 'pneumatic_manifold') {
    return gateNum >= 1 && gateNum <= 8 ? String(gateNum) : undefined;
  }
  return undefined;
}

function bgrIntToLampColor(bgr: number): string {
  // FluidSIM / Windows GDI COLORREF encoding: 0x00BBGGRR
  if (bgr === 255) return 'red';
  if (bgr === 65280 || bgr === 0x00ff00) return 'green';
  if (bgr === 65535 || bgr === 16776960) return 'yellow';
  if (bgr === 16711680) return 'blue';
  if (bgr === 16777215) return 'white';
  return 'green';
}

function parseSafeParamsJson(rawB64: string | undefined): Record<string, number | string | boolean> {
  if (!rawB64) return {};
  try {
    const parsed = JSON.parse(Buffer.from(rawB64, 'base64').toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, number | string | boolean> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (isForbiddenProtoKey(k)) continue;
      if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

const PORT_CLASSES = new Set([
  'PConnection',
  'EConnection',
  'UEConnection',
  'UMConnection',
  'UPEConnection',
  'DConnection',
  'GConnection',
]);
const DECORATIVE_CLASSES = new Set(['CAD_RECT', 'text', 'hupe']);

export function parseCtContainerToDocument(
  container: DecodedCtContainer,
  filePath = '',
): CircuitDocument {
  const ast = parseCtBodyAst(container.ctBody);
  const legacyMcp = /^ S _MCP_UNIT_PER_MM /m.test(container.ctBody) &&
    !/^0 0 0 # 0 0 0 0 0 0$/m.test(container.ctBody);
  const lineEndOffset = legacyMcp ? -5120 : 5120;
  const objByIdx = new Map<number, RawCtObject>();
  for (const obj of ast.objects) {
    objByIdx.set(obj.idx, obj);
  }

  const gatesByParent = new Map<number, RawCtGate[]>();
  const parentByChild = new Map<number, { parentId: number; gateNum: number }>();
  for (const g of ast.gates) {
    const arr = gatesByParent.get(g.parentId) ?? [];
    arr.push(g);
    gatesByParent.set(g.parentId, arr);
    parentByChild.set(g.childId, { parentId: g.parentId, gateNum: g.gateNum });
  }

  // 1. Collect all R_SCHALT distance-rule markers first so contact roles disambiguate cleanly
  const distanceRules: Array<{
    obj: RawCtObject;
    markers: DistanceRuleMarker[];
    cx: number;
    cy: number;
  }> = [];
  const allMarkerLabels = new Set<string>();

  for (const obj of ast.objects) {
    if (obj.cls !== 'R_SCHALT') continue;
    const markers: DistanceRuleMarker[] = [];
    for (let idx = 0; idx < 32; idx++) {
      const lbl = getScalarProp(obj.props, `label${idx}`);
      const posRaw = getScalarProp(obj.props, `pos${idx}`);
      if (lbl !== undefined && posRaw !== undefined) {
        const positionMm = Number(posRaw);
        if (lbl.trim().length > 0 && Number.isFinite(positionMm)) {
          markers.push({ label: lbl.trim(), positionMm });
          allMarkerLabels.add(lbl.trim());
        }
      }
    }
    distanceRules.push({
      obj,
      markers,
      cx: (obj.x1 + obj.x2) / 2,
      cy: (obj.y1 + obj.y2) / 2,
    });
  }

  const components: ComponentNode[] = [];
  const compIdByObjIdx = new Map<number, string>();
  const compTypeByObjIdx = new Map<number, string>();
  const autoFanoutOwnerByObjIdx = new Map<number, { compId: string; port: string }>();
  const manifoldSliceByObjIdx = new Map<number, number>();
  const manifoldIdSet = new Set<string>();
  const cylinderNodes: Array<{ node: ComponentNode; cx: number; cy: number }> = [];
  const preservedDecorativeObjects: string[] = [];

  const connectedPortObjIndices = new Set<number>();
  for (const con of ast.connections) {
    if (getBoolProp(con.props, '_MCP_MANIFOLD_LINK')) continue;
    if (getBoolProp(con.props, '_MCP_AUTO_FANOUT_BRIDGE')) continue;
    connectedPortObjIndices.add(con.portObjA);
    connectedPortObjIndices.add(con.portObjB);
  }

  // Extract MCP coordinate origin metadata if present on the title text object
  let detectedTitle = '';
  let titleObjIdx = -1;
  let explicitSheetWidthMm: number | undefined;
  let explicitSheetHeightMm: number | undefined;
  let explicitSheetDomain: CircuitDocument['metadata']['sheetDomain'];
  let explicitAllowExtElec: boolean | undefined;
  let parsedUnitPerMm = FS_UNIT_PER_MM;
  let parsedOriginX = 0;
  let parsedOriginY = 0;
  let parsedYShiftMm = 0;

  for (const obj of ast.objects) {
    if (obj.cls !== 'text' || getScalarProp(obj.props, '_MCP_LABEL_FOR')) continue;
    titleObjIdx = obj.idx;
    const upm = getNumberProp(obj.props, '_MCP_UNIT_PER_MM', NaN);
    const ox = getNumberProp(obj.props, '_MCP_ORIGIN_X', NaN);
    const oy = getNumberProp(obj.props, '_MCP_ORIGIN_Y', NaN);
    const ys = getNumberProp(obj.props, '_MCP_Y_SHIFT_MM', NaN);
    if (Number.isFinite(upm) && upm >= 512) parsedUnitPerMm = upm;
    if (Number.isFinite(ox)) parsedOriginX = ox;
    if (Number.isFinite(oy)) parsedOriginY = oy;
    if (Number.isFinite(ys)) parsedYShiftMm = ys;
    break;
  }

  const rawToMmX = (rx: number): number => Math.round(((rx - parsedOriginX) / parsedUnitPerMm) * 100) / 100;
  const rawToMmY = (ry: number): number =>
    Math.round(((ry - parsedOriginY) / parsedUnitPerMm + parsedYShiftMm) * 100) / 100;

  const usedIds = new Set<string>();
  const allocId = (preferred: string): string => {
    let candidate = preferred;
    let suffix = 2;
    while (usedIds.has(candidate)) {
      candidate = `${preferred}_${suffix++}`;
    }
    usedIds.add(candidate);
    return candidate;
  };

  for (const obj of ast.objects) {
    const objIdx = obj.idx;
    if (obj.cls === 'R_SCHALT') {
      if (getScalarProp(obj.props, '_MCP_CATALOG_TYPE') !== 'distance_rule_symbol') continue;
    }
    if (getScalarProp(obj.props, '_MCP_MACRO_MEMBER')) continue;

    // Handle standalone unattached PConnection terminators (exhaust_silencer / blind_plug)
    if (PORT_CLASSES.has(obj.cls)) {
      if (obj.cls === 'PConnection' && !parentByChild.has(objIdx)) {
        const mcpType = getScalarProp(obj.props, '_MCP_CATALOG_TYPE');
        const mcpId = getScalarProp(obj.props, '_MCP_ID');
        const exType = getScalarProp(obj.props, 'ex_type');
        const isClosed = getBoolProp(obj.props, 'closed');
        const isStandaloneTerm =
          mcpType === 'blind_plug' ||
          mcpType === 'exhaust_silencer' ||
          Boolean(mcpId) ||
          exType === 'EX3' ||
          isClosed;
        if (isStandaloneTerm) {
          const termType =
            mcpType === 'blind_plug' || isClosed ? 'blind_plug' : 'exhaust_silencer';
          const id = allocId(mcpId || `O${obj.objId}`);
          const lbl = getCompLabelProp(obj.props);
          const termNode: ComponentNode = {
            id,
            type: termType,
            ...(lbl ? { label: lbl } : {}),
            params: {},
            layout: { x: rawToMmX(obj.x1), y: rawToMmY(obj.y1), rotationDeg: normalizeRotation(obj.rot) },
            rawMetadata: { fluidsimClass: obj.cls, fluidsimObjId: obj.objId },
          };
          components.push(termNode);
          compIdByObjIdx.set(objIdx, id);
          compTypeByObjIdx.set(objIdx, termType);
        }
      }
      continue;
    }

    if (obj.cls === 'text' && getScalarProp(obj.props, '_MCP_CATALOG_TYPE') !== 'misc_text_component') {
      if (getScalarProp(obj.props, '_MCP_LABEL_FOR')) {
        continue;
      }
      const txt = getScalarProp(obj.props, 'text');
      if (!detectedTitle && txt && txt.trim().length > 0) {
        detectedTitle = txt.trim();
      }
      const sw = getNumberProp(obj.props, '_MCP_SHEET_W', NaN);
      const sh = getNumberProp(obj.props, '_MCP_SHEET_H', NaN);
      if (Number.isFinite(sw) && sw >= 100) explicitSheetWidthMm = sw;
      if (Number.isFinite(sh) && sh >= 100) explicitSheetHeightMm = sh;
      const sd = getScalarProp(obj.props, '_MCP_SHEET_DOMAIN');
      if (sd === 'pneumatic-only' || sd === 'electro-pneumatic' || sd === 'electrical-only') {
        explicitSheetDomain = sd;
      }
      if (getScalarProp(obj.props, '_MCP_ALLOW_EXT_ELEC') !== undefined) {
        explicitAllowExtElec = getBoolProp(obj.props, '_MCP_ALLOW_EXT_ELEC');
      }
      if (objIdx !== titleObjIdx || getScalarProp(obj.props, '_MCP_UNIT_PER_MM') === undefined) {
        // Keep genuine golden/decorative text annotations intact if non-title
        if (objIdx !== titleObjIdx) {
          preservedDecorativeObjects.push([obj.headerLine, ...obj.props].join('\n'));
        }
      }
      continue;
    }

    if (DECORATIVE_CLASSES.has(obj.cls) && !getScalarProp(obj.props, '_MCP_CATALOG_TYPE')) {
      preservedDecorativeObjects.push([obj.headerLine, ...obj.props].join('\n'));
      continue;
    }

    const customId = getScalarProp(obj.props, '_MCP_ID');
    const customType = getScalarProp(obj.props, '_MCP_TYPE');
    const catalogTypeHint = getScalarProp(obj.props, '_MCP_CATALOG_TYPE');
    const customParamsJson = getScalarProp(obj.props, '_MCP_PARAMS');
    const id = allocId(customId || `O${obj.objId}`);
    const objGates = (gatesByParent.get(objIdx) ?? []).slice().sort((a, b) => a.gateNum - b.gateNum);

    const rotDeg = normalizeRotation(obj.rot);
    const propFlip = getNumberProp(obj.props, 'FLIPPED', 0);
    const rawFlip = propFlip === 1 || propFlip === 2 || propFlip === 3 ? propFlip : obj.flip;
    const flipCode = (rawFlip === 1 || rawFlip === 2 || rawFlip === 3 ? rawFlip : 0) as FluidSimFlippedCode;
    const layout = {
      x: rawToMmX(obj.x1),
      y: rawToMmY(obj.y1),
      sectionCenterMm: getScalarProp(obj.props, '_MCP_SECTION_CENTER') === undefined
        ? undefined : getNumberProp(obj.props, '_MCP_SECTION_CENTER', 0),
      rotationDeg: rotDeg,
      ...(flipCode !== 0 ? { flipped: flipCode, mirror: flippedCodeToMirror(flipCode) } : {}),
    };

    const rawMetadata: Record<string, unknown> = {
      fluidsimClass: obj.cls,
      fluidsimObjId: obj.objId,
    };

    // Collapse _MCP_AUTO_FANOUT junctions cleanly back to their host port
    if (getBoolProp(obj.props, '_MCP_AUTO_FANOUT')) {
      const ownerRaw = getScalarProp(obj.props, '_MCP_FANOUT_OWNER');
      if (ownerRaw) {
        const colon = ownerRaw.lastIndexOf(':');
        if (colon > 0) {
          autoFanoutOwnerByObjIdx.set(objIdx, {
            compId: ownerRaw.slice(0, colon),
            port: ownerRaw.slice(colon + 1),
          });
          continue;
        }
      }
    }

    const manifoldId = getScalarProp(obj.props, '_MCP_MANIFOLD_ID');
    if (manifoldId && obj.cls === 'PTriconnection') {
      const sliceIdx = getNumberProp(obj.props, '_MCP_MANIFOLD_SLICE', 0);
      const busRole = getScalarProp(obj.props, '_MCP_MANIFOLD_ROLE') ?? 'supply';
      const lbl = getCompLabelProp(obj.props);
      manifoldSliceByObjIdx.set(objIdx, sliceIdx);
      compIdByObjIdx.set(objIdx, manifoldId);
      compTypeByObjIdx.set(objIdx, 'pneumatic_manifold');
      if (!manifoldIdSet.has(manifoldId)) {
        manifoldIdSet.add(manifoldId);
        usedIds.add(manifoldId);
        components.push({
          id: manifoldId,
          type: 'pneumatic_manifold',
          sectionLabel: getScalarProp(obj.props, '_MCP_SECTION_LABEL'),
          group: getScalarProp(obj.props, '_MCP_GROUP'),
          ...(lbl ? { label: lbl } : {}),
          params: { busRole },
          ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
          layout,
          rawMetadata,
        });
      }
      continue;
    }

    const elecRailOwner = getScalarProp(obj.props, '_MCP_ELEC_RAIL_OWNER');
    const elecRailType = getScalarProp(obj.props, '_MCP_ELEC_RAIL_TYPE');
    if (
      elecRailOwner &&
      elecRailType &&
      (obj.cls === 'ETriconnection' ||
        obj.cls === 'PTriconnection' ||
        obj.cls === 'DTriconnection' ||
        obj.cls === 'GTriconnection')
    ) {
      compIdByObjIdx.set(objIdx, elecRailOwner);
      compTypeByObjIdx.set(objIdx, elecRailType);
      if (
        (elecRailType === 'electrical_junction' ||
          elecRailType === 'pneumatic_junction' ||
          elecRailType === 'digital_junction' ||
          elecRailType === 'grafcet_junction') &&
        !manifoldIdSet.has(elecRailOwner)
      ) {
        const lbl = getCompLabelProp(obj.props);
        manifoldIdSet.add(elecRailOwner);
        usedIds.add(elecRailOwner);
        components.push({
          id: elecRailOwner,
          type: elecRailType,
          ...(lbl ? { label: lbl } : {}),
          params: {},
          ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
          layout,
          rawMetadata,
        });
      }
      continue;
    }

    let node: ComponentNode | null = null;

    const isNativeVerbatimHint =
      Boolean(catalogTypeHint && getFluidSim45Prototype(catalogTypeHint)?.nativeVerbatim) ||
      getBoolProp(obj.props, '_MCP_NATIVE_VERBATIM') ||
      getBoolProp(obj.props, '_MCP_MACRO_HOST');

    if (isNativeVerbatimHint && catalogTypeHint) {
      const lbl = getCompLabelProp(obj.props);
      node = {
        id,
        type: catalogTypeHint,
        ...(lbl ? { label: lbl } : {}),
        params: parseSafeParamsJson(customParamsJson),
        ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
        layout,
        rawMetadata,
      };
    } else if (customType) {
      const parsedParams = parseSafeParamsJson(customParamsJson);
      const lbl = getCompLabelProp(obj.props);
      const actLRaw = getScalarProp(obj.props, '_MCP_ACT_L');
      const actRRaw = getScalarProp(obj.props, '_MCP_ACT_R');
      const leftActuation = actLRaw
        ? (JSON.parse(Buffer.from(actLRaw, 'base64').toString('utf8')) as ValveActuationSide)
        : undefined;
      const rightActuation = actRRaw
        ? (JSON.parse(Buffer.from(actRRaw, 'base64').toString('utf8')) as ValveActuationSide)
        : undefined;
      node = {
        id,
        type: customType,
        ...(lbl ? { label: lbl } : {}),
        params: parsedParams,
        ...(leftActuation ? { leftActuation } : {}),
        ...(rightActuation ? { rightActuation } : {}),
        ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
        layout,
        rawMetadata,
      };
      if (customType === 'swivel_drive' || customType === 'cylinder_rodless' || customType === 'air_motor') {
        cylinderNodes.push({
          node,
          cx: (obj.x1 + obj.x2) / 2,
          cy: (obj.y1 + obj.y2) / 2,
        });
      }
    } else if (obj.cls === 'PPE1') {
      const pressureBar = getNumberProp(obj.props, 'P_LIM', 6.0);
      const maxFlowLMin = getNumberProp(obj.props, 'FLOW', 1000);
      const lbl = getCompLabelProp(obj.props);
      node = {
        id,
        type: 'air_source',
        ...(lbl ? { label: lbl } : {}),
        params: { pressureBar, maxFlowLMin },
        layout,
        rawMetadata,
      };
    } else if (
      obj.cls === 'PPE2' ||
      obj.cls === 'Wartungseinheit2' ||
      obj.cls === 'Wartungseinheit' ||
      obj.cls === 'CompressorFixedP'
    ) {
      const nominalPressureBar =
        obj.cls === 'CompressorFixedP'
          ? getNumberProp(obj.props, 'P_LIM', 6.0)
          : getNumberProp(obj.props, 'P_SOLL', 6.0);
      const lbl = getCompLabelProp(obj.props);
      node = {
        id,
        type: 'air_service_unit',
        ...(lbl ? { label: lbl } : {}),
        params: { nominalPressureBar },
        ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
        layout,
        rawMetadata,
      };
    } else if (obj.cls === 'FilterP') {
      const nominalFlowLMin = getNumberProp(obj.props, 'NN_FLOW', 500);
      const lbl = getCompLabelProp(obj.props);
      node = {
        id,
        type: 'air_filter',
        ...(lbl ? { label: lbl } : {}),
        params: { nominalFlowLMin },
        ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
        layout,
        rawMetadata,
      };
    } else if (obj.cls === 'PAV1') {
      const vacuumBar = getNumberProp(obj.props, '_MCP_VAC_BAR', -0.7);
      const minSupplyBar = getNumberProp(obj.props, '_MCP_MIN_SUP', 3.0);
      const origRot = getNumberProp(obj.props, '_MCP_ORIG_ROT', rotDeg);
      const lbl = getCompLabelProp(obj.props);
      node = {
        id,
        type: 'vacuum_suction_nozzle',
        ...(lbl ? { label: lbl } : {}),
        params: { vacuumBar, minSupplyBar },
        ...(origRot !== 0 ? { rotationDeg: normalizeRotation(origRot) } : {}),
        layout: { ...layout, rotationDeg: normalizeRotation(origRot) },
        rawMetadata,
      };
    } else if (obj.cls === 'PAV1S') {
      const gripThresholdBar = getNumberProp(obj.props, '_MCP_GRIP_BAR', -0.3);
      const lbl = getCompLabelProp(obj.props);
      node = {
        id,
        type: 'vacuum_sucker',
        ...(lbl ? { label: lbl } : {}),
        params: { gripThresholdBar },
        ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
        layout,
        rawMetadata,
      };
    } else if (obj.cls === 'PAR1b') {
      const maxAngleDeg = getNumberProp(obj.props, 'ALPHA', 180);
      const initialAngleDeg = getNumberProp(obj.props, '_MCP_INIT_DEG', 0);
      const torqueNm = getNumberProp(obj.props, '_MCP_TORQUE', 5);
      const externalLoadNm = getNumberProp(obj.props, '_MCP_LOAD_NM', 0);
      const origRot = getNumberProp(obj.props, '_MCP_ORIG_ROT', rotDeg);
      const lbl = getCompLabelProp(obj.props);
      let distanceRule: DistanceRuleMarker[] | undefined;
      const drJson = getScalarProp(obj.props, '_MCP_DR_JSON');
      if (drJson) {
        try {
          distanceRule = JSON.parse(Buffer.from(drJson, 'base64').toString('utf8')) as DistanceRuleMarker[];
        } catch {
          distanceRule = undefined;
        }
      }
      if (!distanceRule) {
        const l1 = getScalarProp(obj.props, 'l1');
        const l2 = getScalarProp(obj.props, 'l2');
        const markers: DistanceRuleMarker[] = [];
        if (l1 && l1 !== '0') markers.push({ label: l1, positionMm: 0, toleranceMm: 2 });
        if (l2 && l2 !== '0') markers.push({ label: l2, positionMm: maxAngleDeg, toleranceMm: 2 });
        if (markers.length > 0) distanceRule = markers;
      }
      node = {
        id,
        type: 'swivel_drive',
        ...(lbl ? { label: lbl } : {}),
        params: { maxAngleDeg, initialAngleDeg, torqueNm, externalLoadNm },
        ...(distanceRule ? { distanceRule } : {}),
        ...(origRot !== 0 ? { rotationDeg: normalizeRotation(origRot) } : {}),
        layout: { ...layout, rotationDeg: normalizeRotation(origRot) },
        rawMetadata,
      };
      cylinderNodes.push({
        node,
        cx: (obj.x1 + obj.x2) / 2,
        cy: (obj.y1 + obj.y2) / 2,
      });
    } else if (obj.cls === 'PTriconnection' || obj.cls === 'PVS4') {
      if (customId) {
        layout.x = rawToMmX((obj.x1 + obj.x2) / 2) - 2;
        layout.y = rawToMmY((obj.y1 + obj.y2) / 2) - 2;
      }
      const pGates = objGates.filter((g) => objByIdx.get(g.childId)?.cls === 'PConnection');
      const lbl = getCompLabelProp(obj.props);
      node = {
        id,
        type: pGates.length > 4 ? 'pneumatic_manifold' : 'pneumatic_junction',
        ...(lbl ? { label: lbl } : {}),
        params: pGates.length > 4 ? { busRole: 'supply' } : {},
        ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
        layout,
        rawMetadata,
      };
    } else if (obj.cls === 'CylDGPPAB') {
      const pGates = objGates.filter((g) => objByIdx.get(g.childId)?.cls === 'PConnection');
      const isRodless =
        getBoolProp(obj.props, 'SLEDGE') || getScalarProp(obj.props, 'piston') === 'CP_0M';
      const isSingleActing =
        !isRodless &&
        (getBoolProp(obj.props, 'SPRING_R') ||
          (getScalarProp(obj.props, 'description') ?? '').toLowerCase().includes('einfachwirkend') ||
          pGates.length <= 1);
      const strokeMm = getNumberProp(obj.props, 'HUB', isRodless ? 200 : isSingleActing ? 50 : 100);
      const areaCapCm2 = getNumberProp(obj.props, 'A_K', 3.14159);
      const areaRingCm2 = getNumberProp(obj.props, 'A_R', 2.63894);
      const pistonDiameterMm = Math.max(6, Math.round(20 * Math.sqrt(Math.max(0.1, areaCapCm2) / Math.PI)));
      const rodAreaCm2 = Math.max(0.03, areaCapCm2 - areaRingCm2);
      const rodDiameterMm = Math.max(2, Math.round(20 * Math.sqrt(rodAreaCm2 / Math.PI)));
      const externalLoadN = Math.max(0, getNumberProp(obj.props, 'F', 0));
      const initialPositionMm = Math.max(0, getNumberProp(obj.props, 'S', 0));
      const lbl = getCompLabelProp(obj.props);
      const springForceN = getNumberProp(obj.props, '_MCP_SPRING_N', 25);

      node = {
        id,
        type: isRodless
          ? 'cylinder_rodless'
          : isSingleActing
            ? 'cylinder_single_acting'
            : 'cylinder_double_acting',
        ...(lbl ? { label: lbl } : {}),
        params: isRodless
          ? { strokeMm, pistonDiameterMm, externalLoadN, initialPositionMm }
          : isSingleActing
            ? { strokeMm, pistonDiameterMm, springForceN, externalLoadN, initialPositionMm }
            : {
                strokeMm,
                pistonDiameterMm,
                rodDiameterMm,
                externalLoadN,
                cushioning: getBoolProp(obj.props, 'DAMPING_R') || getBoolProp(obj.props, 'DAMPING_L'),
                initialPositionMm,
              },
        ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
        layout,
        rawMetadata,
      };
      cylinderNodes.push({
        node,
        cx: (obj.x1 + obj.x2) / 2,
        cy: (obj.y1 + obj.y2) / 2,
      });
    } else if (obj.cls === 'MotorP' || catalogTypeHint === 'air_motor') {
      const lbl = getCompLabelProp(obj.props);
      const displacementCm3 = getNumberProp(obj.props, '_MCP_DISP_CM3', 10);
      const bidirectional = getScalarProp(obj.props, '_MCP_BIDIR') !== 'FALSE';
      node = {
        id,
        type: 'air_motor',
        ...(lbl ? { label: lbl } : {}),
        params: { displacementCm3, bidirectional },
        ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
        layout,
        rawMetadata,
      };
    } else if (
      obj.cls === 'WV_2' ||
      obj.cls === 'WV_3' ||
      obj.cls === 'WV_4' ||
      obj.cls === 'WV_5'
    ) {
      const bodyCount = getNumberProp(obj.props, 'BODY_COUNT', 2);
      const valveType =
        obj.cls === 'WV_2'
          ? 'valve_2_2'
          : obj.cls === 'WV_3'
            ? 'valve_3_2'
            : obj.cls === 'WV_4'
              ? 'valve_4_2'
              : bodyCount >= 3
                ? 'valve_5_3'
                : 'valve_5_2';

      let solLeft: string | undefined;
      let solRight: string | undefined;
      let rolLeft: string | undefined;
      let rolRight: string | undefined;

      const ueGates = objGates.filter((g) => objByIdx.get(g.childId)?.cls === 'UEConnection');
      const umGates = objGates.filter((g) => objByIdx.get(g.childId)?.cls === 'UMConnection');
      if (ueGates[0]) solLeft = getScalarProp(objByIdx.get(ueGates[0].childId)!.props, 'label');
      if (ueGates[1]) solRight = getScalarProp(objByIdx.get(ueGates[1].childId)!.props, 'label');
      if (umGates[0]) rolLeft = getScalarProp(objByIdx.get(umGates[0].childId)!.props, 'label');
      if (umGates[1]) rolRight = getScalarProp(objByIdx.get(umGates[1].childId)!.props, 'label');

      const leftAct = mapValveActuationSide(obj.props, 'L', solLeft, rolLeft);
      const rightAct = mapValveActuationSide(obj.props, 'R', solRight, rolRight);
      const lbl = getCompLabelProp(obj.props);
      const switchedPos = getScalarProp(obj.props, 'SWITCHED_POS') ?? '';
      const switchedPosR = getScalarProp(obj.props, 'SWITCHED_POS_R') ?? '';
      const switchedPosM = getScalarProp(obj.props, 'SWITCHED_POS_M') ?? '';

      const params: Record<string, number | string | boolean> = {
        nominalFlowLMin: getNumberProp(obj.props, 'NN_FLOW', valveType === 'valve_5_2' || valveType === 'valve_5_3' ? 500 : 300),
      };
      if (valveType === 'valve_2_2') {
        const isNo =
          switchedPosR.includes('C2O') ||
          switchedPos.includes('C2B') ||
          switchedPosR.includes('C2P') ||
          getBoolProp(obj.props, '_MCP_NO');
        params.normallyOpen = isNo;
        params.normalState = isNo ? 'NO' : 'NC';
      } else if (valveType === 'valve_3_2') {
        const isNo = switchedPosR.includes('C3P') || switchedPos.includes('C3C');
        params.normallyOpen = isNo;
        params.normalState = isNo ? 'NO' : 'NC';
      }
      if (valveType === 'valve_5_3') {
        params.centerType = switchedPosM.includes('C5E')
          ? 'exhaust'
          : switchedPosM.includes('C5P')
            ? 'pressurized'
            : 'closed';
      }

      node = {
        id,
        type: valveType,
        ...(lbl ? { label: lbl } : {}),
        params,
        leftActuation: leftAct,
        rightActuation: rightAct,
        ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
        layout,
        rawMetadata,
      };
    } else if (obj.cls === 'DV_P1' || obj.cls === 'ThrottleP') {
      const openingPct = Math.max(1, Math.min(100, getNumberProp(obj.props, 'LEVEL', 50)));
      const lbl = getCompLabelProp(obj.props);
      node = {
        id,
        type: catalogTypeHint === 'orifice' ? 'orifice' : 'throttle_valve',
        ...(lbl ? { label: lbl } : {}),
        params: { openingPct },
        ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
        layout,
        rawMetadata,
      };
    } else if (obj.cls === 'NozzleP') {
      const openingPct = Math.max(1, Math.min(100, getNumberProp(obj.props, 'LEVEL', 50)));
      const lbl = getCompLabelProp(obj.props);
      node = {
        id,
        type: catalogTypeHint === 'orifice' ? 'orifice' : 'nozzle',
        ...(lbl ? { label: lbl } : {}),
        params: { openingPct },
        ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
        layout,
        rawMetadata,
      };
    } else if (obj.cls === 'CheckValveP') {
      const crackingPressureBar = getNumberProp(obj.props, 'P_V', 0.05);
      const lbl = getCompLabelProp(obj.props);
      node = {
        id,
        type: 'check_valve',
        ...(lbl ? { label: lbl } : {}),
        params: { crackingPressureBar },
        ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
        layout,
        rawMetadata,
      };
    } else if (obj.cls === 'CheckValveSpringLoadedP') {
      const crackingPressureBar = getNumberProp(obj.props, 'P_V', 0.3);
      const lbl = getCompLabelProp(obj.props);
      node = {
        id,
        type: 'check_valve_spring',
        ...(lbl ? { label: lbl } : {}),
        params: { crackingPressureBar },
        ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
        layout,
        rawMetadata,
      };
    } else if (obj.cls === 'CheckValvePilotOperatedSpringLoadedP') {
      const crackingPressureBar = getNumberProp(obj.props, 'P_V', 0.2);
      const pilotUnlockBar = getNumberProp(obj.props, '_MCP_PILOT_UNLOCK', 1.5);
      const lbl = getCompLabelProp(obj.props);
      node = {
        id,
        type: 'check_valve_pilot_open',
        ...(lbl ? { label: lbl } : {}),
        params: { crackingPressureBar, pilotUnlockBar },
        ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
        layout,
        rawMetadata,
      };
    } else if (obj.cls === 'PVS1') {
      const lbl = getCompLabelProp(obj.props);
      node = {
        id,
        type: 'dual_pressure_valve_and',
        ...(lbl ? { label: lbl } : {}),
        params: {},
        ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
        layout,
        rawMetadata,
      };
    } else if (obj.cls === 'PVS2') {
      const lbl = getCompLabelProp(obj.props);
      node = {
        id,
        type: 'quick_exhaust_valve',
        ...(lbl ? { label: lbl } : {}),
        params: {},
        ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
        layout,
        rawMetadata,
      };
    } else if (obj.cls === 'PVS3') {
      const lbl = getCompLabelProp(obj.props);
      node = {
        id,
        type: 'shuttle_valve_or',
        ...(lbl ? { label: lbl } : {}),
        params: {},
        ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
        layout,
        rawMetadata,
      };
    } else if (obj.cls === 'DRSV2_pneu') {
      const pGates = objGates.filter((g) => objByIdx.get(g.childId)?.cls === 'PConnection');
      const lbl = getCompLabelProp(obj.props);
      if (pGates.length >= 3) {
        node = {
          id,
          type: 'dual_pressure_valve_and',
          ...(lbl ? { label: lbl } : {}),
          params: {},
          ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
          layout,
          rawMetadata,
        };
      } else {
        const level = getNumberProp(obj.props, 'LEVEL', 50);
        const openingPct = Math.max(1, Math.min(100, level > 0 ? level : 50));
        const freeFlowDirection = getScalarProp(obj.props, '_MCP_FREE_FLOW') === '2_to_1' ? '2_to_1' : '1_to_2';
        node = {
          id,
          type: 'flow_control_one_way',
          ...(lbl ? { label: lbl } : {}),
          params: { openingPct, freeFlowDirection },
          ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
          layout,
          rawMetadata,
        };
      }
    } else if (obj.cls === 'PressureReducingValve3WaysAdjustableP') {
      const setPressureBar = getNumberProp(obj.props, 'P_SOLL', 4.0);
      const lbl = getCompLabelProp(obj.props);
      node = {
        id,
        type: 'pressure_regulator',
        ...(lbl ? { label: lbl } : {}),
        params: { setPressureBar },
        ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
        layout,
        rawMetadata,
      };
    } else if (obj.cls === 'PEW') {
      const resolvedType =
        catalogTypeHint === 'pressure_switch_differential'
          ? 'pressure_switch_differential'
          : 'pressure_switch_pew';
      const pressureBar = getNumberProp(obj.props, 'P_SOLL', resolvedType === 'pressure_switch_pew' ? 3.0 : -0.5);
      const hysteresisBar = getNumberProp(obj.props, '_MCP_HYST', 0.05);
      const triggerModeRaw = getScalarProp(obj.props, '_MCP_TRIG_MODE');
      const triggerMode =
        triggerModeRaw === 'above' || triggerModeRaw === 'below' ? triggerModeRaw : 'auto';
      const lbl = getCompLabelProp(obj.props);
      node = {
        id,
        type: resolvedType,
        ...(lbl ? { label: lbl } : {}),
        params: { pressureBar, hysteresisBar, triggerMode },
        ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
        layout,
        rawMetadata,
      };
    } else if (obj.cls === 'PSW1') {
      const pressureBar = getNumberProp(obj.props, 'P_SOLL', -0.5);
      const hysteresisBar = getNumberProp(obj.props, '_MCP_HYST', 0.05);
      const triggerModeRaw = getScalarProp(obj.props, '_MCP_TRIG_MODE');
      const triggerMode =
        triggerModeRaw === 'above' || triggerModeRaw === 'below' ? triggerModeRaw : 'auto';
      const lbl = getCompLabelProp(obj.props);
      node = {
        id,
        type: 'pressure_switch_differential',
        ...(lbl ? { label: lbl } : {}),
        params: { pressureBar, hysteresisBar, triggerMode },
        ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
        layout,
        rawMetadata,
      };
    } else if (
      obj.cls === 'PressureIndicatorP' ||
      obj.cls === 'PressureGaugeP' ||
      obj.cls === 'ManometerP' ||
      obj.cls === 'PM1'
    ) {
      const lbl = getCompLabelProp(obj.props);
      node = {
        id,
        type: 'pressure_gauge',
        ...(lbl ? { label: lbl } : {}),
        params: { minBar: -1, maxBar: 10 },
        ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
        layout,
        rawMetadata,
      };
    } else if (obj.cls === 'AccPneu2' || obj.cls === 'AccPneu1' || obj.cls === 'ReservoirP' || obj.cls === 'AirTankP') {
      const volumeL = getNumberProp(obj.props, 'VOLUME', getNumberProp(obj.props, 'VOL', getNumberProp(obj.props, 'V', 1.0)));
      const lbl = getCompLabelProp(obj.props);
      node = {
        id,
        type: 'air_reservoir',
        ...(lbl ? { label: lbl } : {}),
        params: { volumeL },
        ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
        layout,
        rawMetadata,
      };
    } else if (
      obj.cls === 'TimerClosedP' ||
      obj.cls === 'TimeDelayValveP' ||
      obj.cls === 'TimerValveP'
    ) {
      const rawDelayMs = getNumberProp(obj.props, '_MCP_DELAY_MS', NaN);
      const rawDelay = getNumberProp(obj.props, 'DELAY_TIME', getNumberProp(obj.props, 'T_V', 3));
      const delayMs = Number.isFinite(rawDelayMs)
        ? rawDelayMs
        : rawDelay <= 60
          ? Math.round(rawDelay * 1000)
          : rawDelay;
      const normalState = (getScalarProp(obj.props, 'NORMAL_STATE') ?? '').toUpperCase() === 'NO' ? 'NO' : 'NC';
      const lbl = getCompLabelProp(obj.props);
      node = {
        id,
        type: 'time_delay_valve',
        ...(lbl ? { label: lbl } : {}),
        params: { delayMs, normalState },
        ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
        layout,
        rawMetadata,
      };
    } else if (obj.cls === 'PressureCompensatorCloserAdjustableP' || obj.cls === 'DFV') {
      const thresholdBar = getNumberProp(obj.props, 'P_SOLL', getNumberProp(obj.props, 'P_V', 4.0));
      const lbl = getCompLabelProp(obj.props);
      node = {
        id,
        type: 'pressure_sequence_valve',
        ...(lbl ? { label: lbl } : {}),
        params: { thresholdBar },
        ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
        layout,
        rawMetadata,
      };
    } else if (obj.cls === 'DRV2_pneu' || catalogTypeHint === 'pressure_relief_valve') {
      const reliefPressureBar = getNumberProp(obj.props, 'P_SOLL', getNumberProp(obj.props, 'P_V', 6.5));
      const lbl = getCompLabelProp(obj.props);
      node = {
        id,
        type: 'pressure_relief_valve',
        ...(lbl ? { label: lbl } : {}),
        params: { reliefPressureBar },
        ...(rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
        layout,
        rawMetadata,
      };
    } else if (obj.cls === 'pol2' || obj.cls === 'L24V' || obj.cls === 'E_U001') {
      const lbl = getCompLabelProp(obj.props);
      node = { id, type: 'power_24v', ...(lbl ? { label: lbl } : {}), params: { voltageV: 24 }, layout, rawMetadata };
    } else if (obj.cls === 'pol1' || obj.cls === 'L0V' || obj.cls === 'E_U002') {
      const lbl = getCompLabelProp(obj.props);
      node = { id, type: 'power_0v', ...(lbl ? { label: lbl } : {}), params: {}, layout, rawMetadata };
    } else if (obj.cls === 'ETriconnection') {
      const lbl = getCompLabelProp(obj.props);
      node = { id, type: 'electrical_junction', ...(lbl ? { label: lbl } : {}), params: {}, layout, rawMetadata };
    } else if (obj.cls === 'DTriconnection') {
      const lbl = getCompLabelProp(obj.props);
      node = { id, type: 'digital_junction', ...(lbl ? { label: lbl } : {}), params: {}, layout, rawMetadata };
    } else if (obj.cls === 'GTriconnection') {
      const lbl = getCompLabelProp(obj.props);
      node = { id, type: 'grafcet_junction', ...(lbl ? { label: lbl } : {}), params: {}, layout, rawMetadata };
    } else if (
      obj.cls === 'E_S011' ||
      obj.cls === 'E_S031' ||
      obj.cls === 'E_S021' ||
      obj.cls === 'LTaster_s' ||
      obj.cls === 'LSchalter_s'
    ) {
      const lbl = getCompLabelProp(obj.props);
      const isDetent =
        obj.cls === 'E_S031' ||
        obj.cls === 'E_S021' ||
        obj.cls === 'LSchalter_s' ||
        getBoolProp(obj.props, '_MCP_DETENT');
      node = {
        id,
        type: 'pushbutton_no',
        ...(lbl ? { label: lbl } : {}),
        params: { detent: isDetent },
        layout,
        rawMetadata,
      };
    } else if (
      obj.cls === 'E_S012' ||
      obj.cls === 'E_S032' ||
      obj.cls === 'E_S022' ||
      obj.cls === 'LTaster_o' ||
      obj.cls === 'LSchalter_o' ||
      obj.cls === 'LNotAus'
    ) {
      const lbl = getCompLabelProp(obj.props);
      const isDetent =
        obj.cls === 'E_S032' ||
        obj.cls === 'E_S022' ||
        obj.cls === 'LSchalter_o' ||
        obj.cls === 'LNotAus' ||
        getBoolProp(obj.props, '_MCP_DETENT');
      node = {
        id,
        type: 'pushbutton_nc',
        ...(lbl ? { label: lbl } : {}),
        params: { detent: isDetent },
        layout,
        rawMetadata,
      };
    } else if (
      obj.cls === 'E_S001' ||
      obj.cls === 'E_S002' ||
      obj.cls === 'LSchliesser' ||
      obj.cls === 'LSchliesser_r' ||
      obj.cls === 'LSchliesser_p' ||
      obj.cls === 'LOeffner' ||
      obj.cls === 'LOeffner_r' ||
      obj.cls === 'LOeffner_p' ||
      obj.cls === 'E_B001'
    ) {
      const lbl = getCompLabelProp(obj.props);
      const switchType = getNumberProp(obj.props, 'SWITCH_TYPE', 0);
      const isProximity =
        obj.cls === 'E_B001' || catalogTypeHint === 'proximity_switch_magnetic';
      const isLimit =
        !isProximity &&
        (switchType === 1 ||
          obj.cls.endsWith('_r') ||
          obj.cls.endsWith('_p') ||
          (lbl !== undefined && allMarkerLabels.has(lbl)));
      const isNc = obj.cls === 'E_S002' || obj.cls.startsWith('LOeffner');
      const type = isProximity
        ? 'proximity_switch_magnetic'
        : isLimit
          ? isNc
            ? 'limit_switch_nc'
            : 'limit_switch_no'
          : isNc
            ? 'relay_contact_nc'
            : 'relay_contact_no';
      node = {
        id,
        type,
        ...(lbl ? { label: lbl } : {}),
        params: {},
        layout,
        rawMetadata,
      };
    } else if (
      obj.cls === 'LWechsler' ||
      obj.cls === 'E_S003' ||
      obj.cls === 'E_S013' ||
      obj.cls === 'E_S023'
    ) {
      const lbl = getCompLabelProp(obj.props);
      node = {
        id,
        type: 'relay_contact_changeover',
        ...(lbl ? { label: lbl } : {}),
        params: {},
        layout,
        rawMetadata,
      };
    } else if (obj.cls === 'E_K001' || obj.cls === 'LRelais' || obj.cls === 'LRelaismagnet') {
      const lbl = getCompLabelProp(obj.props);
      node = {
        id,
        type: 'relay_coil',
        ...(lbl ? { label: lbl } : {}),
        params: {},
        layout,
        rawMetadata,
      };
    } else if (obj.cls === 'E_K008' || obj.cls === 'LRelaismagnet_anzver') {
      const lbl = getCompLabelProp(obj.props);
      const delayTenths = getNumberProp(obj.props, 'DELAY_TIME', 10);
      node = {
        id,
        type: 'timer_relay_on_delay',
        ...(lbl ? { label: lbl } : {}),
        params: { delayMs: Math.max(10, Math.round(delayTenths * 100)) },
        layout,
        rawMetadata,
      };
    } else if (obj.cls === 'LRelaismagnet_abfver' || obj.cls === 'E_K009') {
      const lbl = getCompLabelProp(obj.props);
      const delayTenths = getNumberProp(obj.props, 'DELAY_TIME', 10);
      node = {
        id,
        type: 'timer_relay_off_delay',
        ...(lbl ? { label: lbl } : {}),
        params: { delayMs: Math.max(10, Math.round(delayTenths * 100)) },
        layout,
        rawMetadata,
      };
    } else if (obj.cls === 'E_P010' || obj.cls === 'LZaehler') {
      const lbl = getCompLabelProp(obj.props);
      const presetCount = Math.max(1, Math.round(getNumberProp(obj.props, 'N', 3)));
      node = {
        id,
        type: 'electrical_counter',
        ...(lbl ? { label: lbl } : {}),
        params: { presetCount },
        layout,
        rawMetadata,
      };
    } else if (obj.cls === 'E_Y001' || obj.cls === 'E_Y002' || obj.cls === 'LMagnetventil') {
      const lbl = getCompLabelProp(obj.props);
      node = {
        id,
        type: 'valve_solenoid',
        ...(lbl ? { label: lbl } : {}),
        params: {},
        layout,
        rawMetadata,
      };
    } else if (obj.cls === 'lampe' || obj.cls === 'LLampe' || obj.cls === 'E_H001' || obj.cls === 'E_H002') {
      const lbl = getCompLabelProp(obj.props);
      const rgb = getNumberProp(obj.props, 'sig_color', 65280);
      node = {
        id,
        type: 'indicator_lamp',
        ...(lbl ? { label: lbl } : {}),
        params: { color: bgrIntToLampColor(rgb) },
        layout,
        rawMetadata,
      };
    } else {
      preservedDecorativeObjects.push([obj.headerLine, ...obj.props].join('\n'));
      continue;
    }

    if (node) {
      const propFlip2 = getNumberProp(obj.props, 'FLIPPED', 0);
      const rawFlip2 = propFlip2 === 1 || propFlip2 === 2 || propFlip2 === 3 ? propFlip2 : obj.flip;
      const flipVal = (rawFlip2 === 1 || rawFlip2 === 2 || rawFlip2 === 3 ? rawFlip2 : 0) as FluidSimFlippedCode;
      if (flipVal !== 0) {
        node.flipped = flipVal;
        node.mirror = flippedCodeToMirror(flipVal);
      }
      const secLbl = getScalarProp(obj.props, '_MCP_SECTION_LABEL');
      if (secLbl) node.sectionLabel = secLbl;
      const grp = getScalarProp(obj.props, '_MCP_GROUP');
      if (grp) node.group = grp;

      components.push(node);
      compIdByObjIdx.set(objIdx, node.id);
      compTypeByObjIdx.set(objIdx, node.type);
    }
  }

  // Bind each R_SCHALT distance rule to the nearest actuator (or explicit _MCP_OWNER_ID)
  for (const dr of distanceRules) {
    if (dr.markers.length === 0) continue;
    const explicitOwner = getScalarProp(dr.obj.props, '_MCP_OWNER_ID');
    let targetCyl: ComponentNode | undefined;
    if (explicitOwner) {
      targetCyl = cylinderNodes.find((c) => c.node.id === explicitOwner)?.node;
    }
    if (!targetCyl && cylinderNodes.length > 0) {
      let bestDist = Infinity;
      for (const c of cylinderNodes) {
        const dx = c.cx - dr.cx;
        const dy = c.cy - dr.cy;
        const dist = dx * dx + dy * dy;
        if (dist < bestDist) {
          bestDist = dist;
          targetCyl = c.node;
        }
      }
    }
    if (targetCyl) {
      targetCyl.distanceRule = [...(targetCyl.distanceRule ?? []), ...dr.markers];
    }
  }

  // Recenter multi-slice pneumatic_manifold layout at the midpoint of its emitted slices
  // so re-exporting after a title or metadata change preserves exact slice coordinates.
  if (manifoldSliceByObjIdx.size > 0) {
    const boundsByManifold = new Map<string, { minX: number; maxX: number; minY: number; maxY: number }>();
    for (const [objIdx] of manifoldSliceByObjIdx.entries()) {
      const mId = compIdByObjIdx.get(objIdx);
      const o = objByIdx.get(objIdx);
      if (!mId || !o) continue;
      const b = boundsByManifold.get(mId);
      if (!b) {
        boundsByManifold.set(mId, { minX: o.x1, maxX: o.x2, minY: o.y1, maxY: o.y2 });
      } else {
        b.minX = Math.min(b.minX, o.x1);
        b.maxX = Math.max(b.maxX, o.x2);
        b.minY = Math.min(b.minY, o.y1);
        b.maxY = Math.max(b.maxY, o.y2);
      }
    }
    for (const c of components) {
      if (c.type !== 'pneumatic_manifold' || !c.layout) continue;
      const b = boundsByManifold.get(c.id);
      if (!b) continue;
      const proto = getFluidSim45Prototype(c.type);
      const wMm = proto?.sizeMm.width ?? 24;
      const hMm = proto?.sizeMm.height ?? 6;
      const midCx = (b.minX + b.maxX) / 2;
      const midCy = (b.minY + b.maxY) / 2;
      const firstSliceIdx = Array.from(manifoldSliceByObjIdx.entries())
        .filter(([idx]) => compIdByObjIdx.get(idx) === c.id)
        .sort((a, b) => a[1] - b[1])[0]?.[0];
      const firstSliceObj = firstSliceIdx !== undefined ? objByIdx.get(firstSliceIdx) : undefined;
      const explicitX = firstSliceObj ? getNumberProp(firstSliceObj.props, '_MCP_MANIFOLD_X', NaN) : NaN;
      const explicitY = firstSliceObj ? getNumberProp(firstSliceObj.props, '_MCP_MANIFOLD_Y', NaN) : NaN;
      c.layout.x = Number.isFinite(explicitX)
        ? explicitX
        : Number((((midCx - parsedOriginX) / parsedUnitPerMm) - wMm / 2).toFixed(2));
      c.layout.y = Number.isFinite(explicitY)
        ? explicitY
        : Number((((midCy - parsedOriginY) / parsedUnitPerMm) + parsedYShiftMm - hMm / 2).toFixed(2));
      const explicitOffB64 = firstSliceObj ? getScalarProp(firstSliceObj.props, '_MCP_MANIFOLD_OFFSETS_B64') : undefined;
      if (explicitOffB64) {
        try {
          const parsedOff = JSON.parse(Buffer.from(explicitOffB64, 'base64').toString('utf8')) as Record<string, number>;
          if (parsedOff && typeof parsedOff === 'object' && !Array.isArray(parsedOff)) {
            c.layout.tapOffsetsMm = { ...parsedOff };
          }
        } catch {
          // ignore malformed metadata
        }
      }
      for (const idx of manifoldSliceByObjIdx.keys()) {
        if (compIdByObjIdx.get(idx) !== c.id) continue;
        const slice = objByIdx.get(idx)!;
        if (!getBoolProp(slice.props, '_MCP_RAIL')) continue;
        if (explicitOffB64) continue;
        const sliceGates = gatesByParent.get(idx) ?? [];
        const tap =
          sliceGates.find(g => g.gateNum === 3 && getScalarProp(objByIdx.get(g.childId)?.props ?? [], '_MCP_MANIFOLD_PORT') !== undefined) ??
          sliceGates.find(g => g.gateNum === 2 && getScalarProp(objByIdx.get(g.childId)?.props ?? [], '_MCP_MANIFOLD_PORT') !== undefined);
        const port = tap && getScalarProp(objByIdx.get(tap.childId)?.props ?? [], '_MCP_MANIFOLD_PORT');
        if (port && /^\d+$/.test(port)) {
          const x = ((slice.x1 + slice.x2) / 2 - parsedOriginX) / parsedUnitPerMm;
          (c.layout.tapOffsetsMm ??= {})[port] = Number((x - c.layout.x).toFixed(2));
        }
      }
    }
  }

  // Reconstruct ConnectionEdges
  const connections: ConnectionEdge[] = [];
  const usedEdgeIds = new Set<string>();
  const allocEdgeId = (preferred: string): string => {
    let candidate = preferred;
    let suffix = 2;
    while (usedEdgeIds.has(candidate)) {
      candidate = `${preferred}_${suffix++}`;
    }
    usedEdgeIds.add(candidate);
    return candidate;
  };

  const seenPortPairs = new Set<string>();
  const recordEdge = (
    compIdA: string,
    portA: string,
    compIdB: string,
    portB: string,
    domain: 'pneumatic' | 'electrical' | 'digital' | 'grafcet',
    preferredId: string,
    waypoints?: Array<{ x: number; y: number }>,
  ): void => {
    if (compIdA === compIdB && portA === portB) return;
    const ka = `${compIdA}:${portA}`;
    const kb = `${compIdB}:${portB}`;
    const pairKey = ka < kb ? `${ka}<->${kb}` : `${kb}<->${ka}`;
    if (seenPortPairs.has(pairKey)) return;
    seenPortPairs.add(pairKey);
    connections.push({
      id: allocEdgeId(preferredId),
      from: { componentId: compIdA, port: portA },
      to: { componentId: compIdB, port: portB },
      domain,
      ...(waypoints && waypoints.length >= 2 ? { waypoints } : {}),
    });
  };

  const directJunctionPortCursor = new Map<string, number>();

  const resolveEndpoint = (
    endpointIdx: number,
  ): { compId: string; port: string; cls: string; portObj?: RawCtObject } | undefined => {
    const p = parentByChild.get(endpointIdx);
    if (p) {
      const fanoutOwner = autoFanoutOwnerByObjIdx.get(p.parentId);
      if (fanoutOwner) {
        const portObj = objByIdx.get(endpointIdx);
        return {
          compId: fanoutOwner.compId,
          port: fanoutOwner.port,
          cls: objByIdx.get(p.parentId)?.cls ?? '',
          portObj,
        };
      }

      const compId = compIdByObjIdx.get(p.parentId);
      const compType = compTypeByObjIdx.get(p.parentId);
      const parentObj = objByIdx.get(p.parentId);
      if (!compId || !compType) return undefined;

      const sliceIdx = manifoldSliceByObjIdx.get(p.parentId);
      if (sliceIdx !== undefined) {
        const portObj = objByIdx.get(endpointIdx);
        const explicitPort = portObj ? getScalarProp(portObj.props, '_MCP_MANIFOLD_PORT') : undefined;
        if (explicitPort) {
          return { compId, port: explicitPort, cls: parentObj?.cls ?? '', portObj };
        }
        let mappedPort: string | undefined;
        if (sliceIdx === 0 && p.gateNum >= 1 && p.gateNum <= 3) mappedPort = String(p.gateNum);
        else if (sliceIdx === 1 && p.gateNum === 2) mappedPort = '4';
        else if (sliceIdx === 1 && p.gateNum === 3) mappedPort = '5';
        else if (sliceIdx === 2 && p.gateNum >= 2 && p.gateNum <= 4) mappedPort = String(p.gateNum + 4);
        if (!mappedPort) return undefined;
        return { compId, port: mappedPort, cls: parentObj?.cls ?? '', portObj };
      }

      const portObjForRail = objByIdx.get(endpointIdx);
      const elecRailPort = portObjForRail ? getScalarProp(portObjForRail.props, '_MCP_ELEC_RAIL_PORT') : undefined;
      if (elecRailPort) {
        return { compId, port: elecRailPort, cls: parentObj?.cls ?? '', portObj: portObjForRail };
      }

      let port: string | undefined;
      if (parentObj?.cls === 'CompressorFixedP') {
        port = p.gateNum === 1 ? '2' : p.gateNum === 2 ? '1' : undefined;
      } else if (parentObj?.cls === 'PAV1') {
        const pCount = (gatesByParent.get(p.parentId) ?? []).filter(
          (g) => objByIdx.get(g.childId)?.cls === 'PConnection',
        ).length;
        if (pCount === 2) {
          port = p.gateNum === 1 ? '1' : p.gateNum === 2 ? '1v' : undefined;
        } else {
          port = gateNumberToPortName(compType, p.gateNum);
        }
      } else {
        port = gateNumberToPortName(compType, p.gateNum);
      }
      if (!port) return undefined;
      return { compId, port, cls: parentObj?.cls ?? '', portObj: objByIdx.get(endpointIdx) };
    }

    // Standalone unattached terminator object directly targeted by CON
    const standaloneId = compIdByObjIdx.get(endpointIdx);
    const standaloneType = compTypeByObjIdx.get(endpointIdx);
    if (standaloneId && (standaloneType === 'exhaust_silencer' || standaloneType === 'blind_plug')) {
      return {
        compId: standaloneId,
        port: '1',
        cls: objByIdx.get(endpointIdx)?.cls ?? '',
        portObj: objByIdx.get(endpointIdx),
      };
    }

    if (
      standaloneId &&
      (standaloneType === 'pneumatic_junction' ||
        standaloneType === 'electrical_junction' ||
        standaloneType === 'pneumatic_manifold')
    ) {
      const maxP = standaloneType === 'pneumatic_manifold' ? 8 : 4;
      const next = (directJunctionPortCursor.get(standaloneId) ?? 0) + 1;
      directJunctionPortCursor.set(standaloneId, next);
      const port = String(Math.min(next, maxP));
      return { compId: standaloneId, port, cls: objByIdx.get(endpointIdx)?.cls ?? '' };
    }
    return undefined;
  };

  const extractPortObjSegments = (
    portObj: RawCtObject | undefined,
  ): Array<{ x1: number; y1: number; x2: number; y2: number }> => {
    if (!portObj) return [];
    const cx = Math.round((portObj.x1 + portObj.x2) / 2);
    const cy = Math.round((portObj.y1 + portObj.y2) / 2);
    const out: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    for (const pl of portObj.props) {
      const lm = pl.match(/^\s*L\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)$/);
      if (!lm) continue;
      out.push({
        x1: cx + Number(lm[1]) - 5120,
        y1: cy + Number(lm[2]) - 5120,
        x2: cx + Number(lm[3]) + lineEndOffset,
        y2: cy + Number(lm[4]) + lineEndOffset,
      });
    }
    return out;
  };

  for (const con of ast.connections) {
    if (getBoolProp(con.props, '_MCP_MANIFOLD_LINK')) continue;
    if (getBoolProp(con.props, '_MCP_AUTO_FANOUT_BRIDGE')) continue;
    if (getBoolProp(con.props, '_MCP_MACRO_LINK')) continue;

    const epA = resolveEndpoint(con.portObjA);
    const epB = resolveEndpoint(con.portObjB);
    const segs: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    for (const pl of con.props) {
      const m = pl.match(/^\s*L\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)/);
      if (m) {
        segs.push({ x1: Number(m[1]), y1: Number(m[2]), x2: Number(m[3]), y2: Number(m[4]) });
      }
    }
    if (!epA || !epB) continue;

    const portSegs =
      segs.length > 0
        ? segs
        : extractPortObjSegments(epA.portObj).length > 0
          ? extractPortObjSegments(epA.portObj)
          : extractPortObjSegments(epB.portObj);

    const domain: 'pneumatic' | 'electrical' | 'digital' | 'grafcet' =
      con.kind === 'PLine'
        ? 'pneumatic'
        : con.kind === 'ELine'
          ? 'electrical'
          : con.kind === 'DLine'
            ? 'digital'
            : con.kind === 'GLine'
              ? 'grafcet'
              : epA.portObj?.cls === 'PConnection'
                ? 'pneumatic'
                : epA.portObj?.cls === 'DConnection'
                  ? 'digital'
                  : epA.portObj?.cls === 'GConnection'
                    ? 'grafcet'
                    : 'electrical';

    let waypoints: Array<{ x: number; y: number }> | undefined;
    if (portSegs.length > 0) {
      const pts: Array<{ x: number; y: number }> = [{ x: rawToMmX(portSegs[0].x1), y: rawToMmY(portSegs[0].y1) }];
      for (const s of portSegs) {
        const p1 = { x: rawToMmX(s.x1), y: rawToMmY(s.y1) };
        const p2 = { x: rawToMmX(s.x2), y: rawToMmY(s.y2) };
        const last = pts[pts.length - 1];
        // A short orthogonal stub is still a corner. Dropping it creates a
        // diagonal when the following run is reconstructed from the points.
        if (p1.x !== last.x || p1.y !== last.y) {
          pts.push(p1);
        }
        if (p2.x !== pts[pts.length - 1].x || p2.y !== pts[pts.length - 1].y) {
          pts.push(p2);
        }
      }
      if (pts.length >= 2) waypoints = pts;
    }

    const customEdgeId = getScalarProp(con.props, '_MCP_EDGE_ID');
    recordEdge(
      epA.compId,
      epA.port,
      epB.compId,
      epB.port,
      domain,
      customEdgeId || `E_${con.portObjA}_${con.portObjB}`,
      waypoints,
    );
  }

  // Coincident port stitching for native/abutted FluidSIM ports
  const portObjEntries: Array<{
    objIdx: number;
    cls: 'PConnection' | 'EConnection';
    cx: number;
    cy: number;
    compId: string;
    port: string;
  }> = [];
  for (const obj of ast.objects) {
    if (obj.cls !== 'PConnection' && obj.cls !== 'EConnection') continue;
    const ep = resolveEndpoint(obj.idx);
    if (!ep) continue;
    portObjEntries.push({
      objIdx: obj.idx,
      cls: obj.cls,
      cx: (obj.x1 + obj.x2) / 2,
      cy: (obj.y1 + obj.y2) / 2,
      compId: ep.compId,
      port: ep.port,
    });
  }
  const COINCIDENT_TOL = 1024;
  for (let i = 0; i < portObjEntries.length; i++) {
    const a = portObjEntries[i];
    for (let j = i + 1; j < portObjEntries.length; j++) {
      const b = portObjEntries[j];
      if (a.cls !== b.cls || a.compId === b.compId) continue;
      if (connectedPortObjIndices.has(a.objIdx) && connectedPortObjIndices.has(b.objIdx)) continue;
      if (Math.abs(a.cx - b.cx) <= COINCIDENT_TOL && Math.abs(a.cy - b.cy) <= COINCIDENT_TOL) {
        recordEdge(
          a.compId,
          a.port,
          b.compId,
          b.port,
          a.cls === 'PConnection' ? 'pneumatic' : 'electrical',
          `E_COINC_${a.objIdx}_${b.objIdx}`,
        );
      }
    }
  }

  // Embedded inline terminators on unconnected PConnection ports (EX3 = silencer, EX1+closed = plug, EX4 = open exhaust)
  for (const obj of ast.objects) {
    if (obj.cls !== 'PConnection') continue;
    if (getBoolProp(obj.props, '_MCP_MANIFOLD_END')) continue;
    if (getScalarProp(obj.props, '_MCP_EXH_BUS_PORT')) continue;
    if (!parentByChild.has(obj.idx)) continue;
    if (connectedPortObjIndices.has(obj.idx)) continue;
    const parentRef = parentByChild.get(obj.idx)!;
    const parentObjForTerm = objByIdx.get(parentRef.parentId);
    const exType = getScalarProp(obj.props, 'ex_type') ?? '';
    const isTdvInternalExhaust =
      parentObjForTerm?.cls === 'TimerClosedP' &&
      exType === 'EX3' &&
      !getScalarProp(obj.props, '_MCP_EXH_ID');
    if (
      isTdvInternalExhaust ||
      (parentObjForTerm &&
        (getBoolProp(parentObjForTerm.props, '_MCP_NATIVE_VERBATIM') ||
          Boolean(getScalarProp(parentObjForTerm.props, '_MCP_MACRO_MEMBER'))))
    ) {
      continue;
    }

    const ep = resolveEndpoint(obj.idx);
    if (!ep) continue;
    const isClosed = getBoolProp(obj.props, 'closed');
    const exhId = getScalarProp(obj.props, '_MCP_EXH_ID');
    const exhEdgeId = getScalarProp(obj.props, '_MCP_EXH_EDGE_ID');
    const plugId = getScalarProp(obj.props, '_MCP_PLUG_ID');
    const plugEdgeId = getScalarProp(obj.props, '_MCP_PLUG_EDGE_ID');

    const isPlug = isClosed || Boolean(plugId);
    const isExhaust =
      !isPlug &&
      (exType === 'EX3' || exType === 'EX4' || exType === 'EX2' || exType === 'EX1' || Boolean(exhId));

    if (!isPlug && !isExhaust) continue;
    const termType = isPlug ? 'blind_plug' : 'exhaust_silencer';
    const termId = allocId(
      (isPlug ? plugId : exhId) || `${isPlug ? 'PLUG' : 'EXH'}_${ep.compId}_${ep.port}`,
    );
    const termEdgeId = allocEdgeId(
      (isPlug ? plugEdgeId : exhEdgeId) || `E_${isPlug ? 'PLUG' : 'EXH'}_${ep.compId}_${ep.port}`,
    );
    const termLabel = getScalarProp(obj.props, isPlug ? '_MCP_PLUG_LABEL' : '_MCP_EXH_LABEL');

    components.push({
      id: termId,
      type: termType,
      ...(termLabel ? { label: termLabel } : {}),
      params: {},
      layout: { x: rawToMmX(obj.x1), y: rawToMmY(obj.y1) },
      rawMetadata: { embeddedExType: exType || (isPlug ? 'EX1' : 'EX3'), ownerPortObjId: obj.objId },
    });
    connections.push({
      id: termEdgeId,
      from: { componentId: ep.compId, port: ep.port },
      to: { componentId: termId, port: '1' },
      domain: 'pneumatic',
    });
  }

  // Reconstruct folded terminators stored on PTriconnection manifold slice 0 (_MCP_MANIFOLD_TERMS_B64)
  for (const obj of ast.objects) {
    if (obj.cls !== 'PTriconnection') continue;
    const rawTermsB64 = getScalarProp(obj.props, '_MCP_MANIFOLD_TERMS_B64');
    const manifoldId = getScalarProp(obj.props, '_MCP_MANIFOLD_ID');
    if (!rawTermsB64 || !manifoldId) continue;
    try {
      const terms = JSON.parse(Buffer.from(rawTermsB64, 'base64').toString('utf8')) as Array<{
        port: string;
        exhId: string;
        edgeId: string;
        exType: 'EX3' | 'EX1';
        closed: boolean;
        label?: string;
      }>;
      if (!Array.isArray(terms)) continue;
      for (const t of terms) {
        const termId = allocId(t.exhId);
        const termEdgeId = allocEdgeId(t.edgeId);
        components.push({
          id: termId,
          type: t.closed ? 'blind_plug' : 'exhaust_silencer',
          ...(t.label ? { label: t.label } : {}),
          params: {},
          layout: { x: rawToMmX(obj.x2), y: rawToMmY(obj.y1) },
        });
        connections.push({
          id: termEdgeId,
          from: { componentId: manifoldId, port: t.port },
          to: { componentId: termId, port: '1' },
          domain: 'pneumatic',
        });
      }
    } catch {
      // ignore malformed metadata
    }
  }

  // Reconstruct collapsed exhaust pneumatic_manifold rails stored on title text (_MCP_EXH_MANIFOLDS_B64)
  const titleTextObj = titleObjIdx >= 0 ? objByIdx.get(titleObjIdx) : undefined;
  const rawExhManifoldsB64 = titleTextObj ? getScalarProp(titleTextObj.props, '_MCP_EXH_MANIFOLDS_B64') : undefined;
  if (rawExhManifoldsB64) {
    try {
      const list = JSON.parse(Buffer.from(rawExhManifoldsB64, 'base64').toString('utf8')) as Array<{
        id: string;
        label?: string;
        group?: string;
        sectionLabel?: string;
        params: Record<string, number | string | boolean>;
        layout?: { x: number; y: number; tapOffsetsMm?: Record<string, number> };
        embeddedTerms: Array<{ port: string; exhId: string; edgeId: string; exType: 'EX3' | 'EX1'; closed: boolean; label?: string }>;
        peerEdges: Array<{ edgeId: string; manifoldPort: string; peerCompId: string; peerPort: string; fromManifold: boolean }>;
      }>;
      if (Array.isArray(list)) {
        for (const m of list) {
          const mId = allocId(m.id);
          components.push({
            id: mId,
            type: 'pneumatic_manifold',
            ...(m.label ? { label: m.label } : {}),
            ...(m.group ? { group: m.group } : {}),
            ...(m.sectionLabel ? { sectionLabel: m.sectionLabel } : {}),
            params: { ...(m.params ?? {}) },
            ...(m.layout ? { layout: { ...m.layout } } : {}),
          });
          for (const t of m.embeddedTerms ?? []) {
            const termId = allocId(t.exhId);
            const termEdgeId = allocEdgeId(t.edgeId);
            components.push({
              id: termId,
              type: t.closed ? 'blind_plug' : 'exhaust_silencer',
              ...(t.label ? { label: t.label } : {}),
              params: {},
              layout: m.layout ? { x: m.layout.x, y: m.layout.y } : { x: 0, y: 0 },
            });
            connections.push({
              id: termEdgeId,
              from: { componentId: mId, port: t.port },
              to: { componentId: termId, port: '1' },
              domain: 'pneumatic',
            });
          }
          for (const pe of m.peerEdges ?? []) {
            const edgeId = allocEdgeId(pe.edgeId);
            const mEnd = { componentId: mId, port: pe.manifoldPort };
            const pEnd = { componentId: pe.peerCompId, port: pe.peerPort };
            connections.push({
              id: edgeId,
              from: pe.fromManifold ? mEnd : pEnd,
              to: pe.fromManifold ? pEnd : mEnd,
              domain: 'pneumatic',
            });
          }
        }
      }
    } catch {
      // ignore malformed metadata
    }
  }

  // PAV1 & PVS2 embedded exhaust port 3 silencer
  for (const obj of ast.objects) {
    if (obj.cls !== 'PAV1' && obj.cls !== 'PVS2') continue;
    const exh3Id = getScalarProp(obj.props, '_MCP_EXH_3_ID');
    if (!exh3Id) continue;
    const ownerCompId = compIdByObjIdx.get(obj.idx);
    if (!ownerCompId) continue;
    const exh3EdgeId = getScalarProp(obj.props, '_MCP_EXH_3_EDGE_ID');
    const exh3Label = getScalarProp(obj.props, '_MCP_EXH_3_LABEL');
    const exhId = allocId(exh3Id);
    const exhEdgeId = allocEdgeId(exh3EdgeId || `E_EXH_${ownerCompId}_3`);
    components.push({
      id: exhId,
      type: 'exhaust_silencer',
      ...(exh3Label ? { label: exh3Label } : {}),
      params: {},
      layout: { x: rawToMmX(obj.x2), y: rawToMmY(obj.y1) },
      rawMetadata: { embeddedExType: 'EX3', ownerPortObjId: obj.objId },
    });
    connections.push({
      id: exhEdgeId,
      from: { componentId: ownerCompId, port: '3' },
      to: { componentId: exhId, port: '1' },
      domain: 'pneumatic',
    });
  }

  // Sheet bounds inference (preserving DIN_A4_PORTRAIT, DIN_A4_LANDSCAPE, DIN_A3_LANDSCAPE, or custom)
  let maxCompXMm = 0;
  let maxCompYMm = 0;
  for (const c of components) {
    if (c.layout) {
      maxCompXMm = Math.max(maxCompXMm, c.layout.x + 40);
      maxCompYMm = Math.max(maxCompYMm, c.layout.y + 30);
    }
  }
  const inferredWidth =
    explicitSheetWidthMm ?? (maxCompXMm > 297 ? Math.max(420, Math.ceil(maxCompXMm / 10) * 10) : 297);
  const inferredHeight =
    explicitSheetHeightMm ??
    (maxCompYMm > 210 || inferredWidth >= 420 ? Math.max(297, Math.ceil(maxCompYMm / 10) * 10) : 210);
  const sheetSize =
    inferredWidth <= 225 && inferredHeight >= 280
      ? ('DIN_A4_PORTRAIT' as const)
      : inferredWidth > 300 || (inferredWidth > 225 && inferredHeight > 225)
        ? ('DIN_A3_LANDSCAPE' as const)
        : ('DIN_A4_LANDSCAPE' as const);

  const ELECTRICAL_COMPONENT_TYPES = new Set([
    'power_24v',
    'power_0v',
    'electrical_junction',
    'pushbutton_no',
    'pushbutton_nc',
    'limit_switch_no',
    'limit_switch_nc',
    'proximity_switch_magnetic',
    'relay_coil',
    'timer_relay_on_delay',
    'timer_relay_off_delay',
    'electrical_counter',
    'relay_contact_no',
    'relay_contact_nc',
    'relay_contact_changeover',
    'valve_solenoid',
    'indicator_lamp',
  ]);
  const hasAnyElectricalComp = components.some((c) => ELECTRICAL_COMPONENT_TYPES.has(c.type));
  const hasSolenoidValve = components.some(
    (c) => c.leftActuation?.type === 'solenoid' || c.rightActuation?.type === 'solenoid',
  );
  const inferredSheetDomain =
    explicitSheetDomain ?? (!hasAnyElectricalComp && components.length > 0 ? ('pneumatic-only' as const) : undefined);
  const inferredAllowExtElec =
    explicitAllowExtElec !== undefined
      ? explicitAllowExtElec
      : !hasAnyElectricalComp && hasSolenoidValve
        ? true
        : undefined;

  const fallbackTitle = filePath
    ? filePath.replace(/^.*[/\\]/, '').replace(/\.[^.]+$/, '')
    : 'FluidSIM Circuit';

  const metadata: CircuitDocument['metadata'] = {
    title: detectedTitle || fallbackTitle,
    fluidsimVersion: '4.5',
    format: 'fluidsim-4.5-ct',
    sheetWidthMm: inferredWidth,
    sheetHeightMm: inferredHeight,
    sheetSize,
    ...(inferredSheetDomain ? { sheetDomain: inferredSheetDomain } : {}),
    ...(inferredAllowExtElec !== undefined ? { allowExternalElectricalSheet: inferredAllowExtElec } : {}),
  };

  const originalSemanticFingerprint = computeSemanticFingerprint({
    metadata,
    components,
    connections,
  });

  const preservedDsdBlock = extractDsdBlock(container.trailerText);
  const preservedBinBlock = extractBinBlock(container.trailerText);
  const preservedSections: PreservedCtSections = {
    kind: 'fluidsim-4.5-ct',
    headerLinesB64: container.headerLinesB64,
    profile: container.profile,
    previewBlockB64: container.previewBlockB64,
    ...(container.fsPreviewBlock !== undefined ? { fsPreviewBlock: container.fsPreviewBlock } : {}),
    ...(container.coPreviewBlockB64 !== undefined ? { coPreviewBlockB64: container.coPreviewBlockB64 } : {}),
    ...(container.previewOrder !== undefined ? { previewOrder: container.previewOrder } : {}),
    trailerText: container.trailerText,
    ...(preservedDsdBlock !== undefined ? { preservedDsdBlock } : {}),
    ...(preservedBinBlock !== undefined ? { preservedBinBlockB64: Buffer.from(preservedBinBlock, 'latin1').toString('base64') } : {}),
    originalCtBody: container.ctBody,
    originalSemanticFingerprint,
    preservedDecorativeObjects,
  };

  return {
    schemaVersion: '1.0',
    metadata,
    components,
    connections,
    rawAst: {
      encoding: 'binary',
      preservedSections: preservedSections as unknown as Record<string, unknown>,
    },
  };
}
