import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from '../cryptoVault.ts';
import type { UnifiedPipelineState } from './pipelineSemantics.ts';

/**
 * M-004 — Centralized Intelligent Agent Budget Manager for MINATO AI STUDIO 5.4.0.
 *
 * Single source of truth for hierarchical token/call budgets across:
 *   agent -> execution -> task -> workflow -> session -> project
 *
 * Enforces:
 * - M-001 strict isolation (ownerUid, projectId, canonicalProjectRoot, sessionId, runId, executionId)
 * - M-002 honesty (confirmed vs estimated vs unknown consumption; zero fake zero-token claims)
 * - M-003 unified states (budget exhaustion reports BLOCKED/VERIFICATION_FAILED, never SUCCEEDED)
 * - Concurrency-safe TTL reservations without double counting
 * - Loop / repeated-call / no-progress / excessive-delegation prevention
 * - Hard safety ceilings that even QUALITY or CUSTOM modes cannot bypass
 */

export type BudgetMode = 'ECONOMY' | 'BALANCED' | 'QUALITY' | 'CUSTOM';

export type BudgetScopeLevel =
  | 'agent'
  | 'execution'
  | 'task'
  | 'workflow'
  | 'session'
  | 'project';

export type TokenConsumptionSource = 'provider_confirmed' | 'estimated' | 'unknown';

export type BudgetCallStatus = 'completed' | 'failed' | 'cancelled' | 'simulated';

export type BudgetTaskComplexity = 'simple' | 'moderate' | 'complex';

export interface HierarchicalBudgetLimits {
  maxAgentTokens: number;
  maxAgentCalls: number;
  maxExecutionTokens: number;
  maxExecutionCalls: number;
  maxTaskTokens: number;
  maxTaskCalls: number;
  maxWorkflowTokens: number;
  maxWorkflowCalls: number;
  maxSessionTokens: number;
  maxSessionCalls: number;
  maxProjectTokens: number;
  maxProjectCalls: number;
  maxDurationSec: number;
  maxRepeatedCalls: number;
  maxNoProgressSteps: number;
  maxRepairCyclesWithoutProgress: number;
  maxDelegationDepth: number;
  maxDelegationsPerExecution: number;
  zeroProgressTokenBurnLimit: number;
  preferFreeProviders: boolean;
  allowSecondaryAgents: boolean;
}

/**
 * Absolute non-negotiable safety ceilings. Neither QUALITY nor CUSTOM can exceed these.
 */
export const BUDGET_HARD_SAFETY_CEILINGS: Readonly<HierarchicalBudgetLimits> = Object.freeze({
  maxAgentTokens: 200_000,
  maxAgentCalls: 80,
  maxExecutionTokens: 500_000,
  maxExecutionCalls: 160,
  maxTaskTokens: 800_000,
  maxTaskCalls: 250,
  maxWorkflowTokens: 1_500_000,
  maxWorkflowCalls: 400,
  maxSessionTokens: 3_000_000,
  maxSessionCalls: 800,
  maxProjectTokens: 10_000_000,
  maxProjectCalls: 2_500,
  maxDurationSec: 600,
  maxRepeatedCalls: 5,
  maxNoProgressSteps: 6,
  maxRepairCyclesWithoutProgress: 4,
  maxDelegationDepth: 5,
  maxDelegationsPerExecution: 60,
  zeroProgressTokenBurnLimit: 80_000,
  preferFreeProviders: false,
  allowSecondaryAgents: true,
});

export const BUDGET_MODE_PRESETS: Record<Exclude<BudgetMode, 'CUSTOM'>, Readonly<HierarchicalBudgetLimits>> = {
  ECONOMY: Object.freeze({
    maxAgentTokens: 10_000,
    maxAgentCalls: 6,
    maxExecutionTokens: 20_000,
    maxExecutionCalls: 12,
    maxTaskTokens: 32_000,
    maxTaskCalls: 18,
    maxWorkflowTokens: 60_000,
    maxWorkflowCalls: 30,
    maxSessionTokens: 120_000,
    maxSessionCalls: 60,
    maxProjectTokens: 500_000,
    maxProjectCalls: 250,
    maxDurationSec: 60,
    maxRepeatedCalls: 2,
    maxNoProgressSteps: 2,
    maxRepairCyclesWithoutProgress: 1,
    maxDelegationDepth: 1,
    maxDelegationsPerExecution: 6,
    zeroProgressTokenBurnLimit: 8_000,
    preferFreeProviders: true,
    allowSecondaryAgents: false,
  }),
  BALANCED: Object.freeze({
    maxAgentTokens: 24_000,
    maxAgentCalls: 14,
    maxExecutionTokens: 48_000,
    maxExecutionCalls: 28,
    maxTaskTokens: 96_000,
    maxTaskCalls: 48,
    maxWorkflowTokens: 180_000,
    maxWorkflowCalls: 90,
    maxSessionTokens: 400_000,
    maxSessionCalls: 200,
    maxProjectTokens: 1_500_000,
    maxProjectCalls: 800,
    maxDurationSec: 150,
    maxRepeatedCalls: 3,
    maxNoProgressSteps: 3,
    maxRepairCyclesWithoutProgress: 2,
    maxDelegationDepth: 2,
    maxDelegationsPerExecution: 18,
    zeroProgressTokenBurnLimit: 20_000,
    preferFreeProviders: false,
    allowSecondaryAgents: true,
  }),
  QUALITY: Object.freeze({
    maxAgentTokens: 60_000,
    maxAgentCalls: 28,
    maxExecutionTokens: 140_000,
    maxExecutionCalls: 60,
    maxTaskTokens: 240_000,
    maxTaskCalls: 100,
    maxWorkflowTokens: 480_000,
    maxWorkflowCalls: 180,
    maxSessionTokens: 900_000,
    maxSessionCalls: 360,
    maxProjectTokens: 4_000_000,
    maxProjectCalls: 1_500,
    maxDurationSec: 300,
    maxRepeatedCalls: 4,
    maxNoProgressSteps: 4,
    maxRepairCyclesWithoutProgress: 3,
    maxDelegationDepth: 3,
    maxDelegationsPerExecution: 36,
    zeroProgressTokenBurnLimit: 40_000,
    preferFreeProviders: false,
    allowSecondaryAgents: true,
  }),
};

export interface BudgetIdentity {
  ownerUid: string;
  projectId?: string;
  canonicalProjectRoot?: string;
  sessionId?: string;
  runId?: string;
  executionId?: string;
  taskId?: string;
  workflowId?: string;
  agentId?: string;
  agentName?: string;
  providerId?: string;
  modelId?: string;
}

export interface NormalizedTokenUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  cachedTokens: number | null;
  totalTokens: number | null;
  source: TokenConsumptionSource;
}

export interface AgentBudgetUsageEntry {
  id: string;
  idempotencyKey?: string;
  reservationId?: string;
  timestamp: string;
  ownerUid: string;
  projectId?: string;
  canonicalProjectRoot?: string;
  sessionId?: string;
  runId?: string;
  executionId?: string;
  taskId?: string;
  workflowId?: string;
  agentId?: string;
  agentName?: string;
  providerId?: string;
  modelId?: string;
  scope: 'project' | 'session' | 'global';
  legacyUnverified?: boolean;
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  cachedTokens: number | null;
  totalTokens: number | null;
  confirmedTokens: number;
  estimatedTokens: number;
  source: TokenConsumptionSource;
  callStatus: BudgetCallStatus;
  callCount: number;
  durationMs: number;
  progressProduced: boolean;
  operation?: string;
}

