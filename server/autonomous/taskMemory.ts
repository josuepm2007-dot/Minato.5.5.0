import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sanitizeVaultText } from '../errorIntelligenceVault.ts';
import {
  classifyMemoryRecordIdentity,
  isExplicitGlobalRecord,
  normalizeCanonicalPathSafe,
  resolveValidatedMemoryScope,
  type MemoryRecordIdentityClass,
  type MemoryRecordScope,
} from './memoryIsolation.ts';
import type { AutonomousExecutionContext, TaskMemoryEntry } from './types.ts';

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomUUID().slice(0, 6)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tmp, filePath);
}

export class TaskMemoryStore {
  private readonly persistPath?: string;
  private readonly maxEntries: number;
  private entries = new Map<string, TaskMemoryEntry>();

  constructor(options?: { dataDir?: string; maxEntries?: number }) {
    const envMax = Number(process.env.MINATO_TASK_MEMORY_MAX_ENTRIES || 0);
    this.maxEntries = Math.max(
      100,
      Math.min(5000, options?.maxEntries ?? (Number.isFinite(envMax) && envMax > 0 ? envMax : 1000))
    );
    if (options?.dataDir) {
      this.persistPath = path.join(options.dataDir, 'autonomous-task-memory.json');
      this.loadFromDisk();
    }
  }

  private isExpired(entry: TaskMemoryEntry, nowMs = Date.now()): boolean {
    if (!entry.expiresAt) return false;
    const exp = Date.parse(entry.expiresAt);
    return Number.isFinite(exp) && exp <= nowMs;
  }

  pruneExpired(): number {
    const nowMs = Date.now();
    let removed = 0;
    for (const [id, entry] of this.entries.entries()) {
      if (this.isExpired(entry, nowMs)) {
        this.entries.delete(id);
        removed += 1;
      }
    }
    if (removed > 0) this.saveToDisk();
    return removed;
  }

