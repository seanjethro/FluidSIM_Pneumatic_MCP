import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EngineeringError } from '../core/errors';

export interface WorkspaceGuardOptions {
  workspaceRoot: string;
  createBackupOnOverwrite?: boolean;
  allowedExtensions?: readonly string[];
}

export const DEFAULT_ALLOWED_EXTENSIONS = ['.ct', '.fsim.json'] as const;
export const MAX_READ_FILE_BYTES = 16 * 1024 * 1024;

const WINDOWS_RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

function normalizeForContainment(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isWithinRoot(candidatePath: string, rootPath: string): boolean {
  const c = normalizeForContainment(candidatePath);
  const r = normalizeForContainment(rootPath);
  const rPrefix = r.endsWith(path.sep) ? r : `${r}${path.sep}`;
  return c === r || c.startsWith(rPrefix);
}

function assertSafePathSegments(relativeOrAbsPath: string): void {
  if (!relativeOrAbsPath || relativeOrAbsPath.includes('\0')) {
    throw new EngineeringError({
      category: 'AccessDenied',
      code: 'INVALID_PATH',
      message: 'Circuit file path is empty or contains illegal characters.',
      offendingIds: [],
      suggestedFix: 'Provide a clean relative path inside the workspace, e.g. "circuits/clamp.fsim.json" or "clamp.ct".',
    });
  }

  // Block Windows NTFS Alternate Data Streams (e.g. "README.md:x.ct") or embedded colons
  const afterDrive =
    process.platform === 'win32' && /^[A-Za-z]:[\\/]/.test(relativeOrAbsPath)
      ? relativeOrAbsPath.slice(2)
      : relativeOrAbsPath;
  if (afterDrive.includes(':')) {
    throw new EngineeringError({
      category: 'AccessDenied',
      code: 'INVALID_PATH',
      message: `Path "${relativeOrAbsPath}" contains illegal NTFS stream/colon syntax.`,
      offendingIds: [relativeOrAbsPath],
      suggestedFix: 'Use plain filenames without ":" characters.',
    });
  }

  const segments = relativeOrAbsPath.split(/[\\/]+/).filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (i === 0 && /^[A-Za-z]:$/.test(seg)) continue;
    const stem = seg.split('.')[0].toUpperCase();
    if (WINDOWS_RESERVED_NAMES.has(stem)) {
      throw new EngineeringError({
        category: 'AccessDenied',
        code: 'INVALID_PATH',
        message: `Path "${relativeOrAbsPath}" uses reserved Windows device name "${seg}".`,
        offendingIds: [relativeOrAbsPath],
        suggestedFix: 'Choose a normal filename avoiding Windows reserved device names.',
      });
    }
  }
}

export class WorkspaceGuard {
  public readonly root: string;
  public readonly createBackupOnOverwrite: boolean;
  public readonly allowedExtensions: readonly string[];

  constructor(options: WorkspaceGuardOptions) {
    this.root = path.resolve(options.workspaceRoot);
    this.createBackupOnOverwrite = options.createBackupOnOverwrite ?? false;
    this.allowedExtensions = options.allowedExtensions ?? DEFAULT_ALLOWED_EXTENSIONS;
  }

  public ensureRootExists(options?: { createIfMissing?: boolean }): void {
    if (!fs.existsSync(this.root)) {
      if (options?.createIfMissing) {
        fs.mkdirSync(this.root, { recursive: true });
      } else {
        throw new EngineeringError({
          category: 'AccessDenied',
          code: 'WORKSPACE_NOT_FOUND',
          message: `Workspace directory "${this.root}" does not exist.`,
          offendingIds: [],
          suggestedFix: 'Create the workspace directory, pass --init-workspace, or pass an existing directory via --workspace.',
        });
      }
    }
    const lstat = fs.lstatSync(this.root);
    const stat = lstat.isSymbolicLink() ? fs.statSync(this.root) : lstat;
    if (!stat.isDirectory()) {
      throw new EngineeringError({
        category: 'AccessDenied',
        code: 'WORKSPACE_NOT_DIRECTORY',
        message: `Workspace path "${this.root}" is not a directory.`,
        offendingIds: [],
        suggestedFix: 'Pass a valid directory path to --workspace.',
      });
    }
  }

