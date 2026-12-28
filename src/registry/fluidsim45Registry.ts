/**
 * Unified Single Source of Truth (SSOT) Component & Prototype Registry (Level 1).
 *
 * Merges official Festo FluidSIM 4.5 `sym/*.ct` prototypes (dimensions, native GDI flags,
 * DXF symbol flags, ordered gates, port offsets & exit normals, default solver props,
 * and canonical rot=0/FLIPPED=0 vector primitives) with MCP catalog metadata
 * (displayName, category, domain, parameters, keywords, layoutLayer).
 *
 * Zero other files need to duplicate component metadata or port geometry.
 */

import type {
  CatalogComponentDef,
  ComponentCategory,
  Domain,
  PortDefinition,
  PortDomain,
  PortNormal,
  PortRole,
} from '../core/catalog';
import { FS_UNIT_PER_MM, type SymPrimitive } from '../core/d4Transform';
import { createNullProtoRecord, hasOwn } from '../core/safeMap';
import { NATIVE_DXF_SYMBOLS } from './nativeDxfSymbols';
import { GENERATED_LIBRARY_ENTRIES } from './generatedLibrary';

export interface PrototypeGateDef {
  /** 1-based FluidSIM gate index (gate1, gate2, ...). */
  gateIndex: number;
  /** Semantic port name (ISO 1219 / IEC) or undefined for internal valve pins. */
  portName?: string;
  connClass:
    | 'PConnection'
    | 'EConnection'
    | 'UEConnection'
    | 'UMConnection'
    | 'UPEConnection'
    | 'DConnection'
    | 'GConnection';
  domain: PortDomain;
  role: PortRole;
  required: boolean;
  /** Canonical port anchor offset in mm at rot=0, FLIPPED=0. */
  offsetMm: { x: number; y: number };
  /** Outward port exit normal at rot=0, FLIPPED=0. */
  normal: PortNormal;
  /** Optional verbatim FluidSIM 4.5 gate properties extracted from official sym/*.ct. */
  nativeProps?: readonly string[];
}

export interface FluidSim45Prototype {
  catalogType: string;
  fluidsimClass: string;
  symSource: string;
  verified: boolean;
  /** True when auto-generated verbatim from official FluidSIM 4.5 sym/*.ct. */
  nativeVerbatim?: boolean;
  /** Native canonical object rotation in degrees from official sym/*.ct (when non-zero). */
  nativeRot?: number;
  /** Native column-7 flip offset from official sym/*.ct (e.g. -12288 on WV_6). */
  nativeFlipOffset?: number;
  /** True for multi-object composite macros (d_mod, d_mod2, twohand). */
  isMacro?: boolean;
  /** True for zero-gate annotation/diagram/CAD/frame objects. */
  isAnnotation?: boolean;
  /** Exact canonical bounding box at rot=0, FLIPPED=0 in mm. */
  sizeMm: { width: number; height: number };
  gdiFlags: number;
  usesDxfSym: boolean;
  usesDxfSym2?: boolean;
  /** Exact gate count in official FluidSIM 4.5 `symSource` (when different from logical MCP gate list). */
  nativeSymGateCount?: number;
  gates: readonly PrototypeGateDef[];
  defaultSolverProps: readonly string[];
  symPrimitives: readonly SymPrimitive[];
  symPrimitives2?: readonly SymPrimitive[];
  nativeSymLines1?: readonly string[];
  nativeSymLines2?: readonly string[];
  /** Complete ordered SYM primitive lists (`dxf_prim_list`, `dxf_prim_list2`, ..., `dxf_prim_list16`). */
  nativeSymLists?: readonly (readonly string[])[];
  /** Verbatim DSD trailer payload (base64 Latin-1) for DXF/diagram components. */
  nativeTrailerDsdB64?: string;
  /** Verbatim BIN trailer payload (base64 Latin-1) for BITMAP components. */
  nativeTrailerBinB64?: string;
}

export interface RegistryComponentEntry extends FluidSim45Prototype {
  displayName: string;
  category: ComponentCategory;
  domain: Domain;
  description: string;
  keywords: readonly string[];
  parameters: CatalogComponentDef['parameters'];
  layoutLayer: number;
  supportsDistanceRule?: boolean;
  supportsActuationConfig?: boolean;
}

export function mmToRawUnits(mm: number): number {
  return Math.round(mm * FS_UNIT_PER_MM);
}

function twoPortInlineGates(w: number, h: number): PrototypeGateDef[] {
  const midY = Math.round((h / 2) * 100) / 100;
  return [
    { gateIndex: 1, portName: '1', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 0, y: midY }, normal: 'W' },
    { gateIndex: 2, portName: '2', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: w, y: midY }, normal: 'E' },
  ];
}

function twoPortElecGates(
  p1: string,
  r1: PortRole,
  p2: string,
  r2: PortRole,
  w: number,
  h: number,
): PrototypeGateDef[] {
  const cx = Math.round((w / 2) * 100) / 100;
  return [
    { gateIndex: 1, portName: p1, connClass: 'EConnection', domain: 'electrical', role: r1, required: true, offsetMm: { x: cx, y: 0 }, normal: 'N' },
    { gateIndex: 2, portName: p2, connClass: 'EConnection', domain: 'electrical', role: r2, required: true, offsetMm: { x: cx, y: h }, normal: 'S' },
  ];
}