  private loadFromDisk(): void {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.persistPath, 'utf-8')) as {
        entries?: TaskMemoryEntry[];
      };
      if (Array.isArray(raw.entries)) {
        const nowMs = Date.now();
        for (const e of raw.entries) {
          if (e?.id && !this.isExpired(e, nowMs)) {
            // Preserve legacy records untouched without inventing projectId or deleting them.
            const identityClass = classifyMemoryRecordIdentity(e);
            this.entries.set(e.id, { ...e, isAuthority: false, identityClass });
          }
        }
      }
    } catch {
      // Ignore corrupt memory store
    }
  }

  private saveToDisk(): void {
    if (!this.persistPath) return;
    try {
      const nowMs = Date.now();
      const arr = Array.from(this.entries.values())
        .filter((e) => !this.isExpired(e, nowMs))
        .sort((a, b) => Number(b.verified) - Number(a.verified) || b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, this.maxEntries);
      writeJsonAtomic(this.persistPath, { entries: arr });
    } catch {
      // Non-fatal
    }
  }

  upsert(input: {
    id?: string;
    ownerUid?: string;
    projectId?: string;
    canonicalProjectRoot?: string;
    scope?: MemoryRecordScope;
    isGlobal?: boolean;
    sessionId?: string;
    runId?: string;
    executionId?: string;
    executionContext?: Readonly<AutonomousExecutionContext>;
    kind: TaskMemoryEntry['kind'];
    title: string;
    summary: string;
    tags?: string[];
    engine?: string;
    toolName?: string;
    procedureSteps?: string[];
    verified?: boolean;
    ttlMs?: number;
  }): TaskMemoryEntry {
    const scopeInfo = resolveValidatedMemoryScope({
      executionContext: input.executionContext,
      ownerUid: input.ownerUid,
      projectId: input.projectId,
      canonicalProjectRoot: input.canonicalProjectRoot,
      sessionId: input.sessionId,
      runId: input.runId,
      executionId: input.executionId,
    });
    const explicitGlobal = input.scope === 'global' && input.isGlobal === true;
    const ownerUid = explicitGlobal ? scopeInfo.ownerUid || 'global' : scopeInfo.ownerUid;
    if (!explicitGlobal && !ownerUid) {
      throw new Error('Escritura en TaskMemory bloqueada: ownerUid obligatorio.');
    }

    const existing = input.id ? this.entries.get(input.id) : undefined;
    if (existing) {
      if ((existing.ownerUid || '').trim() !== ownerUid) {
        throw new Error('No autorizado para modificar esta entrada de memoria.');
      }
      if (
        existing.projectId &&
        scopeInfo.projectId &&
        existing.projectId !== scopeInfo.projectId
      ) {
        throw new Error(
          'Conflicto de aislamiento: no se puede sobrescribir una memoria de otro proyecto.'
        );
      }
    }

    const effectiveProjectId = explicitGlobal
      ? undefined
      : scopeInfo.projectId || existing?.projectId || undefined;
    const effectiveCanonicalRoot = explicitGlobal
      ? undefined
      : normalizeCanonicalPathSafe(
          scopeInfo.canonicalProjectRoot || existing?.canonicalProjectRoot
        ) || undefined;
    const effectiveScope: MemoryRecordScope = explicitGlobal
      ? 'global'
      : effectiveProjectId
        ? 'project'
        : 'user';

    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const id = existing?.id || input.id?.trim() || `mem-${crypto.randomUUID().slice(0, 10)}`;
    const expiresAt =
      typeof input.ttlMs === 'number' && Number.isFinite(input.ttlMs) && input.ttlMs > 0
        ? new Date(nowMs + input.ttlMs).toISOString()
        : existing?.expiresAt;

    const entry: TaskMemoryEntry = {
      id,
      ownerUid,
      projectId: effectiveProjectId,
      canonicalProjectRoot: effectiveCanonicalRoot,
      scope: effectiveScope,
      isGlobal: explicitGlobal ? true : undefined,
      sessionId: scopeInfo.sessionId || existing?.sessionId || undefined,
      runId: scopeInfo.runId || existing?.runId || undefined,
      executionId: scopeInfo.executionId || existing?.executionId || undefined,
      kind: input.kind,
      title: sanitizeVaultText(input.title).slice(0, 180),
      summary: sanitizeVaultText(input.summary).slice(0, 1200),
      tags: Array.from(
        new Set((input.tags || []).map((t) => sanitizeVaultText(t).toLowerCase().trim()).filter(Boolean))
      ).slice(0, 24),
      engine: input.engine,
      toolName: input.toolName,
      procedureSteps: input.procedureSteps?.map((s) => sanitizeVaultText(s).slice(0, 260)).slice(0, 30),
      verified: Boolean(input.verified ?? existing?.verified ?? false),
      isAuthority: false,
      expiresAt,
      usageCount: existing?.usageCount ?? 0,
      successCount: existing?.successCount ?? 0,
      lastUsedAt: existing?.lastUsedAt,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    entry.identityClass = classifyMemoryRecordIdentity(entry);
    this.entries.set(id, entry);
    this.saveToDisk();
    return entry;
  }

  recordOutcome(id: string, ownerUid: string, succeeded: boolean, projectId?: string): void {
    const cleanOwner = String(ownerUid || '').trim();
    if (!cleanOwner) return;
    const rec = this.entries.get(id);
    if (!rec || (rec.ownerUid || '').trim() !== cleanOwner) return;
    if (projectId && rec.projectId !== projectId) return;
    rec.usageCount += 1;
    if (succeeded) rec.successCount += 1;
    rec.lastUsedAt = new Date().toISOString();
    rec.updatedAt = rec.lastUsedAt;
    this.saveToDisk();
  }

  recordErrorSolution(input: {
    ownerUid?: string;
    projectId?: string;
    canonicalProjectRoot?: string;
    scope?: MemoryRecordScope;
    isGlobal?: boolean;
    sessionId?: string;
    runId?: string;
    executionId?: string;
    executionContext?: Readonly<AutonomousExecutionContext>;
    errorSignature: string;
    solution: string;
    engine?: string;
    toolName?: string;
    verified?: boolean;
  }): TaskMemoryEntry {
    const scopeInfo = resolveValidatedMemoryScope({
      executionContext: input.executionContext,
      ownerUid: input.ownerUid,
      projectId: input.projectId,
      canonicalProjectRoot: input.canonicalProjectRoot,
      sessionId: input.sessionId,
      runId: input.runId,
      executionId: input.executionId,
    });
    const explicitGlobal = input.scope === 'global' && input.isGlobal === true;
    const effectiveOwner = explicitGlobal ? scopeInfo.ownerUid || 'global' : scopeInfo.ownerUid;
    const normSig = sanitizeVaultText(input.errorSignature).slice(0, 140);
    // Deduplicate strictly within the same (ownerUid, projectId, scope) boundary.
    const existing = Array.from(this.entries.values()).find((e) => {
      if (e.kind !== 'error_solution') return false;
      if (e.title.toLowerCase() !== normSig.toLowerCase()) return false;
      if (explicitGlobal) return isExplicitGlobalRecord(e);
      if ((e.ownerUid || '').trim() !== effectiveOwner) return false;
      if ((e.projectId || '') !== (scopeInfo.projectId || '')) return false;
      return true;
    });
    return this.upsert({
      id: existing?.id,
      ownerUid: effectiveOwner,
      projectId: explicitGlobal ? undefined : scopeInfo.projectId || undefined,
      canonicalProjectRoot: explicitGlobal ? undefined : scopeInfo.canonicalProjectRoot || undefined,
      scope: explicitGlobal ? 'global' : scopeInfo.projectId ? 'project' : 'user',
      isGlobal: explicitGlobal ? true : undefined,
      sessionId: scopeInfo.sessionId || undefined,
      runId: scopeInfo.runId || undefined,
      executionId: scopeInfo.executionId || undefined,
      executionContext: input.executionContext,
      kind: 'error_solution',
      title: normSig,
      summary: input.solution,
      engine: input.engine,
      toolName: input.toolName,
      tags: ['error_solution', input.engine || 'general', ...(input.toolName ? [input.toolName] : [])],
      verified: input.verified ?? true,
    });
  }

  /**
   * Lists memories with fail-closed pre-filtering BEFORE scoring:
   * - Records without verifiable ownerUid are excluded (unless explicitly global).
   * - When projectId (or executionContext with a project) is active, ONLY entries belonging
   *   to that exact (ownerUid, projectId[, canonicalProjectRoot]) OR explicitly marked
   *   global entries (scope === 'global' && isGlobal === true) are returned.
   * - Unclassified legacy entries missing projectId are NEVER injected into private project contexts.
   * - When no project context is active, private project entries are excluded.
   */
  list(
    ownerUid = '',
    filter?: {
      kind?: TaskMemoryEntry['kind'];
      query?: string;
      projectId?: string;
      canonicalProjectRoot?: string;
      executionContext?: Readonly<AutonomousExecutionContext>;
      verifiedOnly?: boolean;
      includeExplicitGlobal?: boolean;
      scopeOnly?: MemoryRecordScope;
    }
  ): TaskMemoryEntry[] {
    const scopeInfo = resolveValidatedMemoryScope({
      executionContext: filter?.executionContext,
      ownerUid: ownerUid || undefined,
      projectId: filter?.projectId,
      canonicalProjectRoot: filter?.canonicalProjectRoot,
    });
    const effectiveOwner = scopeInfo.ownerUid;
    const effectiveProjectId = scopeInfo.projectId;
    const effectiveCanonical = scopeInfo.canonicalProjectRoot;
    const includeGlobal = filter?.includeExplicitGlobal !== false;

    const nowMs = Date.now();
    const q = String(filter?.query || '').trim().toLowerCase();
    const tokens = q ? q.split(/\s+/).filter(Boolean) : [];

    // Pre-filter strictly by security/isolation scope BEFORE any token/BM25 scoring.
    const mine = Array.from(this.entries.values()).filter((e) => {
      if (this.isExpired(e, nowMs)) return false;
      if (filter?.kind && e.kind !== filter.kind) return false;
      if (filter?.verifiedOnly && !e.verified) return false;

      const entryIsGlobal = isExplicitGlobalRecord(e);
      if (filter?.scopeOnly === 'global') {
        return entryIsGlobal;
      }
      if (entryIsGlobal) {
        return includeGlobal && filter?.scopeOnly !== 'project' && filter?.scopeOnly !== 'user';
      }

      const entryOwner = typeof e.ownerUid === 'string' ? e.ownerUid.trim() : '';
      if (!entryOwner || !effectiveOwner || entryOwner !== effectiveOwner) {
        return false;
      }

      if (effectiveProjectId) {
        // Strictly exclude records without projectId or belonging to another project.
        if (!e.projectId || e.projectId !== effectiveProjectId) return false;
        if (effectiveCanonical && e.canonicalProjectRoot) {
          const entryRoot = normalizeCanonicalPathSafe(e.canonicalProjectRoot);
          if (entryRoot && entryRoot !== effectiveCanonical) return false;
        }
        return true;
      }

      // No project context active: NEVER leak private project-scoped records.
      if (e.projectId || e.scope === 'project') {
        return false;
      }
      // Also exclude unknown/partial legacy entries unless explicitly querying user-only scope.
      if (filter?.scopeOnly === 'user') {
        return e.scope === 'user';
      }
      return false;
    });

    if (tokens.length === 0) {
      return mine.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    }
    return mine
      .map((entry) => {
        const hay = `${entry.title} ${entry.summary} ${entry.tags.join(' ')} ${entry.engine || ''} ${entry.toolName || ''}`.toLowerCase();
        const score = tokens.reduce((acc, tok) => acc + (hay.includes(tok) ? 1 : 0), 0);
        return { entry, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || b.entry.updatedAt.localeCompare(a.entry.updatedAt))
      .map((x) => x.entry);
  }

  /**
   * Read-only diagnostic classification of stored records without modifying or deleting any entry.
   */
  auditIdentityClasses(ownerUid?: string): Record<MemoryRecordIdentityClass, number> {
    const counts: Record<MemoryRecordIdentityClass, number> = {
      complete: 0,
      partial: 0,
      unknown: 0,
      explicit_global: 0,
    };
    const cleanOwner = ownerUid?.trim();
    for (const e of this.entries.values()) {
      if (cleanOwner && !isExplicitGlobalRecord(e) && (e.ownerUid || '').trim() !== cleanOwner) {
        continue;
      }
      counts[classifyMemoryRecordIdentity(e)] += 1;
    }
    return counts;
  }

  delete(id: string, ownerUid = '', projectId?: string): boolean {
    const cleanOwner = String(ownerUid || '').trim();
    if (!cleanOwner) return false;
    const rec = this.entries.get(id);
    if (!rec || (rec.ownerUid || '').trim() !== cleanOwner) return false;
    if (projectId && rec.projectId !== projectId) return false;
    this.entries.delete(id);
    this.saveToDisk();
    return true;
  }

  stats(
    ownerUid = '',
    projectId?: string
  ): { totalEntries: number; verifiedSolutions: number; procedures: number; maxEntries: number } {
    const cleanOwner = String(ownerUid || '').trim();
    const nowMs = Date.now();
    const mine = Array.from(this.entries.values()).filter((e) => {
      if (this.isExpired(e, nowMs)) return false;
      if (!cleanOwner || (e.ownerUid || '').trim() !== cleanOwner) return false;
      if (projectId && e.projectId !== projectId) return false;
      return true;
    });
    return {
      totalEntries: mine.length,
      verifiedSolutions: mine.filter((e) => e.kind === 'error_solution' && e.verified).length,
      procedures: mine.filter((e) => e.kind === 'procedure').length,
      maxEntries: this.maxEntries,
    };
  }
}

