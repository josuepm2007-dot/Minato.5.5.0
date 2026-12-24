/**
 * Deterministic lifecycle and identity controller for frontend autonomous plans,
 * approvals, resumptions, and retries (aligned with AutonomousExecutionContext).
 *
 * Guarantees (fail-closed):
 * - Every committed plan is bound to an exact instruction snapshot, monotonic planId,
 *   and full execution identity (ownerUid, projectId, projectPath, canonicalProjectRoot,
 *   sessionId, runId, executionId).
 * - Any change to owner, project, projectPath, canonicalProjectRoot, session, or instruction
 *   immediately invalidates the active plan and clears pending approval execution eligibility.
 * - Invalidating the active plan preserves historical records separately without allowing
 *   invalidated plans to be executed, approved, or resurrected (even when re-typing text).
 * - Out-of-order async responses from earlier requests or contexts are discarded.
 * - Incomplete or contradictory identities are rejected fail-closed before mutations/approvals.
 */
export interface PlanContextBinding {
  ownerUid?: string;
  sessionId?: string;
  projectId?: string;
  projectPath?: string;
  canonicalProjectRoot?: string;
  runId?: string;
  executionId?: string;
}

export interface NormalizedPlanContextBinding {
  ownerUid: string;
  sessionId: string;
  projectId: string;
  projectPath: string;
  canonicalProjectRoot: string;
  runId: string;
  executionId: string;
}

export interface KnownProjectIdentity {
  projectId: string;
  path: string;
  canonicalProjectRoot?: string;
}

export interface BoundAutonomousPlan<TPlan> {
  planId: string;
  instructionSnapshot: string;
  ownerUid: string;
  sessionId: string;
  projectId: string;
  projectPath: string;
  canonicalProjectRoot?: string;
  runId?: string;
  executionId?: string;
  createdAtSeq: number;
  analysis: TPlan;
  approvalId?: string;
  invalidated?: boolean;
  invalidationReason?: string;
  invalidatedAt?: string;
  updatedAt?: string;
}

export type PlanValidationFailureReason =
  | 'no_plan'
  | 'stale_plan'
  | 'instruction_mismatch'
  | 'plan_id_mismatch'
  | 'owner_mismatch'
  | 'project_mismatch'
  | 'canonical_root_mismatch'
  | 'session_mismatch'
  | 'run_mismatch'
  | 'execution_mismatch'
  | 'incomplete_context'
  | 'contradictory_context'
  | 'approval_mismatch';

export type ContextValidationResult =
  | { ok: true; binding: NormalizedPlanContextBinding }
  | {
      ok: false;
      reason: PlanValidationFailureReason;
      message: string;
    };

export type PlanExecutionValidation<TPlan> =
  | { ok: true; plan: BoundAutonomousPlan<TPlan> }
  | {
      ok: false;
      reason: PlanValidationFailureReason;
      message: string;
    };

export interface ContextValidationOptions {
  requiresMutation?: boolean;
  knownProjects?: readonly KnownProjectIdentity[];
  requireOwner?: boolean;
  requireSession?: boolean;
  requireRunMatch?: boolean;
  requireExecutionMatch?: boolean;
}

const MAX_INVALIDATED_HISTORY = 50;

function normalizePathValue(raw?: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (trimmed === '/') return '/';
  return trimmed.replace(/[\\/]+$/, '');
}

export function normalizePlanContextBinding(
  binding?: PlanContextBinding | null
): NormalizedPlanContextBinding {
  return {
    ownerUid: String(binding?.ownerUid || '').trim(),
    sessionId: String(binding?.sessionId || '').trim(),
    projectId: String(binding?.projectId || '').trim(),
    projectPath: normalizePathValue(binding?.projectPath),
    canonicalProjectRoot: normalizePathValue(binding?.canonicalProjectRoot),
    runId: String(binding?.runId || '').trim(),
    executionId: String(binding?.executionId || '').trim(),
  };
}

/**
 * Validates that a single context binding is internally coherent and (when mutating)
 * contains verifiable project identity.
 */
