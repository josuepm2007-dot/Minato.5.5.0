import fs from 'node:fs';
import path from 'node:path';
import { validateAutonomousExecutionContext } from './permissionManager.ts';
import type { AutonomousExecutionContext } from './types.ts';

export type MemoryRecordScope = 'project' | 'user' | 'global';

/**
 * Classification of a persistent memory/error/history/checkpoint record's
 * verifiable identity. Never guesses or fabricates missing projectId values.
 */
export type MemoryRecordIdentityClass =
  | 'complete'
  | 'partial'
  | 'unknown'
  | 'explicit_global';

export interface ValidatedMemoryScope {
  ownerUid: string;
  projectId: string;
  canonicalProjectRoot: string;
  projectPath: string;
  sessionId: string;
  runId: string;
  executionId: string;
  hasVerifiedProject: boolean;
  fromContext: boolean;
}

export function normalizeCanonicalPathSafe(raw?: string | null): string {
  const clean = String(raw || '').trim();
  if (!clean) return '';
  if (clean === 'global' || clean === 'unscoped' || clean === 'workspace') return '';
  const resolved = path.resolve(clean);
  try {
    return fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
  } catch {
    return resolved;
  }
}

export function isExplicitGlobalRecord(record: {
  scope?: string;
  isGlobal?: boolean;
}): boolean {
  return record.scope === 'global' && record.isGlobal === true;
}

export function classifyMemoryRecordIdentity(record: {
  ownerUid?: string | null;
  projectId?: string | null;
  projectPath?: string | null;
  canonicalProjectRoot?: string | null;
  scope?: string | null;
  isGlobal?: boolean | null;
}): MemoryRecordIdentityClass {
  if (record.scope === 'global' && record.isGlobal === true) {
    return 'explicit_global';
  }
  const hasOwner = typeof record.ownerUid === 'string' && record.ownerUid.trim().length > 0;
  if (!hasOwner) {
    return 'unknown';
  }
  const hasProjectId = typeof record.projectId === 'string' && record.projectId.trim().length > 0;
  const hasRoot =
    (typeof record.canonicalProjectRoot === 'string' &&
      normalizeCanonicalPathSafe(record.canonicalProjectRoot).length > 0) ||
    (typeof record.projectPath === 'string' &&
      normalizeCanonicalPathSafe(record.projectPath).length > 0);
  if (hasProjectId && hasRoot) {
    return 'complete';
  }
  return 'partial';
}

/**
 * Reuses Phase 1 `AutonomousExecutionContext` and `validateAutonomousExecutionContext`
 * to validate memory, error vault, continuity, history, and checkpoint operations.
 * Rejects any override of ownerUid, projectId, or canonicalProjectRoot that contradicts
 * the supplied executionContext (fail-closed).
 */
export function resolveValidatedMemoryScope(options: {
  executionContext?: Readonly<AutonomousExecutionContext>;
  ownerUid?: string;
  projectId?: string;
  projectPath?: string;
  canonicalProjectRoot?: string;
  sessionId?: string;
  runId?: string;
  executionId?: string;
  requireProject?: boolean;
}): ValidatedMemoryScope {
  const reqOwner = typeof options.ownerUid === 'string' ? options.ownerUid.trim() : '';
  const reqProjectId = typeof options.projectId === 'string' ? options.projectId.trim() : '';
  const reqProjectPath = typeof options.projectPath === 'string' ? options.projectPath.trim() : '';
  const reqCanonical = normalizeCanonicalPathSafe(
    options.canonicalProjectRoot || options.projectPath
  );

  if (options.executionContext !== undefined) {
    const check = validateAutonomousExecutionContext(options.executionContext, {
      requireProject: Boolean(options.requireProject),
    });
    if (!check.valid) {
      throw new Error(`Acceso de memoria bloqueado (fail-closed): ${check.reason}`);
    }
    const ctx = check.context;
    if (reqOwner && reqOwner !== '*' && reqOwner !== ctx.ownerUid) {
      throw new Error(
        `Conflicto de aislamiento de memoria: ownerUid "${reqOwner}" contradice AutonomousExecutionContext "${ctx.ownerUid}".`
      );
    }
    if (reqProjectId && reqProjectId !== ctx.projectId) {
      throw new Error(
        `Conflicto de aislamiento de memoria: projectId "${reqProjectId}" contradice AutonomousExecutionContext "${ctx.projectId || 'sin proyecto'}".`
      );
    }
    const ctxCanonical = normalizeCanonicalPathSafe(ctx.canonicalProjectRoot || ctx.projectPath);
    if (reqCanonical && ctxCanonical && reqCanonical !== ctxCanonical) {
      throw new Error(
        `Conflicto de aislamiento de memoria: canonicalProjectRoot no coincide con AutonomousExecutionContext.`
      );
    }
    if (reqCanonical && !ctxCanonical) {
      throw new Error(
        'Conflicto de aislamiento de memoria: no se permite inyectar una ruta de proyecto cuando AutonomousExecutionContext no tiene proyecto verificado.'
      );
    }
    return {
      ownerUid: ctx.ownerUid,
      projectId: ctx.projectId,
      canonicalProjectRoot: ctxCanonical,
      projectPath: ctx.projectPath || ctxCanonical,
      sessionId: ctx.sessionId || (options.sessionId?.trim() ?? ''),
      runId: ctx.runId || (options.runId?.trim() ?? ''),
      executionId: ctx.executionId || (options.executionId?.trim() ?? ''),
      hasVerifiedProject: Boolean(ctx.projectId || ctxCanonical),
      fromContext: true,
    };
  }

  if (reqOwner === '*') {
    throw new Error('Acceso de memoria bloqueado: comodín ownerUid "*" no permitido.');
  }
  const hasVerifiedProject = Boolean(reqProjectId || reqCanonical);
  if (options.requireProject && !hasVerifiedProject) {
    throw new Error(
      'Acceso de memoria bloqueado: se requiere projectId o canonicalProjectRoot verificado.'
    );
  }
  return {
    ownerUid: reqOwner,
    projectId: reqProjectId,
    canonicalProjectRoot: reqCanonical,
    projectPath: reqProjectPath ? normalizeCanonicalPathSafe(reqProjectPath) : reqCanonical,
    sessionId: options.sessionId?.trim() || '',
    runId: options.runId?.trim() || '',
    executionId: options.executionId?.trim() || '',
    hasVerifiedProject,
    fromContext: false,
  };
}

export function pathsMatchCanonical(a?: string | null, b?: string | null): boolean {
  const na = normalizeCanonicalPathSafe(a);
  const nb = normalizeCanonicalPathSafe(b);
  if (!na || !nb) return false;
  return na === nb;
}
