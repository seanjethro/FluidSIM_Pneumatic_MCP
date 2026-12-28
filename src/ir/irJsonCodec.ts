/**
 * Canonical `.fsim.json` IR JSON Parser & Serializer (Level 2 — src/ir/).
 * Supports schemaVersion '1.0', '2.0', and '3.0' while preserving ALL metadata,
 * nets[], D4 orientation, waypoints, and rawAst losslessly.
 */

import type {
  CircuitDocument,
  CircuitNet,
  CircuitSchemaVersion,
  ComponentNode,
  ConnectionEdge,
  PortTerminatorType,
} from '../core/circuit';
import { EngineeringError } from '../core/errors';
import { isForbiddenProtoKey } from '../core/safeMap';

const SUPPORTED_SCHEMA_VERSIONS = new Set<CircuitSchemaVersion>(['1.0', '2.0', '3.0']);

function sanitizeRecord<T>(raw: unknown): Record<string, T> {
  const out: Record<string, T> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (isForbiddenProtoKey(k)) continue;
    out[k] = v as T;
  }
  return out;
}

export function isSupportedIrSchemaVersion(ver: unknown): ver is CircuitSchemaVersion {
  return typeof ver === 'string' && SUPPORTED_SCHEMA_VERSIONS.has(ver as CircuitSchemaVersion);
}

export function parseIrJsonDocument(raw: unknown, filePath = ''): CircuitDocument {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineeringError({
      category: 'ParseError',
      code: 'INVALID_CIRCUIT_DOCUMENT',
      message: `Circuit file "${filePath || '<memory>'}" does not contain a JSON object.`,
      offendingIds: filePath ? [filePath] : [],
      suggestedFix: 'Ensure the file is a valid CircuitDocument object.',
    });
  }

  const doc = raw as Partial<CircuitDocument>;
  if (!isSupportedIrSchemaVersion(doc.schemaVersion)) {
    throw new EngineeringError({
      category: 'UnsupportedFormatVersion',
      code: 'UNSUPPORTED_IR_SCHEMA',
      message: `Unsupported circuit IR schemaVersion "${String(doc.schemaVersion)}". Expected "1.0", "2.0", or "3.0".`,
      offendingIds: filePath ? [filePath] : [],
      suggestedFix: 'Set schemaVersion to "3.0" (or "2.0" / "1.0").',
    });
  }

  if (!doc.metadata || !Array.isArray(doc.components) || !Array.isArray(doc.connections)) {
    throw new EngineeringError({
      category: 'ParseError',
      code: 'MISSING_DOCUMENT_SECTIONS',
      message: `Circuit file "${filePath || '<memory>'}" is missing required fields (metadata, components, connections).`,
      offendingIds: filePath ? [filePath] : [],
      suggestedFix: 'Recreate the file via circuit_create or restore required top-level arrays.',
    });
  }

  const components: ComponentNode[] = doc.components.map((c, idx) => {
    if (!c || typeof c !== 'object' || typeof c.id !== 'string' || typeof c.type !== 'string') {
      throw new EngineeringError({
        category: 'ParseError',
        code: 'INVALID_COMPONENT_ENTRY',
        message: `Component at index ${idx} in "${filePath || '<memory>'}" is missing string id or type.`,
        offendingIds: filePath ? [filePath] : [],
        suggestedFix: 'Ensure every component has string "id" and valid catalog "type".',
      });
    }
    return {
      ...c,
      params: sanitizeRecord<number | string | boolean>(c.params),
      ...(c.portTerminators
        ? { portTerminators: sanitizeRecord<PortTerminatorType>(c.portTerminators) }
        : {}),
      ...(c.leftActuation ? { leftActuation: { ...c.leftActuation } } : {}),
      ...(c.rightActuation ? { rightActuation: { ...c.rightActuation } } : {}),
      ...(c.distanceRule ? { distanceRule: c.distanceRule.map((m) => ({ ...m })) } : {}),
      ...(c.layout ? { layout: { ...c.layout } } : {}),
    };
  });

  const connections: ConnectionEdge[] = doc.connections.map((e, idx) => {
    if (!e || typeof e !== 'object' || typeof e.id !== 'string' || !e.from || !e.to) {
      throw new EngineeringError({
        category: 'ParseError',
        code: 'INVALID_CONNECTION_ENTRY',
        message: `Connection at index ${idx} in "${filePath || '<memory>'}" is missing id, from, or to.`,
        offendingIds: filePath ? [filePath] : [],
        suggestedFix: 'Ensure every connection has string id, from {componentId, port}, and to {componentId, port}.',
      });
    }
    return {
      ...e,
      from: { componentId: String(e.from.componentId), port: String(e.from.port) },
      to: { componentId: String(e.to.componentId), port: String(e.to.port) },
      ...(e.waypoints ? { waypoints: e.waypoints.map((w) => ({ ...w })) } : {}),
    };
  });

  let nets: CircuitNet[] | undefined;
  if (Array.isArray(doc.nets)) {
    nets = doc.nets.map((n, idx) => {
      if (!n || typeof n !== 'object' || typeof n.id !== 'string' || !Array.isArray(n.endpoints)) {
        throw new EngineeringError({
          category: 'ParseError',
          code: 'INVALID_NET_ENTRY',
          message: `Net at index ${idx} in "${filePath || '<memory>'}" is missing string id or endpoints array.`,
          offendingIds: filePath ? [filePath] : [],
          suggestedFix: 'Ensure every net entry has id, domain, and endpoints[].',
        });
      }
      return {
        id: n.id,
        ...(n.name ? { name: n.name } : {}),
        domain:
          n.domain === 'electrical' || n.domain === 'digital' || n.domain === 'grafcet'
            ? n.domain
            : 'pneumatic',
        endpoints: n.endpoints.map((ep) => ({
          componentId: String(ep.componentId),
          port: String(ep.port),
        })),
        ...(Array.isArray(n.terminators) ? { terminators: [...n.terminators] } : {}),
      };
    });
  }

  return {
    schemaVersion: doc.schemaVersion,
    metadata: {
      title: String(doc.metadata.title ?? 'Untitled Circuit'),
      fluidsimVersion: '4.5',
      format: doc.metadata.format === 'fluidsim-4.5-ct' ? 'fluidsim-4.5-ct' : 'fsim-ir-json',
      sheetWidthMm: typeof doc.metadata.sheetWidthMm === 'number' && Number.isFinite(doc.metadata.sheetWidthMm)
        ? doc.metadata.sheetWidthMm
        : 297,
      sheetHeightMm: typeof doc.metadata.sheetHeightMm === 'number' && Number.isFinite(doc.metadata.sheetHeightMm)
        ? doc.metadata.sheetHeightMm
        : 210,
      ...(doc.metadata.sheetSize ? { sheetSize: doc.metadata.sheetSize } : {}),
      ...(doc.metadata.sheetDomain ? { sheetDomain: doc.metadata.sheetDomain } : {}),
      ...(doc.metadata.allowExternalElectricalSheet !== undefined
        ? { allowExternalElectricalSheet: Boolean(doc.metadata.allowExternalElectricalSheet) }
        : {}),
      ...(doc.metadata.createdAt ? { createdAt: doc.metadata.createdAt } : {}),
      ...(doc.metadata.updatedAt ? { updatedAt: doc.metadata.updatedAt } : {}),
      ...(doc.metadata.notes ? { notes: doc.metadata.notes } : {}),
    },
    components,
    connections,
    ...(nets && nets.length > 0 ? { nets } : {}),
    ...(doc.rawAst ? { rawAst: doc.rawAst } : {}),
  };
}