export function validateContextCoherence(
  binding?: PlanContextBinding | null,
  options?: ContextValidationOptions
): ContextValidationResult {
  const norm = normalizePlanContextBinding(binding);

  if (options?.requireOwner && !norm.ownerUid) {
    return {
      ok: false,
      reason: 'incomplete_context',
      message: 'Falta la identidad del usuario (ownerUid) para validar esta operación.',
    };
  }
  if (options?.requireSession && !norm.sessionId) {
    return {
      ok: false,
      reason: 'incomplete_context',
      message: 'Falta la identidad de la sesión (sessionId) para validar esta operación.',
    };
  }

  const hasProjectId = Boolean(norm.projectId);
  const hasProjectPath = Boolean(norm.projectPath);

  if (options?.requiresMutation && (!hasProjectId || !hasProjectPath)) {
    return {
      ok: false,
      reason: 'incomplete_context',
      message:
        'Operación de modificación bloqueada: se requiere identidad verificable del proyecto (projectId y projectPath).',
    };
  }

  if (hasProjectId !== hasProjectPath && (hasProjectId || hasProjectPath)) {
    // Reject partial/unverified project bindings when canonicalRoot is also set or when mutating
    if (options?.requiresMutation || norm.canonicalProjectRoot) {
      return {
        ok: false,
        reason: 'contradictory_context',
        message:
          'Contexto de proyecto incompleto o contradictorio: projectId y projectPath deben estar ambos definidos y corresponder al mismo proyecto.',
      };
    }
  }

  if (
    norm.canonicalProjectRoot &&
    norm.projectPath &&
    norm.canonicalProjectRoot !== norm.projectPath
  ) {
    // Check knownProjects before rejecting in case projectPath is a valid alias/symlink of canonicalProjectRoot
    const matched = options?.knownProjects?.find(
      (p) =>
        p.projectId === norm.projectId &&
        normalizePathValue(p.path) === norm.projectPath &&
        normalizePathValue(p.canonicalProjectRoot) === norm.canonicalProjectRoot
    );
    if (!matched) {
      return {
        ok: false,
        reason: 'canonical_root_mismatch',
        message:
          'La raíz canónica del proyecto (canonicalProjectRoot) no coincide con projectPath. Operación bloqueada por seguridad.',
      };
    }
  }

  if (options?.knownProjects && options.knownProjects.length > 0) {
    const byId = hasProjectId
      ? options.knownProjects.find((p) => p.projectId === norm.projectId)
      : undefined;
    const byPath = hasProjectPath
      ? options.knownProjects.find((p) => normalizePathValue(p.path) === norm.projectPath)
      : undefined;

    if (byId && hasProjectPath && normalizePathValue(byId.path) !== norm.projectPath) {
      return {
        ok: false,
        reason: 'contradictory_context',
        message: `El projectId "${norm.projectId}" no coincide con la ruta "${norm.projectPath}". Contexto contradictorio bloqueado.`,
      };
    }
    if (byPath && hasProjectId && byPath.projectId !== norm.projectId) {
      return {
        ok: false,
        reason: 'contradictory_context',
        message: `La ruta "${norm.projectPath}" pertenece al proyecto "${byPath.projectId}", no a "${norm.projectId}". Contexto contradictorio bloqueado.`,
      };
    }
    const refProject = byId || byPath;
    if (refProject?.canonicalProjectRoot && norm.canonicalProjectRoot) {
      const refCanon = normalizePathValue(refProject.canonicalProjectRoot);
      if (refCanon && refCanon !== norm.canonicalProjectRoot) {
        return {
          ok: false,
          reason: 'canonical_root_mismatch',
          message:
            'La raíz canónica proporcionada contradice la raíz canónica registrada del proyecto. Operación bloqueada.',
        };
      }
    }
  }

  return { ok: true, binding: norm };
}

/**
 * Strictly compares an entity's bound identity (plan, approval, run, checkpoint)
 * against the active context. Fail-closed on any mismatch or contradiction.
 */
