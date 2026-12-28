import { z } from 'zod';

const portRefSchema = z.object({
  componentId: z.string().min(1).max(256).describe('Component ID.'),
  port: z.string().min(1).max(64).describe('Port name ("1", "4", "A", "A1", "1v").'),
});

const distanceMarkerSchema = z.object({
  label: z.string().min(1).max(128).describe('Marker label ("a0", "a1").'),
  positionMm: z.number().min(0).max(5000).describe('Position in mm (deg for swivel_drive).'),
  toleranceMm: z.number().positive().max(1000).optional().describe('Window in mm/deg (default 2).'),
  beginMm: z.number().min(0).max(5000).optional().describe('Rule start mm/deg.'),
  endMm: z.number().min(0).max(5000).optional().describe('Rule end mm/deg.'),
});

const actuationSideSchema = z.object({
  type: z.enum([
    'none',
    'pushbutton',
    'detent',
    'roller',
    'idle_return_roller',
    'pneumatic_pilot',
    'pneumatic_spring',
    'solenoid',
    'spring',
  ]),
  label: z.string().max(128).optional().describe('Solenoid/roller/button tag.'),
  manualOverride: z.boolean().optional().describe('Manual override.'),
  internalPilot: z.boolean().optional().describe('Internal servo pilot.'),
  springReturn: z.boolean().optional().describe('Spring + air return.'),
});

/**
 * Typed parameter entry used to remain 100% compliant with Gemini/Google AI Studio
 * OpenAPI 3.0 tool schemas (zero `propertyNames`, zero `oneOf`/`anyOf`, zero union `type` arrays).
 */
const paramEntrySchema = z.object({
  key: z.string().min(1).max(128).describe('Param key from catalog_search.'),
  valueString: z.string().max(4096).optional().describe('String/enum value.'),
  valueNumber: z.number().optional().describe('Numeric value.'),
  valueBoolean: z.boolean().optional().describe('Boolean value.'),
});

const categoryEnumSchema = z.enum([
  'air_supply',
  'actuator',
  'directional_valve',
  'flow_pressure_logic',
  'vacuum',
  'measuring',
  'pneumatic_valve_group',
  'electrical_power',
  'electrical_switch',
  'electrical_relay',
  'electrical_actuator',
  'electrical_control',
  'digital_logic',
  'easyport_dde',
  'grafcet',
  'misc_annotation',
]);

const sheetSizeEnumSchema = z.enum([
  'DIN_A4_LANDSCAPE',
  'DIN_A4_PORTRAIT',
  'DIN_A3_LANDSCAPE',
]);

const sheetDomainEnumSchema = z.enum([
  'electro-pneumatic',
  'pneumatic-only',
  'electrical-only',
  'digital',
  'grafcet',
  'mixed',
]);

const mirrorEnumSchema = z.enum(['none', 'horizontal', 'vertical', 'both']);
const portTerminatorEnumSchema = z.enum(['exhaust_silencer', 'blind_plug', 'none']);

const portTerminatorEntrySchema = z.object({
  port: z.string().min(1).max(64).describe('Port name.'),
  terminator: z.enum(['exhaust_silencer', 'blind_plug']).describe('exhaust_silencer (EX3) or blind_plug (EX1).'),
});

const circuitNetSchema = z.object({
  id: z.string().min(1).max(256).describe('Unique net ID.'),
  name: z.string().max(256).optional().describe('Net label.'),
  domain: z.enum(['pneumatic', 'electrical', 'digital', 'grafcet']).default('pneumatic').describe('Net domain.'),
  endpoints: z.array(portRefSchema).min(2).max(200).describe('Ports joined on this net (auto-lowered to 3-gate T-trees).'),
  terminators: z.array(z.enum(['exhaust_silencer', 'blind_plug'])).max(16).optional().describe('Net terminators.'),
});

/**
 * Uses looseObject so callers using plain `params: { ... }` or `portTerminators: { ... }` remain compatible
 * at runtime while the published JSON Schema exposes only Gemini-compliant fields.
 */
