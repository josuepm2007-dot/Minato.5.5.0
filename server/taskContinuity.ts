import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  normalizeCanonicalPathSafe,
  pathsMatchCanonical,
  resolveValidatedMemoryScope,
} from './autonomous/memoryIsolation.ts';
import type { AutonomousExecutionContext } from './autonomous/types.ts';
import { STUDIO_DATA_ROOT } from './studioStore.ts';
import type { GlobalChatRun, TaskCheckpointRecord } from './types.ts';

export interface CheckpointScopeOptions {
  ownerUid?: string;
  projectId?: string;
  projectPath?: string;
  canonicalProjectRoot?: string;
  sessionId?: string;
  executionContext?: Readonly<AutonomousExecutionContext>;
  requireProject?: boolean;
}

function atomicWriteJson(targetPath: string, data: unknown): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp-${crypto.randomUUID()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tmpPath, targetPath);
}

function readJsonFile<T>(targetPath: string, fallback: T): T {
  try {
    if (!fs.existsSync(targetPath)) return fallback;
    return JSON.parse(fs.readFileSync(targetPath, 'utf-8')) as T;
  } catch {
    return fallback;
  }
}

export function computeInstructionFingerprint(
  sessionId: string,
  instruction: string,
  projectPath = ''
): string {
  const normalized = `${sessionId.trim()}::${projectPath.trim()}::${instruction
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')}`;
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 20);
}

export class TaskContinuityManager {
  private readonly filePath: string;
  private checkpoints: TaskCheckpointRecord[];

  constructor(dataRoot = STUDIO_DATA_ROOT) {
    this.filePath = path.join(dataRoot, 'task-checkpoints.json');
    this.checkpoints = readJsonFile<TaskCheckpointRecord[]>(this.filePath, []);
    if (!Array.isArray(this.checkpoints)) {
      this.checkpoints = [];
    }
  }

  private persist(): void {
    if (this.checkpoints.length > 200) {
      this.checkpoints.length = 200;
    }
    atomicWriteJson(this.filePath, this.checkpoints);
  }

  private hasValidOwner(cp: TaskCheckpointRecord): boolean {
    return typeof cp.ownerUid === 'string' && cp.ownerUid.trim().length > 0;
  }

  private checkpointMatchesScope(
    cp: TaskCheckpointRecord,
    scope: ReturnType<typeof resolveValidatedMemoryScope>,
    options?: CheckpointScopeOptions
  ): { ok: boolean; reason?: string } {
    if (!this.hasValidOwner(cp)) {
      return { ok: false, reason: 'El checkpoint no tiene ownerUid verificable.' };
    }
    if (!scope.ownerUid) {
      return { ok: false, reason: 'Se requiere ownerUid verificable para acceder al checkpoint.' };
    }
    if (cp.ownerUid!.trim() !== scope.ownerUid) {
      return { ok: false, reason: 'Acceso denegado: el checkpoint pertenece a otro usuario.' };
    }

    const cpProjectId = typeof cp.projectId === 'string' ? cp.projectId.trim() : '';
    const cpCanonical = normalizeCanonicalPathSafe(cp.canonicalProjectRoot || cp.projectPath);

    if (scope.projectId) {
      if (!cpProjectId || cpProjectId !== scope.projectId) {
        return { ok: false, reason: 'Acceso denegado: el checkpoint pertenece a otro proyecto (projectId).' };
      }
    } else if (scope.fromContext && cpProjectId) {
      return {
        ok: false,
        reason: 'Acceso denegado: AutonomousExecutionContext no autoriza el proyecto del checkpoint.',
      };
    }

    if (scope.canonicalProjectRoot) {
      if (!cpCanonical || !pathsMatchCanonical(cpCanonical, scope.canonicalProjectRoot)) {
        return {
          ok: false,
          reason: 'Acceso denegado: la ruta canónica del checkpoint no coincide con el proyecto autorizado.',
        };
      }
    } else if (scope.fromContext && cpCanonical) {
      return {
        ok: false,
        reason: 'Acceso denegado: AutonomousExecutionContext no tiene raíz canónica autorizada para este checkpoint.',
      };
    }

    if (options?.sessionId && options.sessionId.trim() && cp.sessionId !== options.sessionId.trim()) {
      return { ok: false, reason: 'Acceso denegado: el checkpoint pertenece a otra sesión.' };
    }

    if (options?.requireProject && !cpProjectId && !cpCanonical) {
      return {
        ok: false,
        reason: 'Acceso denegado: el checkpoint no posee identidad de proyecto verificable.',
      };
    }

    return { ok: true };
  }