const REGISTRY_ENTRIES: readonly RegistryComponentEntry[] = [
  // =========================================================================
  // 1. AIR SUPPLY, CONDITIONING & DISTRIBUTION
  // =========================================================================
  {
    catalogType: 'air_source',
    fluidsimClass: 'PPE1',
    symSource: 'sym/pneu/supply/s1.ct',
    verified: true,
    sizeMm: { width: 5.33, height: 5.33 },
    gdiFlags: 40968,
    usesDxfSym: false,
    gates: [
      { gateIndex: 1, portName: '1', connClass: 'PConnection', domain: 'pneumatic', role: 'supply', required: true, offsetMm: { x: 2.67, y: 0 }, normal: 'N' },
    ],
    defaultSolverProps: [
      ' S P_LIM_FEST B T',
      ' S P_LIM F 6',
      ' S FLOW_FEST B T',
      ' S FLOW F 1000',
      ' F con_descr1 x_offset I -10',
      ' F con_descr1 y_offset I 0',
    ],
    symPrimitives: [
      { kind: 'poly', points: [{ x: 2.67, y: 0.4 }, { x: 0.4, y: 4.9 }, { x: 4.93, y: 4.9 }] },
      { kind: 'circle', cx: 2.67, cy: 3.4, r: 0.55, fill: true },
    ],
    displayName: 'Compressed Air Supply',
    category: 'air_supply',
    domain: 'pneumatic',
    description: 'ISO 1219 compressed air pressure source (FluidSIM 4.5 PPE1, default 6.0 bar).',
    keywords: ['air', 'supply', 'compressor', 'source', 'pressure', '6 bar', 'ppe1'],
    parameters: [
      { key: 'pressureBar', type: 'number', defaultValue: 6.0, unit: 'bar', min: 0.5, max: 12, description: 'Operating supply pressure' },
      { key: 'maxFlowLMin', type: 'number', defaultValue: 1000, unit: 'l/min', min: 10, max: 5000, description: 'Maximum nominal flow rate' },
    ],
    layoutLayer: 4,
  },
  {
    catalogType: 'air_service_unit',
    fluidsimClass: 'Wartungseinheit2',
    symSource: 'sym/pneu/supply/s3.ct',
    verified: true,
    sizeMm: { width: 40, height: 22 },
    gdiFlags: 3,
    usesDxfSym: true,
    usesDxfSym2: true,
    gates: [
      { gateIndex: 1, portName: '1', connClass: 'PConnection', domain: 'pneumatic', role: 'supply', required: true, offsetMm: { x: 0, y: 14 }, normal: 'W' },
      { gateIndex: 2, portName: '2', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 40, y: 14 }, normal: 'E' },
    ],
    defaultSolverProps: [
      ' S NN_FLOW_FEST B T',
      ' S NN_FLOW F 750',
      ' S P_SOLL_FEST B T',
      ' S P_SOLL F 6',
    ],
    symPrimitives: [
      { kind: 'rect', x1: 2, y1: 4, x2: 38, y2: 19 },
      { kind: 'line', x1: 0, y1: 14, x2: 3, y2: 14 },
      { kind: 'line', x1: 37, y1: 14, x2: 40, y2: 14 },
      { kind: 'poly', points: [{ x: 9, y: 6 }, { x: 14, y: 12 }, { x: 9, y: 18 }, { x: 4, y: 12 }] },
      { kind: 'line', x1: 9, y1: 8, x2: 9, y2: 16, style: 2 },
      { kind: 'rect', x1: 17, y1: 8, x2: 25, y2: 16 },
      { kind: 'circle', cx: 21, cy: 3.5, r: 2.5 },
      { kind: 'line', x1: 21, y1: 6, x2: 21, y2: 8 },
      { kind: 'line', x1: 29, y1: 7, x2: 29, y2: 17 },
      { kind: 'line', x1: 33, y1: 7, x2: 33, y2: 12 },
    ],
    symPrimitives2: [
      { kind: 'line', x1: 20, y1: 4.5, x2: 22.5, y2: 2.5 },
    ],
    displayName: 'Air Service Unit (FRL)',
    category: 'air_supply',
    domain: 'pneumatic',
    description: 'Filter, pressure regulator, and lubricator conditioning unit (FluidSIM 4.5 Wartungseinheit2).',
    keywords: ['frl', 'service unit', 'filter', 'regulator', 'conditioning', 'wartungseinheit2'],
    parameters: [
      { key: 'nominalPressureBar', type: 'number', defaultValue: 6.0, unit: 'bar', min: 0.5, max: 10, description: 'Regulated outlet pressure' },
    ],
    layoutLayer: 4,
  },
  {
    catalogType: 'air_filter',
    fluidsimClass: 'FilterP',
    symSource: 'sym/pneu/supply/psup7.ct',
    verified: true,
    sizeMm: { width: 20, height: 11.31 },
    gdiFlags: 312478,
    usesDxfSym: true,
    gates: twoPortInlineGates(20, 11.31),
    defaultSolverProps: [' S NN_FLOW_FEST B T', ' S NN_FLOW F 500'],
    symPrimitives: [
      { kind: 'line', x1: 0, y1: 5.66, x2: 4.5, y2: 5.66 },
      { kind: 'line', x1: 15.5, y1: 5.66, x2: 20, y2: 5.66 },
      { kind: 'poly', points: [{ x: 10, y: 0.5 }, { x: 15.5, y: 5.66 }, { x: 10, y: 10.81 }, { x: 4.5, y: 5.66 }] },
      { kind: 'line', x1: 10, y1: 1.8, x2: 10, y2: 9.5, style: 2 },
    ],
    displayName: 'Air Filter (Standalone)',
    category: 'air_supply',
    domain: 'pneumatic',
    description: 'Standalone inline pneumatic/vacuum air filter element (FluidSIM 4.5 FilterP).',
    keywords: ['filter', 'air filter', 'vacuum filter', 'conditioning', 'inline', 'filterp'],
    parameters: [
      { key: 'nominalFlowLMin', type: 'number', defaultValue: 500, unit: 'l/min', min: 10, max: 5000, description: 'Nominal filter conductance flow rate' },
    ],
    layoutLayer: 1,
  },
  {
    catalogType: 'air_reservoir',
    fluidsimClass: 'AccPneu2',
    symSource: 'sym/pneu/supply/pacc2.ct',
    verified: true,
    sizeMm: { width: 22, height: 8.01 },
    gdiFlags: 102403,
    usesDxfSym: true,
    gates: [
      { gateIndex: 1, portName: '1', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 0, y: 4 }, normal: 'W' },
      { gateIndex: 2, portName: '2', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: false, offsetMm: { x: 22, y: 4 }, normal: 'E' },
    ],
    defaultSolverProps: [' S VOLUME_FEST B T', ' S VOLUME F 1'],
    symPrimitives: [
      { kind: 'line', x1: 4, y1: 0, x2: 18, y2: 0 },
      { kind: 'line', x1: 4, y1: 8, x2: 18, y2: 8 },
      { kind: 'arc', cx: 4, cy: 4, r: 4, startDeg: 90, endDeg: 270 },
      { kind: 'arc', cx: 18, cy: 4, r: 4, startDeg: 270, endDeg: 90 },
    ],
    displayName: 'Compressed Air Reservoir / Tank',
    category: 'air_supply',
    domain: 'pneumatic',
    description: 'Pneumatic air buffer vessel / pressure accumulator (FluidSIM 4.5 AccPneu2).',
    keywords: ['reservoir', 'tank', 'accumulator', 'buffer', 'vessel', 'accpneu2', 'accpneu1'],
    parameters: [
      { key: 'volumeL', type: 'number', defaultValue: 1.0, unit: 'l', min: 0.01, max: 100, description: 'Internal reservoir volume' },
    ],
    layoutLayer: 3,
  },
  {
    catalogType: 'exhaust_silencer',
    fluidsimClass: 'PConnection:EX3',
    symSource: 'inline:PConnection:EX3',
    verified: true,
    sizeMm: { width: 4, height: 4 },
    gdiFlags: 348163,
    usesDxfSym: false,
    gates: [
      { gateIndex: 1, portName: '1', connClass: 'PConnection', domain: 'pneumatic', role: 'exhaust', required: true, offsetMm: { x: 2, y: 0 }, normal: 'N' },
    ],
    defaultSolverProps: [],
    symPrimitives: [
      { kind: 'poly', points: [{ x: 0.5, y: 0.5 }, { x: 3.5, y: 0.5 }, { x: 2, y: 3.5 }] },
    ],
    displayName: 'Exhaust / Silencer Terminator',
    category: 'air_supply',
    domain: 'pneumatic',
    description: 'Pneumatic exhaust silencer terminator to atmosphere (FluidSIM 4.5 PConnection EX3; prefer inline portTerminators).',
    keywords: ['exhaust', 'silencer', 'muffler', 'vent', 'terminator', 'ex3'],
    parameters: [],
    layoutLayer: 3,
  },
  {
    catalogType: 'blind_plug',
    fluidsimClass: 'PConnection:EX1',
    symSource: 'inline:PConnection:EX1',
    verified: true,
    sizeMm: { width: 4, height: 4 },
    gdiFlags: 348163,
    usesDxfSym: false,
    gates: [
      { gateIndex: 1, portName: '1', connClass: 'PConnection', domain: 'pneumatic', role: 'exhaust', required: true, offsetMm: { x: 2, y: 0 }, normal: 'N' },
    ],
    defaultSolverProps: [],
    symPrimitives: [
      { kind: 'line', x1: 2, y1: 0, x2: 2, y2: 3 },
      { kind: 'line', x1: 0.5, y1: 3, x2: 3.5, y2: 3 },
    ],
    displayName: 'Blind Plug / Port Blanking Terminator',
    category: 'air_supply',
    domain: 'pneumatic',
    description: 'Pneumatic port blanking plug terminator (FluidSIM 4.5 PConnection EX1 + closed=T; prefer inline portTerminators).',
    keywords: ['blind plug', 'plug', 'cap', 'blanking', 'terminator', 'ex1'],
    parameters: [],
    layoutLayer: 3,
  },
  {
    catalogType: 'pneumatic_junction',
    fluidsimClass: 'PTriconnection',
    symSource: 'builtin:PTriconnection',
    verified: true,
    sizeMm: { width: 4, height: 4 },
    gdiFlags: 6553603,
    usesDxfSym: false,
    nativeSymGateCount: 3,
    gates: [
      { gateIndex: 1, portName: '1', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 0, y: 2 }, normal: 'W' },
      { gateIndex: 2, portName: '2', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 4, y: 2 }, normal: 'E' },
      { gateIndex: 3, portName: '3', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: false, offsetMm: { x: 2, y: 0 }, normal: 'N' },
      { gateIndex: 4, portName: '4', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: false, offsetMm: { x: 2, y: 4 }, normal: 'S' },
    ],
    defaultSolverProps: [
      ' F con_descr1 x_offset I 0',
      ' F con_descr1 y_offset I 0',
      ' F con_descr2 x_offset I 0',
      ' F con_descr2 y_offset I 0',
      ' F con_descr3 x_offset I 0',
      ' F con_descr3 y_offset I 0',
    ],
    symPrimitives: [{ kind: 'circle', cx: 2, cy: 2, r: 0.8, fill: true }],
    displayName: 'Pneumatic T-Junction',
    category: 'air_supply',
    domain: 'pneumatic',
    description: 'FluidSIM 4.5 3-gate pneumatic T-junction (PTriconnection; prefer named nets[] in IR v3).',
    keywords: ['junction', 'tee', 'splitter', 'branch', 'ptriconnection'],
    parameters: [],
    layoutLayer: 3,
  },
  {
    catalogType: 'pneumatic_manifold',
    fluidsimClass: 'PTriconnection',
    symSource: 'builtin:PTriconnection',
    verified: true,
    sizeMm: { width: 24, height: 6 },
    gdiFlags: 6553603,
    usesDxfSym: false,
    nativeSymGateCount: 3,
    gates: [
      { gateIndex: 1, portName: '1', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 0, y: 3 }, normal: 'W' },
      { gateIndex: 2, portName: '2', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: false, offsetMm: { x: 4, y: 0 }, normal: 'N' },
      { gateIndex: 3, portName: '3', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: false, offsetMm: { x: 8, y: 0 }, normal: 'N' },
      { gateIndex: 4, portName: '4', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: false, offsetMm: { x: 12, y: 0 }, normal: 'N' },
      { gateIndex: 5, portName: '5', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: false, offsetMm: { x: 16, y: 0 }, normal: 'N' },
      { gateIndex: 6, portName: '6', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: false, offsetMm: { x: 20, y: 0 }, normal: 'N' },
      { gateIndex: 7, portName: '7', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: false, offsetMm: { x: 12, y: 6 }, normal: 'S' },
      { gateIndex: 8, portName: '8', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: false, offsetMm: { x: 24, y: 3 }, normal: 'E' },
    ],
    defaultSolverProps: [],
    symPrimitives: [
      { kind: 'line', x1: 0, y1: 3, x2: 24, y2: 3 },
      { kind: 'circle', cx: 4, cy: 3, r: 0.7, fill: true },
      { kind: 'circle', cx: 12, cy: 3, r: 0.7, fill: true },
      { kind: 'circle', cx: 20, cy: 3, r: 0.7, fill: true },
    ],
    displayName: 'Pneumatic Distribution Manifold / Bus',
    category: 'air_supply',
    domain: 'pneumatic',
    description: 'Multi-port pneumatic distribution manifold lowered to 3-gate PTriconnection bus tree.',
    keywords: ['manifold', 'bus', 'rail', 'header', 'distribution', 'cpv10'],
    parameters: [
      { key: 'busRole', type: 'enum', defaultValue: 'supply', enumValues: ['supply', 'exhaust', 'signal'], description: 'Functional manifold bus role' },
    ],
    layoutLayer: 3,
  },

  // =========================================================================
  // 2. LINEAR & ROTARY ACTUATORS
  // =========================================================================
  {
    catalogType: 'cylinder_single_acting',
    fluidsimClass: 'CylDGPPAB',
    symSource: 'sym/pneu/actuator/fuact/a1.ct',
    verified: true,
    sizeMm: { width: 18.67, height: 10.67 },
    gdiFlags: 51208,
    usesDxfSym: true,
    usesDxfSym2: true,
    gates: [
      { gateIndex: 1, portName: 'A', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 1.33, y: 10.67 }, normal: 'S' },
    ],
    defaultSolverProps: [
      ' S piston_FEST B T',
      ' S piston S CP',
      ' F piston x_pos I 0',
      ' F piston y_pos I 0',
      ' F piston stroke I 44',
      ' F piston length I 71',
      ' F piston f_offset_x I 7',
      ' F piston f_offset_y I -3',
      ' F piston only_top_rule B FALSE',
      ' F piston both_sides_rule B FALSE',
      ' S MoName_FEST B T',
      ' S MoName S Pneu.Actuator.CylinderSA_SR',
      ' S CONSTANT_FORCE B T',
      ' S FORCE_PROFILE_FEST B T',
      ' S FORCE_PROFILE S 0 0;5000 0;',
    ],
    symPrimitives: [
      { kind: 'rect', x1: 0, y1: 1, x2: 18.67, y2: 9.67 },
      { kind: 'line', x1: 1.33, y1: 9.67, x2: 1.33, y2: 10.67 },
    ],
    symPrimitives2: [
      { kind: 'rect', x1: 2.5, y1: 1.4, x2: 4.5, y2: 9.27, fill: true },
      { kind: 'rect', x1: 4.5, y1: 4.5, x2: 24, y2: 6.2 },
    ],
    displayName: 'Single-Acting Cylinder (Spring Return)',
    category: 'actuator',
    domain: 'pneumatic',
    description: 'Single-acting pneumatic cylinder with internal return spring (FluidSIM 4.5 CylDGPPAB).',
    keywords: ['cylinder', 'single acting', 'spring return', 'actuator', 'linear'],
    parameters: [
      { key: 'strokeMm', type: 'number', defaultValue: 50, unit: 'mm', min: 5, max: 2000, description: 'Piston stroke length' },
      { key: 'pistonDiameterMm', type: 'number', defaultValue: 20, unit: 'mm', min: 6, max: 320, description: 'Piston bore diameter' },
      { key: 'springForceN', type: 'number', defaultValue: 25, unit: 'N', min: 1, max: 2000, description: 'Return spring force' },
      { key: 'externalLoadN', type: 'number', defaultValue: 0, unit: 'N', min: -5000, max: 5000, description: 'Opposing external load force' },
      { key: 'movingMassKg', type: 'number', defaultValue: 0, unit: 'kg', min: 0, max: 500, description: 'External moving payload mass (FluidSIM External Load)' },
      { key: 'mountingAngleDeg', type: 'number', defaultValue: 0, unit: 'deg', min: 0, max: 360, description: 'Mounting angle (0=horizontal, 90=vertical up, 270=vertical down)' },
      { key: 'staticFriction', type: 'number', defaultValue: 0, min: 0, max: 2, description: 'Static breakaway friction coefficient (FluidSIM 0..2)' },
      { key: 'slidingFriction', type: 'number', defaultValue: 0, min: 0, max: 2, description: 'Dynamic sliding friction coefficient (FluidSIM 0..2)' },
      { key: 'internalLeakageLMinMpa', type: 'number', defaultValue: 0, unit: 'l/(min·MPa)', min: 0, max: 50, description: 'Internal piston seal leakage rate' },
      { key: 'initialPositionMm', type: 'number', defaultValue: 0, unit: 'mm', min: 0, max: 2000, description: 'Initial piston position' },
    ],
    layoutLayer: 0,
    supportsDistanceRule: true,
  },
  {
    catalogType: 'cylinder_double_acting',
    fluidsimClass: 'CylDGPPAB',
    symSource: 'sym/pneu/actuator/a001.ct',
    verified: true,
    sizeMm: { width: 18.67, height: 10.67 },
    gdiFlags: 51208,
    usesDxfSym: true,
    usesDxfSym2: true,
    gates: [
      { gateIndex: 1, portName: 'A', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 1.33, y: 10.67 }, normal: 'S' },
      { gateIndex: 2, portName: 'B', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 17.33, y: 10.67 }, normal: 'S' },
    ],
    defaultSolverProps: [
      ' S piston_FEST B T',
      ' S piston S CP_CA',
      ' F piston x_pos I 0',
      ' F piston y_pos I -8',
      ' F piston stroke I 38',
      ' F piston length I 74',
      ' F piston f_offset_x I 7',
      ' F piston f_offset_y I -3',
      ' F piston only_top_rule B FALSE',
      ' F piston both_sides_rule B FALSE',
      ' S MoName_FEST B T',
      ' S MoName S Pneu.FS4.CylinderDA',
      ' S CONSTANT_FORCE B T',
      ' S FORCE_PROFILE_FEST B T',
      ' S FORCE_PROFILE S 0 0;5000 0;',
    ],
    symPrimitives: [
      { kind: 'rect', x1: 0, y1: 1, x2: 18.67, y2: 9.67 },
      { kind: 'line', x1: 1.33, y1: 9.67, x2: 1.33, y2: 10.67 },
      { kind: 'line', x1: 17.33, y1: 9.67, x2: 17.33, y2: 10.67 },
    ],
    symPrimitives2: [
      { kind: 'rect', x1: 2.5, y1: 1.4, x2: 4.5, y2: 9.27, fill: true },
      { kind: 'rect', x1: 4.5, y1: 4.5, x2: 24, y2: 6.2 },
    ],
    displayName: 'Double-Acting Cylinder',
    category: 'actuator',
    domain: 'pneumatic',
    description: 'Double-acting pneumatic cylinder with magnetic piston & cushioning (FluidSIM 4.5 CylDGPPAB).',
    keywords: ['cylinder', 'double acting', 'actuator', 'linear', 'piston'],
    parameters: [
      { key: 'strokeMm', type: 'number', defaultValue: 100, unit: 'mm', min: 5, max: 2000, description: 'Piston stroke length' },
      { key: 'pistonDiameterMm', type: 'number', defaultValue: 25, unit: 'mm', min: 6, max: 320, description: 'Piston bore diameter' },
      { key: 'rodDiameterMm', type: 'number', defaultValue: 10, unit: 'mm', min: 2, max: 160, description: 'Piston rod diameter' },
      { key: 'externalLoadN', type: 'number', defaultValue: 0, unit: 'N', min: -5000, max: 5000, description: 'Opposing external load force' },
      { key: 'movingMassKg', type: 'number', defaultValue: 0, unit: 'kg', min: 0, max: 500, description: 'External moving payload mass (FluidSIM External Load)' },
      { key: 'mountingAngleDeg', type: 'number', defaultValue: 0, unit: 'deg', min: 0, max: 360, description: 'Mounting angle (0=horizontal, 90=vertical up, 270=vertical down)' },
      { key: 'staticFriction', type: 'number', defaultValue: 0, min: 0, max: 2, description: 'Static breakaway friction coefficient (FluidSIM 0..2)' },
      { key: 'slidingFriction', type: 'number', defaultValue: 0, min: 0, max: 2, description: 'Dynamic sliding friction coefficient (FluidSIM 0..2)' },
      { key: 'internalLeakageLMinMpa', type: 'number', defaultValue: 0, unit: 'l/(min·MPa)', min: 0, max: 50, description: 'Internal piston seal leakage rate' },
      { key: 'cushioning', type: 'boolean', defaultValue: true, description: 'Adjustable end-position cushioning' },
      { key: 'initialPositionMm', type: 'number', defaultValue: 0, unit: 'mm', min: 0, max: 2000, description: 'Initial piston position' },
    ],
    layoutLayer: 0,
    supportsDistanceRule: true,
  },
  {
    catalogType: 'cylinder_rodless',
    fluidsimClass: 'CylDGPPAB',
    symSource: 'sym/pneu/actuator/fuact/a3.ct',
    verified: true,
    sizeMm: { width: 18.67, height: 10.67 },
    gdiFlags: 30728,
    usesDxfSym: true,
    usesDxfSym2: true,
    gates: [
      { gateIndex: 1, portName: 'A', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 1.33, y: 10.67 }, normal: 'S' },
      { gateIndex: 2, portName: 'B', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 17.33, y: 10.67 }, normal: 'S' },
    ],
    defaultSolverProps: [
      ' S piston_FEST B T',
      ' S piston S CP_0M',
      ' F piston x_pos I 0',
      ' F piston y_pos I -8',
      ' F piston stroke I 44',
      ' F piston length I 0',
      ' F piston f_offset_x I -40',
      ' F piston f_offset_y I -19',
      ' F piston only_top_rule B TRUE',
      ' F piston both_sides_rule B FALSE',
      ' S MoName_FEST B T',
      ' S MoName S Pneu.FS4.CylinderDA',
      ' S CONSTANT_FORCE B T',
      ' S FORCE_PROFILE_FEST B T',
      ' S FORCE_PROFILE S 0 0;5000 0;',
    ],
    symPrimitives: [
      { kind: 'rect', x1: 0, y1: 1, x2: 18.67, y2: 9.67 },
      { kind: 'line', x1: 1.33, y1: 9.67, x2: 1.33, y2: 10.67 },
      { kind: 'line', x1: 17.33, y1: 9.67, x2: 17.33, y2: 10.67 },
    ],
    symPrimitives2: [
      { kind: 'rect', x1: 6, y1: -1.5, x2: 12.67, y2: 1.5, fill: true },
    ],
    displayName: 'Rodless Linear Drive Cylinder',
    category: 'actuator',
    domain: 'pneumatic',
    description: 'Double-acting rodless carriage linear drive (FluidSIM 4.5 CylDGPPAB CP_0M).',
    keywords: ['rodless', 'linear drive', 'carriage', 'sledge', 'cylinder', 'testing station'],
    parameters: [
      { key: 'strokeMm', type: 'number', defaultValue: 200, unit: 'mm', min: 10, max: 3000, description: 'Carriage stroke length' },
      { key: 'pistonDiameterMm', type: 'number', defaultValue: 25, unit: 'mm', min: 8, max: 100, description: 'Bore diameter' },
      { key: 'externalLoadN', type: 'number', defaultValue: 0, unit: 'N', min: -5000, max: 5000, description: 'Opposing load force' },
      { key: 'movingMassKg', type: 'number', defaultValue: 0, unit: 'kg', min: 0, max: 500, description: 'External moving payload mass (FluidSIM External Load)' },
      { key: 'mountingAngleDeg', type: 'number', defaultValue: 0, unit: 'deg', min: 0, max: 360, description: 'Mounting angle (0=horizontal, 90=vertical up, 270=vertical down)' },
      { key: 'staticFriction', type: 'number', defaultValue: 0, min: 0, max: 2, description: 'Static breakaway friction coefficient (FluidSIM 0..2)' },
      { key: 'slidingFriction', type: 'number', defaultValue: 0, min: 0, max: 2, description: 'Dynamic sliding friction coefficient (FluidSIM 0..2)' },
      { key: 'internalLeakageLMinMpa', type: 'number', defaultValue: 0, unit: 'l/(min·MPa)', min: 0, max: 50, description: 'Internal piston seal leakage rate' },
      { key: 'cushioning', type: 'boolean', defaultValue: true, description: 'Adjustable end-position cushioning' },
      { key: 'initialPositionMm', type: 'number', defaultValue: 0, unit: 'mm', min: 0, max: 3000, description: 'Initial carriage position' },
    ],
    layoutLayer: 0,
    supportsDistanceRule: true,
  },
  {
    catalogType: 'swivel_drive',
    fluidsimClass: 'PAR1b',
    symSource: 'sym/pneu/actuator/a4.ct',
    verified: true,
    sizeMm: { width: 13, height: 10 },
    gdiFlags: 4628483,
    usesDxfSym: false,
    gates: [
      { gateIndex: 1, portName: 'A', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 1, y: 2 }, normal: 'W' },
      { gateIndex: 2, portName: 'B', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 1, y: 8 }, normal: 'W' },
    ],
    defaultSolverProps: [
      ' S ALPHA_FEST B T',
      ' S ALPHA F 180',
      ' F con_descr1 x_offset I -4',
      ' F con_descr1 y_offset I -10',
      ' F con_descr2 x_offset I -4',
      ' F con_descr2 y_offset I 6',
    ],
    symPrimitives: [
      { kind: 'arc', cx: 6.5, cy: 5, r: 4.5, startDeg: 270, endDeg: 90 },
      { kind: 'line', x1: 2, y1: 5, x2: 11, y2: 5 },
      { kind: 'line', x1: 1, y1: 2, x2: 3, y2: 2 },
      { kind: 'line', x1: 1, y1: 8, x2: 3, y2: 8 },
    ],
    displayName: 'Semi-Rotary Swivel Drive',
    category: 'actuator',
    domain: 'pneumatic',
    description: 'Pneumatic semi-rotary vane/swivel drive (FluidSIM 4.5 PAR1b, 0..180 deg).',
    keywords: ['swivel', 'rotary', 'semi-rotary', 'vane', 'actuator', 'par1b'],
    parameters: [
      { key: 'maxAngleDeg', type: 'number', defaultValue: 180, unit: 'deg', min: 30, max: 360, description: 'Maximum swivel angle' },
      { key: 'initialAngleDeg', type: 'number', defaultValue: 0, unit: 'deg', min: 0, max: 360, description: 'Initial swivel angle' },
      { key: 'torqueNm', type: 'number', defaultValue: 5, unit: 'Nm', min: 0.1, max: 500, description: 'Rated drive torque' },
      { key: 'externalLoadNm', type: 'number', defaultValue: 0, unit: 'Nm', min: -500, max: 500, description: 'Opposing torque load' },
    ],
    layoutLayer: 0,
    supportsDistanceRule: true,
  },
  {
    catalogType: 'air_motor',
    fluidsimClass: 'PAR2',
    symSource: 'sym/pneu/actuator/a7.ct',
    verified: true,
    sizeMm: { width: 11, height: 12 },
    gdiFlags: 563208,
    usesDxfSym: false,
    gates: [
      { gateIndex: 1, portName: 'A', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 4, y: 0 }, normal: 'N' },
      { gateIndex: 2, portName: 'B', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 4, y: 12 }, normal: 'S' },
    ],
    defaultSolverProps: [],
    symPrimitives: [
      { kind: 'circle', cx: 5.5, cy: 6, r: 4.5 },
      { kind: 'poly', points: [{ x: 5.5, y: 2 }, { x: 4.2, y: 4.2 }, { x: 6.8, y: 4.2 }], fill: true },
      { kind: 'line', x1: 4, y1: 0, x2: 4, y2: 1.5 },
      { kind: 'line', x1: 4, y1: 10.5, x2: 4, y2: 12 },
    ],
    displayName: 'Pneumatic Air Motor',
    category: 'actuator',
    domain: 'pneumatic',
    description: 'Bidirectional rotary pneumatic air motor (FluidSIM 4.5 PAR2).',
    keywords: ['motor', 'air motor', 'rotary', 'par2'],
    parameters: [
      { key: 'nominalRpm', type: 'number', defaultValue: 1200, unit: 'rpm', min: 10, max: 20000, description: 'Nominal rotational speed' },
    ],
    layoutLayer: 0,
  },

  // =========================================================================
  // 3. DIRECTIONAL CONTROL VALVES
  // =========================================================================
  {
    catalogType: 'valve_2_2',
    fluidsimClass: 'WV_2',
    symSource: 'sym/pneu/valve/cvalve/cv2.ct',
    verified: true,
    sizeMm: { width: 16, height: 12 },
    gdiFlags: 61443,
    usesDxfSym: true,
    nativeSymGateCount: 8,
    gates: [
      { gateIndex: 1, portName: '2', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 12, y: 0 }, normal: 'N' },
      { gateIndex: 2, portName: '1', connClass: 'PConnection', domain: 'pneumatic', role: 'supply', required: true, offsetMm: { x: 12, y: 12 }, normal: 'S' },
      { gateIndex: 3, portName: '12', connClass: 'PConnection', domain: 'pneumatic', role: 'pilot', required: false, offsetMm: { x: 0, y: 6 }, normal: 'W' },
      { gateIndex: 4, portName: '10', connClass: 'PConnection', domain: 'pneumatic', role: 'pilot', required: false, offsetMm: { x: 16, y: 6 }, normal: 'E' },
    ],
    defaultSolverProps: [],
    symPrimitives: [
      { kind: 'rect', x1: 0, y1: 2, x2: 8, y2: 10 },
      { kind: 'rect', x1: 8, y1: 2, x2: 16, y2: 10 },
    ],
    displayName: '2/2-Way Directional Valve',
    category: 'directional_valve',
    domain: 'hybrid',
    description: '2/2-way configurable valve with authentic FluidSIM 4.5 WV_2 solver compilation.',
    keywords: ['valve', '2/2', 'wv_2', 'directional', 'shutoff', 'solenoid'],
    parameters: [
      { key: 'normalState', type: 'enum', defaultValue: 'NC', enumValues: ['NC', 'NO'], description: 'Normal resting flow state' },
      { key: 'normallyOpen', type: 'boolean', defaultValue: false, description: 'True when normally open at rest' },
      { key: 'nominalFlowLMin', type: 'number', defaultValue: 200, unit: 'l/min', min: 10, max: 5000, description: 'Nominal valve flow rate' },
    ],
    layoutLayer: 2,
    supportsActuationConfig: true,
  },
  {
    catalogType: 'valve_3_2',
    fluidsimClass: 'WV_3',
    symSource: 'sym/pneu/valve/fuvalve/mvalve/me1.ct',
    verified: true,
    sizeMm: { width: 28, height: 12 },
    gdiFlags: 501763,
    usesDxfSym: true,
    nativeSymGateCount: 9,
    gates: [
      { gateIndex: 1, portName: '2', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 16, y: 0 }, normal: 'N' },
      { gateIndex: 2, portName: '1', connClass: 'PConnection', domain: 'pneumatic', role: 'supply', required: true, offsetMm: { x: 16, y: 12 }, normal: 'S' },
      { gateIndex: 3, portName: '3', connClass: 'PConnection', domain: 'pneumatic', role: 'exhaust', required: true, offsetMm: { x: 20, y: 12 }, normal: 'S' },
      { gateIndex: 4, portName: '12', connClass: 'PConnection', domain: 'pneumatic', role: 'pilot', required: false, offsetMm: { x: 0, y: 8 }, normal: 'W' },
      { gateIndex: 5, portName: '10', connClass: 'PConnection', domain: 'pneumatic', role: 'pilot', required: false, offsetMm: { x: 28, y: 8 }, normal: 'E' },
    ],
    defaultSolverProps: [],
    symPrimitives: [
      { kind: 'rect', x1: 6, y1: 2, x2: 14, y2: 10 },
      { kind: 'rect', x1: 14, y1: 2, x2: 22, y2: 10 },
    ],
    displayName: '3/2-Way Directional Valve',
    category: 'directional_valve',
    domain: 'hybrid',
    description: '3/2-way configurable valve (NC or NO) with authentic FluidSIM 4.5 WV_3 solver compilation.',
    keywords: ['valve', '3/2', 'wv_3', 'directional', 'pushbutton', 'roller', 'solenoid'],
    parameters: [
      { key: 'normalState', type: 'enum', defaultValue: 'NC', enumValues: ['NC', 'NO'], description: 'Normal resting flow state' },
      { key: 'normallyOpen', type: 'boolean', defaultValue: false, description: 'True when normally open (1->2 at rest)' },
      { key: 'nominalFlowLMin', type: 'number', defaultValue: 120, unit: 'l/min', min: 10, max: 5000, description: 'Nominal valve flow rate' },
    ],
    layoutLayer: 3,
    supportsActuationConfig: true,
  },
  {
    catalogType: 'valve_4_2',
    fluidsimClass: 'WV_4',
    symSource: 'sym/pneu/valve/cvalve/cv4.ct',
    verified: true,
    sizeMm: { width: 16, height: 12 },
    gdiFlags: 266243,
    usesDxfSym: true,
    nativeSymGateCount: 10,
    gates: [
      { gateIndex: 1, portName: '4', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 10, y: 0 }, normal: 'N' },
      { gateIndex: 2, portName: '2', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 14, y: 0 }, normal: 'N' },
      { gateIndex: 3, portName: '1', connClass: 'PConnection', domain: 'pneumatic', role: 'supply', required: true, offsetMm: { x: 10, y: 12 }, normal: 'S' },
      { gateIndex: 4, portName: '3', connClass: 'PConnection', domain: 'pneumatic', role: 'exhaust', required: true, offsetMm: { x: 14, y: 12 }, normal: 'S' },
      { gateIndex: 5, portName: '14', connClass: 'PConnection', domain: 'pneumatic', role: 'pilot', required: false, offsetMm: { x: 0, y: 6 }, normal: 'W' },
      { gateIndex: 6, portName: '12', connClass: 'PConnection', domain: 'pneumatic', role: 'pilot', required: false, offsetMm: { x: 16, y: 6 }, normal: 'E' },
    ],
    defaultSolverProps: [],
    symPrimitives: [
      { kind: 'rect', x1: 0, y1: 2, x2: 8, y2: 10 },
      { kind: 'rect', x1: 8, y1: 2, x2: 16, y2: 10 },
    ],
    displayName: '4/2-Way Directional Valve',
    category: 'directional_valve',
    domain: 'hybrid',
    description: '4/2-way directional control valve with authentic FluidSIM 4.5 WV_4 solver compilation.',
    keywords: ['valve', '4/2', 'wv_4', 'directional', 'double acting'],
    parameters: [
      { key: 'initialState', type: 'enum', defaultValue: 'right', enumValues: ['left', 'right'], description: 'Initial spool position' },
      { key: 'nominalFlowLMin', type: 'number', defaultValue: 400, unit: 'l/min', min: 10, max: 5000, description: 'Nominal valve flow rate' },
    ],
    layoutLayer: 2,
    supportsActuationConfig: true,
  },
  {
    catalogType: 'valve_5_2',
    fluidsimClass: 'WV_5',
    symSource: 'sym/pneu/valve/fuvalve/pvalve/pn3.ct',
    verified: true,
    sizeMm: { width: 36, height: 12 },
    gdiFlags: 30723,
    usesDxfSym: true,
    nativeSymGateCount: 11,
    gates: [
      { gateIndex: 1, portName: '4', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 20, y: 0 }, normal: 'N' },
      { gateIndex: 2, portName: '2', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 28, y: 0 }, normal: 'N' },
      { gateIndex: 3, portName: '5', connClass: 'PConnection', domain: 'pneumatic', role: 'exhaust', required: true, offsetMm: { x: 20, y: 12 }, normal: 'S' },
      { gateIndex: 4, portName: '1', connClass: 'PConnection', domain: 'pneumatic', role: 'supply', required: true, offsetMm: { x: 24, y: 12 }, normal: 'S' },
      { gateIndex: 5, portName: '3', connClass: 'PConnection', domain: 'pneumatic', role: 'exhaust', required: true, offsetMm: { x: 28, y: 12 }, normal: 'S' },
      { gateIndex: 6, portName: '14', connClass: 'PConnection', domain: 'pneumatic', role: 'pilot', required: false, offsetMm: { x: 0, y: 8 }, normal: 'W' },
      { gateIndex: 7, portName: '12', connClass: 'PConnection', domain: 'pneumatic', role: 'pilot', required: false, offsetMm: { x: 36, y: 8 }, normal: 'E' },
    ],
    defaultSolverProps: [],
    symPrimitives: [
      { kind: 'rect', x1: 10, y1: 2, x2: 18, y2: 10 },
      { kind: 'rect', x1: 18, y1: 2, x2: 26, y2: 10 },
    ],
    displayName: '5/2-Way Directional Valve',
    category: 'directional_valve',
    domain: 'hybrid',
    description: '5/2-way directional control valve (monostable/bistable) with authentic FluidSIM 4.5 WV_5 solver compilation.',
    keywords: ['valve', '5/2', 'wv_5', 'directional', 'memory', 'solenoid', 'pilot'],
    parameters: [
      { key: 'initialState', type: 'enum', defaultValue: 'right', enumValues: ['left', 'right'], description: 'Initial spool position' },
      { key: 'nominalFlowLMin', type: 'number', defaultValue: 500, unit: 'l/min', min: 10, max: 5000, description: 'Nominal valve flow rate' },
    ],
    layoutLayer: 2,
    supportsActuationConfig: true,
  },
  {
    catalogType: 'valve_5_3',
    fluidsimClass: 'WV_5',
    symSource: 'sym/pneu/valve/fuvalve/evalve/el5.ct',
    verified: true,
    sizeMm: { width: 60, height: 12 },
    gdiFlags: 112643,
    usesDxfSym: true,
    nativeSymGateCount: 11,
    gates: [
      { gateIndex: 1, portName: '4', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 26, y: 0 }, normal: 'N' },
      { gateIndex: 2, portName: '2', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 34, y: 0 }, normal: 'N' },
      { gateIndex: 3, portName: '5', connClass: 'PConnection', domain: 'pneumatic', role: 'exhaust', required: true, offsetMm: { x: 26, y: 12 }, normal: 'S' },
      { gateIndex: 4, portName: '1', connClass: 'PConnection', domain: 'pneumatic', role: 'supply', required: true, offsetMm: { x: 30, y: 12 }, normal: 'S' },
      { gateIndex: 5, portName: '3', connClass: 'PConnection', domain: 'pneumatic', role: 'exhaust', required: true, offsetMm: { x: 34, y: 12 }, normal: 'S' },
      { gateIndex: 6, portName: '14', connClass: 'PConnection', domain: 'pneumatic', role: 'pilot', required: false, offsetMm: { x: 0, y: 8 }, normal: 'W' },
      { gateIndex: 7, portName: '12', connClass: 'PConnection', domain: 'pneumatic', role: 'pilot', required: false, offsetMm: { x: 60, y: 8 }, normal: 'E' },
    ],
    defaultSolverProps: [],
    symPrimitives: [
      { kind: 'rect', x1: 18, y1: 2, x2: 26, y2: 10 },
      { kind: 'rect', x1: 26, y1: 2, x2: 34, y2: 10 },
      { kind: 'rect', x1: 34, y1: 2, x2: 42, y2: 10 },
    ],
    displayName: '5/3-Way Directional Valve',
    category: 'directional_valve',
    domain: 'hybrid',
    description: '5/3-way mid-position valve (closed, exhaust, or pressurized center) compiled to FluidSIM 4.5 WV_5.',
    keywords: ['valve', '5/3', 'wv_5', 'mid-position', 'closed center', 'exhaust center'],
    parameters: [
      { key: 'centerType', type: 'enum', defaultValue: 'closed', enumValues: ['closed', 'exhaust', 'pressurized'], description: 'Center spool behavior' },
      { key: 'nominalFlowLMin', type: 'number', defaultValue: 450, unit: 'l/min', min: 10, max: 5000, description: 'Nominal valve flow rate' },
    ],
    layoutLayer: 2,
    supportsActuationConfig: true,
  },

  // =========================================================================
  // 4. FLOW, SHUT-OFF, LOGIC & PRESSURE VALVES
  // =========================================================================
  {
    catalogType: 'flow_control_one_way',
    fluidsimClass: 'DRSV2_pneu',
    symSource: 'sym/pneu/valve/sfcvalve/sf4.ct',
    verified: true,
    sizeMm: { width: 15, height: 20 },
    gdiFlags: 25603,
    usesDxfSym: true,
    usesDxfSym2: true,
    gates: [
      { gateIndex: 1, portName: '1', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 3, y: 20 }, normal: 'S' },
      { gateIndex: 2, portName: '2', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 3, y: 0 }, normal: 'N' },
    ],
    defaultSolverProps: [
      ' S LEVEL_FEST B T',
      ' S LEVEL F 50',
      ' S NN_FLOW_FEST B T',
      ' S NN_FLOW F 45',
    ],
    symPrimitives: [
      { kind: 'line', x1: 3, y1: 0, x2: 3, y2: 20 },
      { kind: 'arc', cx: 0.5, cy: 10, r: 2.2, startDeg: 310, endDeg: 50 },
      { kind: 'arc', cx: 5.5, cy: 10, r: 2.2, startDeg: 130, endDeg: 230 },
      { kind: 'line', x1: 0.5, y1: 13, x2: 6, y2: 7 },
      { kind: 'line', x1: 3, y1: 3, x2: 11, y2: 3 },
      { kind: 'line', x1: 11, y1: 3, x2: 11, y2: 17 },
      { kind: 'line', x1: 3, y1: 17, x2: 11, y2: 17 },
    ],
    symPrimitives2: [
      { kind: 'circle', cx: 11, cy: 10, r: 1.5 },
      { kind: 'line', x1: 9, y1: 11.5, x2: 11, y2: 8 },
      { kind: 'line', x1: 13, y1: 11.5, x2: 11, y2: 8 },
    ],
    displayName: 'One-Way Flow Control Valve',
    category: 'flow_pressure_logic',
    domain: 'pneumatic',
    description: 'Meter-out/meter-in adjustable throttle with bypass check valve (FluidSIM 4.5 DRSV2_pneu).',
    keywords: ['flow control', 'one way', 'throttle', 'speed control', 'meter out', 'drsv2_pneu'],
    parameters: [
      { key: 'openingPct', type: 'number', defaultValue: 50, unit: '%', min: 0, max: 100, description: 'Throttle opening percentage' },
      { key: 'freeFlowDirection', type: 'enum', defaultValue: '1_to_2', enumValues: ['1_to_2', '2_to_1'], description: 'Unthrottled check-valve bypass direction' },
    ],
    layoutLayer: 1,
  },
  {
    catalogType: 'throttle_valve',
    fluidsimClass: 'DV_P1',
    symSource: 'sym/pneu/valve/sfcvalve/sf9.ct',
    verified: true,
    sizeMm: { width: 14, height: 5 },
    gdiFlags: 6940243,
    usesDxfSym: true,
    gates: [
      { gateIndex: 1, portName: '1', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 0, y: 2.83 }, normal: 'W' },
      { gateIndex: 2, portName: '2', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 14, y: 2.83 }, normal: 'E' },
    ],
    defaultSolverProps: [
      ' S LEVEL_FEST B T',
      ' S LEVEL F 50',
      ' S NN_FLOW_FEST B T',
      ' S NN_FLOW F 100',
    ],
    symPrimitives: [
      { kind: 'line', x1: 0, y1: 2.5, x2: 14, y2: 2.5 },
      { kind: 'arc', cx: 7, cy: 0, r: 2.2, startDeg: 220, endDeg: 320 },
      { kind: 'arc', cx: 7, cy: 5, r: 2.2, startDeg: 40, endDeg: 140 },
      { kind: 'line', x1: 4.5, y1: 4.5, x2: 9.5, y2: 0.5 },
    ],
    displayName: 'Adjustable Throttle Valve',
    category: 'flow_pressure_logic',
    domain: 'pneumatic',
    description: 'Bidirectional adjustable pneumatic throttle valve (FluidSIM 4.5 DV_P1).',
    keywords: ['throttle', 'restrictor', 'flow', 'dv_p1'],
    parameters: [
      { key: 'openingPct', type: 'number', defaultValue: 50, unit: '%', min: 0, max: 100, description: 'Throttle opening percentage' },
    ],
    layoutLayer: 1,
  },
  {
    catalogType: 'nozzle',
    fluidsimClass: 'NozzleP',
    symSource: 'sym/pneu/valve/sfcvalve/pth1.ct',
    verified: true,
    sizeMm: { width: 14, height: 3.79 },
    gdiFlags: 2314243,
    usesDxfSym: true,
    gates: [
      { gateIndex: 1, portName: '1', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 0, y: 1.9 }, normal: 'W' },
      { gateIndex: 2, portName: '2', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: false, offsetMm: { x: 14, y: 1.9 }, normal: 'E' },
    ],
    defaultSolverProps: [' S NN_FLOW_FEST B T', ' S NN_FLOW F 40'],
    symPrimitives: [
      { kind: 'line', x1: 0, y1: 1.9, x2: 14, y2: 1.9 },
      { kind: 'arc', cx: 7, cy: 0, r: 1.7, startDeg: 220, endDeg: 320 },
      { kind: 'arc', cx: 7, cy: 3.79, r: 1.7, startDeg: 40, endDeg: 140 },
    ],
    displayName: 'Fixed Pneumatic Nozzle / Air Cushion Orifice',
    category: 'flow_pressure_logic',
    domain: 'pneumatic',
    description: 'Fixed pneumatic air nozzle / orifice restrictor (FluidSIM 4.5 NozzleP, sym/pneu/valve/sfcvalve/pth1.ct).',
    keywords: ['nozzle', 'orifice', 'air cushion', 'jet', 'nozzlep', 'testing station'],
    parameters: [
      { key: 'openingPct', type: 'number', defaultValue: 50, unit: '%', min: 0, max: 100, description: 'Orifice opening percentage' },
      { key: 'nominalFlowLMin', type: 'number', defaultValue: 40, unit: 'l/min', min: 1, max: 2000, description: 'Fixed orifice conductance' },
      { key: 'diameterMm', type: 'number', defaultValue: 0.8, unit: 'mm', min: 0.1, max: 10, description: 'Nozzle bore diameter' },
    ],
    layoutLayer: 1,
  },
  {
    catalogType: 'orifice',
    fluidsimClass: 'NozzleP',
    symSource: 'sym/pneu/valve/sfcvalve/pth1.ct',
    verified: true,
    sizeMm: { width: 14, height: 3.79 },
    gdiFlags: 2314243,
    usesDxfSym: true,
    gates: twoPortInlineGates(14, 3.79),
    defaultSolverProps: [' S NN_FLOW_FEST B T', ' S NN_FLOW F 40'],
    symPrimitives: [
      { kind: 'line', x1: 0, y1: 1.9, x2: 14, y2: 1.9 },
      { kind: 'line', x1: 6, y1: 0.2, x2: 6, y2: 1.4 },
      { kind: 'line', x1: 6, y1: 2.4, x2: 6, y2: 3.6 },
      { kind: 'line', x1: 8, y1: 0.2, x2: 8, y2: 1.4 },
      { kind: 'line', x1: 8, y1: 2.4, x2: 8, y2: 3.6 },
    ],
    displayName: 'Calibrated Pneumatic Orifice',
    category: 'flow_pressure_logic',
    domain: 'pneumatic',
    description: 'Calibrated fixed pneumatic restrictor orifice (FluidSIM 4.5 NozzleP).',
    keywords: ['orifice', 'restrictor', 'nozzle', 'nozzlep'],
    parameters: [
      { key: 'openingPct', type: 'number', defaultValue: 50, unit: '%', min: 0, max: 100, description: 'Orifice opening percentage' },
      { key: 'nominalFlowLMin', type: 'number', defaultValue: 40, unit: 'l/min', min: 1, max: 2000, description: 'Fixed orifice conductance' },
    ],
    layoutLayer: 1,
  },
  {
    catalogType: 'check_valve',
    fluidsimClass: 'CheckValveP',
    symSource: 'sym/pneu/valve/sfcvalve/sf2a.ct',
    verified: true,
    sizeMm: { width: 2.83, height: 8 },
    gdiFlags: 80683,
    usesDxfSym: true,
    usesDxfSym2: true,
    gates: [
      { gateIndex: 1, portName: '2', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 1.41, y: 0 }, normal: 'N' },
      { gateIndex: 2, portName: '1', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 1.41, y: 8 }, normal: 'S' },
    ],
    defaultSolverProps: [' S NN_FLOW_FEST B T', ' S NN_FLOW F 108'],
    symPrimitives: [
      { kind: 'line', x1: 1.41, y1: 0, x2: 1.41, y2: 2.8 },
      { kind: 'line', x1: 1.41, y1: 5.2, x2: 1.41, y2: 8 },
      { kind: 'line', x1: 0.2, y1: 5.2, x2: 1.41, y2: 2.8 },
      { kind: 'line', x1: 2.63, y1: 5.2, x2: 1.41, y2: 2.8 },
    ],
    symPrimitives2: [
      { kind: 'circle', cx: 1.41, cy: 4, r: 1.0 },
    ],
    displayName: 'Non-Return Check Valve',
    category: 'flow_pressure_logic',
    domain: 'pneumatic',
    description: 'Inline non-return check valve allowing flow 1 -> 2 (FluidSIM 4.5 CheckValveP).',
    keywords: ['check', 'non-return', 'one-way', 'checkvalvep'],
    parameters: [
      { key: 'crackingPressureBar', type: 'number', defaultValue: 0.1, unit: 'bar', min: 0, max: 5, description: 'Forward opening pressure' },
    ],
    layoutLayer: 1,
  },
  {
    catalogType: 'check_valve_spring',
    fluidsimClass: 'CheckValveSpringLoadedP',
    symSource: 'sym/pneu/valve/sfcvalve/sf2b.ct',
    verified: true,
    sizeMm: { width: 2.83, height: 8 },
    gdiFlags: 131883,
    usesDxfSym: true,
    usesDxfSym2: true,
    gates: [
      { gateIndex: 1, portName: '2', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 1.41, y: 0 }, normal: 'N' },
      { gateIndex: 2, portName: '1', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 1.41, y: 8 }, normal: 'S' },
    ],
    defaultSolverProps: [' S NN_FLOW_FEST B T', ' S NN_FLOW F 108', ' S P_V_FEST B T', ' S P_V F 1'],
    symPrimitives: [
      { kind: 'line', x1: 1.41, y1: 0, x2: 1.41, y2: 2.2 },
      { kind: 'line', x1: 1.41, y1: 5.8, x2: 1.41, y2: 8 },
      { kind: 'line', x1: 0.2, y1: 5.6, x2: 1.41, y2: 3.4 },
      { kind: 'line', x1: 2.63, y1: 5.6, x2: 1.41, y2: 3.4 },
      { kind: 'line', x1: 1.41, y1: 2.2, x2: 0.5, y2: 2.7 },
      { kind: 'line', x1: 0.5, y1: 2.7, x2: 2.3, y2: 3.2 },
      { kind: 'line', x1: 2.3, y1: 3.2, x2: 1.41, y2: 3.6 },
    ],
    symPrimitives2: [
      { kind: 'circle', cx: 1.41, cy: 4.5, r: 0.9 },
    ],
    displayName: 'Spring-Loaded Check Valve',
    category: 'flow_pressure_logic',
    domain: 'pneumatic',
    description: 'Spring-loaded non-return check valve (FluidSIM 4.5 CheckValveSpringLoadedP).',
    keywords: ['check', 'spring check', 'non-return', 'checkvalvespringloadedp'],
    parameters: [
      { key: 'crackingPressureBar', type: 'number', defaultValue: 0.3, unit: 'bar', min: 0, max: 5, description: 'Spring cracking pressure' },
    ],
    layoutLayer: 1,
  },
  {
    catalogType: 'check_valve_pilot_open',
    fluidsimClass: 'CheckValvePilotOperatedSpringLoadedP',
    symSource: 'sym/pneu/valve/sfcvalve/sf5d.ct',
    verified: true,
    sizeMm: { width: 10, height: 16 },
    gdiFlags: 133123,
    usesDxfSym: true,
    usesDxfSym2: true,
    gates: [
      { gateIndex: 1, portName: '2', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 4, y: 0 }, normal: 'N' },
      { gateIndex: 2, portName: '1', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 4, y: 16 }, normal: 'S' },
      { gateIndex: 3, portName: '12', connClass: 'PConnection', domain: 'pneumatic', role: 'pilot', required: false, offsetMm: { x: 8, y: 16 }, normal: 'S' },
    ],
    defaultSolverProps: [' S NN_FLOW_FEST B T', ' S NN_FLOW F 108', ' S P_V_FEST B T', ' S P_V F 1'],
    symPrimitives: [
      { kind: 'rect', x1: 1.5, y1: 2, x2: 9, y2: 14 },
      { kind: 'line', x1: 4, y1: 0, x2: 4, y2: 5 },
      { kind: 'line', x1: 4, y1: 11, x2: 4, y2: 16 },
      { kind: 'line', x1: 2.2, y1: 10, x2: 4, y2: 6.2 },
      { kind: 'line', x1: 5.8, y1: 10, x2: 4, y2: 6.2 },
      { kind: 'line', x1: 8, y1: 16, x2: 8, y2: 8, style: 2 },
    ],
    symPrimitives2: [
      { kind: 'circle', cx: 4, cy: 8, r: 1.5 },
    ],
    displayName: 'Pilot-Operated Spring-Loaded Check Valve',
    category: 'flow_pressure_logic',
    domain: 'pneumatic',
    description: 'Delockable pilot-operated spring-loaded check valve unlocked by pilot port 12 (FluidSIM 4.5 CheckValvePilotOperatedSpringLoadedP, sf5d.ct).',
    keywords: ['pilot check', 'delockable', 'stop valve', 'checkvalvepilotoperatedspringloadedp', 'testing station'],
    parameters: [
      { key: 'crackingPressureBar', type: 'number', defaultValue: 0.2, unit: 'bar', min: 0, max: 5, description: 'Forward spring cracking pressure' },
      { key: 'pilotUnlockBar', type: 'number', defaultValue: 1.5, unit: 'bar', min: 0.2, max: 8, description: 'Minimum pilot pressure on port 12 to unlock reverse flow 2 -> 1' },
    ],
    layoutLayer: 1,
  },
  {
    catalogType: 'dual_pressure_valve_and',
    fluidsimClass: 'PVS1',
    symSource: 'sym/pneu/valve/sfcvalve/sf1.ct',
    verified: true,
    sizeMm: { width: 20, height: 12 },
    gdiFlags: 8,
    usesDxfSym: false,
    gates: [
      { gateIndex: 1, portName: '1', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 0, y: 8 }, normal: 'W' },
      { gateIndex: 2, portName: '1_2', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 20, y: 8 }, normal: 'E' },
      { gateIndex: 3, portName: '2', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 10, y: 0 }, normal: 'N' },
    ],
    defaultSolverProps: [' S NN_FLOW_FEST B T', ' S NN_FLOW F 300'],
    symPrimitives: [
      { kind: 'rect', x1: 3, y1: 2, x2: 17, y2: 10 },
      { kind: 'line', x1: 0, y1: 8, x2: 6, y2: 8 },
      { kind: 'line', x1: 14, y1: 8, x2: 20, y2: 8 },
      { kind: 'line', x1: 10, y1: 0, x2: 10, y2: 8 },
      { kind: 'line', x1: 6, y1: 4, x2: 6, y2: 9 },
      { kind: 'line', x1: 14, y1: 4, x2: 14, y2: 9 },
    ],
    displayName: 'Dual-Pressure Valve (Pneumatic AND)',
    category: 'flow_pressure_logic',
    domain: 'pneumatic',
    description: 'Pneumatic AND logic dual-pressure valve passing min(1, 1_2) to port 2 (FluidSIM 4.5 PVS1).',
    keywords: ['dual pressure', 'and', 'logic', 'two-hand', 'pvs1', 'sf1'],
    parameters: [],
    layoutLayer: 3,
  },
  {
    catalogType: 'shuttle_valve_or',
    fluidsimClass: 'PVS3',
    symSource: 'sym/pneu/valve/sfcvalve/sf2.ct',
    verified: true,
    sizeMm: { width: 24, height: 12 },
    gdiFlags: 143368,
    usesDxfSym: false,
    gates: [
      { gateIndex: 1, portName: '1', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 0, y: 8 }, normal: 'W' },
      { gateIndex: 2, portName: '1_2', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 24, y: 8 }, normal: 'E' },
      { gateIndex: 3, portName: '2', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 12, y: 0 }, normal: 'N' },
    ],
    defaultSolverProps: [' S NN_FLOW_FEST B T', ' S NN_FLOW F 300'],
    symPrimitives: [
      { kind: 'rect', x1: 3, y1: 2, x2: 21, y2: 10 },
      { kind: 'line', x1: 0, y1: 8, x2: 9, y2: 8 },
      { kind: 'line', x1: 15, y1: 8, x2: 24, y2: 8 },
      { kind: 'line', x1: 12, y1: 0, x2: 12, y2: 6 },
      { kind: 'circle', cx: 12, cy: 8, r: 2 },
    ],
    displayName: 'Shuttle Valve (Pneumatic OR)',
    category: 'flow_pressure_logic',
    domain: 'pneumatic',
    description: 'Pneumatic OR logic shuttle valve passing max(1, 1_2) to port 2 (FluidSIM 4.5 PVS3).',
    keywords: ['shuttle', 'or', 'logic', 'pvs3', 'sf2'],
    parameters: [],
    layoutLayer: 3,
  },
  {
    catalogType: 'quick_exhaust_valve',
    fluidsimClass: 'PVS2',
    symSource: 'sym/pneu/valve/sfcvalve/sf3.ct',
    verified: true,
    sizeMm: { width: 23.7, height: 12 },
    gdiFlags: 133128,
    usesDxfSym: false,
    nativeSymGateCount: 2,
    gates: [
      { gateIndex: 1, portName: '1', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 0, y: 8 }, normal: 'W' },
      { gateIndex: 2, portName: '2', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 10, y: 0 }, normal: 'N' },
      { gateIndex: 3, portName: '3', connClass: 'PConnection', domain: 'pneumatic', role: 'exhaust', required: false, offsetMm: { x: 10, y: 12 }, normal: 'S' },
    ],
    defaultSolverProps: [' S NN_FLOW_FEST B T', ' S NN_FLOW F 300'],
    symPrimitives: [
      { kind: 'rect', x1: 3, y1: 2, x2: 20.7, y2: 10 },
      { kind: 'line', x1: 0, y1: 8, x2: 10, y2: 8 },
      { kind: 'line', x1: 10, y1: 0, x2: 10, y2: 12 },
      { kind: 'poly', points: [{ x: 8, y: 4 }, { x: 12, y: 4 }, { x: 10, y: 8 }] },
    ],
    displayName: 'Quick Exhaust Valve',
    category: 'flow_pressure_logic',
    domain: 'pneumatic',
    description: 'High-flow quick exhaust valve venting port 2 directly to port 3 (FluidSIM 4.5 PVS2).',
    keywords: ['quick exhaust', 'fast exhaust', 'pvs2', 'sf3'],
    parameters: [],
    layoutLayer: 1,
  },
  {
    catalogType: 'time_delay_valve',
    fluidsimClass: 'TimerClosedP',
    symSource: 'sym/pneu/valve/sfcvalve/t1p.ct',
    verified: true,
    sizeMm: { width: 28, height: 12 },
    gdiFlags: 30723,
    usesDxfSym: true,
    usesDxfSym2: true,
    nativeSymGateCount: 3,
    gates: [
      { gateIndex: 1, portName: '1', connClass: 'PConnection', domain: 'pneumatic', role: 'supply', required: true, offsetMm: { x: 18, y: 12 }, normal: 'S' },
      { gateIndex: 2, portName: '2', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 18, y: 0 }, normal: 'N' },
      { gateIndex: 3, portName: '3', connClass: 'PConnection', domain: 'pneumatic', role: 'exhaust', required: false, offsetMm: { x: 22, y: 10 }, normal: 'S' },
      { gateIndex: 4, portName: '12', connClass: 'PConnection', domain: 'pneumatic', role: 'pilot', required: false, offsetMm: { x: 0, y: 8 }, normal: 'W' },
    ],
    defaultSolverProps: [' S NN_FLOW_FEST B T', ' S NN_FLOW F 50'],
    symPrimitives: [
      { kind: 'rect', x1: 2, y1: 1, x2: 27, y2: 11 },
      { kind: 'rect', x1: 12, y1: 2, x2: 25, y2: 10 },
      { kind: 'circle', cx: 7, cy: 8, r: 2.2 },
      { kind: 'line', x1: 0, y1: 8, x2: 4.8, y2: 8 },
    ],
    symPrimitives2: [
      { kind: 'line', x1: 18, y1: 2, x2: 18, y2: 10 },
    ],
    displayName: 'Pneumatic Time-Delay Valve',
    category: 'flow_pressure_logic',
    domain: 'pneumatic',
    description: 'Pneumatic on-delay timer valve (FluidSIM 4.5 TimerClosedP).',
    keywords: ['timer', 'delay', 'time delay', 'dwell', 'timerclosedp'],
    parameters: [
      { key: 'delayMs', type: 'number', defaultValue: 1000, unit: 'ms', min: 50, max: 60000, description: 'Delay duration before switching' },
      { key: 'normalState', type: 'enum', defaultValue: 'NC', enumValues: ['NC', 'NO'], description: 'Normal resting state' },
    ],
    layoutLayer: 3,
  },
  {
    catalogType: 'pressure_regulator',
    fluidsimClass: 'PressureReducingValve3WaysAdjustableP',
    symSource: 'sym/pneu/valve/pcvalve/psf8.ct',
    verified: true,
    sizeMm: { width: 18, height: 14 },
    gdiFlags: 51203,
    usesDxfSym: true,
    usesDxfSym2: true,
    gates: [
      { gateIndex: 1, portName: '1', connClass: 'PConnection', domain: 'pneumatic', role: 'supply', required: true, offsetMm: { x: 6, y: 0 }, normal: 'N' },
      { gateIndex: 2, portName: '2', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 6, y: 14 }, normal: 'S' },
    ],
    defaultSolverProps: [' S NN_FLOW_FEST B T', ' S NN_FLOW F 300', ' S PNOM_FEST B T', ' S PNOM F 4'],
    symPrimitives: [
      { kind: 'rect', x1: 2, y1: 2, x2: 14, y2: 12 },
      { kind: 'line', x1: 6, y1: 0, x2: 6, y2: 14 },
    ],
    symPrimitives2: [
      { kind: 'poly', points: [{ x: 6, y: 11 }, { x: 4.5, y: 8.5 }, { x: 7.5, y: 8.5 }], fill: true },
      { kind: 'line', x1: 14, y1: 9, x2: 17, y2: 5 },
    ],
    displayName: 'Adjustable Pressure Regulator',
    category: 'flow_pressure_logic',
    domain: 'pneumatic',
    description: '3-way adjustable pressure reducing valve (FluidSIM 4.5 PressureReducingValve3WaysAdjustableP).',
    keywords: ['regulator', 'pressure reducing', 'reducer'],
    parameters: [
      { key: 'setPressureBar', type: 'number', defaultValue: 4.0, unit: 'bar', min: 0.2, max: 10, description: 'Regulated outlet pressure' },
    ],
    layoutLayer: 3,
  },
  {
    catalogType: 'pressure_sequence_valve',
    fluidsimClass: 'PressureCompensatorCloserAdjustableP',
    symSource: 'sym/pneu/valve/pcvalve/ppc.ct',
    verified: true,
    sizeMm: { width: 20, height: 14 },
    gdiFlags: 604168,
    usesDxfSym: true,
    usesDxfSym2: true,
    gates: [
      { gateIndex: 1, portName: '2', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 8, y: 0 }, normal: 'N' },
      { gateIndex: 2, portName: '1', connClass: 'PConnection', domain: 'pneumatic', role: 'supply', required: true, offsetMm: { x: 8, y: 14 }, normal: 'S' },
      { gateIndex: 3, portName: '3', connClass: 'PConnection', domain: 'pneumatic', role: 'exhaust', required: false, offsetMm: { x: 0, y: 8 }, normal: 'W' },
      { gateIndex: 4, portName: '12', connClass: 'PConnection', domain: 'pneumatic', role: 'pilot', required: true, offsetMm: { x: 20, y: 10 }, normal: 'E' },
    ],
    defaultSolverProps: [' S NN_FLOW_FEST B T', ' S NN_FLOW F 300', ' S PNOM_FEST B T', ' S PNOM F 4'],
    symPrimitives: [
      { kind: 'rect', x1: 3, y1: 2, x2: 17, y2: 12 },
      { kind: 'line', x1: 0, y1: 8, x2: 3, y2: 8 },
      { kind: 'line', x1: 17, y1: 10, x2: 20, y2: 10 },
      { kind: 'line', x1: 8, y1: 0, x2: 8, y2: 14 },
    ],
    symPrimitives2: [
      { kind: 'line', x1: 8, y1: 3, x2: 8, y2: 11 },
      { kind: 'poly', points: [{ x: 8, y: 3 }, { x: 6.8, y: 5 }, { x: 9.2, y: 5 }], fill: true },
    ],
    displayName: 'Pressure Sequence Valve',
    category: 'flow_pressure_logic',
    domain: 'pneumatic',
    description: 'Switches output port 2 when pilot pressure on port 12 exceeds thresholdBar (FluidSIM 4.5 PressureCompensatorCloserAdjustableP).',
    keywords: ['pressure sequence', 'threshold', 'sequence'],
    parameters: [
      { key: 'thresholdBar', type: 'number', defaultValue: 4.0, unit: 'bar', min: 0.5, max: 12, description: 'Switching threshold pressure' },
    ],
    layoutLayer: 3,
  },
  {
    catalogType: 'pressure_relief_valve',
    fluidsimClass: 'DRV2_pneu',
    symSource: 'sym/pneu/valve/pcvalve/sf8.ct',
    verified: true,
    sizeMm: { width: 18, height: 16 },
    gdiFlags: 3,
    usesDxfSym: true,
    usesDxfSym2: true,
    gates: [
      { gateIndex: 1, portName: '1', connClass: 'PConnection', domain: 'pneumatic', role: 'working', required: true, offsetMm: { x: 6, y: 0 }, normal: 'N' },
      { gateIndex: 2, portName: '3', connClass: 'PConnection', domain: 'pneumatic', role: 'exhaust', required: false, offsetMm: { x: 6, y: 16 }, normal: 'S' },
    ],
    defaultSolverProps: [' S NN_FLOW_FEST B T', ' S NN_FLOW F 300', ' S P_SOLL_FEST B T', ' S P_SOLL F 4'],
    symPrimitives: [
      { kind: 'rect', x1: 2, y1: 2, x2: 14, y2: 14 },
      { kind: 'line', x1: 6, y1: 0, x2: 6, y2: 16 },
    ],
    symPrimitives2: [
      { kind: 'line', x1: 6, y1: 4, x2: 6, y2: 12 },
      { kind: 'poly', points: [{ x: 6, y: 4 }, { x: 4.8, y: 6 }, { x: 7.2, y: 6 }], fill: true },
    ],
    displayName: 'Pressure Relief Valve',
    category: 'flow_pressure_logic',
    domain: 'pneumatic',
    description: 'Safety pressure relief valve venting above reliefPressureBar (FluidSIM 4.5 DRV2_pneu).',
    keywords: ['relief', 'safety valve', 'overpressure', 'drv2_pneu'],
    parameters: [
      { key: 'reliefPressureBar', type: 'number', defaultValue: 6.5, unit: 'bar', min: 0.5, max: 15, description: 'Opening relief pressure' },
    ],
    layoutLayer: 3,
  },

  // =========================================================================
  // 5. VACUUM & MEASURING
  // =========================================================================
  {
    catalogType: 'vacuum_suction_nozzle',
    fluidsimClass: 'PAV1',
    symSource: 'sym/pneu/actuator/a5.ct',
    verified: true,
    sizeMm: { width: 20, height: 10 },
    gdiFlags: 4495368,
    usesDxfSym: false,
    nativeSymGateCount: 2,
    gates: [
      { gateIndex: 1, portName: '1', connClass: 'PConnection', domain: 'pneumatic', role: 'supply', required: true, offsetMm: { x: 0, y: 4 }, normal: 'W' },
      { gateIndex: 2, portName: '1v', connClass: 'PConnection', domain: 'pneumatic', role: 'vacuum', required: true, offsetMm: { x: 8, y: 10 }, normal: 'S' },
      { gateIndex: 3, portName: '3', connClass: 'PConnection', domain: 'pneumatic', role: 'exhaust', required: false, offsetMm: { x: 20, y: 4 }, normal: 'E' },
    ],
    defaultSolverProps: [
      ' F con_descr1 x_offset I -4',
      ' F con_descr1 y_offset I -9',
      ' F con_descr2 x_offset I 11',
      ' F con_descr2 y_offset I 4',
    ],
    symPrimitives: [
      { kind: 'rect', x1: 2, y1: 1.5, x2: 18, y2: 8.5 },
      { kind: 'line', x1: 0, y1: 4, x2: 20, y2: 4 },
      { kind: 'line', x1: 8, y1: 4, x2: 8, y2: 10 },
      { kind: 'poly', points: [{ x: 5, y: 2.5 }, { x: 8, y: 4 }, { x: 5, y: 5.5 }] },
      { kind: 'poly', points: [{ x: 13, y: 2.5 }, { x: 10, y: 4 }, { x: 13, y: 5.5 }] },
    ],
    displayName: 'Vacuum Suction Nozzle (Venturi Ejector)',
    category: 'vacuum',
    domain: 'pneumatic',
    description: 'Venturi vacuum generator producing negative pressure on port 1v (FluidSIM 4.5 PAV1).',
    keywords: ['vacuum', 'venturi', 'ejector', 'suction nozzle', 'pav1'],
    parameters: [
      { key: 'vacuumBar', type: 'number', defaultValue: -0.7, unit: 'bar', min: -0.95, max: -0.1, description: 'Generated vacuum pressure' },
      { key: 'minSupplyBar', type: 'number', defaultValue: 3.0, unit: 'bar', min: 1.0, max: 8.0, description: 'Minimum supply pressure for vacuum' },
    ],
    layoutLayer: 1,
  },
  {
    catalogType: 'vacuum_sucker',
    fluidsimClass: 'PAV1S',
    symSource: 'sym/pneu/actuator/a6.ct',
    verified: true,
    sizeMm: { width: 8, height: 7 },
    gdiFlags: 4894728,
    usesDxfSym: false,
    gates: [
      { gateIndex: 1, portName: '1v', connClass: 'PConnection', domain: 'pneumatic', role: 'vacuum', required: true, offsetMm: { x: 4, y: 0 }, normal: 'N' },
    ],
    defaultSolverProps: [],
    symPrimitives: [
      { kind: 'line', x1: 4, y1: 0, x2: 4, y2: 3 },
      { kind: 'arc', cx: 4, cy: 5.5, r: 3.2, startDeg: 20, endDeg: 160 },
      { kind: 'line', x1: 1, y1: 4.5, x2: 7, y2: 4.5 },
    ],
    displayName: 'Vacuum Suction Cup / Sucker',
    category: 'vacuum',
    domain: 'pneumatic',
    description: 'Vacuum gripper suction cup actuated by negative pressure on port 1v (FluidSIM 4.5 PAV1S).',
    keywords: ['vacuum', 'sucker', 'suction cup', 'gripper', 'pav1s'],
    parameters: [
      { key: 'gripThresholdBar', type: 'number', defaultValue: -0.3, unit: 'bar', min: -0.95, max: -0.05, description: 'Vacuum threshold for workpiece grip' },
    ],
    layoutLayer: 0,
  },
  {
    catalogType: 'pressure_switch_differential',
    fluidsimClass: 'PSW1',
    symSource: 'sym/pneu/sensor/ps1.ct',
    verified: true,
    sizeMm: { width: 17, height: 8 },
    gdiFlags: 2938888,
    usesDxfSym: false,
    nativeSymGateCount: 1,
    gates: [
      { gateIndex: 1, portName: 'P1', connClass: 'PConnection', domain: 'pneumatic', role: 'signal', required: true, offsetMm: { x: 0, y: 4 }, normal: 'W' },
      { gateIndex: 2, portName: 'P2', connClass: 'PConnection', domain: 'pneumatic', role: 'signal', required: false, offsetMm: { x: 17, y: 4 }, normal: 'E' },
    ],
    defaultSolverProps: [' S P_SOLL_FEST B T', ' S P_SOLL F 3'],
    symPrimitives: [
      { kind: 'rect', x1: 3, y1: 1, x2: 14, y2: 7 },
      { kind: 'line', x1: 0, y1: 4, x2: 3, y2: 4 },
      { kind: 'line', x1: 14, y1: 4, x2: 17, y2: 4 },
      { kind: 'line', x1: 6, y1: 5.5, x2: 11, y2: 2.5 },
    ],
    displayName: 'Vacuum / Differential Pressure Switch (PSW1)',
    category: 'measuring',
    domain: 'hybrid',
    description: 'Adjustable vacuum/pressure switch (FluidSIM 4.5 PSW1).',
    keywords: ['pressure switch', 'vacuum switch', 'differential', 'psw1', 'sensor'],
    parameters: [
      { key: 'pressureBar', type: 'number', defaultValue: -0.5, unit: 'bar', min: -1.0, max: 12.0, description: 'Switching setpoint pressure' },
      { key: 'hysteresisBar', type: 'number', defaultValue: 0.05, unit: 'bar', min: 0, max: 2, description: 'Switching hysteresis band' },
      { key: 'triggerMode', type: 'enum', defaultValue: 'auto', enumValues: ['auto', 'above', 'below'], description: 'Trigger above or below threshold' },
    ],
    layoutLayer: 1,
  },
  {
    catalogType: 'pressure_switch_pew',
    fluidsimClass: 'PEW',
    symSource: 'sym/pneu/sensor/ps2.ct',
    verified: true,
    sizeMm: { width: 20, height: 10.62 },
    gdiFlags: 161288,
    usesDxfSym: false,
    gates: [
      { gateIndex: 1, portName: 'P1', connClass: 'PConnection', domain: 'pneumatic', role: 'signal', required: false, offsetMm: { x: 20, y: 7.5 }, normal: 'E' },
      { gateIndex: 2, portName: 'P2', connClass: 'PConnection', domain: 'pneumatic', role: 'signal', required: false, offsetMm: { x: 0, y: 3.5 }, normal: 'W' },
    ],
    defaultSolverProps: [' S P_SOLL_FEST B T', ' S P_SOLL F 3'],
    symPrimitives: [
      { kind: 'rect', x1: 3, y1: 1.5, x2: 17, y2: 9.2 },
      { kind: 'line', x1: 0, y1: 3.5, x2: 3, y2: 3.5 },
      { kind: 'line', x1: 17, y1: 7.5, x2: 20, y2: 7.5 },
      { kind: 'line', x1: 6, y1: 7.5, x2: 14, y2: 3.2 },
    ],
    displayName: 'Pneumatic-Electrical Pressure Converter (PEW)',
    category: 'measuring',
    domain: 'hybrid',
    description: 'Differential pneumatic-to-electrical pressure switch (FluidSIM 4.5 PEW, ps2.ct).',
    keywords: ['pew', 'pressure switch', 'converter', 'differential', 'sensor'],
    parameters: [
      { key: 'pressureBar', type: 'number', defaultValue: 3.0, unit: 'bar', min: -1.0, max: 12.0, description: 'Switching setpoint pressure' },
      { key: 'hysteresisBar', type: 'number', defaultValue: 0.05, unit: 'bar', min: 0, max: 2, description: 'Switching hysteresis band' },
      { key: 'triggerMode', type: 'enum', defaultValue: 'auto', enumValues: ['auto', 'above', 'below'], description: 'Trigger above or below threshold' },
    ],
    layoutLayer: 1,
  },
  {
    catalogType: 'pressure_gauge',
    fluidsimClass: 'PressureIndicatorP',
    symSource: 'sym/pneu/sensor/pmea4.ct',
    verified: true,
    sizeMm: { width: 6, height: 8 },
    gdiFlags: 25603,
    usesDxfSym: true,
    gates: [
      { gateIndex: 1, portName: '1', connClass: 'PConnection', domain: 'pneumatic', role: 'signal', required: true, offsetMm: { x: 3, y: 8 }, normal: 'S' },
    ],
    defaultSolverProps: [],
    symPrimitives: [
      { kind: 'circle', cx: 3, cy: 3.2, r: 2.8 },
      { kind: 'line', x1: 3, y1: 3.2, x2: 4.8, y2: 1.8 },
      { kind: 'line', x1: 3, y1: 6, x2: 3, y2: 8 },
    ],
    displayName: 'Pneumatic Pressure Gauge (Manometer)',
    category: 'measuring',
    domain: 'pneumatic',
    description: 'Visual pneumatic pressure indicator / manometer (FluidSIM 4.5 PressureIndicatorP).',
    keywords: ['gauge', 'manometer', 'indicator', 'pressure', 'pressureindicatorp'],
    parameters: [
      { key: 'minBar', type: 'number', defaultValue: -1, unit: 'bar', min: -1, max: 0, description: 'Scale minimum' },
      { key: 'maxBar', type: 'number', defaultValue: 10, unit: 'bar', min: 1, max: 20, description: 'Scale maximum' },
    ],
    layoutLayer: 1,
  },

  // =========================================================================
  // 6. ELECTRICAL 24V / 0V LADDER COMPONENTS
  // =========================================================================
  {
    catalogType: 'power_24v',
    fluidsimClass: 'pol2',
    symSource: 'sym/electr/supply/es2.ct',
    verified: true,
    sizeMm: { width: 6, height: 4 },
    gdiFlags: 194568,
    usesDxfSym: false,
    gates: [
      { gateIndex: 1, portName: 'OUT', connClass: 'EConnection', domain: 'electrical', role: 'power_pos', required: true, offsetMm: { x: 6, y: 2 }, normal: 'E' },
    ],
    defaultSolverProps: [' F con_descr1 x_offset I 0', ' F con_descr1 y_offset I 0'],
    symPrimitives: [
      { kind: 'line', x1: 1, y1: 1.5, x2: 5, y2: 1.5 },
      { kind: 'line', x1: 3, y1: 1.5, x2: 6, y2: 2 },
    ],
    displayName: '+24V DC Power Supply Rail',
    category: 'electrical_power',
    domain: 'electrical',
    description: '24V DC positive control rail (FluidSIM 4.5 pol2).',
    keywords: ['24v', 'power', 'rail', 'vcc', 'supply', 'pol2'],
    parameters: [
      { key: 'voltageV', type: 'number', defaultValue: 24, unit: 'V', min: 5, max: 48, description: 'DC supply voltage' },
    ],
    layoutLayer: 10,
  },
  {
    catalogType: 'power_0v',
    fluidsimClass: 'pol1',
    symSource: 'sym/electr/supply/es1.ct',
    verified: true,
    sizeMm: { width: 6, height: 4 },
    gdiFlags: 71688,
    usesDxfSym: false,
    gates: [
      { gateIndex: 1, portName: 'IN', connClass: 'EConnection', domain: 'electrical', role: 'power_neg', required: true, offsetMm: { x: 6, y: 2 }, normal: 'E' },
    ],
    defaultSolverProps: [' F con_descr1 x_offset I 0', ' F con_descr1 y_offset I 0'],
    symPrimitives: [
      { kind: 'line', x1: 1, y1: 2.5, x2: 5, y2: 2.5 },
      { kind: 'line', x1: 3, y1: 2.5, x2: 6, y2: 2 },
    ],
    displayName: '0V DC Return Rail',
    category: 'electrical_power',
    domain: 'electrical',
    description: '0V DC ground/return rail (FluidSIM 4.5 pol1).',
    keywords: ['0v', 'gnd', 'ground', 'return', 'rail', 'pol1'],
    parameters: [],
    layoutLayer: 14,
  },
  {
    catalogType: 'electrical_junction',
    fluidsimClass: 'ETriconnection',
    symSource: 'builtin:ETriconnection',
    verified: true,
    sizeMm: { width: 4, height: 4 },
    gdiFlags: 4321283,
    usesDxfSym: false,
    nativeSymGateCount: 3,
    gates: [
      { gateIndex: 1, portName: '1', connClass: 'EConnection', domain: 'electrical', role: 'signal', required: true, offsetMm: { x: 0, y: 2 }, normal: 'W' },
      { gateIndex: 2, portName: '2', connClass: 'EConnection', domain: 'electrical', role: 'signal', required: true, offsetMm: { x: 4, y: 2 }, normal: 'E' },
      { gateIndex: 3, portName: '3', connClass: 'EConnection', domain: 'electrical', role: 'signal', required: false, offsetMm: { x: 2, y: 4 }, normal: 'S' },
      { gateIndex: 4, portName: '4', connClass: 'EConnection', domain: 'electrical', role: 'signal', required: false, offsetMm: { x: 2, y: 0 }, normal: 'N' },
    ],
    defaultSolverProps: [
      ' F con_descr1 x_offset I 0',
      ' F con_descr1 y_offset I 0',
      ' F con_descr2 x_offset I 0',
      ' F con_descr2 y_offset I 0',
      ' F con_descr3 x_offset I 0',
      ' F con_descr3 y_offset I 0',
    ],
    symPrimitives: [{ kind: 'circle', cx: 2, cy: 2, r: 0.8, fill: true }],
    displayName: 'Electrical T-Junction',
    category: 'electrical_power',
    domain: 'electrical',
    description: 'FluidSIM 4.5 3-gate electrical T-junction (ETriconnection; prefer named nets[] in IR v3).',
    keywords: ['junction', 'node', 'tee', 'etriconnection'],
    parameters: [],
    layoutLayer: 12,
  },
  {
    catalogType: 'pushbutton_no',
    fluidsimClass: 'E_S011',
    symSource: 'sym/electr/switch/Manually/ms4.ct',
    verified: true,
    sizeMm: { width: 5, height: 10 },
    gdiFlags: 547848,
    usesDxfSym: false,
    gates: [
      { gateIndex: 1, portName: '13', connClass: 'EConnection', domain: 'electrical', role: 'contact_in', required: true, offsetMm: { x: 5, y: 0 }, normal: 'N' },
      { gateIndex: 2, portName: '14', connClass: 'EConnection', domain: 'electrical', role: 'contact_out', required: true, offsetMm: { x: 5, y: 10 }, normal: 'S' },
    ],
    defaultSolverProps: [],
    symPrimitives: [
      { kind: 'line', x1: 2.5, y1: 0, x2: 2.5, y2: 3 },
      { kind: 'line', x1: 2.5, y1: 7, x2: 2.5, y2: 10 },
      { kind: 'line', x1: 0.8, y1: 3, x2: 2.5, y2: 7 },
    ],
    displayName: 'Pushbutton Switch (NO)',
    category: 'electrical_switch',
    domain: 'electrical',
    description: 'Normally-open electrical pushbutton or detent switch (FluidSIM 4.5 E_S011).',
    keywords: ['pushbutton', 'start', 'switch', 'no', 'e_s011'],
    parameters: [
      { key: 'detent', type: 'boolean', defaultValue: false, description: 'Latching detent toggle switch when true' },
    ],
    layoutLayer: 11,
  },
  {
    catalogType: 'pushbutton_nc',
    fluidsimClass: 'E_S012',
    symSource: 'sym/electr/switch/Manually/ms5.ct',
    verified: true,
    sizeMm: { width: 6.5, height: 10 },
    gdiFlags: 604168,
    usesDxfSym: false,
    gates: [
      { gateIndex: 1, portName: '11', connClass: 'EConnection', domain: 'electrical', role: 'contact_in', required: true, offsetMm: { x: 4, y: 0 }, normal: 'N' },
      { gateIndex: 2, portName: '12', connClass: 'EConnection', domain: 'electrical', role: 'contact_out', required: true, offsetMm: { x: 4, y: 10 }, normal: 'S' },
    ],
    defaultSolverProps: [],
    symPrimitives: [
      { kind: 'line', x1: 3.25, y1: 0, x2: 3.25, y2: 3 },
      { kind: 'line', x1: 3.25, y1: 7, x2: 3.25, y2: 10 },
      { kind: 'line', x1: 3.25, y1: 3, x2: 5.2, y2: 3 },
      { kind: 'line', x1: 4.5, y1: 3, x2: 3.25, y2: 7 },
    ],
    displayName: 'Pushbutton Switch (NC / Stop / E-Stop)',
    category: 'electrical_switch',
    domain: 'electrical',
    description: 'Normally-closed electrical stop or emergency-stop switch (FluidSIM 4.5 E_S012).',
    keywords: ['pushbutton', 'stop', 'estop', 'nc', 'e_s012'],
    parameters: [
      { key: 'detent', type: 'boolean', defaultValue: false, description: 'Latching detent emergency stop when true' },
    ],
    layoutLayer: 11,
  },
  {
    catalogType: 'limit_switch_no',
    fluidsimClass: 'E_S001',
    symSource: 'sym/electr/switch/General/gs2.ct',
    verified: true,
    sizeMm: { width: 4, height: 10 },
    gdiFlags: 460808,
    usesDxfSym: false,
    gates: [
      { gateIndex: 1, portName: '13', connClass: 'EConnection', domain: 'electrical', role: 'contact_in', required: true, offsetMm: { x: 3.33, y: 0 }, normal: 'N' },
      { gateIndex: 2, portName: '14', connClass: 'EConnection', domain: 'electrical', role: 'contact_out', required: true, offsetMm: { x: 3.33, y: 10 }, normal: 'S' },
    ],
    defaultSolverProps: [' S SWITCH_TYPE I 1'],
    symPrimitives: [
      { kind: 'line', x1: 2, y1: 0, x2: 2, y2: 3 },
      { kind: 'line', x1: 2, y1: 7, x2: 2, y2: 10 },
      { kind: 'line', x1: 0.5, y1: 3, x2: 2, y2: 7 },
    ],
    displayName: 'Limit Switch (NO)',
    category: 'electrical_switch',
    domain: 'electrical',
    description: 'Normally-open mechanical limit switch bound to a cylinder distanceRule marker (FluidSIM 4.5 E_S001).',
    keywords: ['limit switch', 'sensor', 'roller', 'no', 'distance rule'],
    parameters: [],
    layoutLayer: 11,
  },
  {
    catalogType: 'limit_switch_nc',
    fluidsimClass: 'E_S002',
    symSource: 'sym/electr/switch/General/gs1.ct',
    verified: true,
    sizeMm: { width: 4, height: 10 },
    gdiFlags: 499208,
    usesDxfSym: false,
    gates: [
      { gateIndex: 1, portName: '11', connClass: 'EConnection', domain: 'electrical', role: 'contact_in', required: true, offsetMm: { x: 1.5, y: 0 }, normal: 'N' },
      { gateIndex: 2, portName: '12', connClass: 'EConnection', domain: 'electrical', role: 'contact_out', required: true, offsetMm: { x: 1.5, y: 10 }, normal: 'S' },
    ],
    defaultSolverProps: [' S SWITCH_TYPE I 1'],
    symPrimitives: [
      { kind: 'line', x1: 2, y1: 0, x2: 2, y2: 3 },
      { kind: 'line', x1: 2, y1: 7, x2: 2, y2: 10 },
      { kind: 'line', x1: 3.5, y1: 3, x2: 2, y2: 7 },
    ],
    displayName: 'Limit Switch (NC)',
    category: 'electrical_switch',
    domain: 'electrical',
    description: 'Normally-closed mechanical limit switch bound to a cylinder distanceRule marker (FluidSIM 4.5 E_S002).',
    keywords: ['limit switch', 'sensor', 'nc', 'distance rule'],
    parameters: [],
    layoutLayer: 11,
  },
  {
    catalogType: 'proximity_switch_magnetic',
    fluidsimClass: 'E_B001',
    symSource: 'sym/electr/switch/Proximit/px4.ct',
    verified: true,
    sizeMm: { width: 16.2, height: 16 },
    gdiFlags: 501773,
    usesDxfSym: false,
    nativeSymGateCount: 3,
    gates: [
      { gateIndex: 1, portName: '13', connClass: 'EConnection', domain: 'electrical', role: 'contact_in', required: true, offsetMm: { x: 6, y: 0 }, normal: 'N' },
      { gateIndex: 2, portName: '14', connClass: 'EConnection', domain: 'electrical', role: 'contact_out', required: true, offsetMm: { x: 6, y: 16 }, normal: 'S' },
      { gateIndex: 3, connClass: 'EConnection', domain: 'electrical', role: 'signal', required: false, offsetMm: { x: 16, y: 8 }, normal: 'E' },
    ],
    defaultSolverProps: [],
    symPrimitives: [
      { kind: 'poly', points: [{ x: 8, y: 2 }, { x: 14, y: 8 }, { x: 8, y: 14 }, { x: 2, y: 8 }] },
      { kind: 'line', x1: 6, y1: 0, x2: 6, y2: 3.5 },
      { kind: 'line', x1: 6, y1: 12.5, x2: 6, y2: 16 },
    ],
    displayName: 'Magnetic Proximity Switch (Reed)',
    category: 'electrical_switch',
    domain: 'electrical',
    description: 'Magnetic reed cylinder proximity sensor (FluidSIM 4.5 E_B001).',
    keywords: ['proximity', 'magnetic', 'reed', 'sensor', 'e_b001'],
    parameters: [
      { key: 'normalState', type: 'enum', defaultValue: 'NO', enumValues: ['NO', 'NC'], description: 'Normal switch state' },
    ],
    layoutLayer: 11,
  },
  {
    catalogType: 'relay_coil',
    fluidsimClass: 'E_K001',
    symSource: 'sym/electr/relay/re2.ct',
    verified: true,
    sizeMm: { width: 8, height: 10 },
    gdiFlags: 522253,
    usesDxfSym: false,
    gates: twoPortElecGates('A1', 'coil_in', 'A2', 'coil_out', 8, 10),
    defaultSolverProps: [],
    symPrimitives: [
      { kind: 'rect', x1: 1, y1: 2.5, x2: 7, y2: 7.5 },
      { kind: 'line', x1: 4, y1: 0, x2: 4, y2: 2.5 },
      { kind: 'line', x1: 4, y1: 7.5, x2: 4, y2: 10 },
    ],
    displayName: 'Control Relay Coil',
    category: 'electrical_relay',
    domain: 'electrical',
    description: '24V DC electromechanical relay coil K1..Kn (FluidSIM 4.5 E_K001).',
    keywords: ['relay', 'coil', 'k1', 'e_k001'],
    parameters: [],
    layoutLayer: 13,
  },
  {
    catalogType: 'relay_contact_no',
    fluidsimClass: 'E_S001',
    symSource: 'sym/electr/switch/General/gs2.ct',
    verified: true,
    sizeMm: { width: 4, height: 10 },
    gdiFlags: 460808,
    usesDxfSym: false,
    gates: [
      { gateIndex: 1, portName: '13', connClass: 'EConnection', domain: 'electrical', role: 'contact_in', required: true, offsetMm: { x: 3.33, y: 0 }, normal: 'N' },
      { gateIndex: 2, portName: '14', connClass: 'EConnection', domain: 'electrical', role: 'contact_out', required: true, offsetMm: { x: 3.33, y: 10 }, normal: 'S' },
    ],
    defaultSolverProps: [' S SWITCH_TYPE I 0'],
    symPrimitives: [
      { kind: 'line', x1: 2, y1: 0, x2: 2, y2: 3 },
      { kind: 'line', x1: 2, y1: 7, x2: 2, y2: 10 },
      { kind: 'line', x1: 0.5, y1: 3, x2: 2, y2: 7 },
    ],
    displayName: 'Relay Make Contact (NO)',
    category: 'electrical_relay',
    domain: 'electrical',
    description: 'Normally-open relay/timer/counter contact (FluidSIM 4.5 E_S001).',
    keywords: ['contact', 'make', 'no', 'relay'],
    parameters: [],
    layoutLayer: 12,
  },
  {
    catalogType: 'relay_contact_nc',
    fluidsimClass: 'E_S002',
    symSource: 'sym/electr/switch/General/gs1.ct',
    verified: true,
    sizeMm: { width: 4, height: 10 },
    gdiFlags: 499208,
    usesDxfSym: false,
    gates: [
      { gateIndex: 1, portName: '11', connClass: 'EConnection', domain: 'electrical', role: 'contact_in', required: true, offsetMm: { x: 1.5, y: 0 }, normal: 'N' },
      { gateIndex: 2, portName: '12', connClass: 'EConnection', domain: 'electrical', role: 'contact_out', required: true, offsetMm: { x: 1.5, y: 10 }, normal: 'S' },
    ],
    defaultSolverProps: [' S SWITCH_TYPE I 0'],
    symPrimitives: [
      { kind: 'line', x1: 2, y1: 0, x2: 2, y2: 3 },
      { kind: 'line', x1: 2, y1: 7, x2: 2, y2: 10 },
      { kind: 'line', x1: 3.5, y1: 3, x2: 2, y2: 7 },
    ],
    displayName: 'Relay Break Contact (NC)',
    category: 'electrical_relay',
    domain: 'electrical',
    description: 'Normally-closed relay/timer/counter contact (FluidSIM 4.5 E_S002).',
    keywords: ['contact', 'break', 'nc', 'relay'],
    parameters: [],
    layoutLayer: 12,
  },
  {
    catalogType: 'relay_contact_changeover',
    fluidsimClass: 'LWechsler',
    symSource: 'sym/electr/ladder/l6.ct',
    verified: true,
    sizeMm: { width: 11.67, height: 4.5 },
    gdiFlags: 12803,
    usesDxfSym: true,
    usesDxfSym2: true,
    nativeSymGateCount: 4,
    gates: [
      { gateIndex: 1, portName: '11', connClass: 'EConnection', domain: 'electrical', role: 'contact_com', required: true, offsetMm: { x: 0.83, y: 1.67 }, normal: 'W' },
      { gateIndex: 2, portName: '12', connClass: 'EConnection', domain: 'electrical', role: 'contact_nc', required: false, offsetMm: { x: 10.83, y: 1.67 }, normal: 'E' },
      { gateIndex: 3, portName: '14', connClass: 'EConnection', domain: 'electrical', role: 'contact_no', required: false, offsetMm: { x: 0.83, y: 3.67 }, normal: 'W' },
    ],
    defaultSolverProps: [],
    symPrimitives: [
      { kind: 'line', x1: 0.83, y1: 2.25, x2: 3.5, y2: 2.25 },
      { kind: 'line', x1: 8.5, y1: 1, x2: 10.83, y2: 1 },
      { kind: 'line', x1: 8.5, y1: 3.5, x2: 10.83, y2: 3.5 },
    ],
    symPrimitives2: [
      { kind: 'line', x1: 3.5, y1: 2.25, x2: 8.5, y2: 1 },
    ],
    displayName: 'Relay Changeover Contact (SPDT)',
    category: 'electrical_relay',
    domain: 'electrical',
    description: 'Changeover SPDT relay contact 11-12/14 (FluidSIM 4.5 LWechsler).',
    keywords: ['changeover', 'spdt', 'contact', 'lwechsler'],
    parameters: [],
    layoutLayer: 12,
  },
  {
    catalogType: 'timer_relay_on_delay',
    fluidsimClass: 'E_K008',
    symSource: 'sym/electr/relay/re4.ct',
    verified: true,
    sizeMm: { width: 12, height: 10 },
    gdiFlags: 634888,
    usesDxfSym: false,
    gates: [
      { gateIndex: 1, portName: 'A1', connClass: 'EConnection', domain: 'electrical', role: 'coil_in', required: true, offsetMm: { x: 8, y: 0 }, normal: 'N' },
      { gateIndex: 2, portName: 'A2', connClass: 'EConnection', domain: 'electrical', role: 'coil_out', required: true, offsetMm: { x: 8, y: 10 }, normal: 'S' },
    ],
    defaultSolverProps: [' S DELAY_TIME_FEST B T', ' S DELAY_TIME F 5'],
    symPrimitives: [
      { kind: 'rect', x1: 1, y1: 2.5, x2: 11, y2: 7.5 },
      { kind: 'line', x1: 4, y1: 2.5, x2: 1, y2: 7.5 },
      { kind: 'line', x1: 1, y1: 2.5, x2: 4, y2: 7.5 },
      { kind: 'line', x1: 6, y1: 0, x2: 6, y2: 2.5 },
      { kind: 'line', x1: 6, y1: 7.5, x2: 6, y2: 10 },
    ],
    displayName: 'On-Delay Timer Relay',
    category: 'electrical_relay',
    domain: 'electrical',
    description: 'Electrical on-delay timer relay coil (FluidSIM 4.5 E_K008).',
    keywords: ['timer', 'on delay', 'dwell', 'e_k008'],
    parameters: [
      { key: 'delayMs', type: 'number', defaultValue: 1000, unit: 'ms', min: 10, max: 60000, description: 'On-delay time in ms' },
    ],
    layoutLayer: 13,
  },
  {
    catalogType: 'timer_relay_off_delay',
    fluidsimClass: 'LRelaismagnet_abfver',
    symSource: 'sym/electr/ladder/l10.ct',
    verified: true,
    sizeMm: { width: 14, height: 5.6 },
    gdiFlags: 602118,
    usesDxfSym: true,
    gates: [
      { gateIndex: 1, portName: 'A1', connClass: 'EConnection', domain: 'electrical', role: 'coil_in', required: true, offsetMm: { x: 0, y: 2.8 }, normal: 'W' },
      { gateIndex: 2, portName: 'A2', connClass: 'EConnection', domain: 'electrical', role: 'coil_out', required: true, offsetMm: { x: 14, y: 2.8 }, normal: 'E' },
    ],
    defaultSolverProps: [' S DELAY_TIME_FEST B T', ' S DELAY_TIME F 5'],
    symPrimitives: [
      { kind: 'rect', x1: 3, y1: 0.5, x2: 11, y2: 5.1 },
      { kind: 'rect', x1: 3, y1: 0.5, x2: 5.5, y2: 5.1, fill: true },
      { kind: 'line', x1: 0, y1: 2.8, x2: 3, y2: 2.8 },
      { kind: 'line', x1: 11, y1: 2.8, x2: 14, y2: 2.8 },
    ],
    displayName: 'Off-Delay Timer Relay',
    category: 'electrical_relay',
    domain: 'electrical',
    description: 'Electrical off-delay timer relay coil (FluidSIM 4.5 LRelaismagnet_abfver).',
    keywords: ['timer', 'off delay', 'lrelaismagnet_abfver'],
    parameters: [
      { key: 'delayMs', type: 'number', defaultValue: 1000, unit: 'ms', min: 10, max: 60000, description: 'Off-delay time in ms' },
    ],
    layoutLayer: 13,
  },
  {
    catalogType: 'electrical_counter',
    fluidsimClass: 'E_P010',
    symSource: 'sym/electr/relay/re1.ct',
    verified: true,
    sizeMm: { width: 13.87, height: 10 },
    gdiFlags: 583688,
    usesDxfSym: false,
    gates: [
      { gateIndex: 1, portName: 'A1', connClass: 'EConnection', domain: 'electrical', role: 'coil_in', required: true, offsetMm: { x: 6, y: 0 }, normal: 'N' },
      { gateIndex: 2, portName: 'A2', connClass: 'EConnection', domain: 'electrical', role: 'coil_out', required: true, offsetMm: { x: 6, y: 10 }, normal: 'S' },
      { gateIndex: 3, portName: 'R1', connClass: 'EConnection', domain: 'electrical', role: 'coil_in', required: false, offsetMm: { x: 10, y: 0 }, normal: 'N' },
      { gateIndex: 4, portName: 'R2', connClass: 'EConnection', domain: 'electrical', role: 'coil_out', required: false, offsetMm: { x: 10, y: 10 }, normal: 'S' },
    ],
    defaultSolverProps: [' S J_FEST B T', ' S J F 5', ' S N_FEST B T', ' S N F 5'],
    symPrimitives: [
      { kind: 'rect', x1: 1, y1: 2, x2: 12.87, y2: 8 },
      { kind: 'line', x1: 4, y1: 0, x2: 4, y2: 2 },
      { kind: 'line', x1: 4, y1: 8, x2: 4, y2: 10 },
      { kind: 'line', x1: 10, y1: 0, x2: 10, y2: 2 },
      { kind: 'line', x1: 10, y1: 8, x2: 10, y2: 10 },
    ],
    displayName: 'Electrical Preset Counter',
    category: 'electrical_relay',
    domain: 'electrical',
    description: 'Electrical decrementing preset counter with reset coil (FluidSIM 4.5 E_P010).',
    keywords: ['counter', 'preset', 'cycle count', 'e_p010'],
    parameters: [
      { key: 'presetCount', type: 'number', defaultValue: 3, min: 1, max: 9999, description: 'Target count threshold' },
    ],
    layoutLayer: 13,
  },
  {
    catalogType: 'valve_solenoid',
    fluidsimClass: 'E_Y001',
    symSource: 'sym/electr/relay/mi1.ct',
    verified: true,
    sizeMm: { width: 13, height: 10 },
    gdiFlags: 522248,
    usesDxfSym: false,
    gates: [
      { gateIndex: 1, portName: 'A1', connClass: 'EConnection', domain: 'electrical', role: 'coil_in', required: true, offsetMm: { x: 4, y: 0 }, normal: 'N' },
      { gateIndex: 2, portName: 'A2', connClass: 'EConnection', domain: 'electrical', role: 'coil_out', required: true, offsetMm: { x: 4, y: 10 }, normal: 'S' },
    ],
    defaultSolverProps: [],
    symPrimitives: [
      { kind: 'rect', x1: 2.5, y1: 2.5, x2: 10.5, y2: 7.5 },
      { kind: 'line', x1: 2.5, y1: 7.5, x2: 10.5, y2: 2.5 },
      { kind: 'line', x1: 6.5, y1: 0, x2: 6.5, y2: 2.5 },
      { kind: 'line', x1: 6.5, y1: 7.5, x2: 6.5, y2: 10 },
    ],
    displayName: 'Valve Solenoid Coil',
    category: 'electrical_actuator',
    domain: 'electrical',
    description: '24V DC valve solenoid actuator coil bound by label to a directional valve (FluidSIM 4.5 E_Y001).',
    keywords: ['solenoid', 'coil', 'y1', 'valve', 'e_y001'],
    parameters: [],
    layoutLayer: 13,
  },
  {
    catalogType: 'indicator_lamp',
    fluidsimClass: 'lampe',
    symSource: 'sym/electr/sensor/si1.ct',
    verified: true,
    sizeMm: { width: 4, height: 10 },
    gdiFlags: 512008,
    usesDxfSym: false,
    gates: twoPortElecGates('X1', 'coil_in', 'X2', 'coil_out', 4, 10),
    defaultSolverProps: [
      ' F con_descr1 x_offset I 0',
      ' F con_descr1 y_offset I 0',
      ' F con_descr2 x_offset I 0',
      ' F con_descr2 y_offset I 0',
    ],
    symPrimitives: [
      { kind: 'circle', cx: 2, cy: 5, r: 2 },
      { kind: 'line', x1: 0.6, y1: 3.6, x2: 3.4, y2: 6.4 },
      { kind: 'line', x1: 3.4, y1: 3.6, x2: 0.6, y2: 6.4 },
      { kind: 'line', x1: 2, y1: 0, x2: 2, y2: 3 },
      { kind: 'line', x1: 2, y1: 7, x2: 2, y2: 10 },
    ],
    displayName: 'Indicator Lamp',
    category: 'electrical_actuator',
    domain: 'electrical',
    description: '24V DC status indicator lamp (FluidSIM 4.5 lampe).',
    keywords: ['lamp', 'light', 'indicator', 'pilot light', 'lampe'],
    parameters: [
      { key: 'color', type: 'enum', defaultValue: 'green', enumValues: ['green', 'red', 'yellow', 'blue', 'white'], description: 'Lamp lens color' },
    ],
    layoutLayer: 13,
  },
];

