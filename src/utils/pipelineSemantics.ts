/**
 * M-003 — Browser-safe mirror of MINATO's Unified Pipeline Semantics.
 * Ensures Global Chat, Autonomous Control, Workspace, and Approval/Workflow views
 * interpret backend execution states identically with zero false positives.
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

export type PipelineTone = 'success' | 'info' | 'warning' | 'simulated' | 'error' | 'neutral';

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
    case 'SUCCESS':
      if (options?.verified === false || options?.hasVerifiedEvidence === false) {
        return 'VERIFICATION_FAILED';
      }
      if (s === 'EXECUTED' && options?.verified !== true && options?.hasVerifiedEvidence !== true) {
        return 'VERIFICATION_FAILED';
      }
      return 'SUCCEEDED';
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

export function isVerifiedSucceeded(
  rawStatus: string | undefined | null,
  options?: { verified?: boolean; simulated?: boolean }
): boolean {
  return normalizePipelineState(rawStatus, options) === 'SUCCEEDED';
}

export function getPipelineStateTone(state: UnifiedPipelineState): PipelineTone {
  switch (state) {
    case 'SUCCEEDED':
      return 'success';
    case 'READY':
      return 'info';
    case 'SIMULATED':
      return 'simulated';
    case 'WAITING_APPROVAL':
    case 'QUEUED':
    case 'RUNNING':
    case 'PLANNING':
      return 'warning';
    case 'FAILED':
    case 'VERIFICATION_FAILED':
    case 'TIMED_OUT':
    case 'BLOCKED':
      return 'error';
    case 'IDENTIFIED':
    case 'CANCELLED':
      return 'neutral';
  }
}

export function getPipelineStateClasses(
  rawStatus: string | undefined | null,
  options?: { verified?: boolean; simulated?: boolean; withBorder?: boolean }
): string {
  const state = normalizePipelineState(rawStatus, options);
  const tone = getPipelineStateTone(state);
  const border = options?.withBorder !== false;

  switch (tone) {
    case 'success':
      return border
        ? 'bg-emerald-500/15 text-emerald-200 border-emerald-400/35'
        : 'bg-emerald-500/20 text-emerald-300';
    case 'info':
      return border
        ? 'bg-sky-500/15 text-sky-200 border-sky-400/35'
        : 'bg-sky-500/20 text-sky-300';
    case 'simulated':
      return border
        ? 'bg-violet-500/15 text-violet-200 border-violet-400/35'
        : 'bg-violet-500/20 text-violet-300';
    case 'warning':
      return border
        ? 'bg-amber-500/15 text-amber-200 border-amber-400/35'
        : 'bg-amber-500/20 text-amber-300';
    case 'error':
      return border
        ? 'bg-rose-500/15 text-rose-200 border-rose-400/35'
        : 'bg-rose-500/20 text-rose-300';
    case 'neutral':
    default:
      return border
        ? 'bg-slate-500/15 text-slate-300 border-slate-400/30'
        : 'bg-slate-500/20 text-slate-300';
  }
}

export function getPipelineStateLabelEs(state: UnifiedPipelineState): string {
  switch (state) {
    case 'IDENTIFIED':
      return 'Identificado';
    case 'PLANNING':
      return 'Planificando';
    case 'READY':
      return 'Listo';
    case 'WAITING_APPROVAL':
      return 'Esperando aprobación';
    case 'QUEUED':
      return 'En cola';
    case 'RUNNING':
      return 'En ejecución';
    case 'SIMULATED':
      return 'Simulado';
    case 'SUCCEEDED':
      return 'Verificado';
    case 'FAILED':
      return 'Fallido';
    case 'TIMED_OUT':
      return 'Tiempo agotado';
    case 'CANCELLED':
      return 'Cancelado';
    case 'VERIFICATION_FAILED':
      return 'Verificación fallida';
    case 'BLOCKED':
      return 'Bloqueado';
  }
}