export function validateIdentityMatch(
  boundIdentity?: PlanContextBinding | null,
  activeContext?: PlanContextBinding | null,
  options?: ContextValidationOptions & {
    kindLabel?: string;
    strictWhenActiveHasField?: boolean;
  }
): ContextValidationResult {
  const label = options?.kindLabel || 'El plan';
  const boundCoherence = validateContextCoherence(boundIdentity, {
    knownProjects: options?.knownProjects,
    requiresMutation: options?.requiresMutation,
    requireOwner: options?.requireOwner,
    requireSession: options?.requireSession,
  });
  if (!boundCoherence.ok) return boundCoherence;

  const activeCoherence = validateContextCoherence(activeContext, {
    knownProjects: options?.knownProjects,
    requiresMutation: options?.requiresMutation,
    requireOwner: options?.requireOwner,
    requireSession: options?.requireSession,
  });
  if (!activeCoherence.ok) return activeCoherence;

  const bound = boundCoherence.binding;
  const active = activeCoherence.binding;

  // Owner identity: if either side defines ownerUid, both must match exactly.
  if (bound.ownerUid || active.ownerUid) {
    if (bound.ownerUid !== active.ownerUid) {
      return {
        ok: false,
        reason: 'owner_mismatch',
        message: `${label} pertenece a otro usuario ("${bound.ownerUid || 'sin usuario'}") y no puede reutilizarse con "${active.ownerUid || 'sin usuario'}".`,
      };
    }
  }

  // Project identity: both projectId and projectPath must match exactly.
  if (bound.projectId !== active.projectId || bound.projectPath !== active.projectPath) {
    return {
      ok: false,
      reason: 'project_mismatch',
      message: `${label} pertenece al proyecto "${bound.projectId || bound.projectPath || 'ninguno'}" y el proyecto activo es "${active.projectId || active.projectPath || 'ninguno'}".`,
    };
  }

  // Canonical root: if either side defines canonicalProjectRoot, both must match exactly.
  if (bound.canonicalProjectRoot || active.canonicalProjectRoot) {
    if (
      bound.canonicalProjectRoot &&
      active.canonicalProjectRoot &&
      bound.canonicalProjectRoot !== active.canonicalProjectRoot
    ) {
      return {
        ok: false,
        reason: 'canonical_root_mismatch',
        message: `${label} tiene una raíz canónica incompatible ("${bound.canonicalProjectRoot}" vs "${active.canonicalProjectRoot}").`,
      };
    }
    if (bound.canonicalProjectRoot && !active.canonicalProjectRoot && options?.requiresMutation) {
      return {
        ok: false,
        reason: 'canonical_root_mismatch',
        message: `${label} está vinculado a la raíz canónica "${bound.canonicalProjectRoot}", pero el contexto activo no proporciona una raíz verificable.`,
      };
    }
  }

  // Session identity: must match exactly.
  if (bound.sessionId !== active.sessionId) {
    return {
      ok: false,
      reason: 'session_mismatch',
      message: `${label} pertenece a la sesión "${bound.sessionId || 'ninguna'}" y la sesión activa es "${active.sessionId || 'ninguna'}".`,
    };
  }

  // Run identity: enforce when requested or when both sides specify runId.
  if (options?.requireRunMatch && (!bound.runId || !active.runId)) {
    return {
      ok: false,
      reason: 'run_mismatch',
      message: `${label} requiere un runId verificable coincidente para continuar.`,
    };
  }
  if (
    (bound.runId && active.runId && bound.runId !== active.runId) ||
    (options?.strictWhenActiveHasField && (bound.runId || active.runId) && bound.runId !== active.runId)
  ) {
    return {
      ok: false,
      reason: 'run_mismatch',
      message: `${label} pertenece a la ejecución "${bound.runId}" y no puede reutilizarse en "${active.runId}".`,
    };
  }

  // Execution identity: enforce when requested or when both sides specify executionId.
  if (options?.requireExecutionMatch && (!bound.executionId || !active.executionId)) {
    return {
      ok: false,
      reason: 'execution_mismatch',
      message: `${label} requiere un executionId verificable coincidente para continuar.`,
    };
  }
  if (
    (bound.executionId && active.executionId && bound.executionId !== active.executionId) ||
    (options?.strictWhenActiveHasField &&
      (bound.executionId || active.executionId) &&
      bound.executionId !== active.executionId)
  ) {
    return {
      ok: false,
      reason: 'execution_mismatch',
      message: `${label} pertenece al executionId "${bound.executionId}" y no puede reutilizarse en "${active.executionId}".`,
    };
  }

  return { ok: true, binding: bound };
}

