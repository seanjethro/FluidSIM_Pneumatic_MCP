import type { AccessMode } from './accessMode';
import { assertCanMutate } from './accessMode';
import { EngineeringError } from '../core/errors';
import { hasOwn } from '../core/safeMap';

export type ToolGroup = 'workspace' | 'read' | 'author' | 'verify';

export interface ToolPolicy {
  name: string;
  group: ToolGroup;
  mutatesDisk: boolean;
  requiresAuthoring: boolean;
  defaultMaxPayloadBytes: number;
  description: string;
}

export const TOOL_POLICIES: Readonly<Record<string, ToolPolicy>> = {
  // Group A: Workspace & Self-Diagnostics
  workspace_status: {
    name: 'workspace_status',
    group: 'workspace',
    mutatesDisk: false,
    requiresAuthoring: false,
    defaultMaxPayloadBytes: 32_768,
    description: 'Inspect workspace root, mode, catalog count, and circuit health.',
  },
  catalog_search: {
    name: 'catalog_search',
    group: 'workspace',
    mutatesDisk: false,
    requiresAuthoring: false,
    defaultMaxPayloadBytes: 32_768,
    description: 'Search FluidSIM 4.5 component schemas, ports, and params.',
  },
  fluidsim_doctor: {
    name: 'fluidsim_doctor',
    group: 'workspace',
    mutatesDisk: false,
    requiresAuthoring: false,
    defaultMaxPayloadBytes: 16_384,
    description: 'Run headless codec, workspace, and catalog self-tests.',
  },

  // Group B: Semantic Inspection
  circuit_inspect: {
    name: 'circuit_inspect',
    group: 'read',
    mutatesDisk: false,
    requiresAuthoring: false,
    defaultMaxPayloadBytes: 24_576,
    description: 'Compact overview of circuit components, inputs, layoutReview, and validation.',
  },
  circuit_export_netlist: {
    name: 'circuit_export_netlist',
    group: 'read',
    mutatesDisk: false,
    requiresAuthoring: false,
    defaultMaxPayloadBytes: 32_768,
    description: 'Export compact semantic netlist (compact-text or json).',
  },
  circuit_get_label_map: {
    name: 'circuit_get_label_map',
    group: 'read',
    mutatesDisk: false,
    requiresAuthoring: false,
    defaultMaxPayloadBytes: 24_576,
    description: 'Map distance rules, coils, solenoids, and broken bindings.',
  },
  circuit_query_components: {
    name: 'circuit_query_components',
    group: 'read',
    mutatesDisk: false,
    requiresAuthoring: false,
    defaultMaxPayloadBytes: 32_768,
    description: 'Paginated filtered component lookup with params and neighbors.',
  },
  circuit_render_svg: {
    name: 'circuit_render_svg',
    group: 'read',
    mutatesDisk: false,
    requiresAuthoring: false,
    defaultMaxPayloadBytes: 131_072,
    description: 'Render SVG and inspect layoutReview/defects (includeSvg=false for counts).',
  },

  // Group C: Headless Authoring & Refactoring
  project_create: {
    name: 'project_create',
    group: 'author',
    mutatesDisk: true,
    requiresAuthoring: true,
    defaultMaxPayloadBytes: 16_384,
    description: 'Create a FluidSIM project folder with manifest, README, and optional starter.',
  },
  circuit_create: {
    name: 'circuit_create',
    group: 'author',
    mutatesDisk: true,
    requiresAuthoring: true,
    defaultMaxPayloadBytes: 16_384,
    description: 'Create a new circuit from a template (blank, pneumatic_basic, electro_pneumatic_24v).',
  },
  circuit_build: {
    name: 'circuit_build',
    group: 'author',
    mutatesDisk: true,
    requiresAuthoring: true,
    defaultMaxPayloadBytes: 32_768,
    description: 'Build circuit by topology (group/sectionLabel, nets, portTerminators); auto-layouts and verifies.',
  },
  circuit_clone: {
    name: 'circuit_clone',
    group: 'author',
    mutatesDisk: true,
    requiresAuthoring: true,
    defaultMaxPayloadBytes: 16_384,
    description: 'Clone a circuit file (optionally converting format or setting newTitle).',
  },
  circuit_rename: {
    name: 'circuit_rename',
    group: 'author',
    mutatesDisk: true,
    requiresAuthoring: true,
    defaultMaxPayloadBytes: 16_384,
    description: 'Rename or move a circuit file inside the workspace.',
  },
  circuit_delete: {
    name: 'circuit_delete',
    group: 'author',
    mutatesDisk: true,
    requiresAuthoring: true,
    defaultMaxPayloadBytes: 16_384,
    description: 'Delete a circuit file (requires confirm=true).',
  },
  circuit_apply_patch: {
    name: 'circuit_apply_patch',
    group: 'author',
    mutatesDisk: true,
    requiresAuthoring: true,
    defaultMaxPayloadBytes: 24_576,
    description: 'Transactional batch patch with preflight, auto-layout, postcondition checks, and dryRun.',
  },
  circuit_generate_from_spec: {
    name: 'circuit_generate_from_spec',
    group: 'author',
    mutatesDisk: true,
    requiresAuthoring: true,
    defaultMaxPayloadBytes: 32_768,
    description: 'Generate and optionally verify a pneumatic or electro-pneumatic sequence circuit.',
  },
  circuit_auto_layout: {
    name: 'circuit_auto_layout',
    group: 'author',
    mutatesDisk: true,
    requiresAuthoring: true,
    defaultMaxPayloadBytes: 16_384,
    description: 'Compare and apply DIN ISO 1219 layout/routing (dryRun=true previews without saving).',
  },

  // Group D: Verification & Headless Simulation
  circuit_validate: {
    name: 'circuit_validate',
    group: 'verify',
    mutatesDisk: false,
    requiresAuthoring: false,
    defaultMaxPayloadBytes: 32_768,
    description: 'Run static pneumatic, electrical, binding, and FluidSIM .ct F6/F9 checks.',
  },
  circuit_simulate: {
    name: 'circuit_simulate',
    group: 'verify',
    mutatesDisk: false,
    requiresAuthoring: false,
    defaultMaxPayloadBytes: 32_768,
    description: 'Run discrete-time coupled electrical + pneumatic simulation.',
  },
  circuit_verify_sequence: {
    name: 'circuit_verify_sequence',
    group: 'verify',
    mutatesDisk: false,
    requiresAuthoring: false,
    defaultMaxPayloadBytes: 24_576,
    description: 'Simulate scripted inputs and verify actuator sequence and optional E-stop.',
  },
};

export function getToolPolicy(toolName: string): ToolPolicy {
  if (!hasOwn(TOOL_POLICIES, toolName)) {
    throw new EngineeringError({
      category: 'AccessDenied',
      code: 'UNKNOWN_TOOL_POLICY',
      message: `Tool "${toolName}" is not registered in the safety policy catalog.`,
      offendingIds: [toolName],
      suggestedFix: 'Invoke one of the documented fluidsim-pneumatics-mcp tools.',
    });
  }
  return TOOL_POLICIES[toolName];
}

export function enforceToolPolicy(toolName: string, mode: AccessMode): ToolPolicy {
  const policy = getToolPolicy(toolName);
  if (policy.requiresAuthoring) {
    assertCanMutate(mode, toolName);
  }
  return policy;
}
