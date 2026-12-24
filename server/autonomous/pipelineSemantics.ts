import crypto from 'node:crypto';
import { redactSecrets } from '../cryptoVault.ts';
import type {
  AutonomousExecutionContext,
  AutonomousTaskStatus,
  ToolDispatchStatus,
} from './types.ts';

/**
 * M-003 — Canonical Unified Pipeline State Machine for MINATO AI STUDIO 5.4.0.
 *
 * Reused across Chat Global, AutonomousControlHub, UniversalExecutionDispatcher,
 * MultiAgentCoordinator, WorkflowEngine, ExecutionVerifier, and HTTP routes.
 *
 * Preserves M-001 (strict identity continuity) and M-002 (no false positives:
 * EXECUTED is strictly a verified alias of SUCCEEDED).
 */
export type UnifiedPipelineState =
  | 'IDENTIFIED'
  | 'PLANNING'
  | 'READY'
  | 'WAITING_APPROVAL'
  | 'QUEUED'
  | 'RUNNING'
  | 'SIMULATED'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'TIMED_OUT'
  | 'CANCELLED'
  | 'VERIFICATION_FAILED'
  | 'BLOCKED';

export interface PipelineStateDefinition {
  state: UnifiedPipelineState;
  terminal: boolean;
  isFailure: boolean;
  labelEs: string;
  description: string;
  requiresEvidenceOnExitToSucceeded: boolean;
}

export const PIPELINE_STATE_DEFINITIONS: Record<UnifiedPipelineState, PipelineStateDefinition> = {
  IDENTIFIED: {
    state: 'IDENTIFIED',
    terminal: false,
    isFailure: false,
    labelEs: 'Identificado',
    description: 'Solicitud recibida con identidad de proyecto y sesión registrada.',
    requiresEvidenceOnExitToSucceeded: false,
  },
  PLANNING: {
    state: 'PLANNING',
    terminal: false,
    isFailure: false,
    labelEs: 'Planificando',
    description: 'Selección de agentes, Skills, herramientas y verificación de capacidades.',
    requiresEvidenceOnExitToSucceeded: false,
  },
  READY: {
    state: 'READY',
    terminal: false,
    isFailure: false,
    labelEs: 'Listo',
    description: 'Plan y permisos validados; preparado para encolarse o ejecutarse.',
    requiresEvidenceOnExitToSucceeded: false,
  },
  WAITING_APPROVAL: {
    state: 'WAITING_APPROVAL',
    terminal: false,
    isFailure: false,
    labelEs: 'Esperando aprobación',
    description: 'Detenido hasta recibir aprobación explícita vinculada al proyecto y sesión.',
    requiresEvidenceOnExitToSucceeded: false,
  },
  QUEUED: {
    state: 'QUEUED',
    terminal: false,
    isFailure: false,
    labelEs: 'En cola',
    description: 'Esperando turno de ejecución con contexto válido.',
    requiresEvidenceOnExitToSucceeded: false,
  },
  RUNNING: {
    state: 'RUNNING',
    terminal: false,
    isFailure: false,
    labelEs: 'En ejecución',
    description: 'Operación real en curso.',
    requiresEvidenceOnExitToSucceeded: true,
  },
  SIMULATED: {
    state: 'SIMULATED',
    terminal: true,
    isFailure: false,
    labelEs: 'Simulado',
    description: 'Ejecución de prueba/simulación; nunca equivale a ejecución real verificada.',
    requiresEvidenceOnExitToSucceeded: false,
  },
  SUCCEEDED: {
    state: 'SUCCEEDED',
    terminal: true,
    isFailure: false,
    labelEs: 'Verificado',
    description: 'Ejecución real completada y verificada según los controles M-002.',
    requiresEvidenceOnExitToSucceeded: false,
  },
  FAILED: {
    state: 'FAILED',
    terminal: true,
    isFailure: true,
    labelEs: 'Fallido',
    description: 'La operación falló durante la planificación o ejecución.',
    requiresEvidenceOnExitToSucceeded: false,
  },
  TIMED_OUT: {
    state: 'TIMED_OUT',
    terminal: true,
    isFailure: true,
    labelEs: 'Tiempo agotado',
    description: 'La operación superó su límite de tiempo.',
    requiresEvidenceOnExitToSucceeded: false,
  },
  CANCELLED: {
    state: 'CANCELLED',
    terminal: true,
    isFailure: true,
    labelEs: 'Cancelado',
    description: 'La operación fue cancelada antes de completarse.',
    requiresEvidenceOnExitToSucceeded: false,
  },
  VERIFICATION_FAILED: {
    state: 'VERIFICATION_FAILED',
    terminal: true,
    isFailure: true,
    labelEs: 'Verificación fallida',
    description: 'La operación terminó pero no superó la comprobación posterior M-002.',
    requiresEvidenceOnExitToSucceeded: false,
  },
  BLOCKED: {
    state: 'BLOCKED',
    terminal: true,
    isFailure: true,
    labelEs: 'Bloqueado',
    description: 'Bloqueado por aislamiento M-001, permisos, falta de ejecutor o indisponibilidad.',
    requiresEvidenceOnExitToSucceeded: false,
  },
};

