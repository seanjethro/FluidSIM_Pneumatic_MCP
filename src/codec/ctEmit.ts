/**
 * Canonical IR v3 -> FluidSIM 4.5 `.ct` Text Body Emitter (Level 5).
 *
 * Improvements in v3:
 * - Sanitizes all string scalars (`sanitizeCtTextScalar`) against `\r`/`\n`/`\0` and `Ċ` (`>0xFF`) injection
 * - Preserves `BEGINDSD`, decorative objects (`CAD_RECT`, `hupe`, secondary text), `coPreviewBlockB64`, and `previewOrder`
 * - Zero `-32 mm` Y-coordinate drift via explicit `_MCP_Y_SHIFT_MM` roundtrip metadata
 * - Obstacle-checked placement of `_MCP_AUTO_FANOUT` junction chains (`S _MCP_AUTO_FANOUT B T` + `_MCP_FANOUT_OWNER`)
 * - Single layout (`skipRouting: true`) + single bitmap A* routing pass per serialization
 */

import type {
  CircuitDocument,
  ComponentNode,
} from '../core/circuit';
import {
  FS_UNIT_PER_MM,
  mirrorToFlippedCode,
  normalizeRotationDeg,
  transformBox,
  transformNormal,
  transformPoint,
} from '../core/d4Transform';
import { normalizeCircuitTopology } from '../ir/lowerTopology';
import { autoLayoutCircuit } from '../layout/layoutRouter';
import { symbolPort, symbolRotation, symbolSize } from '../routing/schematicGeometry';
import { getCatalogComponent, getFluidSim45Prototype } from '../registry/fluidsim45Registry';
import { computeValveGeometry } from '../registry/valveGeometry';
import { placeSchematicLabels, type LabelableSymbol, type WireSegmentMm } from '../routing/labelPlacer';
import {
  getFluidSimPrintableBounds,
  routeCtConnections,
  type CtRoutingEdge,
  type CtRoutingObstacle,
  type CtRoutingPort,
} from '../routing/wireRouter';
import {
  computeSemanticFingerprint,
  extractBinBlock,
  getScalarProp,
  parseCtBodyAst,
  sanitizeCtTextScalar,
  type PreservedCtSections,
} from './ctAst';
import { isDefaultA4Header, type CtCompressionProfile } from './ctBinaryCodec';
import { emitMacroInstance, isMacroCatalogType } from './ctMacroEmitter';
import { computePistonRodBoxMm, CtSymbolAllocator, isDirectionalValveType } from './ctSymbolLibrary';
import { compileFluidSim45Valve } from './ctValveCompiler';

interface EmittedCtObj {
  objId: number;
  cls: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  rot: number;
  flip: number;
  flags: number;
  props: string[];
}

interface EmittedCtGate {
  gateNum: number;
  parentId: number;
  childId: number;
}

function bgrColorToInt(color: string): number {
  switch (color.toLowerCase()) {
    case 'red':
      return 255;
    case 'yellow':
    case 'amber':
      return 65535;
    case 'blue':
      return 16711680;
    case 'white':
      return 16777215;
    case 'green':
    default:
      return 65280;
  }
}

function dedupeCtProps(props: readonly string[]): string[] {
  const lLines: string[] = [];
  const seenL = new Set<string>();
  const otherLines: string[] = [];
  const seenScalar = new Set<string>();
  const seenField = new Set<string>();

  for (const line of props) {
    if (line.startsWith('L ')) {
      if (!seenL.has(line)) {
        seenL.add(line);
        lLines.push(line);
      }
      continue;
    }
    const mScalar = line.match(/^\s+S\s+(\S+)\s+/);
    if (mScalar) {
      const key = mScalar[1];
      if (seenScalar.has(key)) continue;
      seenScalar.add(key);
      otherLines.push(line);
      continue;
    }
    const mField = line.match(/^\s+F\s+(\S+)\s+(\S+)\s+/);
    if (mField) {
      const key = `${mField[1]}::${mField[2]}`;
      if (seenField.has(key)) continue;
      seenField.add(key);
      otherLines.push(line);
      continue;
    }
    otherLines.push(line);
  }
  return [...lLines, ...otherLines];
}

function buildPConnectionProps(options: {
  exType?: 'EX0' | 'EX1' | 'EX3';
  closed?: boolean;
  hidden?: boolean;
  extraProps?: string[];
}): string[] {
  const exType = options.exType ?? 'EX0';
  const rh = exType === 'EX3' ? 0.005 : 0;
  const props: string[] = [
    ' S ex_type_FEST B T',
    ` S ex_type S ${exType}`,
    ' S R_H_FEST B T',
    ` S R_H F ${rh}`,
  ];
  if (options.closed) {
    props.push(' S closed B T');
  }
  if (options.hidden) {
    props.push(' S state INT 4');
  }
  if (options.extraProps && options.extraProps.length > 0) {
    props.push(...options.extraProps);
  }
  return dedupeCtProps(props);
}

function buildComponentSolverProps(comp: ComponentNode): string[] {
  const props: string[] = [];
  const p = comp.params;
  switch (comp.type) {
    case 'air_source':
      props.push(' S P_LIM_FEST B T');
      props.push(` S P_LIM F ${typeof p.pressureBar === 'number' ? p.pressureBar : 6.0}`);
      props.push(' S FLOW_FEST B T');
      props.push(` S FLOW F ${typeof p.maxFlowLMin === 'number' ? p.maxFlowLMin : 1000}`);
      break;
    case 'air_service_unit':
      props.push(' S P_SOLL_FEST B T');
      props.push(` S P_SOLL F ${typeof p.nominalPressureBar === 'number' ? p.nominalPressureBar : 6.0}`);
      props.push(' S NN_FLOW_FEST B T');
      props.push(' S NN_FLOW F 500');
      break;
    case 'air_filter':
      props.push(' S NN_FLOW_FEST B T');
      props.push(` S NN_FLOW F ${typeof p.nominalFlowLMin === 'number' ? p.nominalFlowLMin : 500}`);
      break;
    case 'pressure_regulator':
      props.push(' S P_SOLL_FEST B T');
      props.push(` S P_SOLL F ${typeof p.setPressureBar === 'number' ? p.setPressureBar : 4.0}`);
      break;
    case 'pressure_relief_valve':
      props.push(' S P_SOLL_FEST B T');
      props.push(` S P_SOLL F ${typeof p.reliefPressureBar === 'number' ? p.reliefPressureBar : 6.5}`);
      break;
    case 'flow_control_one_way':
      props.push(' S LEVEL_FEST B T');
      props.push(` S LEVEL F ${typeof p.openingPct === 'number' ? p.openingPct : 50}`);
      props.push(` S _MCP_FREE_FLOW S ${p.freeFlowDirection === '2_to_1' ? '2_to_1' : '1_to_2'}`);
      break;
    case 'throttle_valve':
      props.push(' S LEVEL_FEST B T');
      props.push(` S LEVEL F ${typeof p.openingPct === 'number' ? p.openingPct : 50}`);
      break;
    case 'nozzle':
    case 'orifice':
      props.push(' S LEVEL_FEST B T');
      props.push(` S LEVEL F ${typeof p.openingPct === 'number' ? p.openingPct : 50}`);
      if (comp.type === 'orifice') props.push(' S _MCP_CATALOG_TYPE S orifice');
      break;
    case 'check_valve':
    case 'check_valve_spring':
    case 'check_valve_pilot_open':
      props.push(' S P_V_FEST B T');
      props.push(` S P_V F ${typeof p.crackingPressureBar === 'number' ? p.crackingPressureBar : 0.2}`);
      if (comp.type === 'check_valve_pilot_open' && typeof p.pilotUnlockBar === 'number') {
        props.push(` S _MCP_PILOT_UNLOCK F ${p.pilotUnlockBar}`);
      }
      break;
    case 'air_reservoir':
      props.push(' S VOLUME_FEST B T');
      props.push(` S VOLUME F ${typeof p.volumeL === 'number' ? p.volumeL : 1.0}`);
      break;
    case 'time_delay_valve': {
      const delayMs = typeof p.delayMs === 'number' ? p.delayMs : 1000;
      props.push(' S DELAY_TIME_FEST B T');
      props.push(` S DELAY_TIME F ${Math.max(0.01, Number((delayMs / 1000).toFixed(3)))}`);
      props.push(` S _MCP_DELAY_MS F ${delayMs}`);
      const ns = String(p.normalState ?? 'NC').toUpperCase() === 'NO' ? 'NO' : 'NC';
      props.push(` S NORMAL_STATE S ${ns}`);
      break;
    }
    case 'pressure_sequence_valve':
      props.push(' S P_SOLL_FEST B T');
      props.push(` S P_SOLL F ${typeof p.thresholdBar === 'number' ? p.thresholdBar : 4.0}`);
      break;
    case 'pressure_switch_differential':
    case 'pressure_switch_pew':
      props.push(' S P_SOLL_FEST B T');
      props.push(` S P_SOLL F ${typeof p.pressureBar === 'number' ? p.pressureBar : comp.type === 'pressure_switch_pew' ? 3.0 : -0.5}`);
      if (typeof p.hysteresisBar === 'number') props.push(` S _MCP_HYST F ${p.hysteresisBar}`);
      if (typeof p.triggerMode === 'string') props.push(` S _MCP_TRIG_MODE S ${sanitizeCtTextScalar(p.triggerMode)}`);
      break;
    case 'vacuum_suction_nozzle':
      props.push(` S _MCP_VAC_BAR F ${typeof p.vacuumBar === 'number' ? p.vacuumBar : -0.7}`);
      props.push(` S _MCP_MIN_SUP F ${typeof p.minSupplyBar === 'number' ? p.minSupplyBar : 3.0}`);
      break;
    case 'vacuum_sucker':
      props.push(` S _MCP_GRIP_BAR F ${typeof p.gripThresholdBar === 'number' ? p.gripThresholdBar : -0.3}`);
      break;
    case 'cylinder_single_acting':
    case 'cylinder_double_acting':
    case 'cylinder_rodless': {
      const isSingle = comp.type === 'cylinder_single_acting';
      const isRodless = comp.type === 'cylinder_rodless';
      const boreMm = typeof p.pistonDiameterMm === 'number' ? p.pistonDiameterMm : 20;
      const rodMm = typeof p.rodDiameterMm === 'number' ? p.rodDiameterMm : 8;
      const stroke = typeof p.strokeMm === 'number' ? p.strokeMm : isRodless ? 200 : isSingle ? 50 : 100;
      const areaCap = Number((Math.PI * Math.pow(boreMm / 20, 2)).toFixed(5));
      const areaRing = Number((areaCap - Math.PI * Math.pow(rodMm / 20, 2)).toFixed(5));
      const extLoad = typeof p.externalLoadN === 'number' ? p.externalLoadN : 0;
      const initPos = typeof p.initialPositionMm === 'number' ? p.initialPositionMm : 0;
      const hasDamping = p.cushioning === true;
      props.push(
        ' S ALPHA_FEST B T',
        ' S ALPHA F 0',
        ' S FRICTION_FEST B T',
        ' S FRICTION F 0',
        ' S FRICTION_BA_FEST B T',
        ' S FRICTION_BA F 0',
        ' S FRICTION_SEL I 0',
        ' S GLEAK_FEST B T',
        ' S GLEAK F 0',
        ' S MASS_FEST B T',
        ' S MASS F 0',
        ' S A_K_RIGHT_FEST B T',
        ' S A_K_RIGHT F -1',
        ' S A_R_LEFT_FEST B T',
        ' S A_R_LEFT F -1',
        ' S piston_FEST B T',
        ` S piston S ${isSingle ? 'CP' : isRodless ? 'CP_0M' : 'CP_CA'}`,
        ' F piston x_pos I 0',
        ` F piston y_pos I ${isSingle ? 0 : -8}`,
        ` F piston stroke I ${isRodless ? 44 : 38}`,
        ` F piston length I ${isRodless ? 0 : 74}`,
        ` F piston f_offset_x I ${isRodless ? -40 : 7}`,
        ` F piston f_offset_y I ${isRodless ? -19 : -3}`,
        ` F piston only_top_rule B ${isRodless ? 'TRUE' : 'FALSE'}`,
        ' F piston both_sides_rule B FALSE',
        ' S F_FEST B T',
        ` S F F ${extLoad}`,
        ' S S_RESET_FEST B T',
        ` S S_RESET F ${initPos}`,
        ' S S_FEST B T',
        ` S S F ${initPos}`,
        ' S HUB_FEST B T',
        ` S HUB F ${stroke}`,
        ' S A_R_FEST B T',
        ` S A_R F ${isRodless ? areaCap : areaRing}`,
        ' S A_K_FEST B T',
        ` S A_K F ${areaCap}`,
        ' S CONSTANT_FORCE B T',
        ' S FORCE_PROFILE_FEST B T',
        ' S FORCE_PROFILE S 0 0;5000 0;',
        ' S SENSING B T',
        ` S SLEDGE B ${isRodless ? 'T' : 'F'}`,
        ' S PISTON_COUNT I 1',
        ` S PISTON_R B ${isRodless ? 'F' : 'T'}`,
        ` S SPRING_R B ${isSingle ? 'T' : 'F'}`,
        ` S DAMPING_ADJ_R B ${hasDamping ? 'T' : 'F'}`,
        ` S DAMPING_ADJ_L B ${hasDamping ? 'T' : 'F'}`,
        ' S DAMPING_R B T',
        ' S DAMPING_L B T',
      );
      if (isSingle && typeof p.springForceN === 'number') {
        props.push(` S _MCP_SPRING_N F ${p.springForceN}`);
      }
      break;
    }
    case 'swivel_drive': {
      const alpha = typeof p.maxAngleDeg === 'number' ? p.maxAngleDeg : 180;
      const initDeg = typeof p.initialAngleDeg === 'number' ? p.initialAngleDeg : 0;
      const torque = typeof p.torqueNm === 'number' ? p.torqueNm : 5;
      const loadNm = typeof p.externalLoadNm === 'number' ? p.externalLoadNm : 0;
      props.push(
        ' S ALPHA_FEST B T',
        ` S ALPHA F ${alpha}`,
        ' S S_RESET_FEST B T',
        ` S S_RESET F ${initDeg}`,
        ' S S_FEST B T',
        ` S S F ${initDeg}`,
        ' S V_S_FEST B T',
        ' S V_S F 0.1',
        ' S FF_FEST B T',
        ' S FF F 0.1',
        ' S M_EXT_FEST B T',
        ` S M_EXT F ${loadNm}`,
        ' S MOI_FEST B T',
        ' S MOI F 0.0001',
        ` S _MCP_INIT_DEG F ${initDeg}`,
        ` S _MCP_TORQUE F ${torque}`,
        ` S _MCP_LOAD_NM F ${loadNm}`,
      );
      if (comp.distanceRule && comp.distanceRule.length > 0) {
        const b64 = Buffer.from(JSON.stringify(comp.distanceRule), 'utf8').toString('base64');
        props.push(` S _MCP_DR_JSON S ${b64}`);
      }
      break;
    }
    case 'air_motor':
      props.push(` S _MCP_DISP_CM3 F ${typeof p.displacementCm3 === 'number' ? p.displacementCm3 : 10}`);
      props.push(` S _MCP_BIDIR B ${p.bidirectional === false ? 'FALSE' : 'TRUE'}`);
      break;
    case 'pushbutton_no':
    case 'pushbutton_nc':
      if (p.detent === true) props.push(' S _MCP_DETENT B T');
      break;
    case 'proximity_switch_magnetic':
      props.push(' S SWITCH_TYPE I 1');
      break;
    case 'limit_switch_no':
    case 'limit_switch_nc':
      props.push(' S SWITCH_TYPE I 1');
      break;
    case 'timer_relay_on_delay':
    case 'timer_relay_off_delay': {
      const delayMs = typeof p.delayMs === 'number' ? p.delayMs : 1000;
      props.push(' S DELAY_TIME_FEST B T');
      props.push(` S DELAY_TIME F ${Math.max(0.1, Number((delayMs / 100).toFixed(2)))}`);
      break;
    }
    case 'electrical_counter':
      props.push(' S N_FEST B T');
      props.push(` S N F ${typeof p.presetCount === 'number' ? Math.max(1, Math.round(p.presetCount)) : 3}`);
      break;
    case 'indicator_lamp':
      props.push(` S sig_color I ${bgrColorToInt(typeof p.color === 'string' ? p.color : 'green')}`);
      break;
    default:
      break;
  }
  return props;
}