  findDuplicateActiveTask(
    sessionId: string,
    instruction: string,
    projectPath = '',
    ownerUid?: string,
    projectId?: string
  ): TaskCheckpointRecord | null {
    const fp = computeInstructionFingerprint(sessionId, instruction, projectPath);
    const recentWindow = Date.now() - 10 * 60 * 1000;
    const cleanUid = ownerUid?.trim();
    const cleanProjId = projectId?.trim() || '';
    const normPath = normalizeCanonicalPathSafe(projectPath);
    if (!cleanUid || cleanUid === '*') return null;
    return (
      this.checkpoints.find((cp) => {
        if (cp.instructionFingerprint !== fp || cp.status !== 'active') return false;
        if (Date.parse(cp.updatedAt) < recentWindow) return false;
        if (!this.hasValidOwner(cp) || cp.ownerUid!.trim() !== cleanUid) return false;
        if (cleanProjId && cp.projectId !== cleanProjId) return false;
        if (normPath && !pathsMatchCanonical(cp.canonicalProjectRoot || cp.projectPath, normPath)) {
          return false;
        }
        return true;
      }) || null
    );
  }

  saveCheckpoint(params: {
    ownerUid?: string;
    projectId?: string;
    canonicalProjectRoot?: string;
    executionId?: string;
    executionContext?: Readonly<AutonomousExecutionContext>;
    taskId: string;
    run: GlobalChatRun;
    currentRound: number;
    projectPath?: string;
    status: TaskCheckpointRecord['status'];
    completedAgentIds: string[];
    failedAgentIds: string[];
    cancelledByUser?: boolean;
    repairAttemptCount?: number;
    maxRepairAttempts?: number;
  }): TaskCheckpointRecord {
    const scope = resolveValidatedMemoryScope({
      executionContext: params.executionContext,
      ownerUid: params.ownerUid,
      projectId: params.projectId,
      projectPath: params.projectPath,
      canonicalProjectRoot: params.canonicalProjectRoot,
      sessionId: params.run.sessionId,
      executionId: params.executionId,
    });
    const now = new Date().toISOString();
    const existingIdx = this.checkpoints.findIndex((c) => c.runId === params.run.id);
    const prev = existingIdx >= 0 ? this.checkpoints[existingIdx] : undefined;

    const resolvedOwner = scope.ownerUid || (prev?.ownerUid?.trim() ?? '');
    if (!resolvedOwner || resolvedOwner === '*') {
      throw new Error('No se puede guardar un checkpoint sin ownerUid verificable.');
    }
    if (prev?.ownerUid && prev.ownerUid.trim() !== resolvedOwner) {
      throw new Error(
        'Conflicto de aislamiento: no se permite sobrescribir un checkpoint de otro usuario.'
      );
    }

    const incomingProjectId = scope.projectId || '';
    const prevProjectId = typeof prev?.projectId === 'string' ? prev.projectId.trim() : '';
    if (prevProjectId && incomingProjectId && prevProjectId !== incomingProjectId) {
      throw new Error(
        'Conflicto de aislamiento: no se permite cambiar el projectId de un checkpoint existente.'
      );
    }

    const incomingCanonical = scope.canonicalProjectRoot || normalizeCanonicalPathSafe(params.projectPath);
    const prevCanonical = normalizeCanonicalPathSafe(prev?.canonicalProjectRoot || prev?.projectPath);
    if (prevCanonical && incomingCanonical && prevCanonical !== incomingCanonical) {
      throw new Error(
        'Conflicto de aislamiento: no se permite cambiar la raíz canónica de un checkpoint existente.'
      );
    }

    const resolvedProjectPath = incomingCanonical || prev?.projectPath || undefined;
    const fp = computeInstructionFingerprint(
      params.run.sessionId,
      params.run.instruction,
      resolvedProjectPath || ''
    );

    const record: TaskCheckpointRecord = {
      id: prev?.id || `chk-${crypto.randomUUID().slice(0, 10)}`,
      ownerUid: resolvedOwner,
      projectId: incomingProjectId || prevProjectId || undefined,
      canonicalProjectRoot: incomingCanonical || prevCanonical || undefined,
      executionId: scope.executionId || prev?.executionId || undefined,
      taskId: params.taskId,
      runId: params.run.id,
      sessionId: params.run.sessionId,
      projectPath: resolvedProjectPath,
      instruction: params.run.instruction,
      instructionFingerprint: fp,
      status: params.status,
      currentRound: params.currentRound,
      maxRounds: params.run.maxRounds,
      completedAgentIds: Array.from(new Set(params.completedAgentIds)),
      failedAgentIds: Array.from(new Set(params.failedAgentIds)),
      cancelledByUser: Boolean(params.cancelledByUser ?? prev?.cancelledByUser),
      repairAttemptCount: params.repairAttemptCount ?? prev?.repairAttemptCount ?? 0,
      maxRepairAttempts: params.maxRepairAttempts ?? prev?.maxRepairAttempts ?? 3,
      snapshotRun: JSON.parse(JSON.stringify(params.run)) as GlobalChatRun,
      createdAt: prev?.createdAt || now,
      updatedAt: now,
    };

    if (existingIdx >= 0) {
      this.checkpoints[existingIdx] = record;
    } else {
      this.checkpoints.unshift(record);
    }
    this.persist();
    return record;
  }