export const PIPELINE_ALLOWED_TRANSITIONS: Record<UnifiedPipelineState, ReadonlySet<UnifiedPipelineState>> = {
  IDENTIFIED: new Set([
    'IDENTIFIED',
    'PLANNING',
    'READY',
    'WAITING_APPROVAL',
    'QUEUED',
    'RUNNING',
    'BLOCKED',
    'CANCELLED',
    'FAILED',
  ]),
  PLANNING: new Set([
    'PLANNING',
    'READY',
    'WAITING_APPROVAL',
    'QUEUED',
    'RUNNING',
    'BLOCKED',
    'CANCELLED',
    'FAILED',
    'TIMED_OUT',
  ]),
  READY: new Set([
    'READY',
    'WAITING_APPROVAL',
    'QUEUED',
    'RUNNING',
    'SIMULATED',
    'BLOCKED',
    'CANCELLED',
    'FAILED',
  ]),
  WAITING_APPROVAL: new Set([
    'WAITING_APPROVAL',
    'READY',
    'QUEUED',
    'RUNNING',
    'BLOCKED',
    'CANCELLED',
    'FAILED',
    'TIMED_OUT',
  ]),
  QUEUED: new Set([
    'QUEUED',
    'WAITING_APPROVAL',
    'RUNNING',
    'SIMULATED',
    'BLOCKED',
    'CANCELLED',
    'FAILED',
    'TIMED_OUT',
  ]),
  RUNNING: new Set([
    'RUNNING',
    'WAITING_APPROVAL',
    'SIMULATED',
    'SUCCEEDED',
    'FAILED',
    'TIMED_OUT',
    'CANCELLED',
    'VERIFICATION_FAILED',
    'BLOCKED',
  ]),
  SIMULATED: new Set(['SIMULATED']),
  SUCCEEDED: new Set(['SUCCEEDED']),
  FAILED: new Set(['FAILED']),
  TIMED_OUT: new Set(['TIMED_OUT']),
  CANCELLED: new Set(['CANCELLED']),
  VERIFICATION_FAILED: new Set(['VERIFICATION_FAILED']),
  BLOCKED: new Set(['BLOCKED']),
};

export function isTerminalPipelineState(state: UnifiedPipelineState): boolean {
  return PIPELINE_STATE_DEFINITIONS[state].terminal;
}

export function isFailurePipelineState(state: UnifiedPipelineState): boolean {
  return PIPELINE_STATE_DEFINITIONS[state].isFailure;
}

export function canTransitionPipelineState(
  from: UnifiedPipelineState,
  to: UnifiedPipelineState
): boolean {
  return PIPELINE_ALLOWED_TRANSITIONS[from].has(to);
}