// =========================================================================
// DERIVED EXPORTS (Prototypes + Catalog + Lookups + Integrity Audit)
// =========================================================================

const ALL_REGISTRY_ENTRIES: readonly RegistryComponentEntry[] = [
  ...REGISTRY_ENTRIES,
  ...(GENERATED_LIBRARY_ENTRIES as unknown as readonly RegistryComponentEntry[]),
];

const REGISTRY_BY_TYPE: Record<string, RegistryComponentEntry> = createNullProtoRecord();
const PROTOTYPES_BY_TYPE: Record<string, FluidSim45Prototype> = createNullProtoRecord();

for (const entry of ALL_REGISTRY_ENTRIES) {
  const native = NATIVE_DXF_SYMBOLS[entry.catalogType];
  const merged: RegistryComponentEntry = native
    ? {
        ...entry,
        nativeSymLines1: native.sym1,
        ...(native.sym2 ? { nativeSymLines2: native.sym2 } : {}),
      }
    : entry;
  REGISTRY_BY_TYPE[entry.catalogType] = merged;
  PROTOTYPES_BY_TYPE[entry.catalogType] = merged;
}

export const FLUIDSIM45_PROTOTYPES: Readonly<Record<string, FluidSim45Prototype>> = PROTOTYPES_BY_TYPE;