/**
 * Validates an approval record against the active context and optional expected plan/instruction.
 * Rejects approvals belonging to another user, project, canonicalProjectRoot, session, run, or execution.
 */
export function validateApprovalContextMatch(
  approvalIdentity: PlanContextBinding & {
    approvalId?: string;
    instruction?: string;
  },
  activeContext: PlanContextBinding,
  options?: ContextValidationOptions & {
    expectedInstruction?: string;
    expectedPlan?: PlanContextBinding | null;
  }
): ContextValidationResult {
  const aprCheck = validateIdentityMatch(approvalIdentity, activeContext, {
    ...options,
    kindLabel: 'La aprobación',
    strictWhenActiveHasField: true,
  });
  if (!aprCheck.ok) return aprCheck;

  if (options?.expectedPlan) {
    const planCheck = validateIdentityMatch(approvalIdentity, options.expectedPlan, {
      ...options,
      kindLabel: 'La aprobación',
      strictWhenActiveHasField: true,
    });
    if (!planCheck.ok) {
      return {
        ok: false,
        reason: planCheck.reason === 'owner_mismatch' || planCheck.reason === 'project_mismatch' || planCheck.reason === 'session_mismatch' || planCheck.reason === 'run_mismatch' || planCheck.reason === 'execution_mismatch' || planCheck.reason === 'canonical_root_mismatch'
          ? planCheck.reason
          : 'approval_mismatch',
        message: planCheck.message,
      };
    }
  }

  if (
    options?.expectedInstruction !== undefined &&
    approvalIdentity.instruction !== undefined &&
    approvalIdentity.instruction.trim() !== options.expectedInstruction.trim()
  ) {
    return {
      ok: false,
      reason: 'instruction_mismatch',
      message:
        'La solicitud actual no coincide con la instrucción para la que se concedió la aprobación.',
    };
  }

  return aprCheck;
}

/**
 * Validates a resume or retry attempt to guarantee it remains strictly locked
 * to its original execution identity.
 */
export function validateResumeOrRetryContext(
  originalIdentity: PlanContextBinding,
  activeContext: PlanContextBinding,
  options?: ContextValidationOptions
): ContextValidationResult {
  return validateIdentityMatch(originalIdentity, activeContext, {
    ...options,
    kindLabel: 'La ejecución original',
  });
}

function coreContextEquals(
  a: NormalizedPlanContextBinding,
  b: NormalizedPlanContextBinding
): boolean {
  return (
    a.ownerUid === b.ownerUid &&
    a.sessionId === b.sessionId &&
    a.projectId === b.projectId &&
    a.projectPath === b.projectPath &&
    a.canonicalProjectRoot === b.canonicalProjectRoot
  );
}

export class AutonomousPlanLifecycleController<TPlan> {
  private latestSeq = 0;
  private invalidatedAtSeq = 0;
  private planCounter = 0;
  private activePlan: BoundAutonomousPlan<TPlan> | null = null;
  private invalidatedHistory: BoundAutonomousPlan<TPlan>[] = [];
  private activeAbortController: AbortController | null = null;
  private currentInstructionSnapshot = '';
  private currentBinding = normalizePlanContextBinding();

  private archiveActivePlan(reason: string): void {
    if (!this.activePlan) return;
    const archived: BoundAutonomousPlan<TPlan> = {
      ...this.activePlan,
      approvalId: undefined,
      invalidated: true,
      invalidationReason: reason,
      invalidatedAt: new Date().toISOString(),
    };
    this.invalidatedHistory.unshift(archived);
    if (this.invalidatedHistory.length > MAX_INVALIDATED_HISTORY) {
      this.invalidatedHistory.length = MAX_INVALIDATED_HISTORY;
    }
  }

  /**
   * Synchronizes the current instruction. Any real change immediately invalidates
   * the active plan, clears pending approval references, and aborts in-flight plan requests.
   * Returns true if an active plan or in-flight request was invalidated.
   */
  onInstructionChange(nextInstruction: string): boolean {
    const normalized = String(nextInstruction || '').trim();
    if (normalized === this.currentInstructionSnapshot) {
      return false;
    }
    this.currentInstructionSnapshot = normalized;
    const hadState = this.activePlan !== null || this.activeAbortController !== null;
    this.invalidate('instruction_changed');
    return hadState;
  }