export function assertPipelineTransition(
  from: UnifiedPipelineState,
  to: UnifiedPipelineState,
  context?: {
    verified?: boolean;
    simulated?: boolean;
    hasVerifiedEvidence?: boolean;
    hasFailedCheck?: boolean;
    hasVerificationFailure?: boolean;
  }
): { ok: true; state: UnifiedPipelineState } | { ok: false; reason: string; fallbackState: UnifiedPipelineState } {
  if (!canTransitionPipelineState(from, to)) {
    return {
      ok: false,
      reason: `Transición prohibida de "${from}" a "${to}".`,
      fallbackState: isTerminalPipelineState(from) ? from : 'FAILED',
    };
  }
  if (to === 'SUCCEEDED' && context) {
    const check = canDeclarePipelineSucceeded(context);
    if (!check.ok) {
      return {
        ok: false,
        reason: check.reason,
        fallbackState: check.fallbackState,
      };
    }
  }
  return { ok: true, state: to };
}

export function canDeclarePipelineSucceeded(input: {
  ok?: boolean;
  verified?: boolean;
  simulated?: boolean;
  hasVerifiedEvidence?: boolean;
  hasFailedCheck?: boolean;
  hasVerificationFailure?: boolean;
}): { ok: true } | { ok: false; fallbackState: 'SIMULATED' | 'VERIFICATION_FAILED'; reason: string } {
  if (input.simulated) {
    return {
      ok: false,
      fallbackState: 'SIMULATED',
      reason: 'Operación simulada: no puede alcanzar el estado SUCCEEDED.',
    };
  }
  if (input.ok === false || input.verified === false || input.hasVerificationFailure) {
    return {
      ok: false,
      fallbackState: 'VERIFICATION_FAILED',
      reason: 'La verificación posterior falló o no confirmó éxito real.',
    };
  }
  if (input.hasFailedCheck) {
    return {
      ok: false,
      fallbackState: 'VERIFICATION_FAILED',
      reason: 'Una o más comprobaciones posteriores fallaron.',
    };
  }
  if (input.hasVerifiedEvidence === false) {
    return {
      ok: false,
      fallbackState: 'VERIFICATION_FAILED',
      reason: 'No existen evidencias reales verificadas para declarar SUCCEEDED.',
    };
  }
  return { ok: true };
}

/**
 * Normalizes any legacy status across Global Chat, AutonomousControlHub,
 * UniversalExecutionDispatcher, WorkflowEngine, MultiAgentCoordinator, and
 * GlobalOrchestrator into the canonical M-003 UnifiedPipelineState.
 *
 * CRITICAL M-002 / M-003 RULE:
 * Never promotes unverified or simulated historical records to SUCCEEDED.
 */
export function normalizePipelineState(
  rawStatus: string | undefined | null,
  options?: {
    verified?: boolean;
    simulated?: boolean;
    hasVerifiedEvidence?: boolean;
  }
): UnifiedPipelineState {
  if (options?.simulated) return 'SIMULATED';
  const s = String(rawStatus || '').trim().toUpperCase();

  switch (s) {
    case 'IDENTIFIED':
    case 'NOT_STARTED':
    case 'DISCOVERED':
      return 'IDENTIFIED';
    case 'PLANNING':
    case 'ANALYZING':
      return 'PLANNING';
    case 'READY':
    case 'AVAILABLE':
      return 'READY';
    case 'WAITING_APPROVAL':
    case 'REQUIRES_APPROVAL':
    case 'PENDING_APPROVAL':
      return 'WAITING_APPROVAL';
    case 'QUEUED':
    case 'PENDING':
      return 'QUEUED';
    case 'RUNNING':
    case 'EXECUTING':
    case 'RECOVERING':
    case 'RETRYING':
    case 'WAITING_RESPONSE':
      return 'RUNNING';
    case 'SIMULATED':
      return 'SIMULATED';
    case 'SUCCEEDED':
    case 'EXECUTED':
    case 'COMPLETED':
    case 'VERIFIED':
    case 'APPROVED':
    case 'OK':
    case 'SUCCESS': {
      // M-002 / M-003 invariant: never treat unverified EXECUTED/COMPLETED/historical record as SUCCEEDED.
      if (options?.verified === false || options?.hasVerifiedEvidence === false) {
        return 'VERIFICATION_FAILED';
      }
      if (s === 'EXECUTED' && options?.verified !== true && options?.hasVerifiedEvidence !== true) {
        return 'VERIFICATION_FAILED';
      }
      return 'SUCCEEDED';
    }
    case 'PARTIALLY_COMPLETED':
    case 'COMPLETED_WITH_WARNINGS':
    case 'VERIFICATION_REQUIRED':
    case 'VERIFICATION_FAILED':
      return 'VERIFICATION_FAILED';
    case 'TIMEOUT':
    case 'TIMED_OUT':
      return 'TIMED_OUT';
    case 'CANCELLED':
    case 'CANCELED':
    case 'USER_CANCELLED':
      return 'CANCELLED';
    case 'BLOCKED':
    case 'DENIED':
    case 'REJECTED':
    case 'UNAVAILABLE':
    case 'UNSUPPORTED':
      return 'BLOCKED';
    case 'FAILED':
    case 'ERROR':
    case 'INTERRUPTED':
      return 'FAILED';
    default:
      return 'IDENTIFIED';
  }
}

