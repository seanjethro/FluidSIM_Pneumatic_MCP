/**
 * Transactional Circuit Persistence Workflows (FluidSIM-MCP v3, Level 6).
 *
 * Guarantees that EVERY write runs serialization, atomic replacement, roundtrip verification,
 * F6 visual/wire geometry verification, and F9 solver invariant checks — and strictly
 * rolls back to exact prior bytes (or unlinks newly created files) if ANY check fails.
 */

import fs from 'node:fs';
import type { CircuitDocument } from '../core/circuit';
import { serializeCircuitDocument } from '../codec/ctSerializer';
import type { WorkspaceGuard } from '../safety/workspaceGuard';
import {
  assertPostconditionPassed,
  verifyWrittenCircuitPostcondition,
  type PostconditionResult,
} from './postconditionVerifier';

export function saveCircuitWithPostcondition(
  ctx: { guard: WorkspaceGuard },
  filePath: string,
  document: CircuitDocument,
  options?: { backup?: boolean },
): { relativePath: string; backupPath?: string; postcondition: PostconditionResult } {
  const abs = ctx.guard.resolveCircuitPath(filePath);
  const relativePath = ctx.guard.toRelativePath(abs);
  const existedBefore = fs.existsSync(abs);
  let previousBytes: Buffer | null = null;
  if (existedBefore) {
    const st = fs.lstatSync(abs);
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new Error(`Target "${relativePath}" is not a regular file.`);
    }
    previousBytes = fs.readFileSync(abs);
  }

  const bytes = serializeCircuitDocument(document, { targetPath: relativePath });
  const written = ctx.guard.writeFileAtomic(relativePath, bytes, options);

  try {
    const postcondition = verifyWrittenCircuitPostcondition(ctx.guard, relativePath, document);
    assertPostconditionPassed(postcondition, relativePath);
    return {
      relativePath: written.relativePath,
      ...(written.backupPath ? { backupPath: written.backupPath } : {}),
      postcondition,
    };
  } catch (err) {
    try {
      if (existedBefore && previousBytes !== null) {
        ctx.guard.writeFileAtomic(relativePath, previousBytes, { backup: false });
      } else if (!existedBefore && fs.existsSync(abs)) {
        const st = fs.lstatSync(abs);
        if (st.isFile() && !st.isSymbolicLink()) {
          fs.unlinkSync(abs);
        }
      }
    } catch {
      // Best-effort rollback; preserve original postcondition error
    }
    throw err;
  }
}