  /**
   * Synchronizes the active owner/session/project/canonicalProjectRoot binding.
   * Any switch immediately invalidates any committed or in-flight autonomous plan
   * to prevent cross-user, cross-project, or cross-session execution.
   */
  onContextChange(nextBinding?: PlanContextBinding): boolean {
    const norm = normalizePlanContextBinding(nextBinding);
    const runChanged =
      Boolean(this.currentBinding.runId && norm.runId && this.currentBinding.runId !== norm.runId);
    const execChanged =
      Boolean(
        this.currentBinding.executionId &&
          norm.executionId &&
          this.currentBinding.executionId !== norm.executionId
      );
    if (coreContextEquals(norm, this.currentBinding) && !runChanged && !execChanged) {
      // Keep non-empty runId/executionId if newly populated without altering identity
      if (!this.currentBinding.runId && norm.runId) {
        this.currentBinding = { ...this.currentBinding, runId: norm.runId };
      }
      if (!this.currentBinding.executionId && norm.executionId) {
        this.currentBinding = { ...this.currentBinding, executionId: norm.executionId };
      }
      return false;
    }
    const reason =
      norm.ownerUid !== this.currentBinding.ownerUid
        ? 'owner_changed'
        : norm.projectId !== this.currentBinding.projectId ||
            norm.projectPath !== this.currentBinding.projectPath
          ? 'project_changed'
          : norm.canonicalProjectRoot !== this.currentBinding.canonicalProjectRoot
            ? 'canonical_root_changed'
            : norm.sessionId !== this.currentBinding.sessionId
              ? 'session_changed'
              : runChanged
                ? 'run_changed'
                : 'execution_changed';
    this.currentBinding = norm;
    const hadState = this.activePlan !== null || this.activeAbortController !== null;
    this.invalidate(reason);
    return hadState;
  }

  /**
   * Starts a new planning request for the given instruction and identity snapshot,
   * aborting any previous in-flight request.
   */
  beginRequest(
    instruction: string,
    binding?: PlanContextBinding
  ): {
    seq: number;
    instructionSnapshot: string;
    bindingSnapshot: NormalizedPlanContextBinding;
    signal: AbortSignal;
  } {
    const snapshot = String(instruction || '').trim();
    const bindingSnapshot = normalizePlanContextBinding(binding);
    this.currentInstructionSnapshot = snapshot;
    this.currentBinding = bindingSnapshot;
    this.abortInFlight();
    const seq = ++this.latestSeq;
    const controller = new AbortController();
    this.activeAbortController = controller;
    return { seq, instructionSnapshot: snapshot, bindingSnapshot, signal: controller.signal };
  }