export function recoverInterruptedPipelineState(
  persistedStatus: string | undefined,
  hasVerifiedEvidence: boolean
): AutonomousTaskStatus {
  const upper = String(persistedStatus || '').trim().toUpperCase();
  if (
    (upper === 'COMPLETED' || upper === 'EXECUTED' || upper === 'SUCCEEDED' || upper === 'VERIFIED') &&
    !hasVerifiedEvidence
  ) {
    return 'VERIFICATION_REQUIRED';
  }
  const norm = normalizePipelineState(persistedStatus, { verified: hasVerifiedEvidence, hasVerifiedEvidence });
  if (norm === 'RUNNING' || norm === 'QUEUED') {
    return hasVerifiedEvidence ? 'PARTIALLY_COMPLETED' : 'FAILED';
  }
  return (persistedStatus as AutonomousTaskStatus) || 'FAILED';
}

export function mapUnifiedStateToLegacyTaskStatus(state: UnifiedPipelineState): AutonomousTaskStatus {
  switch (state) {
    case 'IDENTIFIED':
      return 'NOT_STARTED';
    case 'PLANNING':
    case 'READY':
    case 'QUEUED':
      return 'PENDING';
    case 'WAITING_APPROVAL':
      return 'WAITING_APPROVAL';
    case 'RUNNING':
      return 'RUNNING';
    case 'SUCCEEDED':
      return 'COMPLETED';
    case 'CANCELLED':
      return 'CANCELLED';
    case 'VERIFICATION_FAILED':
      return 'VERIFICATION_REQUIRED';
    case 'SIMULATED':
    case 'FAILED':
    case 'TIMED_OUT':
    case 'BLOCKED':
      return 'FAILED';
  }
}

export function mapUnifiedStateToLegacyToolStatus(state: UnifiedPipelineState): ToolDispatchStatus {
  switch (state) {
    case 'SUCCEEDED':
      return 'SUCCEEDED';
    case 'TIMED_OUT':
      return 'TIMED_OUT';
    case 'WAITING_APPROVAL':
      return 'WAITING_APPROVAL';
    case 'QUEUED':
      return 'QUEUED';
    case 'READY':
      return 'READY';
    case 'RUNNING':
      return 'RUNNING';
    case 'SIMULATED':
      return 'SIMULATED';
    case 'CANCELLED':
      return 'CANCELLED';
    case 'VERIFICATION_FAILED':
      return 'VERIFICATION_FAILED';
    case 'BLOCKED':
      return 'BLOCKED';
    case 'IDENTIFIED':
    case 'PLANNING':
    case 'FAILED':
      return 'FAILED';
  }
}

export interface PipelineIdentitySnapshot {
  ownerUid?: string;
  projectId?: string;
  projectPath?: string;
  canonicalProjectRoot?: string;
  sessionId?: string;
  runId?: string;
  executionId?: string;
}

export function extractIdentityFromContext(
  ctx: Partial<AutonomousExecutionContext> | undefined,
  extra?: { runId?: string; executionId?: string }
): PipelineIdentitySnapshot {
  return {
    ownerUid: ctx?.ownerUid || undefined,
    projectId: ctx?.projectId || undefined,
    projectPath: ctx?.projectPath || undefined,
    canonicalProjectRoot: ctx?.canonicalProjectRoot || undefined,
    sessionId: ctx?.sessionId || undefined,
    runId: extra?.runId || ctx?.runId || undefined,
    executionId: extra?.executionId || ctx?.executionId || undefined,
  };
}