  getCheckpointByRunId(runId: string, options?: CheckpointScopeOptions): TaskCheckpointRecord | null {
    const cp = this.checkpoints.find((c) => c.runId === runId) || null;
    if (!cp) return null;
    if (!options) return cp;
    const scope = resolveValidatedMemoryScope({
      executionContext: options.executionContext,
      ownerUid: options.ownerUid,
      projectId: options.projectId,
      projectPath: options.projectPath,
      canonicalProjectRoot: options.canonicalProjectRoot,
      sessionId: options.sessionId,
      requireProject: options.requireProject,
    });
    const match = this.checkpointMatchesScope(cp, scope, options);
    return match.ok ? cp : null;
  }

  listCheckpoints(
    limit = 50,
    ownerUid?: string,
    options?: Omit<CheckpointScopeOptions, 'ownerUid'> & { includeUnscopedProject?: boolean }
  ): TaskCheckpointRecord[] {
    const scope = resolveValidatedMemoryScope({
      executionContext: options?.executionContext,
      ownerUid,
      projectId: options?.projectId,
      projectPath: options?.projectPath,
      canonicalProjectRoot: options?.canonicalProjectRoot,
      sessionId: options?.sessionId,
      requireProject: options?.requireProject,
    });
    if (!scope.ownerUid) {
      return [];
    }
    const cappedLimit = Math.max(1, Math.min(200, limit));
    const scoped = this.checkpoints.filter((cp) => {
      if (!this.hasValidOwner(cp) || cp.ownerUid!.trim() !== scope.ownerUid) return false;
      const cpProjectId = typeof cp.projectId === 'string' ? cp.projectId.trim() : '';
      const cpCanonical = normalizeCanonicalPathSafe(cp.canonicalProjectRoot || cp.projectPath);
      if (scope.projectId) {
        if (!cpProjectId || cpProjectId !== scope.projectId) return false;
      }
      if (scope.canonicalProjectRoot) {
        if (!cpCanonical || !pathsMatchCanonical(cpCanonical, scope.canonicalProjectRoot)) {
          return false;
        }
      }
      if (!scope.projectId && !scope.canonicalProjectRoot && options?.includeUnscopedProject === false) {
        if (cpProjectId || cpCanonical) return false;
      }
      if (options?.sessionId && options.sessionId.trim() && cp.sessionId !== options.sessionId.trim()) {
        return false;
      }
      return true;
    });
    return scoped.slice(0, cappedLimit);
  }

  canAutoRecover(runId: string, options?: CheckpointScopeOptions): { allowed: boolean; reason: string } {
    const cp = this.getCheckpointByRunId(runId, options);
    if (!cp) return { allowed: true, reason: 'Sin checkpoint previo' };
    if (cp.cancelledByUser || cp.status === 'user_cancelled') {
      return {
        allowed: false,
        reason: 'La tarea fue cancelada explícitamente por el usuario; nunca se reinicia automáticamente.',
      };
    }
    if (cp.repairAttemptCount >= cp.maxRepairAttempts) {
      return {
        allowed: false,
        reason: `Presupuesto máximo de autorreparación alcanzado (${cp.repairAttemptCount}/${cp.maxRepairAttempts}). Requiere escalación al usuario.`,
      };
    }
    return { allowed: true, reason: 'Dentro de presupuesto y no cancelada por el usuario.' };
  }