export const DXF_SYMBOL_REQUIRED_CLASSES: ReadonlySet<string> = new Set(
  ALL_REGISTRY_ENTRIES.filter((e) => e.usesDxfSym).map((e) => e.fluidsimClass),
);

export const PNEUMATICS_45_CATALOG: readonly CatalogComponentDef[] = ALL_REGISTRY_ENTRIES.map((entry) => {
  const ports: PortDefinition[] = entry.gates
    .filter((g): g is typeof g & { portName: string } => Boolean(g.portName))
    .map((g) => ({
      name: g.portName,
      domain: g.domain,
      role: g.role,
      required: g.required,
      offset: { x: g.offsetMm.x, y: g.offsetMm.y },
      normal: g.normal,
    }));

  return {
    type: entry.catalogType,
    fluidsim45Id: entry.fluidsimClass,
    fluidsim45IdVerified: entry.verified,
    displayName: entry.displayName,
    category: entry.category,
    domain: entry.domain,
    description: entry.description,
    keywords: entry.keywords,
    ports,
    parameters: entry.parameters,
    defaultSize: { width: entry.sizeMm.width, height: entry.sizeMm.height },
    layoutLayer: entry.layoutLayer,
    supportsDistanceRule: entry.supportsDistanceRule,
    supportsActuationConfig: entry.supportsActuationConfig,
  };
});