const componentNodeSchema = z.looseObject({
  id: z.string().min(1).max(256).describe('Unique component ID.'),
  type: z.string().min(1).max(128).describe('Catalog componentType.'),
  label: z.string().max(256).optional().describe('Tag (A, K1, Y1, S1, -1M1).'),
  sectionLabel: z.string().max(256).optional().describe('Group heading (e.g. Lift).'),
  group: z.string().max(256).optional().describe('Shared branch group ID (numbered for order).'),
  rotationDeg: z.number().int().optional().describe('CCW degrees: 0, 90, 180, 270.'),
  mirror: mirrorEnumSchema.optional().describe('D4 mirror: none, horizontal, vertical, both.'),
  flipped: z.number().int().min(0).max(3).optional().describe('FluidSIM FLIPPED bitmask (0..3).'),
  paramsJson: z
    .string()
    .max(8192)
    .optional()
    .describe('JSON object of params, e.g. \'{"strokeMm":100}\'.'),
  paramsList: z
    .array(paramEntrySchema)
    .max(64)
    .optional()
    .describe('Typed param entries.'),
  portTerminatorsJson: z
    .string()
    .max(4096)
    .optional()
    .describe('JSON map of port terminators, e.g. \'{"3":"exhaust_silencer"}\'.'),
  portTerminatorsList: z
    .array(portTerminatorEntrySchema)
    .max(16)
    .optional()
    .describe('Typed port terminators.'),
  leftActuation: actuationSideSchema.optional(),
  rightActuation: actuationSideSchema.optional(),
  distanceRule: z.array(distanceMarkerSchema).max(64).optional(),
});

const componentPatchFieldsSchema = z.looseObject({
  label: z.string().optional(),
  sectionLabel: z.string().optional(),
  group: z.string().optional(),
  rotationDeg: z.number().int().optional().describe('CCW degrees: 0, 90, 180, 270.'),
  mirror: mirrorEnumSchema.optional().describe('D4 mirror: none, horizontal, vertical, both.'),
  flipped: z.number().int().min(0).max(3).optional().describe('FluidSIM FLIPPED bitmask (0..3).'),
  paramsJson: z
    .string()
    .optional()
    .describe('JSON object of params to merge.'),
  paramsList: z
    .array(paramEntrySchema)
    .optional()
    .describe('Typed param entries to merge.'),
  portTerminatorsJson: z
    .string()
    .optional()
    .describe('JSON map of port terminators to merge.'),
  portTerminatorsList: z
    .array(portTerminatorEntrySchema)
    .optional()
    .describe('Typed port terminators to merge.'),
  leftActuation: actuationSideSchema.optional(),
  rightActuation: actuationSideSchema.optional(),
  distanceRule: z.array(distanceMarkerSchema).optional(),
});

/**
 * Flattened Gemini/OpenAPI-safe patch operation schema (no `oneOf`, `anyOf`, `const`, or `discriminatedUnion`).
 */
export const patchOpSchema = z.object({
  op: z
    .enum([
      'add_component',
      'update_component',
      'remove_component',
      'connect',
      'disconnect',
      'set_distance_rule',
      'set_label',
      'set_port_terminator',
      'set_net',
      'remove_net',
    ])
    .describe('Patch operation.'),
  component: componentNodeSchema.optional().describe('For add_component.'),
  id: z.string().min(1).optional().describe('Component ID (update/remove) or edge ID (connect).'),
  patch: componentPatchFieldsSchema.optional().describe('For update_component.'),
  removeConnectedEdges: z.boolean().optional().describe('For remove_component (default true).'),
  from: portRefSchema.optional().describe('Source port (connect/disconnect).'),
  to: portRefSchema.optional().describe('Target port (connect/disconnect).'),
  edgeId: z.string().optional().describe('Edge ID (disconnect).'),
  componentId: z.string().min(1).optional().describe('Target component ID (set_distance_rule/set_label/set_port_terminator).'),
  markers: z.array(distanceMarkerSchema).optional().describe('For set_distance_rule.'),
  label: z.string().min(1).optional().describe('For set_label.'),
  side: z
    .enum(['component', 'leftActuation', 'rightActuation'])
    .optional()
    .describe('Target side (set_label).'),
  port: z.string().min(1).optional().describe('Port name (set_port_terminator).'),
  terminator: portTerminatorEnumSchema.optional().describe('Terminator (exhaust_silencer|blind_plug|none).'),
  net: circuitNetSchema.optional().describe('Net object (set_net).'),
  netId: z.string().min(1).optional().describe('Net ID (remove_net).'),
});

