import type { CircuitDocument } from '../../core/circuit';
import type { AccessMode } from '../../safety/accessMode';
import type { WorkspaceGuard } from '../../safety/workspaceGuard';
import { parseCircuitBuffer } from '../../codec/ctParser';
import type { PostconditionResult } from '../../workflows/postconditionVerifier';
import { saveCircuitWithPostcondition as saveWithPostconditionWorkflow } from '../../workflows/transactions';

export interface McpToolContext {
  guard: WorkspaceGuard;
  accessMode: AccessMode;
  maxPayloadBytes: number;
  serverVersion: string;
  repoRoot: string;
}

export function loadCircuitFromWorkspace(
  ctx: McpToolContext,
  filePath: string,
): { document: CircuitDocument; relativePath: string } {
  const abs = ctx.guard.resolveCircuitPath(filePath);
  const relativePath = ctx.guard.toRelativePath(abs);
  const buf = ctx.guard.readFileBuffer(relativePath);
  const { document } = parseCircuitBuffer(buf, relativePath);
  return { document, relativePath };
}

export function saveCircuitWithPostcondition(
  ctx: McpToolContext,
  filePath: string,
  document: CircuitDocument,
  options?: { backup?: boolean },
): { relativePath: string; backupPath?: string; postcondition: PostconditionResult } {
  return saveWithPostconditionWorkflow(ctx, filePath, document, options);
}