const CATALOG_BY_TYPE = new Map<string, CatalogComponentDef>(
  PNEUMATICS_45_CATALOG.map((def) => [def.type, def]),
);

export function getRegistryEntry(catalogType: string): RegistryComponentEntry | undefined {
  return hasOwn(REGISTRY_BY_TYPE, catalogType) ? REGISTRY_BY_TYPE[catalogType] : undefined;
}

export function getFluidSim45Prototype(catalogType: string): FluidSim45Prototype | undefined {
  return hasOwn(PROTOTYPES_BY_TYPE, catalogType) ? PROTOTYPES_BY_TYPE[catalogType] : undefined;
}

export function getPrototypeByFluidSimClass(cls: string): FluidSim45Prototype | undefined {
  return ALL_REGISTRY_ENTRIES.find((p) => p.fluidsimClass === cls);
}

export function getCatalogComponent(type: string): CatalogComponentDef | undefined {
  return CATALOG_BY_TYPE.get(type);
}

export function getPortDefinition(type: string, portName: string): PortDefinition | undefined {
  const def = CATALOG_BY_TYPE.get(type);
  if (!def) return undefined;
  return def.ports.find((p) => p.name === portName);
}

export function getDefaultParams(type: string): Record<string, number | string | boolean> {
  const def = CATALOG_BY_TYPE.get(type);
  if (!def) return {};
  const out: Record<string, number | string | boolean> = {};
  for (const param of def.parameters) {
    out[param.key] = param.defaultValue;
  }
  return out;
}