export interface BudgetReservation {
  reservationId: string;
  idempotencyKey?: string;
  identity: BudgetIdentity;
  reservedTokens: number;
  reservedCalls: number;
  createdAtMs: number;
  expiresAtMs: number;
  status: 'active' | 'settled' | 'released' | 'expired';
  reason?: string;
}

export interface BudgetScopeMetrics {
  level: BudgetScopeLevel;
  scopeKey: string;
  limitTokens: number;
  limitCalls: number;
  confirmedTokens: number;
  estimatedTokens: number;
  accountedTokens: number;
  reservedTokens: number;
  remainingTokens: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  unknownCalls: number;
  completedCalls: number;
  failedCalls: number;
  cancelledCalls: number;
  simulatedCalls: number;
  totalCalls: number;
  reservedCalls: number;
  remainingCalls: number;
  exceeded: boolean;
  stopReason?: string;
}

export interface BudgetCheckResult {
  allowed: boolean;
  exceededLevel?: BudgetScopeLevel;
  unifiedState?: UnifiedPipelineState;
  reason?: string;
  reservation?: BudgetReservation;
  scopes: Record<BudgetScopeLevel, BudgetScopeMetrics>;
}

export interface DynamicBudgetRecommendation {
  mode: BudgetMode;
  complexity: BudgetTaskComplexity;
  recommendedMaxAgents: number;
  recommendedExecutionTokens: number;
  recommendedAgentTokens: number;
  preferFreeProviders: boolean;
  allowSecondaryAgents: boolean;
  rationale: string;
}

export interface AgentBudgetSummarySnapshot {
  ownerUid: string;
  projectId?: string;
  sessionId?: string;
  executionId?: string;
  taskId?: string;
  workflowId?: string;
  mode: BudgetMode;
  limits: HierarchicalBudgetLimits;
  safetyCeilings: Readonly<HierarchicalBudgetLimits>;
  totals: {
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cachedTokens: number;
    confirmedTokens: number;
    estimatedTokens: number;
    accountedTokens: number;
    reservedTokens: number;
    unknownCalls: number;
    completedCalls: number;
    failedCalls: number;
    cancelledCalls: number;
    simulatedCalls: number;
    totalCalls: number;
    entriesCount: number;
    legacyQuarantinedCount: number;
  };
  scopes: Partial<Record<BudgetScopeLevel, BudgetScopeMetrics>>;
  byAgent: Array<{
    agentId: string;
    agentName: string;
    confirmedTokens: number;
    estimatedTokens: number;
    accountedTokens: number;
    reservedTokens: number;
    unknownCalls: number;
    totalCalls: number;
    failedCalls: number;
    limitTokens: number;
    remainingTokens: number;
    stopped: boolean;
    stopReason?: string;
  }>;
  byProvider: Array<{
    providerId: string;
    modelId: string;
    confirmedTokens: number;
    estimatedTokens: number;
    unknownCalls: number;
    completedCalls: number;
    failedCalls: number;
  }>;
  activeAgents: string[];
  stoppedAgents: Array<{ agentId: string; reason: string; at: string }>;
  activeReservationsCount: number;
  haltReason?: string;
  userMessage?: string;
}

export interface OwnerBudgetConfig {
  mode: BudgetMode;
  customLimits?: Partial<HierarchicalBudgetLimits>;
  updatedAt: string;
}

interface PersistedBudgetStore {
  version: number;
  configs: Record<string, OwnerBudgetConfig>;
  projectConfigs: Record<string, Partial<HierarchicalBudgetLimits>>;
  entries: AgentBudgetUsageEntry[];
  stops: Array<{
    scopeKey: string;
    ownerUid: string;
    projectId?: string;
    agentId?: string;
    executionId?: string;
    reason: string;
    at: string;
  }>;
}

interface ExecutionLoopState {
  startedAtMs: number;
  callFingerprints: Map<string, number>;
  outputFingerprints: Map<string, number>;
  consecutiveNoProgress: number;
  repairCyclesWithoutProgress: number;
  delegationsCount: number;
  maxDepthSeen: number;
  tokensSinceLastProgress: number;
  haltedReason?: string;
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomUUID().slice(0, 6)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tmp, filePath);
}

function nonNegInt(val: unknown): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return null;
  return Math.round(val);
}

function clampLimit(val: unknown, fallback: number, ceiling: number, min = 1): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(ceiling, Math.round(val)));
}

function clampLimitsToSafetyCeilings(
  base: HierarchicalBudgetLimits,
  override?: Partial<HierarchicalBudgetLimits>
): HierarchicalBudgetLimits {
  const c = BUDGET_HARD_SAFETY_CEILINGS;
  const src = { ...base, ...(override || {}) };
  return {
    maxAgentTokens: clampLimit(src.maxAgentTokens, base.maxAgentTokens, c.maxAgentTokens, 256),
    maxAgentCalls: clampLimit(src.maxAgentCalls, base.maxAgentCalls, c.maxAgentCalls, 1),
    maxExecutionTokens: clampLimit(src.maxExecutionTokens, base.maxExecutionTokens, c.maxExecutionTokens, 256),
    maxExecutionCalls: clampLimit(src.maxExecutionCalls, base.maxExecutionCalls, c.maxExecutionCalls, 1),
    maxTaskTokens: clampLimit(src.maxTaskTokens, base.maxTaskTokens, c.maxTaskTokens, 256),
    maxTaskCalls: clampLimit(src.maxTaskCalls, base.maxTaskCalls, c.maxTaskCalls, 1),
    maxWorkflowTokens: clampLimit(src.maxWorkflowTokens, base.maxWorkflowTokens, c.maxWorkflowTokens, 256),
    maxWorkflowCalls: clampLimit(src.maxWorkflowCalls, base.maxWorkflowCalls, c.maxWorkflowCalls, 1),
    maxSessionTokens: clampLimit(src.maxSessionTokens, base.maxSessionTokens, c.maxSessionTokens, 256),
    maxSessionCalls: clampLimit(src.maxSessionCalls, base.maxSessionCalls, c.maxSessionCalls, 1),
    maxProjectTokens: clampLimit(src.maxProjectTokens, base.maxProjectTokens, c.maxProjectTokens, 256),
    maxProjectCalls: clampLimit(src.maxProjectCalls, base.maxProjectCalls, c.maxProjectCalls, 1),
    maxDurationSec: clampLimit(src.maxDurationSec, base.maxDurationSec, c.maxDurationSec, 5),
    maxRepeatedCalls: clampLimit(src.maxRepeatedCalls, base.maxRepeatedCalls, c.maxRepeatedCalls, 1),
    maxNoProgressSteps: clampLimit(src.maxNoProgressSteps, base.maxNoProgressSteps, c.maxNoProgressSteps, 1),
    maxRepairCyclesWithoutProgress: clampLimit(
      src.maxRepairCyclesWithoutProgress,
      base.maxRepairCyclesWithoutProgress,
      c.maxRepairCyclesWithoutProgress,
      1
    ),
    maxDelegationDepth: clampLimit(src.maxDelegationDepth, base.maxDelegationDepth, c.maxDelegationDepth, 1),
    maxDelegationsPerExecution: clampLimit(
      src.maxDelegationsPerExecution,
      base.maxDelegationsPerExecution,
      c.maxDelegationsPerExecution,
      1
    ),
    zeroProgressTokenBurnLimit: clampLimit(
      src.zeroProgressTokenBurnLimit,
      base.zeroProgressTokenBurnLimit,
      c.zeroProgressTokenBurnLimit,
      512
    ),
    preferFreeProviders: Boolean(src.preferFreeProviders),
    allowSecondaryAgents: Boolean(src.allowSecondaryAgents),
  };
}