  incrementRepairAttempt(runId: string, options?: CheckpointScopeOptions): TaskCheckpointRecord | null {
    const cp = this.getCheckpointByRunId(runId, options);
    if (!cp) return null;
    cp.repairAttemptCount += 1;
    cp.updatedAt = new Date().toISOString();
    this.persist();
    return cp;
  }

  buildResumeContext(
    runId: string,
    options?: CheckpointScopeOptions
  ): {
    checkpoint: TaskCheckpointRecord;
    nextRound: number;
    completedOutputs: Record<string, string>;
    pendingAgentIds: string[];
  } {
    const cp = this.checkpoints.find((c) => c.runId === runId) || null;
    if (!cp) {
      throw new Error(`No existe un checkpoint guardado para la ejecución ${runId}.`);
    }
    if (!this.hasValidOwner(cp)) {
      throw new Error(
        'Acceso denegado: el checkpoint no posee identidad ownerUid verificable.'
      );
    }
    if (options) {
      const scope = resolveValidatedMemoryScope({
        executionContext: options.executionContext,
        ownerUid: options.ownerUid,
        projectId: options.projectId,
        projectPath: options.projectPath,
        canonicalProjectRoot: options.canonicalProjectRoot,
        sessionId: options.sessionId,
        requireProject: options.requireProject,
      });
      const check = this.checkpointMatchesScope(cp, scope, options);
      if (!check.ok) {
        throw new Error(check.reason || 'Acceso denegado al checkpoint.');
      }
    }
    if (cp.cancelledByUser) {
      throw new Error(
        'Esta ejecución fue cancelada por el usuario. Si deseas reintentarla, inicia una reanudación manual explícita.'
      );
    }
    const completedOutputs: Record<string, string> = {};
    for (const round of cp.snapshotRun.rounds || []) {
      for (const ex of round.executions || []) {
        if (ex.status === 'completed' && ex.output.trim()) {
          completedOutputs[ex.agentId] = ex.output;
        }
      }
    }
    const lastRound = cp.snapshotRun.rounds?.[cp.snapshotRun.rounds.length - 1];
    const allAgentIds = lastRound
      ? lastRound.executions.map((e) => e.agentId)
      : [...cp.completedAgentIds, ...cp.failedAgentIds];
    const pendingAgentIds = allAgentIds.filter(
      (id) => !cp.completedAgentIds.includes(id) || cp.failedAgentIds.includes(id)
    );
    return {
      checkpoint: cp,
      nextRound: Math.max(1, cp.currentRound),
      completedOutputs,
      pendingAgentIds,
    };
  }

  countSessionPendingCheckpoints(sessionId: string, ownerUid?: string, projectId?: string): number {
    const cleanUid = ownerUid?.trim();
    const cleanProjId = projectId?.trim() || '';
    if (!cleanUid || cleanUid === '*') return 0;
    return this.checkpoints.filter(
      (cp) =>
        cp.sessionId === sessionId &&
        (cp.status === 'active' || cp.status === 'interrupted') &&
        this.hasValidOwner(cp) &&
        cp.ownerUid!.trim() === cleanUid &&
        (!cleanProjId || cp.projectId === cleanProjId)
    ).length;
  }

  clearSessionPendingCheckpoints(sessionId: string, ownerUid?: string, projectId?: string): number {
    const cleanUid = ownerUid?.trim();
    const cleanProjId = projectId?.trim() || '';
    if (!cleanUid || cleanUid === '*') return 0;
    const now = new Date().toISOString();
    let cleared = 0;
    for (const cp of this.checkpoints) {
      if (
        cp.sessionId === sessionId &&
        (cp.status === 'active' || cp.status === 'interrupted') &&
        this.hasValidOwner(cp) &&
        cp.ownerUid!.trim() === cleanUid &&
        (!cleanProjId || cp.projectId === cleanProjId)
      ) {
        cp.status = 'user_cancelled';
        cp.cancelledByUser = true;
        cp.updatedAt = now;
        cleared += 1;
      }
    }
    if (cleared > 0) {
      this.persist();
    }
    return cleared;
  }
}