export const simInputEventSchema = z.object({
  label: z.string().min(1).describe('Input tag (e.g. "S1", "ESTOP", "-1M1") or ID.'),
  action: z.enum(['press', 'release', 'toggle', 'hold']),
  atMs: z.number().min(0).describe('Time in ms.'),
  durationMs: z.number().positive().optional().describe('Press duration in ms (default 200).'),
});

// =========================================================================
// TOOL INPUT SHAPES (for McpServer.tool)
// =========================================================================

export const workspaceStatusInputShape = {
  cursor: z.string().optional().describe('Pagination cursor.'),
  limit: z.number().int().min(1).max(200).optional().describe('Max files per page.'),
  maxBytes: z.number().int().min(512).max(262144).optional().describe('Byte budget.'),
};

export const catalogSearchInputShape = {
  query: z.string().optional().describe('Search keyword (type, name, description, keywords).'),
  category: categoryEnumSchema.optional(),
  domain: z.enum(['pneumatic', 'electrical', 'hybrid', 'digital', 'grafcet', 'misc']).optional(),
  portCount: z.number().int().min(0).max(32).optional(),
  actuationType: z.string().optional().describe('Filter valves supporting actuation.'),
  cursor: z.string().optional(),
  limit: z.number().int().min(1).max(100).optional().describe('Max results per page (default 50).'),
  maxBytes: z.number().int().min(512).max(262144).optional(),
};

export const fluidsimDoctorInputShape = {};

export const circuitInspectInputShape = {
  path: z.string().min(1).describe('Circuit path (.fsim.json or .ct).'),
};

export const circuitExportNetlistInputShape = {
  path: z.string().min(1).describe('Circuit file path.'),
  format: z.enum(['json', 'compact-text']).default('compact-text').describe('Output format.'),
  maxBytes: z.number().int().min(512).max(262144).optional(),
};

export const circuitGetLabelMapInputShape = {
  path: z.string().min(1).describe('Circuit file path.'),
};

export const circuitQueryComponentsInputShape = {
  path: z.string().min(1).describe('Circuit file path.'),
  domain: z.enum(['pneumatic', 'electrical', 'hybrid', 'digital', 'grafcet', 'misc']).optional(),
  category: categoryEnumSchema.optional(),
  label: z.string().optional(),
  type: z.string().optional(),
  cursor: z.string().optional(),
  limit: z.number().int().min(1).max(200).optional(),
  maxBytes: z.number().int().min(512).max(262144).optional(),
};

export const circuitRenderSvgInputShape = {
  path: z.string().min(1).describe('Circuit path (.fsim.json or .ct).'),
  includeSvg: z.boolean().default(true).describe('Include SVG markup (false for diagnostics only).'),
  showGrid: z.boolean().default(false).describe('Overlay 10mm grid.'),
  scalePxPerMm: z.number().min(1).max(10).default(3).describe('Scale in px/mm.'),
  maxBytes: z.number().int().min(1024).max(262144).optional(),
};

export const projectCreateInputShape = {
  projectDir: z
    .string()
    .default('.')
    .describe('Relative project directory (default ".").'),
  name: z.string().min(1).describe('Project name.'),
  description: z.string().optional().describe('Project description.'),
  sheetSize: sheetSizeEnumSchema.default('DIN_A3_LANDSCAPE'),
  author: z.string().optional().describe('Author name.'),
  starterCircuit: z
    .enum(['none', 'blank', 'pneumatic_basic', 'electro_pneumatic_24v'])
    .default('pneumatic_basic')
    .describe('Starter template under <projectDir>/circuits/.'),
  starterFileName: z
    .string()
    .default('main.ct')
    .describe('Starter filename inside circuits/ (default "main.ct").'),
  sheetDomain: sheetDomainEnumSchema.optional(),
  overwrite: z.boolean().default(false),
};