/**
 * Extracts normalized token breakdown from raw provider usage objects without fabricating zeros.
 */
export function extractProviderUsageDetails(rawUsage?: {
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cachedTokens?: number;
  totalTokens?: number;
  // Provider-native optional aliases
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  cachedContentTokenCount?: number;
  totalTokenCount?: number;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  completion_tokens_details?: { reasoning_tokens?: number };
  prompt_tokens_details?: { cached_tokens?: number };
}): NormalizedTokenUsage {
  if (!rawUsage || typeof rawUsage !== 'object') {
    return {
      inputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      cachedTokens: null,
      totalTokens: null,
      source: 'unknown',
    };
  }

  const input =
    nonNegInt(rawUsage.inputTokens) ??
    nonNegInt(rawUsage.prompt_tokens) ??
    nonNegInt(rawUsage.promptTokenCount) ??
    nonNegInt(rawUsage.input_tokens);
  const output =
    nonNegInt(rawUsage.outputTokens) ??
    nonNegInt(rawUsage.completion_tokens) ??
    nonNegInt(rawUsage.candidatesTokenCount) ??
    nonNegInt(rawUsage.output_tokens);
  const reasoning =
    nonNegInt(rawUsage.reasoningTokens) ??
    nonNegInt(rawUsage.thoughtsTokenCount) ??
    nonNegInt(rawUsage.completion_tokens_details?.reasoning_tokens);
  const cachedRead =
    nonNegInt(rawUsage.cachedTokens) ??
    nonNegInt(rawUsage.cachedContentTokenCount) ??
    nonNegInt(rawUsage.prompt_tokens_details?.cached_tokens) ??
    nonNegInt(rawUsage.cache_read_input_tokens);
  const cachedCreate = nonNegInt(rawUsage.cache_creation_input_tokens);
  const cached =
    cachedRead !== null || cachedCreate !== null
      ? (cachedRead ?? 0) + (cachedCreate ?? 0)
      : null;

  const rawTotal =
    nonNegInt(rawUsage.totalTokens) ??
    nonNegInt(rawUsage.total_tokens) ??
    nonNegInt(rawUsage.totalTokenCount);

  const computedTotal =
    rawTotal ??
    (input !== null || output !== null || reasoning !== null
      ? (input ?? 0) + (output ?? 0) + (reasoning ?? 0)
      : null);

  if (computedTotal === null || (computedTotal === 0 && input === null && output === null)) {
    return {
      inputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      cachedTokens: null,
      totalTokens: null,
      source: 'unknown',
    };
  }

  return {
    inputTokens: input,
    outputTokens: output,
    reasoningTokens: reasoning,
    cachedTokens: cached,
    totalTokens: computedTotal,
    source: 'provider_confirmed',
  };
}

export class AgentBudgetManager {
  private readonly persistPath?: string;
  private configs = new Map<string, OwnerBudgetConfig>();
  private projectConfigs = new Map<string, Partial<HierarchicalBudgetLimits>>();
  private entries: AgentBudgetUsageEntry[] = [];
  private seenIdempotencyKeys = new Set<string>();
  private reservations = new Map<string, BudgetReservation>();
  private loopStates = new Map<string, ExecutionLoopState>();
  private stops = new Map<
    string,
    { scopeKey: string; ownerUid: string; projectId?: string; agentId?: string; executionId?: string; reason: string; at: string }
  >();
  private static readonly MAX_ENTRIES = 2_000;
  private static readonly DEFAULT_RESERVATION_TTL_MS = 5 * 60_000;

  constructor(options?: { dataDir?: string }) {
    if (options?.dataDir) {
      this.persistPath = path.join(options.dataDir, 'agent-budgets.json');
      this.loadFromDisk();
    }
  }

  private cleanOwner(ownerUid?: string): string {
    const clean = typeof ownerUid === 'string' ? ownerUid.trim() : '';
    return clean || 'local';
  }

  private makeProjectConfigKey(ownerUid: string, projectId: string): string {
    return `${this.cleanOwner(ownerUid)}::${projectId.trim()}`;
  }