/**
 * M-001 + M-003 identity continuity guard across pipeline stages.
 * Rejects any cross-user, cross-project, cross-session, or dropped-projectId transition.
 */
export function verifyContextIdentityContinuity(
  expected: PipelineIdentitySnapshot,
  actual: PipelineIdentitySnapshot,
  options?: { requireProject?: boolean; requireExecutionId?: boolean }
): { ok: true } | { ok: false; mismatches: string[]; reason: string } {
  const mismatches: string[] = [];

  if (expected.ownerUid && expected.ownerUid !== actual.ownerUid) {
    mismatches.push(`ownerUid (${expected.ownerUid} !== ${actual.ownerUid ?? 'ausente'})`);
  }
  if (options?.requireProject && !actual.projectId) {
    mismatches.push('projectId ausente');
  } else if (expected.projectId && expected.projectId !== actual.projectId) {
    mismatches.push(`projectId (${expected.projectId} !== ${actual.projectId ?? 'ausente'})`);
  }
  if (expected.canonicalProjectRoot && actual.canonicalProjectRoot && expected.canonicalProjectRoot !== actual.canonicalProjectRoot) {
    mismatches.push(`canonicalProjectRoot (${expected.canonicalProjectRoot} !== ${actual.canonicalProjectRoot})`);
  }
  if (expected.projectPath && actual.projectPath && expected.projectPath !== actual.projectPath) {
    mismatches.push(`projectPath (${expected.projectPath} !== ${actual.projectPath})`);
  }
  if (expected.sessionId && expected.sessionId !== actual.sessionId) {
    mismatches.push(`sessionId (${expected.sessionId} !== ${actual.sessionId ?? 'ausente'})`);
  }
  if (expected.runId && actual.runId && expected.runId !== actual.runId) {
    mismatches.push(`runId (${expected.runId} !== ${actual.runId})`);
  }
  if (options?.requireExecutionId && !actual.executionId) {
    mismatches.push('executionId ausente');
  } else if (expected.executionId && actual.executionId && expected.executionId !== actual.executionId) {
    mismatches.push(`executionId (${expected.executionId} !== ${actual.executionId})`);
  }

  if (mismatches.length > 0) {
    return {
      ok: false,
      mismatches,
      reason: `Violación de continuidad de identidad entre etapas: ${mismatches.join(', ')}.`,
    };
  }
  return { ok: true };
}

export interface UnifiedPipelineEvent {
  eventId: string;
  executionId?: string;
  runId?: string;
  projectId?: string;
  sessionId?: string;
  ownerUid: string;
  component: string;
  operation: string;
  previousState?: UnifiedPipelineState;
  currentState: UnifiedPipelineState;
  timestamp: string;
  result?: string;
  error?: string;
  evidenceReference?: string;
}

export function buildUnifiedPipelineEvent(input: {
  eventId?: string;
  executionId?: string;
  runId?: string;
  projectId?: string;
  sessionId?: string;
  ownerUid: string;
  component: string;
  operation: string;
  previousState?: UnifiedPipelineState;
  currentState: UnifiedPipelineState;
  timestamp?: string;
  result?: string;
  error?: string;
  evidenceReference?: string;
}): UnifiedPipelineEvent {
  return {
    eventId: input.eventId || `pevt-${crypto.randomUUID().slice(0, 10)}`,
    executionId: input.executionId || undefined,
    runId: input.runId || undefined,
    projectId: input.projectId || undefined,
    sessionId: input.sessionId || undefined,
    ownerUid: String(input.ownerUid || 'unknown').trim() || 'unknown',
    component: String(input.component || 'pipeline').slice(0, 80),
    operation: String(input.operation || 'transition').slice(0, 120),
    previousState: input.previousState,
    currentState: input.currentState,
    timestamp: input.timestamp || new Date().toISOString(),
    result: input.result ? redactSecrets(input.result).slice(0, 400) : undefined,
    error: input.error ? redactSecrets(input.error).slice(0, 400) : undefined,
    evidenceReference: input.evidenceReference || undefined,
  };
}