export interface CatalogSearchFilter {
  query?: string;
  category?: ComponentCategory;
  domain?: Domain;
  portCount?: number;
  actuationType?: string;
}

const VALID_ACTUATION_TYPES = new Set([
  'none',
  'pushbutton',
  'detent',
  'roller',
  'idle_return_roller',
  'pneumatic_pilot',
  'pneumatic_spring',
  'solenoid',
  'spring',
]);

export function searchCatalog(filter: CatalogSearchFilter = {}): CatalogComponentDef[] {
  const q = filter.query?.trim().toLowerCase();
  const actFilter = filter.actuationType?.trim().toLowerCase();
  if (actFilter && !VALID_ACTUATION_TYPES.has(actFilter)) {
    return [];
  }
  return PNEUMATICS_45_CATALOG.filter((def) => {
    if (filter.category && def.category !== filter.category) return false;
    if (filter.domain && def.domain !== filter.domain) return false;
    if (filter.portCount !== undefined && def.ports.length !== filter.portCount) return false;
    if (actFilter && !def.supportsActuationConfig) return false;
    if (q) {
      const hay = [
        def.type,
        def.fluidsim45Id,
        def.displayName,
        def.description,
        def.category,
        ...def.keywords,
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function checkCatalogIntegrity(): { ok: boolean; count: number; issues: string[] } {
  const issues: string[] = [];
  const seenTypes = new Set<string>();

  for (const entry of ALL_REGISTRY_ENTRIES) {
    if (seenTypes.has(entry.catalogType)) {
      issues.push(`Duplicate catalog type: ${entry.catalogType}`);
    }
    seenTypes.add(entry.catalogType);

    if (!entry.displayName || !entry.fluidsimClass) {
      issues.push(`Incomplete descriptor for "${entry.catalogType}"`);
    }
    if (!Number.isFinite(entry.sizeMm.width) || entry.sizeMm.width <= 0 || !Number.isFinite(entry.sizeMm.height) || entry.sizeMm.height <= 0) {
      issues.push(`Invalid sizeMm for "${entry.catalogType}"`);
    }
    if (entry.gates.length === 0 && !entry.isMacro && !entry.isAnnotation && entry.nativeSymGateCount !== 0) {
      issues.push(`Zero gates on "${entry.catalogType}"`);
    }
    if (entry.usesDxfSym && entry.symPrimitives.length === 0 && (!entry.nativeSymLists || entry.nativeSymLists.length === 0)) {
      issues.push(`usesDxfSym=true but symPrimitives empty on "${entry.catalogType}"`);
    }
    if (entry.usesDxfSym2 && (!entry.symPrimitives2 || entry.symPrimitives2.length === 0) && (!entry.nativeSymLists || entry.nativeSymLists.length < 2)) {
      issues.push(`usesDxfSym2=true but symPrimitives2 empty on "${entry.catalogType}"`);
    }
  }

  for (const def of PNEUMATICS_45_CATALOG) {
    const seenPorts = new Set<string>();
    for (const p of def.ports) {
      if (seenPorts.has(p.name)) {
        issues.push(`Duplicate port "${p.name}" on component "${def.type}"`);
      }
      seenPorts.add(p.name);
    }

    const seenParams = new Set<string>();
    for (const param of def.parameters) {
      if (seenParams.has(param.key)) {
        issues.push(`Duplicate param "${param.key}" on component "${def.type}"`);
      }
      seenParams.add(param.key);
    }
  }

  return { ok: issues.length === 0, count: PNEUMATICS_45_CATALOG.length, issues };
}