  /**
   * Commits a server response ONLY if it matches the latest request sequence,
   * was not invalidated while in flight, still matches the current instruction,
   * AND strictly matches the active identity binding (and optional server executionContext).
   */
  commitResponse(
    seq: number,
    instructionSnapshot: string,
    currentInstruction: string,
    analysis: TPlan,
    approvalId?: string,
    bindingSnapshot?: PlanContextBinding,
    currentBinding?: PlanContextBinding,
    serverExecutionContext?: PlanContextBinding
  ): BoundAutonomousPlan<TPlan> | null {
    const currentNorm = String(currentInstruction || '').trim();
    if (seq !== this.latestSeq || seq <= this.invalidatedAtSeq) {
      return null;
    }
    if (instructionSnapshot !== currentNorm) {
      return null;
    }
    const snapBind = normalizePlanContextBinding(bindingSnapshot ?? this.currentBinding);
    const curBind = normalizePlanContextBinding(currentBinding ?? this.currentBinding);
    if (!coreContextEquals(snapBind, curBind)) {
      return null;
    }

    // If the server returned an authoritative AutonomousExecutionContext, verify it matches
    // the client snapshot (fail-closed) and enrich canonicalProjectRoot/runId/executionId.
    let finalOwnerUid = snapBind.ownerUid;
    let finalProjectId = snapBind.projectId;
    let finalProjectPath = snapBind.projectPath;
    let finalCanonicalRoot = snapBind.canonicalProjectRoot;
    let finalSessionId = snapBind.sessionId;
    let finalRunId = snapBind.runId;
    let finalExecutionId = snapBind.executionId;

    if (serverExecutionContext) {
      const srv = normalizePlanContextBinding(serverExecutionContext);
      if (snapBind.ownerUid && srv.ownerUid && snapBind.ownerUid !== srv.ownerUid) {
        return null;
      }
      if (snapBind.projectId !== srv.projectId) {
        return null;
      }
      if (snapBind.projectPath !== srv.projectPath) {
        return null;
      }
      if (
        snapBind.canonicalProjectRoot &&
        srv.canonicalProjectRoot &&
        snapBind.canonicalProjectRoot !== srv.canonicalProjectRoot
      ) {
        return null;
      }
      if (snapBind.sessionId && srv.sessionId && snapBind.sessionId !== srv.sessionId) {
        return null;
      }
      finalOwnerUid = srv.ownerUid || snapBind.ownerUid;
      finalProjectId = srv.projectId || snapBind.projectId;
      finalProjectPath = srv.projectPath || snapBind.projectPath;
      finalCanonicalRoot = srv.canonicalProjectRoot || snapBind.canonicalProjectRoot;
      finalSessionId = srv.sessionId || snapBind.sessionId;
      finalRunId = srv.runId || snapBind.runId;
      finalExecutionId = srv.executionId || snapBind.executionId;
    }

    if (finalCanonicalRoot && finalProjectPath && finalCanonicalRoot !== finalProjectPath && !serverExecutionContext) {
      return null;
    }

    this.activeAbortController = null;
    this.planCounter += 1;
    const bound: BoundAutonomousPlan<TPlan> = {
      planId: `plan-${this.planCounter}-${seq}`,
      instructionSnapshot,
      ownerUid: finalOwnerUid,
      sessionId: finalSessionId,
      projectId: finalProjectId,
      projectPath: finalProjectPath,
      ...(finalCanonicalRoot ? { canonicalProjectRoot: finalCanonicalRoot } : {}),
      ...(finalRunId ? { runId: finalRunId } : {}),
      ...(finalExecutionId ? { executionId: finalExecutionId } : {}),
      createdAtSeq: seq,
      analysis,
      ...(approvalId ? { approvalId } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.activePlan = bound;
    return bound;
  }

  /**
   * Attaches or clears an approvalId (and optional runId/executionId) ONLY when the
   * caller's context strictly matches the active plan identity.
   */
  updateActivePlanApproval(
    approvalId: string | undefined,
    expectedContext: PlanContextBinding,
    options?: {
      expectedPlanId?: string;
      runId?: string;
      executionId?: string;
    }
  ): boolean {
    if (!this.activePlan) return false;
    if (options?.expectedPlanId && this.activePlan.planId !== options.expectedPlanId) {
      return false;
    }
    const check = validateIdentityMatch(this.activePlan, expectedContext, {
      kindLabel: 'El plan activo',
    });
    if (!check.ok) return false;
    this.activePlan = {
      ...this.activePlan,
      approvalId: approvalId?.trim() || undefined,
      ...(options?.runId ? { runId: options.runId.trim() } : {}),
      ...(options?.executionId ? { executionId: options.executionId.trim() } : {}),
      updatedAt: new Date().toISOString(),
    };
    return true;
  }

  /**
   * Marks the current plan/request as invalidated so even re-typing the same
   * instruction later cannot reuse the old plan or approvalId.
   * Valid history is preserved non-destructively in invalidatedHistory.
   */
  invalidate(reason = 'manual_invalidation'): void {
    this.archiveActivePlan(reason);
    this.invalidatedAtSeq = this.latestSeq;
    this.activePlan = null;
    this.abortInFlight();
  }

  /**
   * Alias to non-destructively remove only the active plan state.
   */
  clearActivePlan(reason = 'cleared'): void {
    this.invalidate(reason);
  }

  clearApproval(): void {
    if (this.activePlan && this.activePlan.approvalId) {
      this.activePlan = {
        ...this.activePlan,
        approvalId: undefined,
        updatedAt: new Date().toISOString(),
      };
    }
  }

  getActivePlan(): BoundAutonomousPlan<TPlan> | null {
    return this.activePlan;
  }

  /**
   * Returns the active plan ONLY if it is non-invalidated and strictly matches the
   * provided context binding. Returns null otherwise (fail-closed).
   */
  getActivePlanForContext(
    currentBinding: PlanContextBinding,
    options?: ContextValidationOptions
  ): BoundAutonomousPlan<TPlan> | null {
    const plan = this.activePlan;
    if (!plan || plan.invalidated || plan.createdAtSeq <= this.invalidatedAtSeq) {
      return null;
    }
    const match = validateIdentityMatch(plan, currentBinding, {
      ...options,
      kindLabel: 'El plan activo',
    });
    return match.ok ? plan : null;
  }

  /**
   * Returns read-only invalidated historical plans strictly scoped to the provided
   * context (zero cross-owner, cross-project, or cross-session mixing).
   */
  getHistoryForContext(context: PlanContextBinding): BoundAutonomousPlan<TPlan>[] {
    const active = this.getActivePlanForContext(context);
    const archived = this.invalidatedHistory.filter((entry) => {
      const check = validateIdentityMatch(entry, context, { kindLabel: 'El plan histórico' });
      return check.ok;
    });
    return active ? [active, ...archived] : archived;
  }

  /**
   * Returns a shallow copy of all archived invalidated plans (for audit/diagnostics only).
   * Invalidated plans can NEVER be executed or approved.
   */
  getInvalidatedHistory(): BoundAutonomousPlan<TPlan>[] {
    return this.invalidatedHistory.map((item) => ({ ...item }));
  }

  getLatestSeq(): number {
    return this.latestSeq;
  }

  /**
   * Validates that an active, non-invalidated plan matches the exact instruction,
   * optional expectedPlanId, and active full identity binding before execution.
   */
  validateForExecution(
    currentInstruction: string,
    expectedPlanId?: string,
    currentBinding?: PlanContextBinding,
    options?: ContextValidationOptions
  ): PlanExecutionValidation<TPlan> {
    const plan = this.activePlan;
    if (!plan) {
      return {
        ok: false,
        reason: 'no_plan',
        message: 'No hay un plan vigente para esta solicitud. Pulsa "Planificar" primero.',
      };
    }
    if (plan.invalidated || plan.createdAtSeq <= this.invalidatedAtSeq) {
      return {
        ok: false,
        reason: 'stale_plan',
        message: 'El plan anterior fue invalidado y no puede ejecutarse. Genera un nuevo plan.',
      };
    }
    if (expectedPlanId && plan.planId !== expectedPlanId) {
      return {
        ok: false,
        reason: 'plan_id_mismatch',
        message: 'El identificador del plan no coincide con el plan vigente. Genera un nuevo plan.',
      };
    }
    if (currentBinding !== undefined) {
      const identityCheck = validateIdentityMatch(plan, currentBinding, {
        ...options,
        kindLabel: 'El plan',
      });
      if (!identityCheck.ok) {
        return {
          ok: false,
          reason: identityCheck.reason,
          message: identityCheck.message,
        };
      }
    } else if (options?.requiresMutation) {
      const mutCheck = validateContextCoherence(plan, {
        requiresMutation: true,
        knownProjects: options.knownProjects,
      });
      if (!mutCheck.ok) {
        return {
          ok: false,
          reason: mutCheck.reason,
          message: mutCheck.message,
        };
      }
    }
    if (plan.instructionSnapshot !== String(currentInstruction || '').trim()) {
      return {
        ok: false,
        reason: 'instruction_mismatch',
        message:
          'La solicitud cambió después de planificar. Pulsa "Planificar" para generar un plan actualizado.',
      };
    }
    return { ok: true, plan };
  }

  private abortInFlight(): void {
    if (this.activeAbortController) {
      try {
        this.activeAbortController.abort();
      } catch {
        // ignore abort errors
      }
      this.activeAbortController = null;
    }
  }
}