  private loadFromDisk(): void {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.persistPath, 'utf-8')) as Partial<PersistedBudgetStore>;
      if (raw.configs && typeof raw.configs === 'object') {
        for (const [k, v] of Object.entries(raw.configs)) {
          if (v && (v.mode === 'ECONOMY' || v.mode === 'BALANCED' || v.mode === 'QUALITY' || v.mode === 'CUSTOM')) {
            this.configs.set(k, v);
          }
        }
      }
      if (raw.projectConfigs && typeof raw.projectConfigs === 'object') {
        for (const [k, v] of Object.entries(raw.projectConfigs)) {
          if (v && typeof v === 'object') {
            this.projectConfigs.set(k, v);
          }
        }
      }
      if (Array.isArray(raw.entries)) {
        this.entries = [];
        for (const e of raw.entries.slice(-AgentBudgetManager.MAX_ENTRIES)) {
          if (!e || typeof e !== 'object' || !e.id) continue;
          const hasVerifiableOwner = typeof e.ownerUid === 'string' && e.ownerUid.trim().length > 0;
          const hasProjectIdentity = Boolean(e.projectId && String(e.projectId).trim().length > 0);
          // Quarantine legacy entries that lack verifiable identity so they never contaminate private project budgets
          const legacyUnverified = Boolean(e.legacyUnverified || !hasVerifiableOwner || (e.scope === 'project' && !hasProjectIdentity));
          this.entries.push({
            ...e,
            ownerUid: hasVerifiableOwner ? e.ownerUid.trim() : 'legacy_unverified',
            legacyUnverified,
          });
          if (e.idempotencyKey) {
            this.seenIdempotencyKeys.add(e.idempotencyKey);
          }
        }
      }
      if (Array.isArray(raw.stops)) {
        for (const s of raw.stops.slice(-300)) {
          if (s?.scopeKey && s?.ownerUid) {
            this.stops.set(s.scopeKey, s);
          }
        }
      }
    } catch {
      // Ignore corrupt persistence file without crashing
    }
  }

  private saveToDisk(): void {
    if (!this.persistPath) return;
    try {
      const store: PersistedBudgetStore = {
        version: 1,
        configs: Object.fromEntries(this.configs.entries()),
        projectConfigs: Object.fromEntries(this.projectConfigs.entries()),
        entries: this.entries.slice(-AgentBudgetManager.MAX_ENTRIES),
        stops: Array.from(this.stops.values()).slice(-300),
      };
      writeJsonAtomic(this.persistPath, store);
    } catch {
      // Non-fatal persistence safeguard
    }
  }

  setMode(
    ownerUid: string,
    mode: BudgetMode,
    customLimits?: Partial<HierarchicalBudgetLimits>,
    projectId?: string
  ): OwnerBudgetConfig {
    const owner = this.cleanOwner(ownerUid);
    const validMode: BudgetMode =
      mode === 'ECONOMY' || mode === 'BALANCED' || mode === 'QUALITY' || mode === 'CUSTOM'
        ? mode
        : 'BALANCED';
    const clampedCustom = customLimits
      ? clampLimitsToSafetyCeilings(BUDGET_MODE_PRESETS.BALANCED, customLimits)
      : undefined;
    const cfg: OwnerBudgetConfig = {
      mode: validMode,
      customLimits: validMode === 'CUSTOM' ? clampedCustom : undefined,
      updatedAt: new Date().toISOString(),
    };
    this.configs.set(owner, cfg);
    if (projectId && projectId.trim() && customLimits) {
      this.projectConfigs.set(
        this.makeProjectConfigKey(owner, projectId),
        clampLimitsToSafetyCeilings(this.getEffectiveLimits(owner, undefined, mode), customLimits)
      );
    }
    this.saveToDisk();
    return cfg;
  }

  getConfig(ownerUid: string): OwnerBudgetConfig {
    const owner = this.cleanOwner(ownerUid);
    return (
      this.configs.get(owner) || {
        mode: 'BALANCED',
        updatedAt: new Date(0).toISOString(),
      }
    );
  }

  getEffectiveLimits(
    ownerUid: string,
    projectId?: string,
    modeOverride?: BudgetMode,
    customOverride?: Partial<HierarchicalBudgetLimits>
  ): HierarchicalBudgetLimits {
    const owner = this.cleanOwner(ownerUid);
    const cfg = this.getConfig(owner);
    const mode = modeOverride || cfg.mode;
    const preset = mode === 'CUSTOM' ? BUDGET_MODE_PRESETS.BALANCED : BUDGET_MODE_PRESETS[mode];
    const base =
      mode === 'CUSTOM' && cfg.customLimits
        ? clampLimitsToSafetyCeilings(preset, cfg.customLimits)
        : { ...preset };
    const projCustom = projectId ? this.projectConfigs.get(this.makeProjectConfigKey(owner, projectId)) : undefined;
    const withProject = projCustom ? clampLimitsToSafetyCeilings(base, projCustom) : base;
    return customOverride ? clampLimitsToSafetyCeilings(withProject, customOverride) : withProject;
  }

  /**
   * Computes a dynamic, justified budget & team recommendation based on real complexity.
   * Never activates all 40 agents automatically and imposes NO artificial cap of 8.
   */
  computeDynamicRecommendation(input: {
    ownerUid: string;
    instruction: string;
    projectId?: string;
    mode?: BudgetMode;
    requestedAgentCount?: number;
    hasCompileError?: boolean;
    isBroadResearch?: boolean;
  }): DynamicBudgetRecommendation {
    const owner = this.cleanOwner(input.ownerUid);
    const mode = input.mode || this.getConfig(owner).mode;
    const limits = this.getEffectiveLimits(owner, input.projectId, mode);
    const text = String(input.instruction || '').trim();
    const lower = text.toLowerCase();

    const isComplex =
      text.length > 260 ||
      /(arquitectura|completo|multi.?agente|auditor[ií]a|migra|refactor|sistema|suite|end.?to.?end|full.?stack)/i.test(lower) ||
      Boolean(input.isBroadResearch);
    const isModerate =
      !isComplex &&
      (text.length > 90 ||
        Boolean(input.hasCompileError) ||
        /(modifica|actualiza|crea|implementa|corrige|repara|error|compila|prueba|verifica|test)/i.test(lower));

    const complexity: BudgetTaskComplexity = isComplex ? 'complex' : isModerate ? 'moderate' : 'simple';

    let recommendedMaxAgents = 1;
    let rationale = 'Consulta sencilla: un solo agente es suficiente para responder con eficiencia.';
    if (input.hasCompileError) {
      recommendedMaxAgents = mode === 'ECONOMY' ? 1 : 2;
      rationale =
        mode === 'ECONOMY'
          ? 'Error de compilación en modo ECONOMY: agente de reparación acotado.'
          : 'Error de compilación: agente de diagnóstico y agente de reparación.';
    } else if (complexity === 'complex') {
      // Dynamic scaling — NOT capped at 8, and never automatically activating all 40 agents
      const requested = Math.max(4, Math.min(20, input.requestedAgentCount || (input.isBroadResearch ? 10 : 6)));
      recommendedMaxAgents = mode === 'ECONOMY' ? Math.min(3, requested) : mode === 'BALANCED' ? Math.min(12, requested) : requested;
      rationale = input.isBroadResearch
        ? `Investigación amplia (${mode}): distribución dinámica entre ${recommendedMaxAgents} agentes especializados.`
        : `Tarea compleja (${mode}): colaboración dinámica entre ${recommendedMaxAgents} agentes especializados sin activar el catálogo completo de 40.`;
    } else if (complexity === 'moderate') {
      recommendedMaxAgents = limits.allowSecondaryAgents ? 2 : 1;
      rationale = limits.allowSecondaryAgents
        ? `Modificación moderada (${mode}): agente principal y verificador.`
        : `Modificación moderada (${mode}): un agente principal para minimizar consumo.`;
    }

    const scale = complexity === 'simple' ? 0.5 : complexity === 'moderate' ? 0.85 : 1.0;
    return {
      mode,
      complexity,
      recommendedMaxAgents,
      recommendedExecutionTokens: Math.max(1024, Math.round(limits.maxExecutionTokens * scale)),
      recommendedAgentTokens: Math.max(512, Math.round(limits.maxAgentTokens * scale)),
      preferFreeProviders: limits.preferFreeProviders,
      allowSecondaryAgents: limits.allowSecondaryAgents && complexity !== 'simple',
      rationale,
    };
  }

  sweepExpiredReservations(nowMs = Date.now()): number {
    let expired = 0;
    for (const r of this.reservations.values()) {
      if (r.status === 'active' && r.expiresAtMs <= nowMs) {
        r.status = 'expired';
        r.reason = 'Reserva expirada por TTL sin liquidación.';
        expired += 1;
      }
    }
    return expired;
  }

  private scopeKeyFor(level: BudgetScopeLevel, id: BudgetIdentity): string {
    const owner = this.cleanOwner(id.ownerUid);
    switch (level) {
      case 'agent':
        return `${owner}::agent::${id.executionId || id.taskId || id.sessionId || 'global'}::${id.agentId || 'unknown'}`;
      case 'execution':
        return `${owner}::execution::${id.executionId || id.runId || 'default'}`;
      case 'task':
        return `${owner}::task::${id.taskId || id.executionId || 'default'}`;
      case 'workflow':
        return `${owner}::workflow::${id.workflowId || 'none'}`;
      case 'session':
        return `${owner}::session::${id.projectId || 'global'}::${id.sessionId || 'default'}`;
      case 'project':
        return `${owner}::project::${id.projectId || 'global'}`;
    }
  }

  private entryMatchesScope(e: AgentBudgetUsageEntry, level: BudgetScopeLevel, id: BudgetIdentity): boolean {
    if (e.legacyUnverified) return false;
    const owner = this.cleanOwner(id.ownerUid);
    if (e.ownerUid !== owner) return false;
    switch (level) {
      case 'project':
        if (id.projectId) return e.projectId === id.projectId;
        return !e.projectId && e.scope === 'global';
      case 'session':
        if (id.projectId && e.projectId !== id.projectId) return false;
        return Boolean(id.sessionId) && e.sessionId === id.sessionId;
      case 'workflow':
        if (id.projectId && e.projectId !== id.projectId) return false;
        return Boolean(id.workflowId) && e.workflowId === id.workflowId;
      case 'task':
        if (id.projectId && e.projectId !== id.projectId) return false;
        return Boolean(id.taskId) && e.taskId === id.taskId;
      case 'execution':
        if (id.projectId && e.projectId !== id.projectId) return false;
        if (id.executionId) return e.executionId === id.executionId;
        return Boolean(id.runId) && e.runId === id.runId;
      case 'agent': {
        if (id.projectId && e.projectId !== id.projectId) return false;
        if (id.executionId && e.executionId !== id.executionId) return false;
        if (!id.executionId && id.taskId && e.taskId !== id.taskId) return false;
        return Boolean(id.agentId) && e.agentId === id.agentId;
      }
    }
  }

  private reservationMatchesScope(r: BudgetReservation, level: BudgetScopeLevel, id: BudgetIdentity): boolean {
    if (r.status !== 'active') return false;
    const ri = r.identity;
    if (this.cleanOwner(ri.ownerUid) !== this.cleanOwner(id.ownerUid)) return false;
    switch (level) {
      case 'project':
        if (id.projectId) return ri.projectId === id.projectId;
        return !ri.projectId;
      case 'session':
        if (id.projectId && ri.projectId !== id.projectId) return false;
        return Boolean(id.sessionId) && ri.sessionId === id.sessionId;
      case 'workflow':
        if (id.projectId && ri.projectId !== id.projectId) return false;
        return Boolean(id.workflowId) && ri.workflowId === id.workflowId;
      case 'task':
        if (id.projectId && ri.projectId !== id.projectId) return false;
        return Boolean(id.taskId) && ri.taskId === id.taskId;
      case 'execution':
        if (id.projectId && ri.projectId !== id.projectId) return false;
        if (id.executionId) return ri.executionId === id.executionId;
        return Boolean(id.runId) && ri.runId === id.runId;
      case 'agent':
        if (id.projectId && ri.projectId !== id.projectId) return false;
        if (id.executionId && ri.executionId !== id.executionId) return false;
        if (!id.executionId && id.taskId && ri.taskId !== id.taskId) return false;
        return Boolean(id.agentId) && ri.agentId === id.agentId;
    }
  }

  private computeScopeMetrics(
    level: BudgetScopeLevel,
    id: BudgetIdentity,
    limits: HierarchicalBudgetLimits
  ): BudgetScopeMetrics {
    const scopeKey = this.scopeKeyFor(level, id);
    const limitMap: Record<BudgetScopeLevel, { tokens: number; calls: number }> = {
      agent: { tokens: limits.maxAgentTokens, calls: limits.maxAgentCalls },
      execution: { tokens: limits.maxExecutionTokens, calls: limits.maxExecutionCalls },
      task: { tokens: limits.maxTaskTokens, calls: limits.maxTaskCalls },
      workflow: { tokens: limits.maxWorkflowTokens, calls: limits.maxWorkflowCalls },
      session: { tokens: limits.maxSessionTokens, calls: limits.maxSessionCalls },
      project: { tokens: limits.maxProjectTokens, calls: limits.maxProjectCalls },
    };
    const { tokens: limitTokens, calls: limitCalls } = limitMap[level];

    let confirmedTokens = 0;
    let estimatedTokens = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let reasoningTokens = 0;
    let cachedTokens = 0;
    let unknownCalls = 0;
    let completedCalls = 0;
    let failedCalls = 0;
    let cancelledCalls = 0;
    let simulatedCalls = 0;
    let totalCalls = 0;

    for (const e of this.entries) {
      if (!this.entryMatchesScope(e, level, id)) continue;
      confirmedTokens += e.confirmedTokens;
      estimatedTokens += e.estimatedTokens;
      inputTokens += e.inputTokens ?? 0;
      outputTokens += e.outputTokens ?? 0;
      reasoningTokens += e.reasoningTokens ?? 0;
      cachedTokens += e.cachedTokens ?? 0;
      if (e.source === 'unknown') unknownCalls += e.callCount;
      if (e.callStatus === 'completed') completedCalls += e.callCount;
      else if (e.callStatus === 'failed') failedCalls += e.callCount;
      else if (e.callStatus === 'cancelled') cancelledCalls += e.callCount;
      else if (e.callStatus === 'simulated') simulatedCalls += e.callCount;
      totalCalls += e.callCount;
    }

    let reservedTokens = 0;
    let reservedCalls = 0;
    for (const r of this.reservations.values()) {
      if (!this.reservationMatchesScope(r, level, id)) continue;
      reservedTokens += r.reservedTokens;
      reservedCalls += r.reservedCalls;
    }

    const accountedTokens = confirmedTokens + estimatedTokens;
    const remainingTokens = Math.max(0, limitTokens - accountedTokens - reservedTokens);
    const remainingCalls = Math.max(0, limitCalls - totalCalls - reservedCalls);
    const stopRec = this.stops.get(scopeKey);
    const exceeded =
      Boolean(stopRec) ||
      accountedTokens + reservedTokens > limitTokens ||
      totalCalls + reservedCalls > limitCalls;

    return {
      level,
      scopeKey,
      limitTokens,
      limitCalls,
      confirmedTokens,
      estimatedTokens,
      accountedTokens,
      reservedTokens,
      remainingTokens,
      inputTokens,
      outputTokens,
      reasoningTokens,
      cachedTokens,
      unknownCalls,
      completedCalls,
      failedCalls,
      cancelledCalls,
      simulatedCalls,
      totalCalls,
      reservedCalls,
      remainingCalls,
      exceeded,
      stopReason: stopRec?.reason,
    };
  }

  /**
   * Checks ALL hierarchical scopes (project -> session -> workflow -> task -> execution -> agent)
   * and optionally creates a concurrency-safe TTL reservation atomically.
   * Lower-level scopes can NEVER bypass an upper-level limit.
   */
  reserveBudget(input: {
    identity: BudgetIdentity;
    estimatedTokens: number;
    estimatedCalls?: number;
    ttlMs?: number;
    idempotencyKey?: string;
    modeOverride?: BudgetMode;
    customLimits?: Partial<HierarchicalBudgetLimits>;
  }): BudgetCheckResult {
    this.sweepExpiredReservations();

    // Idempotent duplicate reservation safeguard
    if (input.idempotencyKey) {
      for (const existing of this.reservations.values()) {
        if (existing.idempotencyKey === input.idempotencyKey && existing.status === 'active') {
          const limits = this.getEffectiveLimits(
            input.identity.ownerUid,
            input.identity.projectId,
            input.modeOverride,
            input.customLimits
          );
          const scopes = this.computeAllScopes(input.identity, limits);
          return { allowed: true, reservation: existing, scopes };
        }
      }
    }

    const limits = this.getEffectiveLimits(
      input.identity.ownerUid,
      input.identity.projectId,
      input.modeOverride,
      input.customLimits
    );
    const estTokens = Math.max(0, Math.round(input.estimatedTokens || 0));
    const estCalls = Math.max(1, Math.round(input.estimatedCalls ?? 1));

    const levelsToCheck: BudgetScopeLevel[] = ['project', 'session', 'workflow', 'task', 'execution', 'agent'];
    const scopes = this.computeAllScopes(input.identity, limits);

    for (const level of levelsToCheck) {
      // Skip optional scopes that were not supplied on identity
      if (level === 'project' && !input.identity.projectId) continue;
      if (level === 'session' && !input.identity.sessionId) continue;
      if (level === 'workflow' && !input.identity.workflowId) continue;
      if (level === 'task' && !input.identity.taskId) continue;
      if (level === 'execution' && !input.identity.executionId && !input.identity.runId) continue;
      if (level === 'agent' && !input.identity.agentId) continue;

      const m = scopes[level];
      if (m.stopReason) {
        return {
          allowed: false,
          exceededLevel: level,
          unifiedState: 'BLOCKED',
          reason: m.stopReason,
          scopes,
        };
      }
      if (m.accountedTokens + m.reservedTokens + estTokens > m.limitTokens) {
        const reason = `Presupuesto de ${level} agotado (${m.accountedTokens + m.reservedTokens + estTokens} > ${m.limitTokens} tokens). Se detuvieron nuevas llamadas. Los cambios ya verificados se conservaron.`;
        this.recordStop(level, input.identity, reason);
        return {
          allowed: false,
          exceededLevel: level,
          unifiedState: 'BLOCKED',
          reason,
          scopes: {
            ...scopes,
            [level]: { ...m, exceeded: true, stopReason: reason },
          },
        };
      }
      if (m.totalCalls + m.reservedCalls + estCalls > m.limitCalls) {
        const reason = `Límite de llamadas de ${level} agotado (${m.totalCalls + m.reservedCalls + estCalls} > ${m.limitCalls} llamadas). Se detuvieron nuevas llamadas. Los cambios ya verificados se conservaron.`;
        this.recordStop(level, input.identity, reason);
        return {
          allowed: false,
          exceededLevel: level,
          unifiedState: 'BLOCKED',
          reason,
          scopes: {
            ...scopes,
            [level]: { ...m, exceeded: true, stopReason: reason },
          },
        };
      }
    }

    // Check active execution loop halt state
    const execKey = this.loopKey(input.identity);
    const loop = execKey ? this.loopStates.get(execKey) : undefined;
    if (loop?.haltedReason) {
      return {
        allowed: false,
        exceededLevel: 'execution',
        unifiedState: 'BLOCKED',
        reason: loop.haltedReason,
        scopes,
      };
    }

    const nowMs = Date.now();
    const reservation: BudgetReservation = {
      reservationId: `res-${crypto.randomUUID().slice(0, 10)}`,
      idempotencyKey: input.idempotencyKey,
      identity: { ...input.identity, ownerUid: this.cleanOwner(input.identity.ownerUid) },
      reservedTokens: estTokens,
      reservedCalls: estCalls,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + Math.max(1_000, input.ttlMs ?? AgentBudgetManager.DEFAULT_RESERVATION_TTL_MS),
      status: 'active',
    };
    this.reservations.set(reservation.reservationId, reservation);

    return {
      allowed: true,
      reservation,
      scopes: this.computeAllScopes(input.identity, limits),
    };
  }

  private computeAllScopes(
    id: BudgetIdentity,
    limits: HierarchicalBudgetLimits
  ): Record<BudgetScopeLevel, BudgetScopeMetrics> {
    return {
      agent: this.computeScopeMetrics('agent', id, limits),
      execution: this.computeScopeMetrics('execution', id, limits),
      task: this.computeScopeMetrics('task', id, limits),
      workflow: this.computeScopeMetrics('workflow', id, limits),
      session: this.computeScopeMetrics('session', id, limits),
      project: this.computeScopeMetrics('project', id, limits),
    };
  }

  private recordStop(level: BudgetScopeLevel, id: BudgetIdentity, reason: string): void {
    const scopeKey = this.scopeKeyFor(level, id);
    if (!this.stops.has(scopeKey)) {
      this.stops.set(scopeKey, {
        scopeKey,
        ownerUid: this.cleanOwner(id.ownerUid),
        projectId: id.projectId,
        agentId: level === 'agent' ? id.agentId : undefined,
        executionId: id.executionId || id.runId,
        reason: redactSecrets(reason).slice(0, 320),
        at: new Date().toISOString(),
      });
      this.saveToDisk();
    }
  }

  releaseReservation(reservationId: string, reason = 'Cancelada antes de completarse.'): boolean {
    const r = this.reservations.get(reservationId);
    if (!r || r.status !== 'active') return false;
    r.status = 'released';
    r.reason = reason;
    return true;
  }

  /**
   * Settles a reservation (or records standalone usage) ONCE into the single canonical ledger.
   * Differentiates provider_confirmed vs estimated vs unknown without fabricating zero tokens.
   */
  settleUsage(input: {
    reservationId?: string;
    idempotencyKey?: string;
    identity: BudgetIdentity;
    reportedUsage?: Parameters<typeof extractProviderUsageDetails>[0];
    estimatedInputTokens?: number | null;
    estimatedOutputTokens?: number | null;
    callStatus?: BudgetCallStatus;
    durationMs?: number;
    progressProduced?: boolean;
    operation?: string;
  }): AgentBudgetUsageEntry | null {
    // Deduplicate retries/double-settlements strictly
    const dedupeKey = input.idempotencyKey || (input.reservationId ? `res:${input.reservationId}` : undefined);
    if (dedupeKey && this.seenIdempotencyKeys.has(dedupeKey)) {
      return this.entries.find((e) => e.idempotencyKey === dedupeKey) || null;
    }

    if (input.reservationId) {
      const r = this.reservations.get(input.reservationId);
      if (r && r.status === 'active') {
        r.status = 'settled';
      }
    }

    const reported = extractProviderUsageDetails(input.reportedUsage);
    let source: TokenConsumptionSource = reported.source;
    let inputTokens: number | null = reported.inputTokens;
    let outputTokens: number | null = reported.outputTokens;
    const reasoningTokens: number | null = reported.reasoningTokens;
    const cachedTokens: number | null = reported.cachedTokens;
    let totalTokens: number | null = reported.totalTokens;
    let confirmedTokens = 0;
    let estimatedTokens = 0;

    if (reported.source === 'provider_confirmed' && reported.totalTokens !== null) {
      confirmedTokens = reported.totalTokens;
    } else {
      const estIn = nonNegInt(input.estimatedInputTokens);
      const estOut = nonNegInt(input.estimatedOutputTokens);
      if (estIn !== null || estOut !== null) {
        source = 'estimated';
        inputTokens = estIn;
        outputTokens = estOut;
        totalTokens = (estIn ?? 0) + (estOut ?? 0);
        estimatedTokens = totalTokens;
      } else {
        // Honestly record UNKNOWN instead of claiming confirmed zero usage
        source = 'unknown';
        inputTokens = null;
        outputTokens = null;
        totalTokens = null;
      }
    }

    const ownerUid = this.cleanOwner(input.identity.ownerUid);
    const hasProject = Boolean(input.identity.projectId && input.identity.projectId.trim());
    const entry: AgentBudgetUsageEntry = {
      id: `bud-${crypto.randomUUID().slice(0, 10)}`,
      idempotencyKey: dedupeKey,
      reservationId: input.reservationId,
      timestamp: new Date().toISOString(),
      ownerUid,
      projectId: hasProject ? input.identity.projectId!.trim() : undefined,
      canonicalProjectRoot: input.identity.canonicalProjectRoot || undefined,
      sessionId: input.identity.sessionId || undefined,
      runId: input.identity.runId || undefined,
      executionId: input.identity.executionId || undefined,
      taskId: input.identity.taskId || undefined,
      workflowId: input.identity.workflowId || undefined,
      agentId: input.identity.agentId || undefined,
      agentName: input.identity.agentName || undefined,
      providerId: input.identity.providerId || undefined,
      modelId: input.identity.modelId || undefined,
      scope: hasProject ? 'project' : input.identity.sessionId ? 'session' : 'global',
      legacyUnverified: false,
      inputTokens,
      outputTokens,
      reasoningTokens,
      cachedTokens,
      totalTokens,
      confirmedTokens,
      estimatedTokens,
      source,
      callStatus: input.callStatus || 'completed',
      callCount: 1,
      durationMs: Math.max(0, Math.round(input.durationMs || 0)),
      progressProduced: Boolean(input.progressProduced),
      operation: input.operation ? redactSecrets(input.operation).slice(0, 120) : undefined,
    };

    if (dedupeKey) this.seenIdempotencyKeys.add(dedupeKey);
    this.entries.push(entry);
    if (this.entries.length > AgentBudgetManager.MAX_ENTRIES) {
      this.entries = this.entries.slice(-AgentBudgetManager.MAX_ENTRIES);
    }

    // Track zero-progress token burn on execution loop guard
    const execKey = this.loopKey(input.identity);
    if (execKey) {
      const loop = this.ensureLoopState(execKey);
      if (entry.progressProduced) {
        loop.tokensSinceLastProgress = 0;
        loop.consecutiveNoProgress = 0;
        loop.repairCyclesWithoutProgress = 0;
      } else if (entry.callStatus !== 'cancelled' && entry.callStatus !== 'simulated') {
        loop.tokensSinceLastProgress += entry.confirmedTokens + entry.estimatedTokens;
        const limits = this.getEffectiveLimits(ownerUid, input.identity.projectId);
        if (loop.tokensSinceLastProgress > limits.zeroProgressTokenBurnLimit) {
          const reason = `Consumo sin progreso excedido (${loop.tokensSinceLastProgress} > ${limits.zeroProgressTokenBurnLimit} tokens). Ejecución detenida para evitar bucle improductivo.`;
          loop.haltedReason = reason;
          this.recordStop('execution', input.identity, reason);
        }
      }
    }

    this.saveToDisk();
    return entry;
  }

  private loopKey(id: BudgetIdentity): string | null {
    const exec = id.executionId || id.runId || id.taskId;
    if (!exec) return null;
    return `${this.cleanOwner(id.ownerUid)}::${exec}`;
  }

  private ensureLoopState(key: string): ExecutionLoopState {
    let st = this.loopStates.get(key);
    if (!st) {
      st = {
        startedAtMs: Date.now(),
        callFingerprints: new Map(),
        outputFingerprints: new Map(),
        consecutiveNoProgress: 0,
        repairCyclesWithoutProgress: 0,
        delegationsCount: 0,
        maxDepthSeen: 0,
        tokensSinceLastProgress: 0,
      };
      this.loopStates.set(key, st);
    }
    return st;
  }

  /**
   * Checks loop, repeated-call, no-progress, repair-cycle, duration, and delegation guards.
   */
  checkExecutionGuard(input: {
    identity: BudgetIdentity;
    callSignature: string;
    outputSignature?: string;
    progressMade?: boolean;
    isRepairCycle?: boolean;
    delegationDepth?: number;
    isDelegation?: boolean;
    modeOverride?: BudgetMode;
    customLimits?: Partial<HierarchicalBudgetLimits>;
  }): { allowed: true } | { allowed: false; reason: string; unifiedState: 'BLOCKED' } {
    const key = this.loopKey(input.identity);
    if (!key) return { allowed: true };

    const limits = this.getEffectiveLimits(
      input.identity.ownerUid,
      input.identity.projectId,
      input.modeOverride,
      input.customLimits
    );
    const loop = this.ensureLoopState(key);

    if (loop.haltedReason) {
      return { allowed: false, reason: loop.haltedReason, unifiedState: 'BLOCKED' };
    }

    const elapsedSec = (Date.now() - loop.startedAtMs) / 1000;
    if (elapsedSec > limits.maxDurationSec) {
      const reason = `Duración máxima de ejecución alcanzada (${Math.round(elapsedSec)}s > ${limits.maxDurationSec}s). Se detuvieron nuevas llamadas.`;
      loop.haltedReason = reason;
      this.recordStop('execution', input.identity, reason);
      return { allowed: false, reason, unifiedState: 'BLOCKED' };
    }

    // Repeated identical call detection
    const callHash = crypto.createHash('sha256').update(input.callSignature).digest('hex').slice(0, 16);
    const seenCall = (loop.callFingerprints.get(callHash) || 0) + 1;
    loop.callFingerprints.set(callHash, seenCall);
    if (seenCall > limits.maxRepeatedCalls) {
      const reason = `Ciclo repetitivo detectado: la misma llamada se intentó ${seenCall} veces (máximo ${limits.maxRepeatedCalls}).`;
      loop.haltedReason = reason;
      this.recordStop('execution', input.identity, reason);
      return { allowed: false, reason, unifiedState: 'BLOCKED' };
    }

    // Delegation depth & count detection
    if (input.isDelegation) {
      loop.delegationsCount += 1;
      const depth = Math.max(0, input.delegationDepth ?? 1);
      loop.maxDepthSeen = Math.max(loop.maxDepthSeen, depth);
      if (depth > limits.maxDelegationDepth) {
        const reason = `Profundidad máxima de delegación excedida (${depth} > ${limits.maxDelegationDepth}).`;
        loop.haltedReason = reason;
        this.recordStop('execution', input.identity, reason);
        return { allowed: false, reason, unifiedState: 'BLOCKED' };
      }
      if (loop.delegationsCount > limits.maxDelegationsPerExecution) {
        const reason = `Delegación excesiva detectada (${loop.delegationsCount} > ${limits.maxDelegationsPerExecution} delegaciones).`;
        loop.haltedReason = reason;
        this.recordStop('execution', input.identity, reason);
        return { allowed: false, reason, unifiedState: 'BLOCKED' };
      }
    }

    // No-progress & repeated unchanged output detection
    if (input.outputSignature !== undefined) {
      const outHash = crypto.createHash('sha256').update(input.outputSignature).digest('hex').slice(0, 16);
      const prevOutCount = loop.outputFingerprints.get(outHash) || 0;
      loop.outputFingerprints.set(outHash, prevOutCount + 1);
      if (input.progressMade === true) {
        loop.consecutiveNoProgress = 0;
        loop.repairCyclesWithoutProgress = 0;
        loop.tokensSinceLastProgress = 0;
      } else {
        loop.consecutiveNoProgress += 1;
        if (input.isRepairCycle) {
          loop.repairCyclesWithoutProgress += 1;
        }
        if (loop.repairCyclesWithoutProgress >= limits.maxRepairCyclesWithoutProgress && input.isRepairCycle) {
          const reason = `Ciclo de reparación sin progreso detenido tras ${loop.repairCyclesWithoutProgress} intento(s).`;
          loop.haltedReason = reason;
          this.recordStop('execution', input.identity, reason);
          return { allowed: false, reason, unifiedState: 'BLOCKED' };
        }
        if (prevOutCount + 1 >= limits.maxNoProgressSteps || loop.consecutiveNoProgress >= limits.maxNoProgressSteps) {
          const reason = `Ausencia de progreso detectada tras ${Math.max(prevOutCount + 1, loop.consecutiveNoProgress)} paso(s) sin cambios verificables.`;
          loop.haltedReason = reason;
          this.recordStop('execution', input.identity, reason);
          return { allowed: false, reason, unifiedState: 'BLOCKED' };
        }
      }
    }

    return { allowed: true };
  }

  clearStop(ownerUid: string, scopeKey?: string, projectId?: string): number {
    const owner = this.cleanOwner(ownerUid);
    let cleared = 0;
    for (const [k, s] of Array.from(this.stops.entries())) {
      if (s.ownerUid !== owner) continue;
      if (scopeKey && k !== scopeKey) continue;
      if (projectId && s.projectId !== projectId) continue;
      this.stops.delete(k);
      if (s.executionId) {
        this.loopStates.delete(`${owner}::${s.executionId}`);
      }
      cleared += 1;
    }
    if (cleared > 0) this.saveToDisk();
    return cleared;
  }

  getSummarySnapshot(identity: BudgetIdentity): AgentBudgetSummarySnapshot {
    this.sweepExpiredReservations();
    const ownerUid = this.cleanOwner(identity.ownerUid);
    const cfg = this.getConfig(ownerUid);
    const limits = this.getEffectiveLimits(ownerUid, identity.projectId);

    let legacyQuarantinedCount = 0;
    const scopedEntries = this.entries.filter((e) => {
      if (e.legacyUnverified) {
        if (e.ownerUid === ownerUid || e.ownerUid === 'legacy_unverified') legacyQuarantinedCount += 1;
        return false;
      }
      if (e.ownerUid !== ownerUid) return false;
      if (identity.projectId && e.projectId !== identity.projectId) return false;
      if (identity.sessionId && e.sessionId !== identity.sessionId) return false;
      if (identity.executionId && e.executionId !== identity.executionId) return false;
      if (identity.taskId && e.taskId !== identity.taskId) return false;
      if (identity.workflowId && e.workflowId !== identity.workflowId) return false;
      return true;
    });

    const totals = {
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cachedTokens: 0,
      confirmedTokens: 0,
      estimatedTokens: 0,
      accountedTokens: 0,
      reservedTokens: 0,
      unknownCalls: 0,
      completedCalls: 0,
      failedCalls: 0,
      cancelledCalls: 0,
      simulatedCalls: 0,
      totalCalls: 0,
      entriesCount: scopedEntries.length,
      legacyQuarantinedCount,
    };

    const byAgentMap = new Map<
      string,
      AgentBudgetSummarySnapshot['byAgent'][number]
    >();
    const byProviderMap = new Map<string, AgentBudgetSummarySnapshot['byProvider'][number]>();

    for (const e of scopedEntries) {
      totals.inputTokens += e.inputTokens ?? 0;
      totals.outputTokens += e.outputTokens ?? 0;
      totals.reasoningTokens += e.reasoningTokens ?? 0;
      totals.cachedTokens += e.cachedTokens ?? 0;
      totals.confirmedTokens += e.confirmedTokens;
      totals.estimatedTokens += e.estimatedTokens;
      totals.accountedTokens += e.confirmedTokens + e.estimatedTokens;
      if (e.source === 'unknown') totals.unknownCalls += e.callCount;
      if (e.callStatus === 'completed') totals.completedCalls += e.callCount;
      else if (e.callStatus === 'failed') totals.failedCalls += e.callCount;
      else if (e.callStatus === 'cancelled') totals.cancelledCalls += e.callCount;
      else if (e.callStatus === 'simulated') totals.simulatedCalls += e.callCount;
      totals.totalCalls += e.callCount;

      if (e.agentId) {
        const prev = byAgentMap.get(e.agentId) || {
          agentId: e.agentId,
          agentName: e.agentName || e.agentId,
          confirmedTokens: 0,
          estimatedTokens: 0,
          accountedTokens: 0,
          reservedTokens: 0,
          unknownCalls: 0,
          totalCalls: 0,
          failedCalls: 0,
          limitTokens: limits.maxAgentTokens,
          remainingTokens: limits.maxAgentTokens,
          stopped: false,
        };
        prev.confirmedTokens += e.confirmedTokens;
        prev.estimatedTokens += e.estimatedTokens;
        prev.accountedTokens = prev.confirmedTokens + prev.estimatedTokens;
        if (e.source === 'unknown') prev.unknownCalls += e.callCount;
        prev.totalCalls += e.callCount;
        if (e.callStatus === 'failed') prev.failedCalls += e.callCount;
        prev.remainingTokens = Math.max(0, prev.limitTokens - prev.accountedTokens - prev.reservedTokens);
        byAgentMap.set(e.agentId, prev);
      }

      if (e.providerId) {
        const pk = `${e.providerId}::${e.modelId || 'default'}`;
        const prevP = byProviderMap.get(pk) || {
          providerId: e.providerId,
          modelId: e.modelId || 'default',
          confirmedTokens: 0,
          estimatedTokens: 0,
          unknownCalls: 0,
          completedCalls: 0,
          failedCalls: 0,
        };
        prevP.confirmedTokens += e.confirmedTokens;
        prevP.estimatedTokens += e.estimatedTokens;
        if (e.source === 'unknown') prevP.unknownCalls += e.callCount;
        if (e.callStatus === 'completed') prevP.completedCalls += e.callCount;
        if (e.callStatus === 'failed') prevP.failedCalls += e.callCount;
        byProviderMap.set(pk, prevP);
      }
    }

    const activeAgentsSet = new Set<string>();
    let activeReservationsCount = 0;
    for (const r of this.reservations.values()) {
      if (r.status !== 'active') continue;
      if (this.cleanOwner(r.identity.ownerUid) !== ownerUid) continue;
      if (identity.projectId && r.identity.projectId !== identity.projectId) continue;
      if (identity.sessionId && r.identity.sessionId !== identity.sessionId) continue;
      if (identity.executionId && r.identity.executionId !== identity.executionId) continue;
      activeReservationsCount += 1;
      totals.reservedTokens += r.reservedTokens;
      if (r.identity.agentId) {
        activeAgentsSet.add(r.identity.agentId);
        const a = byAgentMap.get(r.identity.agentId);
        if (a) {
          a.reservedTokens += r.reservedTokens;
          a.remainingTokens = Math.max(0, a.limitTokens - a.accountedTokens - a.reservedTokens);
        }
      }
    }

    const stoppedAgents: AgentBudgetSummarySnapshot['stoppedAgents'] = [];
    let haltReason: string | undefined;
    for (const s of this.stops.values()) {
      if (s.ownerUid !== ownerUid) continue;
      if (identity.projectId && s.projectId !== identity.projectId) continue;
      if (identity.executionId && s.executionId && s.executionId !== identity.executionId) continue;
      if (s.agentId) {
        stoppedAgents.push({ agentId: s.agentId, reason: s.reason, at: s.at });
        const a = byAgentMap.get(s.agentId);
        if (a) {
          a.stopped = true;
          a.stopReason = s.reason;
        }
      }
      if (!haltReason) haltReason = s.reason;
    }

    const scopes: Partial<Record<BudgetScopeLevel, BudgetScopeMetrics>> = {};
    if (identity.projectId) scopes.project = this.computeScopeMetrics('project', identity, limits);
    if (identity.sessionId) scopes.session = this.computeScopeMetrics('session', identity, limits);
    if (identity.workflowId) scopes.workflow = this.computeScopeMetrics('workflow', identity, limits);
    if (identity.taskId) scopes.task = this.computeScopeMetrics('task', identity, limits);
    if (identity.executionId || identity.runId) scopes.execution = this.computeScopeMetrics('execution', identity, limits);

    return {
      ownerUid,
      projectId: identity.projectId,
      sessionId: identity.sessionId,
      executionId: identity.executionId,
      taskId: identity.taskId,
      workflowId: identity.workflowId,
      mode: cfg.mode,
      limits,
      safetyCeilings: BUDGET_HARD_SAFETY_CEILINGS,
      totals,
      scopes,
      byAgent: Array.from(byAgentMap.values()).sort((a, b) => b.accountedTokens - a.accountedTokens),
      byProvider: Array.from(byProviderMap.values()).sort(
        (a, b) => b.confirmedTokens + b.estimatedTokens - (a.confirmedTokens + a.estimatedTokens)
      ),
      activeAgents: Array.from(activeAgentsSet),
      stoppedAgents,
      activeReservationsCount,
      haltReason,
      userMessage: haltReason
        ? 'Presupuesto de ejecución agotado. Se detuvieron nuevas llamadas. Los cambios ya verificados se conservaron.'
        : undefined,
    };
  }
}