export function serializeIrJsonDocument(document: CircuitDocument): Buffer {
  const schemaVersion: CircuitSchemaVersion = isSupportedIrSchemaVersion(document.schemaVersion)
    ? document.schemaVersion
    : '3.0';

  const canonical: CircuitDocument = {
    schemaVersion,
    metadata: {
      ...document.metadata,
      fluidsimVersion: '4.5',
      format: 'fsim-ir-json',
    },
    components: document.components.map((c) => ({
      ...c,
      params: sanitizeRecord<number | string | boolean>(c.params),
      ...(c.portTerminators
        ? { portTerminators: sanitizeRecord<PortTerminatorType>(c.portTerminators) }
        : {}),
      ...(c.leftActuation ? { leftActuation: { ...c.leftActuation } } : {}),
      ...(c.rightActuation ? { rightActuation: { ...c.rightActuation } } : {}),
      ...(c.distanceRule ? { distanceRule: c.distanceRule.map((m) => ({ ...m })) } : {}),
      ...(c.layout ? { layout: { ...c.layout } } : {}),
      ...(c.rawMetadata ? { rawMetadata: c.rawMetadata } : {}),
    })),
    connections: document.connections.map((e) => ({
      ...e,
      from: { ...e.from },
      to: { ...e.to },
      ...(e.waypoints ? { waypoints: e.waypoints.map((pt) => ({ ...pt })) } : {}),
      ...(e.rawMetadata ? { rawMetadata: e.rawMetadata } : {}),
    })),
    ...(document.nets && document.nets.length > 0
      ? {
          nets: document.nets.map((n) => ({
            id: n.id,
            ...(n.name ? { name: n.name } : {}),
            domain: n.domain,
            endpoints: n.endpoints.map((ep) => ({ ...ep })),
            ...(n.terminators ? { terminators: [...n.terminators] } : {}),
          })),
        }
      : {}),
    ...(document.rawAst ? { rawAst: document.rawAst } : {}),
  };

  return Buffer.from(`${JSON.stringify(canonical, null, 2)}\n`, 'utf8');
}