export const circuitCreateInputShape = {
  path: z.string().min(1).describe('Target relative circuit path (.fsim.json or .ct).'),
  template: z.enum(['blank', 'pneumatic_basic', 'electro_pneumatic_24v']).default('blank'),
  title: z.string().optional(),
  sheetSize: sheetSizeEnumSchema.default('DIN_A4_LANDSCAPE').describe('Drawing sheet preset.'),
  sheetDomain: sheetDomainEnumSchema.optional().describe('Set "pneumatic-only" for external electrical sheets.'),
  allowExternalElectricalSheet: z.boolean().optional().describe('Skip UNBOUND_VALVE_SOLENOID checks.'),
  overwrite: z.boolean().default(false),
};

export const circuitBuildInputShape = {
  path: z.string().min(1).max(256).describe('Target circuit path (.ct or .fsim.json).'),
  title: z.string().min(1).max(4096).describe('Schematic title.'),
  sheetSize: sheetSizeEnumSchema.default('DIN_A3_LANDSCAPE').describe('Sheet preset.'),
  sheetDomain: sheetDomainEnumSchema.optional().describe('Set "pneumatic-only" if solenoids are external.'),
  allowExternalElectricalSheet: z.boolean().optional(),
  components: z.array(componentNodeSchema).min(1).max(500).describe('Component list.'),
  connections: z
    .array(
      z.object({
        id: z.string().max(256).optional(),
        from: portRefSchema,
        to: portRefSchema,
      }),
    )
    .max(1000)
    .optional()
    .describe('Point-to-point connections.'),
  nets: z
    .array(circuitNetSchema)
    .max(200)
    .optional()
    .describe('Named multi-port nets (lowered to 3-gate T-junction trees).'),
  autoLayout: z.boolean().default(true).describe('Auto-compute DIN ISO 1219 layout and routing.'),
  overwrite: z.boolean().default(false).describe('Overwrite existing file (default false).'),
};

export const circuitCloneInputShape = {
  sourcePath: z.string().min(1).describe('Source circuit path.'),
  targetPath: z.string().min(1).describe('Target circuit path (.ct or .fsim.json).'),
  overwrite: z.boolean().default(false),
  newTitle: z.string().optional().describe('New title for cloned circuit.'),
};

export const circuitRenameInputShape = {
  fromPath: z.string().min(1).describe('Current circuit path.'),
  toPath: z.string().min(1).describe('New circuit path.'),
  overwrite: z.boolean().default(false),
};

export const circuitDeleteInputShape = {
  path: z.string().min(1).describe('Circuit path to delete.'),
  confirm: z.boolean().describe('Must be true to delete.'),
};

export const circuitApplyPatchInputShape = {
  path: z.string().min(1).max(256).describe('Circuit file path.'),
  operations: z.array(patchOpSchema).min(1).max(200).describe('Ordered transactional patch ops.'),
  backup: z.boolean().optional().describe('Create .bak before saving.'),
  dryRun: z.boolean().optional().describe('Preflight + validate in memory without saving.'),
};