export function serializeDocumentToCtContainer(doc: CircuitDocument): {
  headerLinesB64?: string[];
  profile?: CtCompressionProfile;
  previewBlockB64?: string;
  fsPreviewBlock?: string;
  coPreviewBlockB64?: string;
  previewOrder?: Array<'fs' | 'co'>;
  ctBody: string;
  trailerText: string;
} {
  const preserved = doc.rawAst?.preservedSections as PreservedCtSections | undefined;
  if (
    preserved?.kind === 'fluidsim-4.5-ct' &&
    typeof preserved.originalCtBody === 'string' &&
    typeof preserved.originalSemanticFingerprint === 'string'
  ) {
    const currentFingerprint = computeSemanticFingerprint({
      metadata: doc.metadata,
      components: doc.components,
      connections: doc.connections,
    });
    // Rebuild legacy MCP exports missing the native object terminator, even for unchanged clones.
    const brokenMcpExport = /^ S _MCP_UNIT_PER_MM /m.test(preserved.originalCtBody) &&
      !/^0 0 0 # 0 0 0 0 0 0$/m.test(preserved.originalCtBody);
    if (currentFingerprint === preserved.originalSemanticFingerprint && !brokenMcpExport) {
      return {
        headerLinesB64: preserved.headerLinesB64,
        profile: preserved.profile,
        previewBlockB64: preserved.previewBlockB64,
        ...(preserved.fsPreviewBlock !== undefined ? { fsPreviewBlock: preserved.fsPreviewBlock } : {}),
        ...(preserved.coPreviewBlockB64 !== undefined ? { coPreviewBlockB64: preserved.coPreviewBlockB64 } : {}),
        ...(preserved.previewOrder !== undefined ? { previewOrder: preserved.previewOrder } : {}),
        ctBody: preserved.originalCtBody,
        trailerText: preserved.trailerText ?? 'ENDCT\n\n\nENDCT\n',
      };
    }
  }

  // 1. Expand named `nets[]` + inline `portTerminators` cleanly using Level 2 canonical lowering
  const norm = normalizeCircuitTopology(doc, {
    expandTerminators: true,
    expandNets: true,
    preserveNetsOnDocument: true,
  });

  // 2. Ensure laid-out coordinates without redundant routing pass (`skipRouting: true`)
  const needsLayout = norm.document.components.some((c) => !c.layout);
  const laidOut = needsLayout ? autoLayoutCircuit(norm.document, { skipRouting: true }) : norm.document;

  const sheetWidthMm = laidOut.metadata.sheetWidthMm || 297;
  const sheetHeightMm = laidOut.metadata.sheetHeightMm || 210;
  const printable = preserved?.kind === 'fluidsim-4.5-ct'
    ? getFluidSimPrintableBounds(sheetWidthMm, sheetHeightMm)
    : getFluidSimPrintableBounds(
        sheetWidthMm > 300 || (sheetWidthMm > 225 && sheetHeightMm > 225) ? 420 : sheetWidthMm,
        sheetWidthMm > 300 || (sheetWidthMm > 225 && sheetHeightMm > 225) ? 297 : sheetHeightMm,
      );

  let maxDocXMm = 0;
  let maxDocYMm = 0;
  let minCompYMm = Number.POSITIVE_INFINITY;
  for (const c of laidOut.components) {
    if (!c.layout) continue;
    minCompYMm = Math.min(minCompYMm, c.layout.y);
    const sz = symbolSize(c);
    const rot = symbolRotation(c);
    const flip = mirrorToFlippedCode(c.mirror ?? c.layout.mirror, c.flipped ?? c.layout.flipped);
    const box = transformBox(sz.width, sz.height, rot, flip);
    maxDocXMm = Math.max(maxDocXMm, c.layout.x + box.w);
    maxDocYMm = Math.max(maxDocYMm, c.layout.y + box.h);
  }
  const hasSectionHeaders = laidOut.components.some((c) => Boolean(c.sectionLabel));
  const yShiftMm = Number.isFinite(minCompYMm)
    ? Math.max(0, Math.min(hasSectionHeaders ? 16 : 32, minCompYMm))
    : hasSectionHeaders
      ? 16
      : 32;

  const availW = printable.maxX - printable.minX - 24 * 1024;
  const availH = printable.maxY - printable.minY - 24 * 1024;
  const needsDownscale =
    sheetWidthMm > 425 ||
    sheetHeightMm > 305 ||
    maxDocXMm > 405 ||
    maxDocYMm > 280;
  const scaleX = availW / Math.max(220, maxDocXMm + 18);
  const scaleY = availH / Math.max(120, Math.max(80, maxDocYMm + 18 - yShiftMm));
  const unitPerMm = needsDownscale
    ? Math.max(1280, Math.min(FS_UNIT_PER_MM, Math.floor(Math.min(scaleX, scaleY) / 64) * 64))
    : FS_UNIT_PER_MM;

  const titleTextStr = sanitizeCtTextScalar(laidOut.metadata.title || 'FluidSIM Circuit') || 'FluidSIM Circuit';
  const titleX1 = printable.minX + 6 * 1024;
  const titleY1 = 12 * 1024;
  const titleW = Math.min(Math.max(40, titleTextStr.length * 4 + 12) * 1024, printable.maxX - titleX1 - 8 * 1024);
  const titleY2 = titleY1 + 12 * 1024;

  const originOffsetX = printable.minX + 8 * 1024;
  const originOffsetY = titleY2 + 24 * 1024;

  const mmToRawX = (mm: number): number =>
    Math.max(printable.minX + 1024, Math.round(originOffsetX + mm * unitPerMm));
  const mmToRawY = (mm: number): number =>
    Math.max(originOffsetY, Math.round(originOffsetY + (mm - yShiftMm) * unitPerMm));
  const lenToRaw = (mm: number): number => Math.max(2048, Math.round(mm * unitPerMm));

  // 3. Identify single-port standalone exhaust_silencer / blind_plug nodes wired to a single host port -> embed inline
  const embeddedExhByHostPort = new Map<
    string,
    { exhId: string; edgeId: string; exType: 'EX3' | 'EX1'; closed: boolean; label?: string; fromExhManifold?: string }
  >();
  const collapsedCompIds = new Set<string>();
  const collapsedEdgeIds = new Set<string>();
  const edgesByComp = new Map<string, typeof laidOut.connections>();
  for (const e of laidOut.connections) {
    const lf = edgesByComp.get(e.from.componentId) ?? [];
    lf.push(e);
    edgesByComp.set(e.from.componentId, lf);
    const lt = edgesByComp.get(e.to.componentId) ?? [];
    lt.push(e);
    edgesByComp.set(e.to.componentId, lt);
  }

  for (const c of laidOut.components) {
    if (c.type !== 'exhaust_silencer' && c.type !== 'blind_plug') continue;
    const inc = edgesByComp.get(c.id) ?? [];
    if (inc.length !== 1) continue;
    const edge = inc[0];
    const other = edge.from.componentId === c.id ? edge.to : edge.from;
    const otherComp = laidOut.components.find((x) => x.id === other.componentId);
    if (!otherComp || otherComp.type === 'exhaust_silencer' || otherComp.type === 'blind_plug') continue;
    const hostKey = `${other.componentId}::${other.port}`;
    if (embeddedExhByHostPort.has(hostKey)) continue;
    embeddedExhByHostPort.set(hostKey, {
      exhId: c.id,
      edgeId: edge.id,
      exType: c.type === 'blind_plug' ? 'EX1' : 'EX3',
      closed: c.type === 'blind_plug',
      ...(c.label ? { label: c.label } : {}),
    });
    collapsedCompIds.add(c.id);
    collapsedEdgeIds.add(edge.id);
  }

  // 3b. Collapse exhaust pneumatic_manifold rails onto direct native EX3 silencers on each valve port.
  // FluidSIM 4.5 (0/544 official PTriconnections carry EX1/EX3/closed) deadlocks/crashes (0xc0000005)
  // when chained PTriconnections have unwired end gates.
  interface CollapsedExhManifoldMeta {
    id: string;
    label?: string;
    group?: string;
    sectionLabel?: string;
    params: Record<string, number | string | boolean>;
    layout?: { x: number; y: number; tapOffsetsMm?: Record<string, number> };
    embeddedTerms: Array<{ port: string; exhId: string; edgeId: string; exType: 'EX3' | 'EX1'; closed: boolean; label?: string }>;
    peerEdges: Array<{ edgeId: string; manifoldPort: string; peerCompId: string; peerPort: string; fromManifold: boolean }>;
  }
  const collapsedExhManifolds: CollapsedExhManifoldMeta[] = [];
  for (const c of laidOut.components) {
    if (c.type !== 'pneumatic_manifold') continue;
    const role = String(c.params.busRole ?? '').toLowerCase();
    const embKeys = Array.from(embeddedExhByHostPort.keys()).filter((k) => k.startsWith(`${c.id}::`));
    const embEntries = embKeys.map((k) => ({ port: k.slice(c.id.length + 2), meta: embeddedExhByHostPort.get(k)! }));
    const incActive = (edgesByComp.get(c.id) ?? []).filter((e) => !collapsedEdgeIds.has(e.id));
    const peersAreNonSupply = incActive.every((e) => {
      const peerId = e.from.componentId === c.id ? e.to.componentId : e.from.componentId;
      const peer = laidOut.components.find((x) => x.id === peerId);
      return Boolean(
        peer &&
          peer.type !== 'air_source' &&
          peer.type !== 'air_service_unit' &&
          peer.type !== 'pressure_regulator',
      );
    });
    const isExhaustManifold =
      role === 'exhaust' || (embEntries.some((en) => !en.meta.closed) && peersAreNonSupply && incActive.length > 0);
    if (!isExhaustManifold) continue;

    const peerEdges: CollapsedExhManifoldMeta['peerEdges'] = [];
    for (const e of incActive) {
      const fromManifold = e.from.componentId === c.id;
      const manifoldPort = fromManifold ? e.from.port : e.to.port;
      const peerEp = fromManifold ? e.to : e.from;
      const hostKey = `${peerEp.componentId}::${peerEp.port}`;
      if (!embeddedExhByHostPort.has(hostKey)) {
        embeddedExhByHostPort.set(hostKey, {
          exhId: `${c.id}_EX_${peerEp.componentId}_${peerEp.port}`,
          edgeId: e.id,
          exType: 'EX3',
          closed: false,
          fromExhManifold: c.id,
        });
      }
      collapsedEdgeIds.add(e.id);
      peerEdges.push({
        edgeId: e.id,
        manifoldPort,
        peerCompId: peerEp.componentId,
        peerPort: peerEp.port,
        fromManifold,
      });
    }
    collapsedCompIds.add(c.id);
    collapsedExhManifolds.push({
      id: c.id,
      ...(c.label ? { label: c.label } : {}),
      ...(c.group ? { group: c.group } : {}),
      ...(c.sectionLabel ? { sectionLabel: c.sectionLabel } : {}),
      params: { ...c.params },
      ...(c.layout
        ? {
            layout: {
              x: c.layout.x,
              y: c.layout.y,
              ...(c.layout.tapOffsetsMm ? { tapOffsetsMm: { ...c.layout.tapOffsetsMm } } : {}),
            },
          }
        : {}),
      embeddedTerms: embEntries.map((en) => ({
        port: en.port,
        exhId: en.meta.exhId,
        edgeId: en.meta.edgeId,
        exType: en.meta.exType,
        closed: en.meta.closed,
        ...(en.meta.label ? { label: en.meta.label } : {}),
      })),
      peerEdges,
    });
  }

  const emittedObjects: EmittedCtObj[] = [];
  const emittedGates: EmittedCtGate[] = [];
  const symAlloc = new CtSymbolAllocator();
  const routingObstacles: CtRoutingObstacle[] = [];
  const routingPorts = new Map<number, CtRoutingPort>();
  const portObjIdByCompPort = new Map<string, number>();
  const portObjIdByEdgeEnd = new Map<string, number>();
  const compRawCenter = new Map<string, { cx: number; cy: number; x1: number; y1: number; x2: number; y2: number }>();

  const wiredPortsByComp = new Map<string, Set<string>>();
  for (const e of laidOut.connections) {
    if (collapsedEdgeIds.has(e.id)) continue;
    const sf = wiredPortsByComp.get(e.from.componentId) ?? new Set<string>();
    sf.add(e.from.port);
    wiredPortsByComp.set(e.from.componentId, sf);
    const st = wiredPortsByComp.get(e.to.componentId) ?? new Set<string>();
    st.add(e.to.port);
    wiredPortsByComp.set(e.to.componentId, st);
  }

  const pushObj = (spec: Omit<EmittedCtObj, 'objId'>): number => {
    const objId = emittedObjects.length;
    emittedObjects.push({ ...spec, objId });
    return objId;
  };

  // Emit sheet header / title text object at objId=0
  pushObj({
    cls: 'text',
    x1: titleX1,
    y1: titleY1,
    x2: titleX1 + titleW,
    y2: titleY2,
    rot: 0,
    flip: 0,
    flags: 6553603,
    props: [
      ' S text_FEST B T',
      ` S text S ${titleTextStr}`,
      ' S height I 16',
      ' S color I 0',
      ' S font_name_FEST B T',
      ' S font_name S Arial',
      ' S style I 1',
      ' S text_frame B F',
      ' S alignment I 16',
      ' S layer I 2',
      ' S SNAP_LEFT I 0',
      ' S SNAP_RIGHT I 0',
      ' S SNAP_TOP I 0',
      ' S SNAP_BOTTOM I 0',
      ' S HREF_FEST B T',
      ' S HREF S NA',
      ` S _MCP_UNIT_PER_MM I ${unitPerMm}`,
      ` S _MCP_ORIGIN_X I ${originOffsetX}`,
      ` S _MCP_ORIGIN_Y I ${originOffsetY}`,
      ` S _MCP_Y_SHIFT_MM F ${yShiftMm}`,
      ` S _MCP_SHEET_W F ${sheetWidthMm}`,
      ` S _MCP_SHEET_H F ${sheetHeightMm}`,
      ...(laidOut.metadata.sheetDomain ? [` S _MCP_SHEET_DOMAIN S ${laidOut.metadata.sheetDomain}`] : []),
      ...(laidOut.metadata.allowExternalElectricalSheet !== undefined
        ? [` S _MCP_ALLOW_EXT_ELEC B ${laidOut.metadata.allowExternalElectricalSheet ? 'T' : 'F'}`]
        : []),
      ...(collapsedExhManifolds.length > 0
        ? [` S _MCP_EXH_MANIFOLDS_B64 S ${Buffer.from(JSON.stringify(collapsedExhManifolds), 'utf8').toString('base64')}`]
        : []),
    ],
  });

  // Preserve extra decorative objects from original `.ct` file (CAD_RECT borders, hupe, secondary annotations)
  if (preserved?.preservedDecorativeObjects && preserved.preservedDecorativeObjects.length > 0) {
    for (const rawBlock of preserved.preservedDecorativeObjects) {
      const parsedDec = parseCtBodyAst(rawBlock).objects[0];
      if (!parsedDec) continue;
      if (parsedDec.cls === 'text' && getScalarProp(parsedDec.props, '_MCP_LABEL_FOR')) continue;
      pushObj({
        cls: parsedDec.cls,
        x1: Math.max(1024, parsedDec.x1),
        y1: Math.max(1024, parsedDec.y1),
        x2: Math.max(2048, parsedDec.x2),
        y2: Math.max(2048, parsedDec.y2),
        rot: parsedDec.rot,
        flip: 0,
        flags: parsedDec.flags,
        props: [...parsedDec.props],
      });
    }
  }

  for (const comp of laidOut.components) {
    if (collapsedCompIds.has(comp.id)) continue;
    const sz = symbolSize(comp);
    const symRot = symbolRotation(comp);
    const flip = mirrorToFlippedCode(comp.mirror ?? comp.layout?.mirror, comp.flipped ?? comp.layout?.flipped);
    const tBox = transformBox(sz.width, sz.height, symRot, flip);
    const lxMm = comp.layout?.x ?? 20;
    const lyMm = comp.layout?.y ?? 40;
    const x1 = mmToRawX(lxMm);
    const y1 = mmToRawY(lyMm);
    const x2 = x1 + lenToRaw(tBox.w);
    const y2 = y1 + lenToRaw(tBox.h);
    compRawCenter.set(comp.id, { cx: Math.round((x1 + x2) / 2), cy: Math.round((y1 + y2) / 2), x1, y1, x2, y2 });
  }

  const manifoldBridgePairs: Array<{ portA: number; portB: number; kind: 'PLine' | 'ELine' | 'DLine' | 'GLine'; isAutoFanout?: boolean }> = [];
  const macroConnections: Array<{ kind: 'PLine' | 'ELine' | 'DLine' | 'GLine'; portObjA: number; portObjB: number; props: string[] }> = [];
  const extraDsdBlocks: string[] = [];
  const extraBinBlocks: string[] = [];
  const seenDsdHashes = new Set<string>();
  const seenBinHashes = new Set<string>();
  // Match both pneumatic tees and ladder taps to the connected gate. Catalog
  // symbols such as pilot valves and coils often have off-centre ports.
  const placedById = new Map(laidOut.components.map(c => [c.id, c]));
  const gateX = (ref: {componentId: string; port: string}) => {
    const node = placedById.get(ref.componentId);
    const box = compRawCenter.get(ref.componentId);
    if (!node || !box) return undefined;
    if (node.type === 'electrical_junction') return box.cx;
    return box.x1 + Math.round(symbolPort(node, ref.port).x * unitPerMm);
  };
  const labelableSymbols: LabelableSymbol[] = [];
  const reservedLabelBoxesMm: Array<{ x: number; y: number; width: number; height: number }> = [];

  for (const comp of laidOut.components) {
    if (collapsedCompIds.has(comp.id)) continue;
    const proto = getFluidSim45Prototype(comp.type);
    const sz = symbolSize(comp);
    const baseW = sz.width;
    const baseH = sz.height;
    const isNativeVerbatimComp = Boolean(proto?.nativeVerbatim);
    const rot = normalizeRotationDeg(comp.rotationDeg ?? comp.layout?.rotationDeg);
    const symRot = symbolRotation(comp);
    const geomRot = isNativeVerbatimComp ? rot : symRot;
    const flip = mirrorToFlippedCode(comp.mirror ?? comp.layout?.mirror, comp.flipped ?? comp.layout?.flipped);
    const tBox = transformBox(baseW, baseH, geomRot, flip);
    const lxMm = comp.layout?.x ?? 20;
    const lyMm = comp.layout?.y ?? 40;
    const x1 = mmToRawX(lxMm);
    const y1 = mmToRawY(lyMm);
    const x2 = x1 + lenToRaw(tBox.w);
    const y2 = y1 + lenToRaw(tBox.h);

    const commonMcpProps: string[] = [
      ` S _MCP_ID S ${sanitizeCtTextScalar(comp.id)}`,
      ...(comp.sectionLabel ? [` S _MCP_SECTION_LABEL S ${sanitizeCtTextScalar(comp.sectionLabel)}`] : []),
      ...(comp.sectionLabel && comp.layout?.sectionCenterMm !== undefined ?
        [` S _MCP_SECTION_CENTER F ${comp.layout.sectionCenterMm}`] : []),
      ...(comp.group ? [` S _MCP_GROUP S ${sanitizeCtTextScalar(comp.group)}`] : []),
    ];

    // Special Case A: Pneumatic Manifold -> all-3-wired PTriconnection slices (g1=W, g2=E, g3=N)
    if (comp.type === 'pneumatic_manifold') {
      const embeddedManifoldPorts = Array.from(embeddedExhByHostPort.keys())
        .filter((k) => k.startsWith(`${comp.id}::`))
        .map((k) => k.slice(comp.id.length + 2));
      const directWiredPorts = wiredPortsByComp.get(comp.id) ?? new Set<string>();
      const allPorts = Array.from(
        new Set([...directWiredPorts, ...embeddedManifoldPorts]),
      ).sort((a, b) => Number(a) - Number(b));
      const offsets = comp.layout?.tapOffsetsMm;
      const hasAllOffsets = Boolean(offsets && allPorts.length > 1 && allPorts.every((port) => Number.isFinite(offsets[port])));
      if (hasAllOffsets) {
        allPorts.sort((a, b) => offsets![a] - offsets![b] || Number(a) - Number(b));
      }

      type EmbeddedPortMeta = { exhId: string; edgeId: string; exType: 'EX3' | 'EX1'; closed: boolean; label?: string };
      type EmbeddedTerm = { port: string; embedded: EmbeddedPortMeta };
      const embeddedTerms: EmbeddedTerm[] = [];
      const wiredOnlyPorts: string[] = [];
      for (const port of allPorts) {
        const emb = !directWiredPorts.has(port)
          ? embeddedExhByHostPort.get(`${comp.id}::${port}`)
          : undefined;
        if (emb) {
          embeddedTerms.push({ port, embedded: emb });
        } else {
          wiredOnlyPorts.push(port);
        }
      }

      // Never attach EX1/closed/EX3 to chained PTriconnection end gates (causes FluidSIM 4.5 parameter hang/crash).
      // Preserve folded terminators in metadata on slice 0 for lossless roundtrip.
      const foldedMetaTerms = embeddedTerms.map((t) => ({
        port: t.port,
        exhId: t.embedded.exhId,
        edgeId: t.embedded.edgeId,
        exType: t.embedded.exType,
        closed: t.embedded.closed,
        ...(t.embedded.label ? { label: t.embedded.label } : {}),
      }));

      // Sort wired ports left-to-right by tap offset (or peer X coordinate) so West/East ends avoid backtracking
      const portSortX = (port: string): number => {
        if (hasAllOffsets && Number.isFinite(offsets![port])) return offsets![port];
        const incEdge = (edgesByComp.get(comp.id) ?? []).find(
          (e) =>
            !collapsedEdgeIds.has(e.id) &&
            ((e.from.componentId === comp.id && e.from.port === port) ||
              (e.to.componentId === comp.id && e.to.port === port)),
        );
        if (incEdge) {
          const peer = incEdge.from.componentId === comp.id ? incEdge.to : incEdge.from;
          const px = gateX(peer);
          if (px !== undefined) return px;
        }
        return Number(port);
      };
      wiredOnlyPorts.sort((a, b) => portSortX(a) - portSortX(b) || Number(a) - Number(b));

      let leftFoldedWiredPort: string | undefined;
      let rightFoldedWiredPort: string | undefined;
      let singleSliceClosed = false;
      const activePorts = [...wiredOnlyPorts];

      if (activePorts.length >= 3) {
        leftFoldedWiredPort = activePorts.shift();
        rightFoldedWiredPort = activePorts.pop();
      } else if (activePorts.length === 2) {
        leftFoldedWiredPort = activePorts.shift();
        rightFoldedWiredPort = activePorts.pop();
        singleSliceClosed = true;
      }

      allPorts.length = 0;
      allPorts.push(...activePorts);

      const sliceCount = Math.max(1, allPorts.length);
      const rail = Boolean(offsets && allPorts.length > 0 && allPorts.every((port) => Number.isFinite(offsets[port])));
      const half = 6144;
      const stepRaw = 18432;
      const totalSpan = (sliceCount - 1) * stepRaw;
      const startCx = Math.max(printable.minX + 8192, Math.round((x1 + x2) / 2 - totalSpan / 2));
      const sy = Math.round((y1 + y2) / 2);
      let prevRightPortId: number | null = null;
      let minSliceX = Number.POSITIVE_INFINITY;
      let maxSliceX = Number.NEGATIVE_INFINITY;

      for (let s = 0; s < sliceCount; s++) {
        const sx = rail ? mmToRawX(lxMm + offsets![allPorts[s]]) :
          Math.min(printable.maxX - 8192, startCx + s * stepRaw);
        minSliceX = Math.min(minSliceX, sx - half);
        maxSliceX = Math.max(maxSliceX, sx + half);
        const sliceObjId = pushObj({
          cls: 'PTriconnection',
          x1: sx - half,
          y1: sy - half,
          x2: sx + half,
          y2: sy + half,
          rot: 0,
          flip: 0,
          flags: 6553603,
          props: [
            ` S _MCP_MANIFOLD_ID S ${sanitizeCtTextScalar(comp.id)}`,
            ` S _MCP_MANIFOLD_SLICE I ${s}`,
            ...(rail ? [' S _MCP_RAIL B T'] : []),
            ` S _MCP_MANIFOLD_ROLE S ${sanitizeCtTextScalar(comp.params.busRole ?? 'supply')}`,
            ...(s === 0 && comp.layout ? [` S _MCP_MANIFOLD_X F ${comp.layout.x}`, ` S _MCP_MANIFOLD_Y F ${comp.layout.y}`] : []),
            ...(s === 0 && offsets ? [` S _MCP_MANIFOLD_OFFSETS_B64 S ${Buffer.from(JSON.stringify(offsets), 'utf8').toString('base64')}`] : []),
            ...(s === 0 && foldedMetaTerms.length > 0
              ? [` S _MCP_MANIFOLD_TERMS_B64 S ${Buffer.from(JSON.stringify(foldedMetaTerms), 'utf8').toString('base64')}`]
              : []),
            ...(s === 0 ? commonMcpProps.slice(1) : []),
            ...(s === 0 && comp.label ? [` S _MCP_DESIGNATION S ${sanitizeCtTextScalar(comp.label)}`] : []),
            ' F con_descr1 x_offset I 0',
            ' F con_descr1 y_offset I 0',
            ' F con_descr2 x_offset I 0',
            ' F con_descr2 y_offset I 0',
            ' F con_descr3 x_offset I 0',
            ' F con_descr3 y_offset I 0',
          ],
        });
        routingObstacles.push({ ownerId: sliceObjId, cls: 'PTriconnection', x1: sx - half, y1: sy - half, x2: sx + half, y2: sy + half });

        const assignedPort = allPorts[s];
        // Official FluidSIM 4.5 PTriconnection horizontal rail order: gn=1 (West), gn=2 (East), gn=3 (North tap)
        const gateCoords: Array<{ gn: number; px: number; py: number; norm: 'W' | 'E' | 'N'; role: 'west' | 'east' | 'tap' }> = [
          { gn: 1, px: sx, py: sy, norm: 'W', role: 'west' },
          { gn: 2, px: sx, py: sy, norm: 'E', role: 'east' },
          { gn: 3, px: sx, py: sy, norm: 'N', role: 'tap' },
        ];
        let leftPid = -1;
        let rightPid = -1;
        for (const gc of gateCoords) {
          const extraPProps: string[] = [];
          let exType: 'EX0' | 'EX1' | 'EX3' = 'EX0';
          let closed = false;

          if (gc.role === 'tap' && assignedPort) {
            extraPProps.push(` S _MCP_MANIFOLD_PORT S ${sanitizeCtTextScalar(assignedPort)}`);
          } else if (gc.role === 'tap' && singleSliceClosed) {
            extraPProps.push(' S _MCP_MANIFOLD_END B T');
            exType = 'EX1';
            closed = true;
          } else if (gc.role === 'west' && s === 0 && leftFoldedWiredPort) {
            extraPProps.push(` S _MCP_MANIFOLD_PORT S ${sanitizeCtTextScalar(leftFoldedWiredPort)}`);
          } else if (gc.role === 'east' && s === sliceCount - 1 && rightFoldedWiredPort) {
            extraPProps.push(` S _MCP_MANIFOLD_PORT S ${sanitizeCtTextScalar(rightFoldedWiredPort)}`);
          }

          const pProps = buildPConnectionProps({
            exType,
            closed,
            extraProps: extraPProps,
          });
          const pid = pushObj({
            cls: 'PConnection',
            x1: gc.px - 5120,
            y1: gc.py - 5120,
            x2: gc.px + 5120,
            y2: gc.py + 5120,
            rot: 0,
            flip: 0,
            flags: 6553603,
            props: pProps,
          });
          emittedGates.push({ gateNum: gc.gn, parentId: sliceObjId, childId: pid });
          routingPorts.set(pid, { objId: pid, parentId: sliceObjId, cls: 'PConnection', cx: gc.px, cy: gc.py, hidden: false, exitNormal: gc.norm, railTap: rail && gc.role === 'tap' });
          if (gc.gn === 1) leftPid = pid;
          if (gc.gn === 2) rightPid = pid;
          if (gc.role === 'tap' && assignedPort) {
            portObjIdByCompPort.set(`${comp.id}::${assignedPort}`, pid);
          } else if (gc.role === 'west' && s === 0 && leftFoldedWiredPort) {
            portObjIdByCompPort.set(`${comp.id}::${leftFoldedWiredPort}`, pid);
          } else if (gc.role === 'east' && s === sliceCount - 1 && rightFoldedWiredPort) {
            portObjIdByCompPort.set(`${comp.id}::${rightFoldedWiredPort}`, pid);
          }
        }
        if (prevRightPortId !== null && leftPid >= 0) {
          manifoldBridgePairs.push({ portA: prevRightPortId, portB: leftPid, kind: 'PLine' });
        }
        prevRightPortId = rightPid;
        const sliceMmX = (sx - half - originOffsetX) / unitPerMm;
        const sliceMmY = (sy - half - originOffsetY) / unitPerMm + yShiftMm;
        const sliceMmW = (half * 2) / unitPerMm;
        const sliceMmH = (half * 2) / unitPerMm;
        reservedLabelBoxesMm.push({ x: sliceMmX, y: sliceMmY, width: sliceMmW, height: sliceMmH });
      }

      const unionXMm = Number.isFinite(minSliceX) ? (minSliceX - originOffsetX) / unitPerMm : lxMm;
      const unionWMm =
        Number.isFinite(minSliceX) && Number.isFinite(maxSliceX)
          ? Math.max(tBox.w, (maxSliceX - minSliceX) / unitPerMm)
          : tBox.w;
      const unionYMm = (sy - half - originOffsetY) / unitPerMm + yShiftMm;
      const unionHMm = Math.max(tBox.h, (half * 2) / unitPerMm);

      labelableSymbols.push({
        id: comp.id,
        type: comp.type,
        label: comp.label && !/^\d+$/.test(comp.label.trim()) ? comp.label : undefined,
        sectionLabel: comp.sectionLabel,
        sectionCenterMm: comp.layout?.sectionCenterMm,
        group: comp.group,
        boxMm: { x: unionXMm, y: unionYMm, width: unionWMm, height: unionHMm },
      });
      continue;
    }

    // Special Case B: PTriconnection / ETriconnection / DTriconnection / GTriconnection -> strictly 3 gates (multi-fanout expands into 3-gate rail tap chains)
    if (
      comp.type === 'pneumatic_junction' ||
      comp.type === 'electrical_junction' ||
      comp.type === 'digital_junction' ||
      comp.type === 'grafcet_junction'
    ) {
      const cls =
        comp.type === 'electrical_junction'
          ? 'ETriconnection'
          : comp.type === 'digital_junction'
            ? 'DTriconnection'
            : comp.type === 'grafcet_junction'
              ? 'GTriconnection'
              : 'PTriconnection';
      const connCls: 'PConnection' | 'EConnection' | 'DConnection' | 'GConnection' =
        comp.type === 'electrical_junction'
          ? 'EConnection'
          : comp.type === 'digital_junction'
            ? 'DConnection'
            : comp.type === 'grafcet_junction'
              ? 'GConnection'
              : 'PConnection';
      const lineKind: 'PLine' | 'ELine' | 'DLine' | 'GLine' =
        comp.type === 'electrical_junction'
          ? 'ELine'
          : comp.type === 'digital_junction'
            ? 'DLine'
            : comp.type === 'grafcet_junction'
              ? 'GLine'
              : 'PLine';

      const activeIncident = (edgesByComp.get(comp.id) ?? []).filter((e) => !collapsedEdgeIds.has(e.id));
      const portUseCount = new Map<string, number>();
      for (const e of activeIncident) {
        if (e.from.componentId === comp.id) {
          portUseCount.set(e.from.port, (portUseCount.get(e.from.port) ?? 0) + 1);
        }
        if (e.to.componentId === comp.id) {
          portUseCount.set(e.to.port, (portUseCount.get(e.to.port) ?? 0) + 1);
        }
      }
      const hasMultiWirePort = Array.from(portUseCount.values()).some((cnt) => cnt > 1);
      const needsRailExpansion = hasMultiWirePort || activeIncident.length > 3;

      if (needsRailExpansion && activeIncident.length >= 2) {
        const half = 6144;
        const tapItems = activeIncident.map((e) => {
          const isFrom = e.from.componentId === comp.id;
          const myPort = isFrom ? e.from.port : e.to.port;
          const otherId = isFrom ? e.to.componentId : e.from.componentId;
          const otherBox = compRawCenter.get(otherId);
          return {
            edge: e,
            side: (isFrom ? 'from' : 'to') as 'from' | 'to',
            myPort,
            otherX: gateX(isFrom ? e.to : e.from) ?? Math.round((x1 + x2) / 2),
            otherY: otherBox?.cy ?? Math.round((y1 + y2) / 2),
          };
        });
        tapItems.sort((a, b) => a.otherX - b.otherX);

        const minTapX = printable.minX + 14336;
        const maxTapX = printable.maxX - 14336;
        const minStep = Math.min(16384, Math.max(13312, Math.floor((maxTapX - minTapX) / Math.max(1, tapItems.length))));
        const xs = tapItems.map((t) => Math.max(minTapX, Math.min(maxTapX, t.otherX)));
        for (let i = 1; i < xs.length; i++) {
          if (xs[i] < xs[i - 1] + minStep) xs[i] = xs[i - 1] + minStep;
        }
        if (xs[xs.length - 1] > maxTapX) {
          const shift = xs[xs.length - 1] - maxTapX;
          for (let i = 0; i < xs.length; i++) xs[i] = Math.max(minTapX + i * minStep, xs[i] - shift);
        }

        const avgOtherY = tapItems.reduce((acc, t) => acc + t.otherY, 0) / tapItems.length;
        const baseSy = Math.round((y1 + y2) / 2);
        const searchDir = avgOtherY >= baseSy ? -1 : 1;
        let railY = Math.max(originOffsetY + half, Math.min(printable.maxY - half - 4096, baseSy));
        const collidesAtY = (candY: number): boolean => {
          for (const [cid, box] of compRawCenter.entries()) {
            if (cid === comp.id) continue;
            if (candY + half + 1024 > box.y1 && candY - half - 1024 < box.y2) {
              for (const sx of xs) {
                if (sx + half + 1024 > box.x1 && sx - half - 1024 < box.x2) return true;
              }
            }
          }
          for (const obs of routingObstacles) {
            if (candY + half + 1024 > obs.y1 && candY - half - 1024 < obs.y2) {
              for (const sx of xs) {
                if (sx + half + 1024 > obs.x1 && sx - half - 1024 < obs.x2) return true;
              }
            }
          }
          return false;
        };
        if (collidesAtY(railY)) {
          for (let step = 1; step <= 32; step++) {
            const c1 = baseSy + searchDir * step * 6144;
            if (c1 >= originOffsetY + half && c1 <= printable.maxY - half - 4096 && !collidesAtY(c1)) {
              railY = c1;
              break;
            }
            const c2 = baseSy - searchDir * step * 6144;
            if (c2 >= originOffsetY + half && c2 <= printable.maxY - half - 4096 && !collidesAtY(c2)) {
              railY = c2;
              break;
            }
          }
        }

        const useAllThreeWired = tapItems.length >= 3;
        const leftEndItem = useAllThreeWired ? tapItems[0] : undefined;
        const rightEndItem = useAllThreeWired ? tapItems[tapItems.length - 1] : undefined;
        const sliceItems = useAllThreeWired ? tapItems.slice(1, -1) : tapItems;
        const sliceXs = useAllThreeWired ? xs.slice(1, -1) : xs;

        let prevRightPid: number | null = null;
        for (let i = 0; i < sliceItems.length; i++) {
          const item = sliceItems[i];
          const sx = sliceXs[i];
          const sy = railY;
          const tapObjId = pushObj({
            cls,
            x1: sx - half,
            y1: sy - half,
            x2: sx + half,
            y2: sy + half,
            rot: 0,
            flip: 0,
            flags: 6553603,
            props: [
              ` S _MCP_ELEC_RAIL_OWNER S ${sanitizeCtTextScalar(comp.id)}`,
              ` S _MCP_ELEC_RAIL_TYPE S ${sanitizeCtTextScalar(comp.type)}`,
              ...(i === 0 && comp.label ? [` S label S ${sanitizeCtTextScalar(comp.label)}`] : []),
              ' F con_descr1 x_offset I 0',
              ' F con_descr1 y_offset I 0',
              ' F con_descr2 x_offset I 0',
              ' F con_descr2 y_offset I 0',
              ' F con_descr3 x_offset I 0',
              ' F con_descr3 y_offset I 0',
            ],
          });
          routingObstacles.push({ ownerId: tapObjId, cls, x1: sx - half, y1: sy - half, x2: sx + half, y2: sy + half });

          const tapNorm: 'N' | 'S' = item.otherY >= sy ? 'S' : 'N';
          const gateDefs: Array<{ gn: number; norm: 'W' | 'E' | 'N' | 'S'; boundItem?: typeof item }> = [
            { gn: 1, norm: 'W', boundItem: i === 0 ? leftEndItem : undefined },
            { gn: 2, norm: 'E', boundItem: i === sliceItems.length - 1 ? rightEndItem : undefined },
            { gn: 3, norm: tapNorm, boundItem: item },
          ];
          let leftPid = -1;
          let rightPid = -1;
          for (const gd of gateDefs) {
            const extraPProps: string[] = [];
            if (gd.boundItem) {
              extraPProps.push(` S _MCP_ELEC_RAIL_PORT S ${sanitizeCtTextScalar(gd.boundItem.myPort)}`);
            }
            const pProps =
              connCls === 'PConnection'
                ? buildPConnectionProps({ exType: 'EX0', extraProps: extraPProps })
                : extraPProps;
            const pid = pushObj({
              cls: connCls,
              x1: sx - 5120,
              y1: sy - 5120,
              x2: sx + 5120,
              y2: sy + 5120,
              rot: 0,
              flip: 0,
              flags: 6553603,
              props: pProps,
            });
            emittedGates.push({ gateNum: gd.gn, parentId: tapObjId, childId: pid });
            routingPorts.set(pid, { objId: pid, parentId: tapObjId, cls: connCls, cx: sx, cy: sy, hidden: false, exitNormal: gd.norm });
            if (gd.gn === 1) leftPid = pid;
            if (gd.gn === 2) rightPid = pid;
            if (gd.boundItem) {
              portObjIdByEdgeEnd.set(`${gd.boundItem.edge.id}::${gd.boundItem.side}`, pid);
              if (!portObjIdByCompPort.has(`${comp.id}::${gd.boundItem.myPort}`)) {
                portObjIdByCompPort.set(`${comp.id}::${gd.boundItem.myPort}`, pid);
              }
            }
          }
          if (prevRightPid !== null && leftPid >= 0) {
            manifoldBridgePairs.push({ portA: prevRightPid, portB: leftPid, kind: lineKind });
          }
          prevRightPid = rightPid;
        }
        continue;
      }

      const wired = wiredPortsByComp.get(comp.id) ?? new Set<string>();
      const useFourGates = wired.has('4') || embeddedExhByHostPort.has(`${comp.id}::4`);
      const cx = Math.round((x1 + x2) / 2);
      const cy = Math.round((y1 + y2) / 2);
      const half = 6144;

      const jObjId = pushObj({
        cls,
        x1: cx - half,
        y1: cy - half,
        x2: cx + half,
        y2: cy + half,
        rot: 0,
        flip: 0,
        flags: 6553603,
        props: [
          ...commonMcpProps,
          ...(comp.label ? [` S label S ${sanitizeCtTextScalar(comp.label)}`] : []),
          ' F con_descr1 x_offset I 0',
          ' F con_descr1 y_offset I 0',
          ' F con_descr2 x_offset I 0',
          ' F con_descr2 y_offset I 0',
          ' F con_descr3 x_offset I 0',
          ' F con_descr3 y_offset I 0',
          ...(useFourGates ? [' F con_descr4 x_offset I 0', ' F con_descr4 y_offset I 0'] : []),
        ],
      });
      routingObstacles.push({ ownerId: jObjId, cls, x1: cx - half, y1: cy - half, x2: cx + half, y2: cy + half });

      const gateDefs: Array<{ portName: string; gn: number; norm: 'W' | 'E' | 'N' | 'S' }> = [
        { portName: '1', gn: 1, norm: 'W' },
        { portName: '2', gn: 2, norm: 'E' },
        { portName: '3', gn: 3, norm: 'N' },
      ];
      if (useFourGates) {
        gateDefs.push({ portName: '4', gn: 4, norm: 'S' });
      }

      for (const gd of gateDefs) {
        const extraPProps: string[] = [];
        const embedded = embeddedExhByHostPort.get(`${comp.id}::${gd.portName}`);
        if (embedded) {
          extraPProps.push(
            embedded.closed
              ? ` S _MCP_PLUG_ID S ${sanitizeCtTextScalar(embedded.exhId)}`
              : ` S _MCP_EXH_ID S ${sanitizeCtTextScalar(embedded.exhId)}`,
          );
          extraPProps.push(
            embedded.closed
              ? ` S _MCP_PLUG_EDGE_ID S ${sanitizeCtTextScalar(embedded.edgeId)}`
              : ` S _MCP_EXH_EDGE_ID S ${sanitizeCtTextScalar(embedded.edgeId)}`,
          );
          if (embedded.label) {
            extraPProps.push(
              embedded.closed
                ? ` S _MCP_PLUG_LABEL S ${sanitizeCtTextScalar(embedded.label)}`
                : ` S _MCP_EXH_LABEL S ${sanitizeCtTextScalar(embedded.label)}`,
            );
          }
        }
        const pProps =
          connCls === 'PConnection'
            ? buildPConnectionProps({
                exType: embedded ? embedded.exType : 'EX0',
                closed: embedded ? embedded.closed : false,
                extraProps: extraPProps,
              })
            : extraPProps;
        const pid = pushObj({
          cls: connCls,
          x1: cx - 5120,
          y1: cy - 5120,
          x2: cx + 5120,
          y2: cy + 5120,
          rot: 0,
          flip: 0,
          flags: 6553603,
          props: pProps,
        });
        emittedGates.push({ gateNum: gd.gn, parentId: jObjId, childId: pid });
        routingPorts.set(pid, { objId: pid, parentId: jObjId, cls: connCls, cx, cy, hidden: false, exitNormal: gd.norm });
        portObjIdByCompPort.set(`${comp.id}::${gd.portName}`, pid);
      }

      labelableSymbols.push({
        id: comp.id,
        type: comp.type,
        sectionLabel: comp.sectionLabel,
        sectionCenterMm: comp.layout?.sectionCenterMm,
        group: comp.group,
        boxMm: { x: lxMm, y: lyMm, width: tBox.w, height: tBox.h },
        isJunction: true,
      });
      continue;
    }

    // Special Case C: Official FluidSIM 4.5 composite macros (d_mod, d_mod2, twohand)
    if (isMacroCatalogType(comp.type)) {
      const macroOut = emitMacroInstance({
        comp,
        originX: x1,
        originY: y1,
        baseObjId: emittedObjects.length,
        unitPerMm,
        symAlloc,
      });
      if (macroOut) {
        const hostIdx = emittedObjects.length;
        for (const mo of macroOut.objects) {
          pushObj(mo);
        }
        for (const mg of macroOut.gates) {
          emittedGates.push(mg);
        }
        for (const mc of macroOut.connections) {
          macroConnections.push(mc);
        }
        routingObstacles.push({
          ownerId: hostIdx,
          cls: macroOut.objects[0]?.cls ?? 'group',
          x1,
          y1,
          x2: x1 + macroOut.widthRaw,
          y2: y1 + macroOut.heightRaw,
        });
        labelableSymbols.push({
          id: comp.id,
          type: comp.type,
          sectionLabel: comp.sectionLabel,
          sectionCenterMm: comp.layout?.sectionCenterMm,
          group: comp.group,
          boxMm: { x: lxMm, y: lyMm, width: tBox.w, height: tBox.h },
        });
        continue;
      }
    }

    // Standard Component Emission (including standalone blind_plug / exhaust_silencer)
    if (comp.type === 'exhaust_silencer' || comp.type === 'blind_plug') {
      const cx = Math.round((x1 + x2) / 2);
      const cy = Math.round((y1 + y2) / 2);
      const pid = pushObj({
        cls: 'PConnection',
        x1: cx - 5120,
        y1: cy - 5120,
        x2: cx + 5120,
        y2: cy + 5120,
        rot: 0,
        flip: 0,
        flags: proto?.gdiFlags ?? 348163,
        props: buildPConnectionProps({
          exType: comp.type === 'blind_plug' ? 'EX1' : 'EX3',
          closed: comp.type === 'blind_plug',
          extraProps: [
            ...commonMcpProps,
            ...(comp.label ? [` S label S ${sanitizeCtTextScalar(comp.label)}`] : []),
            ` S _MCP_CATALOG_TYPE S ${comp.type}`,
          ],
        }),
      });
      routingObstacles.push({ ownerId: pid, cls: 'PConnection', x1: cx - 5120, y1: cy - 5120, x2: cx + 5120, y2: cy + 5120 });
      routingPorts.set(pid, { objId: pid, parentId: pid, cls: 'PConnection', cx, cy, hidden: false, exitNormal: 'N' });
      portObjIdByCompPort.set(`${comp.id}::1`, pid);
      continue;
    }

    const wiredPorts = wiredPortsByComp.get(comp.id) ?? new Set<string>();
    const isValve = isDirectionalValveType(comp.type);
    const compiledValve = isValve ? compileFluidSim45Valve(comp) : undefined;
    let cls = compiledValve ? compiledValve.cls : proto?.fluidsimClass ?? 'WV_3';
    if (comp.type === 'pushbutton_no' && comp.params.detent === true) {
      cls = 'E_S031';
    } else if (comp.type === 'pushbutton_nc' && comp.params.detent === true) {
      cls = 'E_S032';
    } else if (
      comp.type === 'pressure_switch_differential' &&
      (wiredPorts.has('P2') || embeddedExhByHostPort.has(`${comp.id}::P2`))
    ) {
      // Official FluidSIM 4.5 PSW1 only supports 1 pneumatic gate; promote 2-port differential switch to PEW.
      cls = 'PEW';
    }
    const extraClassProps: string[] = [];
    const isNativeVerbatim = Boolean(proto?.nativeVerbatim);
    if (isNativeVerbatim && proto?.nativeTrailerDsdB64 && !seenDsdHashes.has(proto.nativeTrailerDsdB64)) {
      seenDsdHashes.add(proto.nativeTrailerDsdB64);
      extraDsdBlocks.push(Buffer.from(proto.nativeTrailerDsdB64, 'base64').toString('latin1'));
    }
    if (isNativeVerbatim && proto?.nativeTrailerBinB64 && !seenBinHashes.has(proto.nativeTrailerBinB64)) {
      seenBinHashes.add(proto.nativeTrailerBinB64);
      extraBinBlocks.push(Buffer.from(proto.nativeTrailerBinB64, 'base64').toString('latin1'));
    }
    if (
      isNativeVerbatim ||
      comp.type === 'pressure_switch_pew' ||
      (comp.type === 'pressure_switch_differential' && cls === 'PEW') ||
      comp.type === 'pressure_relief_valve' ||
      comp.type === 'proximity_switch_magnetic' ||
      comp.type === 'air_motor'
    ) {
      extraClassProps.push(` S _MCP_CATALOG_TYPE S ${comp.type}`);
    }
    if (isNativeVerbatim) {
      extraClassProps.push(' S _MCP_NATIVE_VERBATIM B T');
    }
    if (comp.type === 'quick_exhaust_valve') {
      const exh3 = embeddedExhByHostPort.get(`${comp.id}::3`);
      if (exh3) {
        extraClassProps.push(` S _MCP_EXH_3_ID S ${sanitizeCtTextScalar(exh3.exhId)}`);
        extraClassProps.push(` S _MCP_EXH_3_EDGE_ID S ${sanitizeCtTextScalar(exh3.edgeId)}`);
        if (exh3.label) {
          extraClassProps.push(` S _MCP_EXH_3_LABEL S ${sanitizeCtTextScalar(exh3.label)}`);
        }
      }
    }
    if (comp.type === 'vacuum_suction_nozzle') {
      extraClassProps.push(` S _MCP_ORIG_ROT I ${rot}`);
      const exh3 = embeddedExhByHostPort.get(`${comp.id}::3`);
      if (exh3) {
        extraClassProps.push(` S _MCP_EXH_3_ID S ${sanitizeCtTextScalar(exh3.exhId)}`);
        extraClassProps.push(` S _MCP_EXH_3_EDGE_ID S ${sanitizeCtTextScalar(exh3.edgeId)}`);
        if (exh3.label) {
          extraClassProps.push(` S _MCP_EXH_3_LABEL S ${sanitizeCtTextScalar(exh3.label)}`);
        }
      }
    }
    if (comp.type === 'swivel_drive') {
      extraClassProps.push(` S _MCP_ORIG_ROT I ${rot}`);
      if (comp.distanceRule && comp.distanceRule.length > 0) {
        const sortedMarkers = [...comp.distanceRule].sort((a, b) => a.positionMm - b.positionMm);
        if (sortedMarkers[0]) extraClassProps.push(` S l1 S ${sanitizeCtTextScalar(sortedMarkers[0].label)}`);
        if (sortedMarkers[1]) extraClassProps.push(` S l2 S ${sanitizeCtTextScalar(sortedMarkers[1].label)}`);
      }
    }
    const gdiFlags = compiledValve ? compiledValve.gdiFlags : proto?.gdiFlags ?? 0;
    const emittedRot = symRot;

    const alloc = symAlloc.allocateForComponent(comp, unitPerMm);
    const dxf1 = alloc.dxf1;
    const dxf2 = alloc.dxf2;

    const dxfIndices = alloc.dxfIndices ?? (dxf1 !== undefined ? (dxf2 !== undefined ? [dxf1, dxf2] : [dxf1]) : []);
    const dxfPropLines = dxfIndices.map((symIdx, pos) =>
      pos === 0 ? ` S dxf_prim_list V ${symIdx}` : ` S dxf_prim_list${pos + 1} V ${symIdx}`,
    );

    const designationOnly = isValve || comp.type.startsWith('cylinder_') || comp.type === 'swivel_drive';
    const emitsNativeLabel =
      !designationOnly &&
      (cls.startsWith('E_') ||
        cls === 'ELW' ||
        cls === 'PressureSwitchE' ||
        cls === 'lampe' ||
        cls === 'hupe' ||
        cls === 'pol1' ||
        cls === 'pol2' ||
        cls === 'PEW' ||
        cls === 'PSW1');
    const hasCustomLabelPos =
      cls === 'PSW1' || cls === 'PEW' || cls === 'ELW' || cls === 'E_Y001' || cls === 'E_S031';
    const nativeSolverProps = hasCustomLabelPos
      ? (proto?.defaultSolverProps ?? []).filter((p) => !/^\s*F label_pos [xy]_offset I /.test(p))
      : (proto?.defaultSolverProps ?? []);
    const customLabelPosProps =
      cls === 'PSW1'
        ? [
            ' F con_descr1 x_offset I -4',
            ' F con_descr1 y_offset I -10',
            ' F label_pos x_offset I -39936',
            ' F label_pos y_offset I -21504',
          ]
        : cls === 'PEW'
          ? [' F label_pos x_offset I 0', ' F label_pos y_offset I -20480']
          : cls === 'ELW'
            ? [' F label_pos x_offset I -12288', ' F label_pos y_offset I -21504']
            : cls === 'E_Y001'
              ? [' F label_pos x_offset I -4608', ' F label_pos y_offset I 0']
              : cls === 'E_S031'
                ? [' F label_pos x_offset I -3072', ' F label_pos y_offset I 0']
                : [];
    const rawObjProps: string[] = [
      ...commonMcpProps,
      ...(flip > 0 ? [` S FLIPPED I ${flip}`] : []),
      // Only natively cross-referenced FluidSIM classes own `S label S`; passive pneumatic elements use `_MCP_DESIGNATION`.
      ...(comp.label
        ? [` S ${emitsNativeLabel ? 'label' : '_MCP_DESIGNATION'} S ${sanitizeCtTextScalar(comp.label)}`]
        : []),
      ...customLabelPosProps,
      ...dxfPropLines,
      ...extraClassProps,
      ...(compiledValve
        ? [...compiledValve.props, ...compiledValve.conDescrProps]
        : isNativeVerbatim
          ? nativeSolverProps
          : [...buildComponentSolverProps(comp), ...nativeSolverProps]),
    ];
    // Preserve repeated `A <col>` rows on PART_LIST and exact verbatim prop lines on native entries
    const objProps: string[] = isNativeVerbatim ? rawObjProps : dedupeCtProps(rawObjProps);

    const col7FlipOffset = compiledValve
      ? compiledValve.flipOffset
      : isNativeVerbatim
        ? (proto?.nativeFlipOffset ?? 0)
        : 0;
    const compObjId = pushObj({
      cls,
      x1,
      y1,
      x2,
      y2,
      rot: emittedRot,
      flip: col7FlipOffset,
      flags: gdiFlags,
      props: objProps,
    });
    routingObstacles.push({ ownerId: compObjId, cls, x1, y1, x2, y2 });

    const valveGeom = isValve ? computeValveGeometry(comp) : undefined;
    const useTwoGatePav1 =
      comp.type === 'vacuum_suction_nozzle' && !wiredPorts.has('3');
    const useTwoGatePvs2 =
      comp.type === 'quick_exhaust_valve' && !wiredPorts.has('3');
    const useThreeGateTdv =
      comp.type === 'time_delay_valve' && !wiredPorts.has('12');
    const useOneGatePsw1 =
      comp.type === 'pressure_switch_differential' && cls === 'PSW1';
    const gates = valveGeom
      ? valveGeom.gates
      : useTwoGatePav1 || useTwoGatePvs2
        ? (proto?.gates ?? [])
            .filter((g) => g.portName !== '3')
            .map((g, idx) => ({ ...g, gateIndex: idx + 1 }))
        : useThreeGateTdv
          ? (proto?.gates ?? [])
              .filter((g) => g.portName !== '12')
              .map((g, idx) => ({ ...g, gateIndex: idx + 1 }))
          : useOneGatePsw1
            ? (proto?.gates ?? []).filter((g) => g.portName === 'P1')
            : (proto?.gates ?? []);
    for (const g of gates) {
      const tPos = transformPoint(g.offsetMm.x, g.offsetMm.y, baseW, baseH, geomRot, flip);
      const tNorm = transformNormal(g.normal, geomRot, flip);
      const px = x1 + Math.round(tPos.x * unitPerMm);
      const py = y1 + Math.round(tPos.y * unitPerMm);

      const extraPortProps: string[] = [];
      let embedded:
        | { exhId: string; edgeId: string; exType: 'EX3' | 'EX1'; closed: boolean; label?: string; fromExhManifold?: string }
        | undefined;
      if (g.portName) {
        embedded = embeddedExhByHostPort.get(`${comp.id}::${g.portName}`);
        if (embedded) {
          if (embedded.fromExhManifold) {
            extraPortProps.push(` S _MCP_EXH_BUS_PORT S ${sanitizeCtTextScalar(embedded.fromExhManifold)}`);
          } else {
            extraPortProps.push(
              embedded.closed
                ? ` S _MCP_PLUG_ID S ${sanitizeCtTextScalar(embedded.exhId)}`
                : ` S _MCP_EXH_ID S ${sanitizeCtTextScalar(embedded.exhId)}`,
            );
            extraPortProps.push(
              embedded.closed
                ? ` S _MCP_PLUG_EDGE_ID S ${sanitizeCtTextScalar(embedded.edgeId)}`
                : ` S _MCP_EXH_EDGE_ID S ${sanitizeCtTextScalar(embedded.edgeId)}`,
            );
            if (embedded.label) {
              extraPortProps.push(
                embedded.closed
                  ? ` S _MCP_PLUG_LABEL S ${sanitizeCtTextScalar(embedded.label)}`
                  : ` S _MCP_EXH_LABEL S ${sanitizeCtTextScalar(embedded.label)}`,
              );
            }
          }
        }
      }

      let isHiddenPilot = false;
      if (isValve && g.role === 'pilot' && g.portName) {
        const isLeftPilot = g.gateIndex === gates.length - 1;
        const sideAct = isLeftPilot ? comp.leftActuation : comp.rightActuation;
        const isWired = wiredPorts.has(g.portName) || Boolean(embedded);
        if (!isWired && sideAct?.type !== 'pneumatic_pilot') {
          isHiddenPilot = true;
        }
      }

      const gateNativeProps = 'nativeProps' in g ? g.nativeProps : undefined;
      const isTdvInternalExhaust = comp.type === 'time_delay_valve' && g.portName === '3' && !embedded && !wiredPorts.has('3');
      const portProps =
        !embedded && isNativeVerbatim && gateNativeProps && gateNativeProps.length > 0
          ? [...gateNativeProps, ...extraPortProps]
          : g.connClass === 'PConnection'
            ? buildPConnectionProps({
                exType: embedded ? embedded.exType : isTdvInternalExhaust ? 'EX3' : 'EX0',
                closed: embedded ? embedded.closed : false,
                hidden: isHiddenPilot,
                extraProps: extraPortProps,
              })
            : extraPortProps;

      const pid = pushObj({
        cls: g.connClass,
        x1: px - 5120,
        y1: py - 5120,
        x2: px + 5120,
        y2: py + 5120,
        rot: 0,
        flip: 0,
        flags: 348163,
        props: portProps,
      });
      emittedGates.push({ gateNum: g.gateIndex, parentId: compObjId, childId: pid });
      routingPorts.set(pid, { objId: pid, parentId: compObjId, cls: g.connClass, cx: px, cy: py, hidden: isHiddenPilot, exitNormal: tNorm });
      if (g.portName) {
        portObjIdByCompPort.set(`${comp.id}::${g.portName}`, pid);
      }
    }

    // Expand multi-fanout power_24v / power_0v into a horizontal 3-gate ETriconnection bus rail chain
    if (comp.type === 'power_24v' || comp.type === 'power_0v') {
      const railPortName = comp.type === 'power_24v' ? 'OUT' : 'IN';
      const powerPortPid = portObjIdByCompPort.get(`${comp.id}::${railPortName}`);
      const activeIncident = (edgesByComp.get(comp.id) ?? []).filter((e) => !collapsedEdgeIds.has(e.id));
      if (powerPortPid !== undefined && activeIncident.length >= 2) {
        const half = 6144;
        const tapItems = activeIncident.map((e) => {
          const isFrom = e.from.componentId === comp.id;
          const otherId = isFrom ? e.to.componentId : e.from.componentId;
          const otherBox = compRawCenter.get(otherId);
          return {
            edge: e,
            side: (isFrom ? 'from' : 'to') as 'from' | 'to',
            otherX: gateX(isFrom ? e.to : e.from) ?? Math.round((x1 + x2) / 2),
            otherY: otherBox?.cy ?? Math.round((y1 + y2) / 2),
          };
        });
        tapItems.sort((a, b) => a.otherX - b.otherX);

        const powerPort = routingPorts.get(powerPortPid);
        const minTapX = printable.minX + 14336;
        const maxTapX = printable.maxX - 14336;
        const minStep = Math.min(16384, Math.max(13312, Math.floor((maxTapX - minTapX) / Math.max(1, tapItems.length))));
        const xs = tapItems.map((t) => Math.max(minTapX, Math.min(maxTapX, t.otherX)));
        for (let i = 1; i < xs.length; i++) {
          if (xs[i] < xs[i - 1] + minStep) xs[i] = xs[i - 1] + minStep;
        }
        if (xs[xs.length - 1] > maxTapX) {
          const shift = xs[xs.length - 1] - maxTapX;
          for (let i = 0; i < xs.length; i++) xs[i] = Math.max(minTapX + i * minStep, xs[i] - shift);
        }

        const avgOtherY = tapItems.reduce((acc, t) => acc + t.otherY, 0) / tapItems.length;
        let maxPartnerY2 = 0;
        let minPartnerY1 = printable.maxY;
        for (const t of tapItems) {
          const otherId = t.edge.from.componentId === comp.id ? t.edge.to.componentId : t.edge.from.componentId;
          const b = compRawCenter.get(otherId);
          if (b) {
            if (b.y2 > maxPartnerY2) maxPartnerY2 = b.y2;
            if (b.y1 < minPartnerY1) minPartnerY1 = b.y1;
          }
        }
        const baseSy = comp.type === 'power_24v'
          ? Math.max(originOffsetY + half, Math.min(powerPort?.cy ?? y2, minPartnerY1 - 16384))
          : Math.min(printable.maxY - half - 4096, Math.max(powerPort?.cy ?? y1, maxPartnerY2 + 16384));
        const searchDir = comp.type === 'power_24v' ? -1 : 1;
        let railY = Math.max(originOffsetY + half, Math.min(printable.maxY - half - 4096, baseSy));
        const collidesAtY = (candY: number): boolean => {
          for (const [cid, box] of compRawCenter.entries()) {
            if (cid === comp.id) continue;
            if (candY + half + 1024 > box.y1 && candY - half - 1024 < box.y2) {
              for (const sx of xs) {
                if (sx + half + 1024 > box.x1 && sx - half - 1024 < box.x2) return true;
              }
            }
          }
          if (candY + half + 1024 > y1 && candY - half - 1024 < y2) {
            for (const sx of xs) {
              if (sx + half + 1024 > x1 && sx - half - 1024 < x2) return true;
            }
          }
          return false;
        };
        if (collidesAtY(railY)) {
          for (let step = 1; step <= 28; step++) {
            const c1 = baseSy + searchDir * step * 6144;
            if (c1 >= originOffsetY + half && c1 <= printable.maxY - half - 4096 && !collidesAtY(c1)) {
              railY = c1;
              break;
            }
            const c2 = baseSy - searchDir * step * 6144;
            if (c2 >= originOffsetY + half && c2 <= printable.maxY - half - 4096 && !collidesAtY(c2)) {
              railY = c2;
              break;
            }
          }
        }

        const powerObj = emittedObjects[compObjId];
        const powerPortObj = emittedObjects[powerPortPid];
        const powerPortInfo = routingPorts.get(powerPortPid);
        if (powerObj && powerPortObj && powerPortInfo) {
          const pw = powerObj.x2 - powerObj.x1;
          const ph = powerObj.y2 - powerObj.y1;
          const targetPx = Math.max(printable.minX + 4096, xs[0] - pw - 16384);
          const targetPy = Math.max(originOffsetY, Math.min(printable.maxY - ph - 4096, railY - Math.round(ph / 2)));
          const dxMove = targetPx - powerObj.x1;
          const dyMove = targetPy - powerObj.y1;
          const hitsComp = Array.from(compRawCenter.entries()).some(
            ([cid, box]) =>
              cid !== comp.id &&
              targetPx < box.x2 + 2048 &&
              targetPx + pw > box.x1 - 2048 &&
              targetPy < box.y2 + 2048 &&
              targetPy + ph > box.y1 - 2048,
          );
          if (!hitsComp) {
            powerObj.x1 = targetPx;
            powerObj.y1 = targetPy;
            powerObj.x2 = targetPx + pw;
            powerObj.y2 = targetPy + ph;
            const obs = routingObstacles.find((o) => o.ownerId === compObjId);
            if (obs) {
              obs.x1 = powerObj.x1;
              obs.y1 = powerObj.y1;
              obs.x2 = powerObj.x2;
              obs.y2 = powerObj.y2;
            }
            powerPortInfo.cx += dxMove;
            powerPortInfo.cy += dyMove;
            powerPortInfo.exitNormal = 'E';
            powerPortObj.x1 = powerPortInfo.cx - 5120;
            powerPortObj.y1 = powerPortInfo.cy - 5120;
            powerPortObj.x2 = powerPortInfo.cx + 5120;
            powerPortObj.y2 = powerPortInfo.cy + 5120;
          }
        }

        let prevRightPid: number | null = powerPortPid;
        for (let i = 0; i < tapItems.length; i++) {
          const item = tapItems[i];
          const sx = xs[i];
          const sy = railY;
          const tapObjId = pushObj({
            cls: 'ETriconnection',
            x1: sx - half,
            y1: sy - half,
            x2: sx + half,
            y2: sy + half,
            rot: 0,
            flip: 0,
            flags: 6553603,
            props: [
              ` S _MCP_ELEC_RAIL_OWNER S ${sanitizeCtTextScalar(comp.id)}`,
              ` S _MCP_ELEC_RAIL_TYPE S ${sanitizeCtTextScalar(comp.type)}`,
              ...(i === 0 && comp.label ? [` S label S ${sanitizeCtTextScalar(comp.label)}`] : []),
              ' F con_descr1 x_offset I 0',
              ' F con_descr1 y_offset I 0',
              ' F con_descr2 x_offset I 0',
              ' F con_descr2 y_offset I 0',
              ' F con_descr3 x_offset I 0',
              ' F con_descr3 y_offset I 0',
            ],
          });
          routingObstacles.push({ ownerId: tapObjId, cls: 'ETriconnection', x1: sx - half, y1: sy - half, x2: sx + half, y2: sy + half });
          const tapNorm: 'N' | 'S' = avgOtherY >= sy ? 'S' : 'N';
          const gateDefs: Array<{ gn: number; norm: 'W' | 'E' | 'N' | 'S'; isTap: boolean }> = [
            { gn: 1, norm: 'W', isTap: false },
            { gn: 2, norm: 'E', isTap: false },
            { gn: 3, norm: tapNorm, isTap: true },
          ];
          let leftPid = -1;
          let rightPid = -1;
          for (const gd of gateDefs) {
            const pProps: string[] = [];
            if (gd.isTap) {
              pProps.push(` S _MCP_ELEC_RAIL_PORT S ${sanitizeCtTextScalar(railPortName)}`);
            }
            const pid = pushObj({
              cls: 'EConnection',
              x1: sx - 5120,
              y1: sy - 5120,
              x2: sx + 5120,
              y2: sy + 5120,
              rot: 0,
              flip: 0,
              flags: 6553603,
              props: pProps,
            });
            emittedGates.push({ gateNum: gd.gn, parentId: tapObjId, childId: pid });
            routingPorts.set(pid, { objId: pid, parentId: tapObjId, cls: 'EConnection', cx: sx, cy: sy, hidden: false, exitNormal: gd.norm });
            if (gd.gn === 1) leftPid = pid;
            if (gd.gn === 2) rightPid = pid;
            if (gd.isTap) {
              portObjIdByEdgeEnd.set(`${item.edge.id}::${item.side}`, pid);
            }
          }
          if (prevRightPid !== null && leftPid >= 0) {
            manifoldBridgePairs.push({ portA: prevRightPid, portB: leftPid, kind: 'ELine' });
          }
          prevRightPid = rightPid;
        }
      }
    }

    if (isValve && valveGeom) {
      let nextGate = gates.length + 1;
      const emitSideUe = (act: ComponentNode['leftActuation'], isLeft: boolean): void => {
        const isActive = act?.type === 'solenoid' && Boolean(act.label);
        const anchor = isLeft ? valveGeom.leftUeMm : valveGeom.rightUeMm;
        const uePos = transformPoint(anchor.x, anchor.y, baseW, baseH, emittedRot, flip);
        const gx = x1 + Math.round(uePos.x * unitPerMm);
        const ueY = y1 + Math.round(uePos.y * unitPerMm);
        const cleanLabel = isActive ? sanitizeCtTextScalar(act!.label) : '';
        const xMag = isActive ? Math.max(9216, 4608 + cleanLabel.length * 2560) : 0;
        const xOff = isActive ? (isLeft ? -xMag : xMag) : 0;
        const ueProps: string[] = [
          ` F label_pos x_offset I ${xOff}`,
          ' F label_pos y_offset I 0',
          ...(isActive ? [` S label S ${cleanLabel}`] : [' S state INT 4']),
        ];
        const ueId = pushObj({
          cls: 'UEConnection',
          x1: gx - 5120,
          y1: ueY - 5120,
          x2: gx + 5120,
          y2: ueY + 5120,
          rot: 0,
          flip: 0,
          flags: 4945923,
          props: ueProps,
        });
        emittedGates.push({ gateNum: nextGate++, parentId: compObjId, childId: ueId });
      };
      const emitSideUm = (act: ComponentNode['leftActuation'], isLeft: boolean): void => {
        const gy = Math.round((y1 + y2) / 2);
        const gx = isLeft ? x1 + 2048 : x2 - 2048;
        const isActive =
          Boolean(act) &&
          (act!.type === 'roller' || act!.type === 'idle_return_roller') &&
          Boolean(act!.label);
        const umProps: string[] = [
          ' F label_pos x_offset I 0',
          ' F label_pos y_offset I 0',
          ...(isActive ? [` S label S ${sanitizeCtTextScalar(act!.label)}`] : [' S state INT 4']),
        ];
        const umId = pushObj({
          cls: 'UMConnection',
          x1: gx - 5120,
          y1: gy - 5120,
          x2: gx + 5120,
          y2: gy + 5120,
          rot: 0,
          flip: 0,
          flags: 4593923,
          props: umProps,
        });
        emittedGates.push({ gateNum: nextGate++, parentId: compObjId, childId: umId });
      };
      emitSideUe(comp.leftActuation, true);
      emitSideUe(comp.rightActuation, false);
      emitSideUm(comp.leftActuation, true);
      emitSideUm(comp.rightActuation, false);
    }

    const isCylinderWithRule =
      (comp.type === 'cylinder_double_acting' ||
        comp.type === 'cylinder_single_acting' ||
        comp.type === 'cylinder_rodless') &&
      comp.distanceRule &&
      comp.distanceRule.length > 0;
    if (isCylinderWithRule && comp.distanceRule) {
      const drH = 11264;
      const drY2 = Math.max(titleY2 + 16 * 1024, y1 - 17408);
      const drY1 = Math.max(titleY2 + 4 * 1024, drY2 - drH);
      const drProps: string[] = [
        ' F label_pos x_offset I 0',
        ' F label_pos y_offset I 0',
        ` S _MCP_OWNER_ID S ${sanitizeCtTextScalar(comp.id)}`,
      ];
      comp.distanceRule.forEach((m, idx) => {
        const cleanLbl = sanitizeCtTextScalar(m.label);
        drProps.push(` S label${idx} S ${cleanLbl}`);
        drProps.push(` S pos${idx} F ${m.positionMm}`);
        drProps.push(` S pos_l_${idx} F ${m.positionMm}`);
        drProps.push(` S pos_r_${idx} F ${m.positionMm}`);
      });
      pushObj({
        cls: 'R_SCHALT',
        x1,
        y1: drY1,
        x2: Math.max(x2, x1 + 30 * 1024),
        y2: drY2,
        rot: 0,
        flip: 0,
        flags: 4253703,
        props: drProps,
      });
      const rTopMm = (drY1 - originOffsetY) / unitPerMm + yShiftMm;
      const rBotMm = (drY2 - originOffsetY) / unitPerMm + yShiftMm;
      reservedLabelBoxesMm.push({
        x: lxMm,
        y: Math.max(10, rTopMm - 2),
        width: Math.max(tBox.w, 30),
        height: Math.max(9, rBotMm - rTopMm + 3),
      });
    }

    const isActuator =
      comp.type === 'cylinder_double_acting' ||
      comp.type === 'cylinder_single_acting' ||
      comp.type === 'cylinder_rodless' ||
      comp.type === 'swivel_drive' ||
      comp.type === 'air_motor';
    if (isActuator && !isCylinderWithRule && comp.distanceRule?.length) {
      reservedLabelBoxesMm.push({ x: lxMm, y: lyMm - 12, width: Math.max(tBox.w, 28), height: 9 });
    }
    const hasSignalTag =
      cls === 'PSW1' ||
      cls === 'PEW' ||
      cls === 'ELW' ||
      cls === 'PressureSwitchE' ||
      cls === 'lampe' ||
      cls === 'hupe' ||
      cls === 'pol1' ||
      cls === 'pol2' ||
      cls.startsWith('E_') ||
      [comp.leftActuation, comp.rightActuation].some(
        (a) => a?.label && a.label === comp.label && ['solenoid', 'roller', 'idle_return_roller'].includes(a.type),
      );
    if (comp.type === 'swivel_drive' && comp.distanceRule?.length) {
      reservedLabelBoxesMm.push({x: lxMm - 7, y: lyMm - 3, width: tBox.w + 14, height: tBox.h + 6});
    }
    if (isValve) {
      for (const [i, side] of [comp.leftActuation, comp.rightActuation].entries()) {
        if (!side?.label) continue;
        const w = 2.5 + 2.3 * side.label.length;
        // Reserve left/right coil label footprint where FluidSIM renders UEConnection labels
        const rx = i === 0 ? lxMm - w - 1 : lxMm + tBox.w + 1;
        reservedLabelBoxesMm.push({ x: rx, y: lyMm, width: w + 1.5, height: tBox.h });
      }
    }
    labelableSymbols.push({
      id: comp.id,
      type: comp.type,
      label: hasSignalTag ? undefined : comp.label,
      sectionLabel: comp.sectionLabel,
      sectionCenterMm: comp.layout?.sectionCenterMm,
      group: comp.group,
      boxMm: { x: lxMm, y: lyMm, width: tBox.w, height: tBox.h },
      pistonRodBoxMm: computePistonRodBoxMm(comp, lxMm, lyMm),
      isActuator,
      isValve,
    });
  }

  // 4. Route all non-collapsed connections + manifold bridges via unified bitmap `routeCtConnections`
  const routingEdges: CtRoutingEdge[] = [];
  const edgeMetaByKey = new Map<
    string,
    { kind: 'PLine' | 'ELine' | 'DLine' | 'GLine'; fromPid: number; toPid: number; edgeId?: string; isManifoldLink?: boolean; isAutoFanoutBridge?: boolean }
  >();

  for (let i = 0; i < manifoldBridgePairs.length; i++) {
    const bp = manifoldBridgePairs[i];
    const key = `__mbridge_${i}`;
    routingEdges.push({ key, fromPortId: bp.portA, toPortId: bp.portB, isManifoldBridge: true });
    edgeMetaByKey.set(key, { kind: bp.kind, fromPid: bp.portA, toPid: bp.portB, isManifoldLink: true });
  }

  const pendingEdges: Array<{
    key: string;
    kind: 'PLine' | 'ELine' | 'DLine' | 'GLine';
    fromPid: number;
    toPid: number;
    edgeId: string;
    fromCompId: string;
    fromPort: string;
    toCompId: string;
    toPort: string;
  }> = [];

  for (const edge of laidOut.connections) {
    if (collapsedEdgeIds.has(edge.id)) continue;
    const fromPid =
      portObjIdByEdgeEnd.get(`${edge.id}::from`) ??
      portObjIdByCompPort.get(`${edge.from.componentId}::${edge.from.port}`);
    const toPid =
      portObjIdByEdgeEnd.get(`${edge.id}::to`) ??
      portObjIdByCompPort.get(`${edge.to.componentId}::${edge.to.port}`);
    if (fromPid === undefined || toPid === undefined) continue;
    pendingEdges.push({
      key: edge.id,
      kind:
        edge.domain === 'electrical'
          ? 'ELine'
          : edge.domain === 'digital'
            ? 'DLine'
            : edge.domain === 'grafcet'
              ? 'GLine'
              : 'PLine',
      fromPid,
      toPid,
      edgeId: edge.id,
      fromCompId: edge.from.componentId,
      fromPort: edge.from.port,
      toCompId: edge.to.componentId,
      toPort: edge.to.port,
    });
  }

  const portFanoutCount = new Map<number, number>();
  for (const pe of pendingEdges) {
    portFanoutCount.set(pe.fromPid, (portFanoutCount.get(pe.fromPid) ?? 0) + 1);
    portFanoutCount.set(pe.toPid, (portFanoutCount.get(pe.toPid) ?? 0) + 1);
  }

  const fanoutChainMap = new Map<number, number[]>();
  const boxOverlapsObstacles = (rx1: number, ry1: number, rx2: number, ry2: number): boolean => {
    for (const obs of routingObstacles) {
      if (rx2 + 1024 > obs.x1 && rx1 - 1024 < obs.x2 && ry2 + 1024 > obs.y1 && ry1 - 1024 < obs.y2) {
        return true;
      }
    }
    return false;
  };

  for (const [origPid, deg] of portFanoutCount.entries()) {
    if (deg <= 1) continue;
    const origPort = routingPorts.get(origPid);
    if (!origPort) continue;

    // Resolve semantic owner `<compId>:<port>` for lossless `_MCP_AUTO_FANOUT` collapse on re-import
    let ownerToken = '';
    for (const pe of pendingEdges) {
      if (pe.fromPid === origPid) {
        ownerToken = `${pe.fromCompId}:${pe.fromPort}`;
        break;
      }
      if (pe.toPid === origPid) {
        ownerToken = `${pe.toCompId}:${pe.toPort}`;
        break;
      }
    }

    const isElec = origPort.cls === 'EConnection';
    const isDigital = origPort.cls === 'DConnection';
    const isGrafcet = origPort.cls === 'GConnection';
    const cls = isElec
      ? 'ETriconnection'
      : isDigital
        ? 'DTriconnection'
        : isGrafcet
          ? 'GTriconnection'
          : 'PTriconnection';
    const lineKind: 'ELine' | 'PLine' | 'DLine' | 'GLine' = isElec
      ? 'ELine'
      : isDigital
        ? 'DLine'
        : isGrafcet
          ? 'GLine'
          : 'PLine';
    const half = 6144;
    const nx = origPort.exitNormal === 'E' ? 1 : origPort.exitNormal === 'W' ? -1 : 0;
    const ny = origPort.exitNormal === 'S' ? 1 : origPort.exitNormal === 'N' ? -1 : 0;
    const pxDir = ny !== 0 ? 1 : 0;
    const pyDir = nx !== 0 ? 1 : 0;

    let prevPid = origPid;
    const branchPids: number[] = [];
    for (let k = 0; k < deg - 1; k++) {
      let sx = Math.max(printable.minX + half + 2048, Math.min(printable.maxX - half - 2048, origPort.cx + nx * (k + 1) * 14336));
      let sy = Math.max(originOffsetY + half, Math.min(printable.maxY - half - 4096, origPort.cy + ny * (k + 1) * 14336));

      // Search nearby obstacle-free candidate slots around primary normal vector
      if (boxOverlapsObstacles(sx - half, sy - half, sx + half, sy + half)) {
        let found = false;
        const step = 8192;
        for (let ring = 1; ring <= 8 && !found; ring++) {
          for (const sideSign of [1, -1, 0]) {
            const candX = Math.max(
              printable.minX + half + 2048,
              Math.min(printable.maxX - half - 2048, origPort.cx + nx * ring * step + pxDir * sideSign * ring * step),
            );
            const candY = Math.max(
              originOffsetY + half,
              Math.min(printable.maxY - half - 4096, origPort.cy + ny * ring * step + pyDir * sideSign * ring * step),
            );
            if (!boxOverlapsObstacles(candX - half, candY - half, candX + half, candY + half)) {
              sx = candX;
              sy = candY;
              found = true;
              break;
            }
          }
        }
      }

      const jId = pushObj({
        cls,
        x1: sx - half,
        y1: sy - half,
        x2: sx + half,
        y2: sy + half,
        rot: 0,
        flip: 0,
        flags: 6553603,
        props: [
          ' S _MCP_AUTO_FANOUT B T',
          ...(ownerToken ? [` S _MCP_FANOUT_OWNER S ${sanitizeCtTextScalar(ownerToken)}`] : []),
          ' F con_descr1 x_offset I 0',
          ' F con_descr1 y_offset I 0',
          ' F con_descr2 x_offset I 0',
          ' F con_descr2 y_offset I 0',
          ' F con_descr3 x_offset I 0',
          ' F con_descr3 y_offset I 0',
        ],
      });
      routingObstacles.push({ ownerId: jId, cls, x1: sx - half, y1: sy - half, x2: sx + half, y2: sy + half });

      const entryNorm: 'W' | 'E' | 'N' | 'S' =
        nx > 0 ? 'W' : nx < 0 ? 'E' : ny > 0 ? 'N' : 'S';
      const contNorm: 'W' | 'E' | 'N' | 'S' =
        nx > 0 ? 'E' : nx < 0 ? 'W' : ny > 0 ? 'S' : 'N';
      const branchNorm: 'W' | 'E' | 'N' | 'S' = nx !== 0 ? 'N' : 'E';
      const gNorms: Array<'W' | 'E' | 'N' | 'S'> = [entryNorm, contNorm, branchNorm];
      const gatePids: number[] = [];
      for (let g = 0; g < 3; g++) {
        const portCls = origPort.cls ?? (isElec ? 'EConnection' : 'PConnection');
        const pid = pushObj({
          cls: portCls,
          x1: sx - 5120,
          y1: sy - 5120,
          x2: sx + 5120,
          y2: sy + 5120,
          rot: 0,
          flip: 0,
          flags: 6553603,
          props: isElec || isDigital || isGrafcet ? [] : buildPConnectionProps({ exType: 'EX0' }),
        });
        emittedGates.push({ gateNum: g + 1, parentId: jId, childId: pid });
        routingPorts.set(pid, { objId: pid, parentId: jId, cls: portCls, cx: sx, cy: sy, hidden: false, exitNormal: gNorms[g] });
        gatePids.push(pid);
      }

      const bridgeKey = `__fanout_${origPid}_${k}`;
      routingEdges.push({ key: bridgeKey, fromPortId: prevPid, toPortId: gatePids[0], isManifoldBridge: true });
      edgeMetaByKey.set(bridgeKey, {
        kind: lineKind,
        fromPid: prevPid,
        toPid: gatePids[0],
        isManifoldLink: true,
        isAutoFanoutBridge: true,
      });

      branchPids.push(gatePids[2]);
      prevPid = gatePids[1];
    }
    branchPids.push(prevPid);
    fanoutChainMap.set(origPid, branchPids);
  }

  for (const pe of pendingEdges) {
    const fPool = fanoutChainMap.get(pe.fromPid);
    const actualFrom = fPool && fPool.length > 0 ? fPool.shift()! : pe.fromPid;
    const tPool = fanoutChainMap.get(pe.toPid);
    const actualTo = tPool && tPool.length > 0 ? tPool.shift()! : pe.toPid;
    routingEdges.push({ key: pe.key, fromPortId: actualFrom, toPortId: actualTo });
    edgeMetaByKey.set(pe.key, { kind: pe.kind, fromPid: actualFrom, toPid: actualTo, edgeId: pe.edgeId });
  }

  const routedPaths = routeCtConnections({
    bounds: {
      minX: printable.minX,
      minY: originOffsetY - 6 * 1024,
      maxX: printable.maxX,
      maxY: printable.maxY,
    },
    obstacles: routingObstacles,
    ports: routingPorts,
    edges: routingEdges,
  });

  const connectionLines: string[] = [];
  const wireSegmentsMm: WireSegmentMm[] = [];

  for (const re of routingEdges) {
    const meta = edgeMetaByKey.get(re.key);
    if (!meta) continue;
    const pts = routedPaths.get(re.key);
    const portA = emittedObjects[meta.fromPid];
    if (!portA) continue;
    const cxA = Math.round((portA.x1 + portA.x2) / 2);
    const cyA = Math.round((portA.y1 + portA.y2) / 2);

    if (pts && pts.length >= 2) {
      // FluidSIM 4.5's F9 parameter solver can access-violate (0xC0000005) on single-segment
      // polylines attached to PTriconnection ports; split every 2-point straight line at its
      // collinear midpoint (visually identical, zero extra bends, matches official FluidSIM .ct).
      const emitPts =
        pts.length === 2 && Math.abs(pts[0].x - pts[1].x) + Math.abs(pts[0].y - pts[1].y) > 4
          ? [
              pts[0],
              {
                x: Math.round((pts[0].x + pts[1].x) / 2),
                y: Math.round((pts[0].y + pts[1].y) / 2),
              },
              pts[1],
            ]
          : pts;
      const edgeLLines: string[] = [];
      for (let i = 0; i < emitPts.length - 1; i++) {
        const a = emitPts[i];
        const b = emitPts[i + 1];
        const dx1 = Math.round(a.x - cxA + 5120);
        const dy1 = Math.round(a.y - cyA + 5120);
        // FluidSIM measures the end point from the opposite corner of the port box.
        const dx2 = Math.round(b.x - cxA - 5120);
        const dy2 = Math.round(b.y - cyA - 5120);
        edgeLLines.push(`L ${dx1} ${dy1} ${dx2} ${dy2}`);
        wireSegmentsMm.push({
          x1: (a.x - originOffsetX) / unitPerMm,
          y1: (a.y - originOffsetY) / unitPerMm + yShiftMm,
          x2: (b.x - originOffsetX) / unitPerMm,
          y2: (b.y - originOffsetY) / unitPerMm + yShiftMm,
          netId: re.key,
        });
      }
      // FluidSIM 4.5 strictly requires polyline "L ..." lines BEFORE scalar/field properties
      portA.props = [...edgeLLines, ...portA.props];
    }

    connectionLines.push(`CON ${meta.kind} ${meta.fromPid} ${meta.toPid}`);
    if (meta.kind === 'PLine') {
      connectionLines.push(' S COLOR I 0');
      connectionLines.push(' S Style I 2');
    }
    if (meta.edgeId) connectionLines.push(` S _MCP_EDGE_ID S ${sanitizeCtTextScalar(meta.edgeId)}`);
    if (meta.isManifoldLink) connectionLines.push(' S _MCP_MANIFOLD_LINK B T');
    if (meta.isAutoFanoutBridge) connectionLines.push(' S _MCP_AUTO_FANOUT_BRIDGE B T');
  }

  // 5. Place designation & section labels collision-free via `labelPlacer`
  const labelSheetY = Math.max(12, yShiftMm);
  const labelMaxBottomMm =
    sheetHeightMm >= 280 && sheetHeightMm <= 305 && maxDocYMm <= 255
      ? Math.min(258, sheetHeightMm - 16)
      : sheetHeightMm - 16;
  const maxPrintableLabelRightMm = (printable.maxX - originOffsetX) / unitPerMm;
  const labelSheetWidthMm = Math.max(120, Math.min(sheetWidthMm - 12, maxPrintableLabelRightMm - 6));
  const placedLabels = placeSchematicLabels({
    symbols: labelableSymbols,
    wireSegmentsMm,
    sheetBoundsMm: {
      x: 6,
      y: labelSheetY,
      width: labelSheetWidthMm,
      height: Math.max(40, labelMaxBottomMm - labelSheetY),
    },
    reservedBoxesMm: reservedLabelBoxesMm,
  });

  for (const lbl of placedLabels) {
    const lx1 = mmToRawX(lbl.xMm);
    const ly1 = mmToRawY(lbl.yMm);
    const lx2 = Math.min(printable.maxX, lx1 + lenToRaw(lbl.widthMm));
    const ly2 = Math.min(printable.maxY, ly1 + lenToRaw(lbl.heightMm));
    const cleanText = sanitizeCtTextScalar(lbl.text);
    pushObj({
      cls: 'text',
      x1: lx1,
      y1: ly1,
      x2: lx2,
      y2: ly2,
      rot: 0,
      flip: 0,
      flags: 6553603,
      props: [
        ' S text_FEST B T',
        ` S text S ${cleanText}`,
        ` S height I ${lbl.kind === 'section' ? 12 : 10}`,
        ' S color I 0',
        ' S font_name_FEST B T',
        ' S font_name S Arial',
        ` S style I ${lbl.kind === 'section' ? 1 : 0}`,
        ' S text_frame B F',
        ' S alignment I 16',
        ' S layer I 2',
        ' S SNAP_LEFT I 0',
        ' S SNAP_RIGHT I 0',
        ' S SNAP_TOP I 0',
        ' S SNAP_BOTTOM I 0',
        ' S HREF_FEST B T',
        ' S HREF S NA',
        ` S _MCP_LABEL_FOR S ${sanitizeCtTextScalar(lbl.ownerId)}`,
        ...(lbl.kind === 'section' ? [' S _MCP_LABEL_KIND S section'] : []),
      ],
    });
  }

  const bodyLines: string[] = [];
  for (const obj of emittedObjects) {
    bodyLines.push(
      `${obj.cls} O${obj.objId} ${obj.x1} ${obj.y1} ${obj.x2} ${obj.y2} ${obj.rot} ${obj.flip} ${obj.flags}`,
    );
    for (const p of obj.props) bodyLines.push(p);
  }
  // FluidSIM 4.5 ends the object table here, including for a drawing with no gates.
  bodyLines.push('0 0 0 # 0 0 0 0 0 0');
  for (const g of emittedGates) {
    bodyLines.push(`gate${g.gateNum} # ${g.parentId} ${g.childId}`);
  }
  for (const cl of connectionLines) {
    bodyLines.push(cl);
  }
  for (const mc of macroConnections) {
    bodyLines.push(`CON ${mc.kind} ${mc.portObjA} ${mc.portObjB}`);
    for (const p of mc.props) bodyLines.push(p);
  }

  const symBlock = symAlloc.toTrailerSection() || 'BEGINSYM\nENDSYM\n';
  const dsdParts: string[] = [];
  if (preserved?.preservedDsdBlock) dsdParts.push(preserved.preservedDsdBlock);
  for (const extraDsd of extraDsdBlocks) {
    if (!preserved?.preservedDsdBlock?.includes(extraDsd.slice(0, 40))) {
      dsdParts.push(extraDsd);
    }
  }
  const dsdContent = dsdParts.length > 0 ? `${dsdParts.join('\n')}\n` : '';
  const preservedBin = preserved?.preservedBinBlockB64
    ? Buffer.from(preserved.preservedBinBlockB64, 'base64').toString('latin1')
    : undefined;
  const binParts: string[] = [];
  if (preservedBin) binParts.push(preservedBin);
  for (const extraBin of extraBinBlocks) {
    if (!preservedBin) binParts.push(extraBin);
  }
  const binBlock = binParts.length > 0 ? `BEGINBIN\n${binParts.join('')}ENDBIN\n` : '';
  const trailerText = `ENDCT\nBEGINDSD\n${dsdContent}ENDDSD\n${symBlock}${binBlock}`;
  const isA3 = sheetWidthMm > 300 || (sheetWidthMm > 225 && sheetHeightMm > 225);
  const keepHeader =
    preserved &&
    preserved.kind === 'fluidsim-4.5-ct' &&
    !(isA3 && isDefaultA4Header(preserved.headerLinesB64));
  const keepPreview = preserved && preserved.kind === 'fluidsim-4.5-ct';

  return {
    ...(keepHeader ? { headerLinesB64: preserved.headerLinesB64, profile: preserved.profile } : {}),
    ...(keepPreview
      ? {
          previewBlockB64: preserved.previewBlockB64,
          ...(preserved.fsPreviewBlock !== undefined ? { fsPreviewBlock: preserved.fsPreviewBlock } : {}),
          ...(preserved.coPreviewBlockB64 !== undefined ? { coPreviewBlockB64: preserved.coPreviewBlockB64 } : {}),
          ...(preserved.previewOrder !== undefined ? { previewOrder: preserved.previewOrder } : {}),
        }
      : {}),
    ctBody: bodyLines.join('\n'),
    trailerText,
  };
}