  public resolveProjectDir(relativeDir: string): string {
    return this.resolveCircuitPath(relativeDir, false);
  }

  public writeProjectMetaFileAtomic(
    relativePath: string,
    content: string,
  ): { absolutePath: string; relativePath: string } {
    const resolved = this.resolveCircuitPath(relativePath, false);
    const base = path.basename(resolved);
    if (base !== 'fluidsim-project.json' && base !== 'README.md') {
      throw new EngineeringError({
        category: 'AccessDenied',
        code: 'DISALLOWED_EXTENSION',
        message: `Metadata write only permits fluidsim-project.json or README.md (got "${base}").`,
        offendingIds: [relativePath],
        suggestedFix: 'Use circuit_create or circuit_apply_patch for circuit files.',
      });
    }
    const dir = path.dirname(resolved);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = path.join(dir, `.${base}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(tmpPath, content, 'utf8');
      fs.renameSync(tmpPath, resolved);
    } catch (err) {
      if (fs.existsSync(tmpPath)) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore cleanup failure
        }
      }
      throw err;
    }
    return {
      absolutePath: resolved,
      relativePath: this.toRelativePath(resolved),
    };
  }

  public deleteCircuitFile(filePath: string): { absolutePath: string; relativePath: string } {
    const resolved = this.resolveCircuitPath(filePath);
    if (!fs.existsSync(resolved)) {
      throw new EngineeringError({
        category: 'InvalidTopology',
        code: 'FILE_NOT_FOUND',
        message: `Circuit file "${filePath}" was not found in workspace.`,
        offendingIds: [filePath],
        suggestedFix: 'Check available files with workspace_status before deleting.',
      });
    }
    const lst = fs.lstatSync(resolved);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new EngineeringError({
        category: 'AccessDenied',
        code: 'SYMLINK_ESCAPE_BLOCKED',
        message: `Target "${filePath}" is not a regular file inside the workspace jail.`,
        offendingIds: [filePath],
        suggestedFix: 'Target regular circuit files inside the workspace.',
      });
    }
    fs.unlinkSync(resolved);
    return {
      absolutePath: resolved,
      relativePath: this.toRelativePath(resolved),
    };
  }

  public renameCircuitFile(
    fromPath: string,
    toPath: string,
    options?: { overwrite?: boolean },
  ): { fromRelativePath: string; toRelativePath: string; toAbsolutePath: string } {
    const src = this.resolveCircuitPath(fromPath);
    const dst = this.resolveCircuitPath(toPath);
    if (!fs.existsSync(src)) {
      throw new EngineeringError({
        category: 'InvalidTopology',
        code: 'FILE_NOT_FOUND',
        message: `Source circuit file "${fromPath}" was not found in workspace.`,
        offendingIds: [fromPath],
        suggestedFix: 'Check available files with workspace_status.',
      });
    }
    const srcStat = fs.lstatSync(src);
    if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
      throw new EngineeringError({
        category: 'AccessDenied',
        code: 'INVALID_PATH',
        message: `Source "${fromPath}" is not a regular circuit file.`,
        offendingIds: [fromPath],
        suggestedFix: 'Pass a regular circuit file path as fromPath.',
      });
    }
    if (fs.existsSync(dst)) {
      const dstStat = fs.lstatSync(dst);
      if (dstStat.isDirectory()) {
        throw new EngineeringError({
          category: 'AccessDenied',
          code: 'INVALID_PATH',
          message: `Destination "${toPath}" is an existing directory.`,
          offendingIds: [toPath],
          suggestedFix: 'Choose a circuit filename instead of an existing directory path.',
        });
      }
      if (!options?.overwrite && normalizeForContainment(src) !== normalizeForContainment(dst)) {
        throw new EngineeringError({
          category: 'AccessDenied',
          code: 'FILE_ALREADY_EXISTS',
          message: `Destination circuit file "${toPath}" already exists and overwrite=false.`,
          offendingIds: [toPath],
          suggestedFix: 'Pass overwrite=true or choose a new destination filename.',
        });
      }
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.renameSync(src, dst);
    return {
      fromRelativePath: this.toRelativePath(src),
      toRelativePath: this.toRelativePath(dst),
      toAbsolutePath: dst,
    };
  }

  public resolveCircuitPath(relativeOrAbsPath: string, requireAllowedExtension = true): string {
    assertSafePathSegments(relativeOrAbsPath);

    const candidate = path.isAbsolute(relativeOrAbsPath)
      ? path.resolve(relativeOrAbsPath)
      : path.resolve(this.root, relativeOrAbsPath);

    if (!isWithinRoot(candidate, this.root)) {
      throw new EngineeringError({
        category: 'AccessDenied',
        code: 'PATH_TRAVERSAL_BLOCKED',
        message: `Path "${relativeOrAbsPath}" resolves outside the workspace jail ("${this.root}").`,
        offendingIds: [relativeOrAbsPath],
        suggestedFix: 'Use a relative path contained within the configured workspace root.',
      });
    }

    // Walk every existing ancestor from candidate up to workspace root to catch intermediate & dangling symlinks/junctions
    if (fs.existsSync(this.root)) {
      const realRoot = fs.realpathSync(this.root);

      let probe = candidate;
      while (true) {
        try {
          const lst = fs.lstatSync(probe);
          if (lst.isSymbolicLink()) {
            let realTarget: string | null = null;
            try {
              realTarget = fs.realpathSync(probe);
            } catch {
              realTarget = null;
            }
            if (!realTarget || !isWithinRoot(realTarget, realRoot)) {
              throw new EngineeringError({
                category: 'AccessDenied',
                code: 'SYMLINK_ESCAPE_BLOCKED',
                message: `Path "${relativeOrAbsPath}" traverses a symlink or junction outside the workspace jail.`,
                offendingIds: [relativeOrAbsPath],
                suggestedFix: 'Place circuit files directly inside the workspace without external or dangling symlinks/junctions.',
              });
            }
          } else {
            const realProbe = fs.realpathSync(probe);
            if (!isWithinRoot(realProbe, realRoot)) {
              throw new EngineeringError({
                category: 'AccessDenied',
                code: 'SYMLINK_ESCAPE_BLOCKED',
                message: `Path "${relativeOrAbsPath}" traverses a symlink or junction outside the workspace jail.`,
                offendingIds: [relativeOrAbsPath],
                suggestedFix: 'Place circuit files directly inside the workspace without external symlinks or junctions.',
              });
            }
          }
        } catch (err) {
          if (err instanceof EngineeringError) throw err;
          // ENOENT: intermediate path does not exist yet
        }

        if (normalizeForContainment(probe) === normalizeForContainment(this.root)) break;
        const parent = path.dirname(probe);
        if (parent === probe) break;
        probe = parent;
        if (!isWithinRoot(probe, this.root)) break;
      }
    }

    if (requireAllowedExtension) {
      const lower = candidate.toLowerCase();
      const matched = this.allowedExtensions.some((ext) => lower.endsWith(ext));
      if (!matched) {
        throw new EngineeringError({
          category: 'AccessDenied',
          code: 'DISALLOWED_EXTENSION',
          message: `File "${relativeOrAbsPath}" does not use an allowed extension (${this.allowedExtensions.join(', ')}).`,
          offendingIds: [relativeOrAbsPath],
          suggestedFix: `Use a filename ending in ${this.allowedExtensions.join(' or ')}.`,
        });
      }
    }

    return candidate;
  }

  public toRelativePath(absPath: string): string {
    return path.relative(this.root, absPath).split(path.sep).join('/');
  }

  public readFileBuffer(filePath: string): Buffer {
    const resolved = this.resolveCircuitPath(filePath);
    if (!fs.existsSync(resolved)) {
      throw new EngineeringError({
        category: 'InvalidTopology',
        code: 'FILE_NOT_FOUND',
        message: `Circuit file "${filePath}" was not found in workspace.`,
        offendingIds: [filePath],
        suggestedFix: 'Check available files with workspace_status or create one with circuit_create.',
      });
    }
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new EngineeringError({
        category: 'AccessDenied',
        code: 'INVALID_PATH',
        message: `Target "${filePath}" is not a regular file.`,
        offendingIds: [filePath],
        suggestedFix: 'Specify a regular .ct or .fsim.json file inside the workspace.',
      });
    }
    if (st.size > MAX_READ_FILE_BYTES) {
      throw new EngineeringError({
        category: 'ParseError',
        code: 'FILE_TOO_LARGE',
        message: `Circuit file "${filePath}" (${st.size} bytes) exceeds ${MAX_READ_FILE_BYTES}-byte limit.`,
        offendingIds: [filePath],
        suggestedFix: 'Ensure the file is a valid circuit file.',
      });
    }
    return fs.readFileSync(resolved);
  }

  /**
   * Atomically writes data using a sibling temp file + rename, optionally creating a .bak backup.
   */
  public writeFileAtomic(
    filePath: string,
    content: Buffer | string,
    options?: { backup?: boolean },
  ): { absolutePath: string; relativePath: string; backupPath?: string } {
    const resolved = this.resolveCircuitPath(filePath);
    if (fs.existsSync(resolved)) {
      const existingStat = fs.lstatSync(resolved);
      if (existingStat.isDirectory()) {
        throw new EngineeringError({
          category: 'AccessDenied',
          code: 'INVALID_PATH',
          message: `Cannot overwrite directory "${filePath}" as a circuit file.`,
          offendingIds: [filePath],
          suggestedFix: 'Choose a valid circuit file path.',
        });
      }
    }

    const dir = path.dirname(resolved);
    fs.mkdirSync(dir, { recursive: true });

    let backupPath: string | undefined;
    const shouldBackup = options?.backup ?? this.createBackupOnOverwrite;
    if (shouldBackup && fs.existsSync(resolved)) {
      backupPath = `${resolved}.bak`;
      try {
        const bakStat = fs.lstatSync(backupPath);
        if (bakStat.isSymbolicLink() || !bakStat.isFile()) {
          throw new EngineeringError({
            category: 'AccessDenied',
            code: 'SYMLINK_ESCAPE_BLOCKED',
            message: `Backup path "${this.toRelativePath(backupPath)}" is a symlink or non-file.`,
            offendingIds: [filePath],
            suggestedFix: 'Remove the symlink .bak file inside the workspace before overwriting.',
          });
        }
      } catch (err) {
        if (err instanceof EngineeringError) throw err;
        // ENOENT: no existing .bak
      }
      const bakTmp = path.join(dir, `.${path.basename(backupPath)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
      try {
        fs.copyFileSync(resolved, bakTmp);
        fs.renameSync(bakTmp, backupPath);
      } catch (err) {
        if (fs.existsSync(bakTmp)) {
          try {
            fs.unlinkSync(bakTmp);
          } catch {
            // ignore
          }
        }
        throw err;
      }
    }

    const tmpName = `.${path.basename(resolved)}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const tmpPath = path.join(dir, tmpName);
    try {
      fs.writeFileSync(tmpPath, content);
      fs.renameSync(tmpPath, resolved);
    } catch (err) {
      if (fs.existsSync(tmpPath)) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore cleanup failure
        }
      }
      throw err;
    }

    return {
      absolutePath: resolved,
      relativePath: this.toRelativePath(resolved),
      backupPath,
    };
  }

  /**
   * Recursively lists regular circuit files (.ct and .fsim.json) inside the workspace jail.
   * Skips symlinks and junctions to prevent escaping the workspace.
   */
  public listCircuitFiles(): string[] {
    if (!fs.existsSync(this.root)) return [];
    const realRoot = fs.realpathSync(this.root);
    const results: string[] = [];

    const walk = (dir: string): void => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          let realSub: string;
          try {
            realSub = fs.realpathSync(full);
          } catch {
            continue;
          }
          if (!isWithinRoot(realSub, realRoot)) continue;
          walk(full);
        } else if (entry.isFile()) {
          const lower = entry.name.toLowerCase();
          if (this.allowedExtensions.some((ext) => lower.endsWith(ext))) {
            results.push(this.toRelativePath(full));
          }
        }
      }
    };

    walk(this.root);
    results.sort();
    return results;
  }

  public checkWritable(): boolean {
    try {
      this.ensureRootExists();
      fs.accessSync(this.root, fs.constants.R_OK | fs.constants.W_OK);
      return true;
    } catch {
      return false;
    }
  }
}