export const circuitGenerateFromSpecInputShape = {
  path: z.string().min(1).max(256).describe('Target circuit path.'),
  title: z.string().max(4096).optional(),
  sheetSize: sheetSizeEnumSchema.optional().describe('Sheet preset (default DIN_A4_LANDSCAPE).'),
  actuators: z
    .array(
      z.object({
        label: z.string().min(1).max(128),
        type: z.enum(['double-acting', 'single-acting']).optional(),
        strokeMm: z.number().min(5).max(2000).optional(),
        throttles: z.boolean().optional(),
        throttleOpeningPct: z.number().min(0).max(100).optional(),
      }),
    )
    .min(1)
    .max(50),
  sequence: z
    .array(z.string().min(2).max(256))
    .min(1)
    .max(200)
    .describe('Sequence steps, e.g. ["A+", "B+", "B-", "A-"], "A+B+", or "WAIT:500ms".'),
  controlMethod: z.enum([
    'direct',
    'pneumatic-cascade',
    'electro-pneumatic-step-chain',
    'electro-pneumatic-latch',
  ]),
  startMode: z.enum(['single-cycle', 'continuous']).default('single-cycle'),
  includeEStop: z.boolean().default(false),
  verifySequence: z.boolean().default(true).describe('Run static validation + sequence simulation.'),
  overwrite: z.boolean().default(false).describe('Overwrite existing file (default false).'),
};

export const circuitAutoLayoutInputShape = {
  path: z.string().min(1).describe('Circuit file path.'),
  dryRun: z.boolean().default(false).describe('Compare layouts without writing.'),
  backup: z.boolean().optional().describe('Keep .bak when saving.'),
};

export const circuitValidateInputShape = {
  path: z.string().min(1).describe('Circuit file path.'),
  allowExternalElectricalSheet: z
    .boolean()
    .optional()
    .describe('Skip UNBOUND_VALVE_SOLENOID checks for pneumatic-only sheets.'),
};

export const circuitSimulateInputShape = {
  path: z.string().min(1).max(256).describe('Circuit file path.'),
  inputs: z.array(simInputEventSchema).max(200).default([]),
  durationMs: z.number().min(2).max(60000).default(5000),
  stepMs: z.number().min(2).max(100).default(10),
  includeSamples: z.boolean().default(false),
  sampleIntervalMs: z.number().min(10).max(5000).optional(),
  sampleLimit: z.number().int().min(1).max(500).optional().describe('Max samples when includeSamples=true.'),
  supplyPressureBar: z.number().min(0.5).max(12).optional().describe('Supply pressure in bar (default 6.0).'),
  timeFactor: z.number().min(0.1).max(100).optional().describe('Playback slow-motion factor.'),
  initialStateOverridesJson: z
    .string()
    .max(16384)
    .optional()
    .describe('JSON overrides: cylinderPositionsMm, detentStates, timerElapsedMs, counterCounts.'),
  initialSnapshotJson: z
    .string()
    .max(262144)
    .optional()
    .describe('Prior snapshot JSON to resume execution.'),
  includeSnapshot: z.boolean().default(false).describe('Return resumable snapshot.'),
  cursor: z.string().max(128).optional().describe('Event timeline cursor.'),
  limit: z.number().int().min(1).max(500).optional().describe('Max timeline events.'),
  maxBytes: z.number().int().min(512).max(262144).optional(),
};

export const circuitVerifySequenceInputShape = {
  path: z.string().min(1).max(256).describe('Circuit file path.'),
  expectedSequence: z.array(z.string().min(2).max(256)).min(1).max(200),
  inputs: z.array(simInputEventSchema).min(1).max(200),
  durationMs: z.number().min(50).max(60000).optional(),
  stepMs: z.number().min(2).max(100).default(10),
  supplyPressureBar: z.number().min(0.5).max(12).optional().describe('Supply pressure in bar (default 6.0).'),
  initialStateOverridesJson: z
    .string()
    .optional()
    .describe('JSON overrides: cylinderPositionsMm, detentStates, timerElapsedMs, counterCounts.'),
  maxCycleMs: z.number().positive().optional(),
  allowRepeatCycles: z.boolean().optional().describe('Allow repeating cycles (continuous mode).'),
  minCycles: z.number().int().min(1).max(20).optional().describe('Min cycles when allowRepeatCycles=true.'),
  eStopCheck: z
    .object({
      label: z.string().min(1),
      triggerAtMs: z.number().min(0),
      expectNoFurtherMotionsAfterMs: z.number().min(0).optional(),
    })
    .optional(),
};
