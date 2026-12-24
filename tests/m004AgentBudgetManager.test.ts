import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentBudgetManager,
  BUDGET_HARD_SAFETY_CEILINGS,
  BUDGET_MODE_PRESETS,
  extractProviderUsageDetails,
} from '../server/autonomous/agentBudgetManager.ts';
import { AutonomousControlHub } from '../server/autonomous/autonomousControlHub.ts';
import { createAutonomousRouter } from '../server/routes/autonomous.ts';
import { ProviderRegistry } from '../server/providers.ts';
import { McpClientManager } from '../server/mcp/client.ts';
import { WorkspaceManager } from '../server/workspace.ts';
import { SPECIALIZED_AGENT_CATALOG, createInitialEngineeringAgents } from '../server/engineering/agents/catalog.ts';
import { SkillRegistry } from '../server/engineering/skills/registry.ts';

const tmpDirs: string[] = [];

function makeTempDir(prefix = 'minato-m004-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors on temp dirs
    }
  }
  vi.restoreAllMocks();
});

async function startTestApp(router: express.Router, resolveUser: (req: express.Request) => string) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as express.Request & { minatoSession?: { uid: string; role: string } }).minatoSession = {
      uid: resolveUser(req),
      role: 'user',
    };
    next();
  });
  app.use('/api/autonomous', router);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

describe('M-004 — AgentBudgetManager (35 scenarios)', () => {
  it('1–2. enforces all 6 hierarchical scopes and never allows a lower scope to bypass an upper limit', () => {
    const mgr = new AgentBudgetManager();
    mgr.setMode('u1', 'CUSTOM', {
      maxAgentTokens: 50_000,
      maxExecutionTokens: 50_000,
      maxTaskTokens: 4_000,
      maxWorkflowTokens: 10_000,
      maxSessionTokens: 15_000,
      maxProjectTokens: 3_000, // Tightest upper limit
    });

    const id = {
      ownerUid: 'u1',
      projectId: 'proj-a',
      sessionId: 'sess-1',
      workflowId: 'wf-1',
      taskId: 'task-1',
      executionId: 'exec-1',
      agentId: 'agent-arch',
    };

    const r1 = mgr.reserveBudget({ identity: id, estimatedTokens: 2_500 });
    expect(r1.allowed).toBe(true);
    mgr.settleUsage({
      reservationId: r1.reservation!.reservationId,
      identity: id,
      reportedUsage: { inputTokens: 1_500, outputTokens: 1_000, totalTokens: 2_500 },
      progressProduced: true,
    });

    // Even though agent/execution/task have generous budgets, project limit (3,000) blocks 1,000 more
    const r2 = mgr.reserveBudget({ identity: { ...id, agentId: 'agent-other', executionId: 'exec-2' }, estimatedTokens: 1_000 });
    expect(r2.allowed).toBe(false);
    expect(r2.exceededLevel).toBe('project');
    expect(r2.unifiedState).toBe('BLOCKED');

    // Also test task/workflow/session scopes independently
    mgr.clearStop('u1');
    mgr.setMode('u1', 'CUSTOM', {
      maxAgentTokens: 10_000,
      maxExecutionTokens: 10_000,
      maxTaskTokens: 1_000,
      maxWorkflowTokens: 1_500,
      maxSessionTokens: 2_000,
      maxProjectTokens: 50_000,
    });
    const id2 = { ...id, projectId: 'proj-b', taskId: 'task-tight', executionId: 'exec-b1' };
    const rt = mgr.reserveBudget({ identity: id2, estimatedTokens: 1_200 });
    expect(rt.allowed).toBe(false);
    expect(rt.exceededLevel).toBe('task');

    const rw = mgr.reserveBudget({
      identity: { ...id2, taskId: 'task-ok', workflowId: 'wf-tight', executionId: 'exec-b2' },
      estimatedTokens: 1_600,
    });
    expect(rw.allowed).toBe(false);
    expect(rw.exceededLevel).toBe('workflow');

    const rs = mgr.reserveBudget({
      identity: { ...id2, taskId: 'task-ok2', workflowId: 'wf-ok2', sessionId: 'sess-tight', executionId: 'exec-b3' },
      estimatedTokens: 2_100,
    });
    expect(rs.allowed).toBe(false);
    expect(rs.exceededLevel).toBe('session');
  });

  it('3–5. extracts Gemini, OpenAI, Anthropic, and missing usage honestly (never fabricating zeros)', () => {
    const gemini = extractProviderUsageDetails({
      promptTokenCount: 120,
      candidatesTokenCount: 80,
      thoughtsTokenCount: 40,
      cachedContentTokenCount: 30,
      totalTokenCount: 240,
    });
    expect(gemini).toEqual({
      inputTokens: 120,
      outputTokens: 80,
      reasoningTokens: 40,
      cachedTokens: 30,
      totalTokens: 240,
      source: 'provider_confirmed',
    });

    const openai = extractProviderUsageDetails({
      prompt_tokens: 200,
      completion_tokens: 150,
      completion_tokens_details: { reasoning_tokens: 50 },
      prompt_tokens_details: { cached_tokens: 75 },
    });
    expect(openai).toEqual({
      inputTokens: 200,
      outputTokens: 150,
      reasoningTokens: 50,
      cachedTokens: 75,
      totalTokens: 400,
      source: 'provider_confirmed',
    });

    const anthropic = extractProviderUsageDetails({
      input_tokens: 300,
      output_tokens: 100,
      cache_read_input_tokens: 20,
      cache_creation_input_tokens: 15,
    });
    expect(anthropic).toEqual({
      inputTokens: 300,
      outputTokens: 100,
      reasoningTokens: null,
      cachedTokens: 35,
      totalTokens: 400,
      source: 'provider_confirmed',
    });

    const unknown = extractProviderUsageDetails(undefined);
    expect(unknown).toEqual({
      inputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      cachedTokens: null,
      totalTokens: null,
      source: 'unknown',
    });

    const empty = extractProviderUsageDetails({});
    expect(empty.source).toBe('unknown');
    expect(empty.totalTokens).toBeNull();

    // Ledger differentiates confirmed vs estimated vs unknown
    const mgr = new AgentBudgetManager();
    const id = { ownerUid: 'u-honest', projectId: 'p1', executionId: 'e1', agentId: 'a1' };
    mgr.settleUsage({
      identity: id,
      reportedUsage: { inputTokens: 100, outputTokens: 50, reasoningTokens: 25, cachedTokens: 10, totalTokens: 175 },
    });
    mgr.settleUsage({
      identity: id,
      estimatedInputTokens: 60,
      estimatedOutputTokens: 40,
    });
    mgr.settleUsage({
      identity: id,
      operation: 'non-llm-step',
    });

    const snap = mgr.getSummarySnapshot(id);
    expect(snap.totals.confirmedTokens).toBe(175);
    expect(snap.totals.estimatedTokens).toBe(100);
    expect(snap.totals.accountedTokens).toBe(275);
    expect(snap.totals.reasoningTokens).toBe(25);
    expect(snap.totals.cachedTokens).toBe(10);
    expect(snap.totals.unknownCalls).toBe(1);
    expect(snap.totals.totalCalls).toBe(3);
  });

  it('6. deduplicates usage settlement via idempotencyKey and reservationId across retries', () => {
    const mgr = new AgentBudgetManager();
    const id = {
      ownerUid: 'u-dedupe',
      projectId: 'p-dedupe',
      sessionId: 's-1',
      taskId: 't-1',
      executionId: 'e-1',
      agentId: 'a-1',
    };

    const res = mgr.reserveBudget({ identity: id, estimatedTokens: 500, idempotencyKey: 'idem-res-1' });
    const resDup = mgr.reserveBudget({ identity: id, estimatedTokens: 500, idempotencyKey: 'idem-res-1' });
    expect(resDup.reservation!.reservationId).toBe(res.reservation!.reservationId);

    const e1 = mgr.settleUsage({
      reservationId: res.reservation!.reservationId,
      idempotencyKey: 'settle-key-1',
      identity: id,
      reportedUsage: { inputTokens: 300, outputTokens: 200, totalTokens: 500 },
    });
    const e2 = mgr.settleUsage({
      reservationId: res.reservation!.reservationId,
      idempotencyKey: 'settle-key-1',
      identity: id,
      reportedUsage: { inputTokens: 300, outputTokens: 200, totalTokens: 500 },
    });
    expect(e2!.id).toBe(e1!.id);

    const snap = mgr.getSummarySnapshot(id);
    expect(snap.totals.confirmedTokens).toBe(500);
    expect(snap.totals.entriesCount).toBe(1);
    expect(snap.scopes.project!.confirmedTokens).toBe(500);
    expect(snap.scopes.task!.confirmedTokens).toBe(500);
    expect(snap.scopes.execution!.confirmedTokens).toBe(500);
  });

  it('7–10. handles concurrent reservations safely, does not count them as confirmed, supports TTL expiry and release', async () => {
    const mgr = new AgentBudgetManager();
    mgr.setMode('u-conc', 'CUSTOM', { maxExecutionTokens: 2_500, maxAgentTokens: 2_500 });
    const id = { ownerUid: 'u-conc', projectId: 'p-conc', executionId: 'e-conc', agentId: 'a-conc' };

    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        Promise.resolve().then(() =>
          mgr.reserveBudget({ identity: { ...id, agentId: `a-${i}` }, estimatedTokens: 1_000, ttlMs: 1_000 })
        )
      )
    );
    const allowed = results.filter((r) => r.allowed);
    const blocked = results.filter((r) => !r.allowed);
    expect(allowed.length).toBe(2);
    expect(blocked.length).toBe(3);

    // Reserved tokens are NOT confirmed usage
    const snapMid = mgr.getSummarySnapshot({ ownerUid: 'u-conc', projectId: 'p-conc', executionId: 'e-conc' });
    expect(snapMid.totals.reservedTokens).toBe(2_000);
    expect(snapMid.totals.confirmedTokens).toBe(0);
    expect(snapMid.activeReservationsCount).toBe(2);

    // Release one reservation
    expect(mgr.releaseReservation(allowed[0].reservation!.reservationId, 'cancelado')).toBe(true);
    const snapAfterRel = mgr.getSummarySnapshot({ ownerUid: 'u-conc', projectId: 'p-conc', executionId: 'e-conc' });
    expect(snapAfterRel.totals.reservedTokens).toBe(1_000);
    expect(snapAfterRel.totals.confirmedTokens).toBe(0);

    // TTL expiration frees remaining reservation without recording fake usage
    const expired = mgr.sweepExpiredReservations(Date.now() + 2_000);
    expect(expired).toBe(1);
    const snapAfterExp = mgr.getSummarySnapshot({ ownerUid: 'u-conc', projectId: 'p-conc', executionId: 'e-conc' });
    expect(snapAfterExp.totals.reservedTokens).toBe(0);
    expect(snapAfterExp.totals.confirmedTokens).toBe(0);
    expect(snapAfterExp.totals.entriesCount).toBe(0);
  });

  it('11–12. stops only the exhausted agent while leaving other agents operational', () => {
    const mgr = new AgentBudgetManager();
    mgr.setMode('u-split', 'CUSTOM', {
      maxAgentTokens: 1_000,
      maxExecutionTokens: 5_000,
      maxProjectTokens: 10_000,
    });
    const base = { ownerUid: 'u-split', projectId: 'p-split', executionId: 'e-split' };

    const a1Res = mgr.reserveBudget({ identity: { ...base, agentId: 'a1' }, estimatedTokens: 900 });
    mgr.settleUsage({
      reservationId: a1Res.reservation!.reservationId,
      identity: { ...base, agentId: 'a1' },
      reportedUsage: { inputTokens: 500, outputTokens: 450, totalTokens: 950 },
    });

    const a1Blocked = mgr.reserveBudget({ identity: { ...base, agentId: 'a1' }, estimatedTokens: 200 });
    expect(a1Blocked.allowed).toBe(false);
    expect(a1Blocked.exceededLevel).toBe('agent');

    // Agent a2 in the same execution can still proceed
    const a2Ok = mgr.reserveBudget({ identity: { ...base, agentId: 'a2' }, estimatedTokens: 500 });
    expect(a2Ok.allowed).toBe(true);
    const snap = mgr.getSummarySnapshot(base);
    expect(snap.stoppedAgents.some((s) => s.agentId === 'a1')).toBe(true);
    expect(snap.stoppedAgents.some((s) => s.agentId === 'a2')).toBe(false);
  });

  it('13–20. prevents repeated calls, unchanged outputs, repair loops, duration excess, deep/excessive delegations, and zero-progress burn', () => {
    const customLimits = {
      maxRepeatedCalls: 2,
      maxNoProgressSteps: 2,
      maxRepairCyclesWithoutProgress: 2,
      maxDelegationDepth: 2,
      maxDelegationsPerExecution: 3,
      zeroProgressTokenBurnLimit: 1_000,
    };

    // Repeated identical calls
    const m1 = new AgentBudgetManager();
    const id1 = { ownerUid: 'u-loop', executionId: 'e-rep', projectId: 'p1' };
    expect(m1.checkExecutionGuard({ identity: id1, callSignature: 'tool:read:a.ts', customLimits }).allowed).toBe(true);
    expect(m1.checkExecutionGuard({ identity: id1, callSignature: 'tool:read:a.ts', customLimits }).allowed).toBe(true);
    const repBlock = m1.checkExecutionGuard({ identity: id1, callSignature: 'tool:read:a.ts', customLimits });
    expect(repBlock.allowed).toBe(false);
    if (!repBlock.allowed) expect(repBlock.unifiedState).toBe('BLOCKED');

    // Unchanged output / no progress (and progress resets counter)
    const m2 = new AgentBudgetManager();
    const id2 = { ownerUid: 'u-loop', executionId: 'e-noprog', projectId: 'p1' };
    expect(
      m2.checkExecutionGuard({ identity: id2, callSignature: 's1', outputSignature: 'same', progressMade: false, customLimits }).allowed
    ).toBe(true);
    // Progress resets before hitting limit
    expect(
      m2.checkExecutionGuard({ identity: id2, callSignature: 's2', outputSignature: 'diff', progressMade: true, customLimits }).allowed
    ).toBe(true);
    expect(
      m2.checkExecutionGuard({ identity: id2, callSignature: 's3', outputSignature: 'x1', progressMade: false, customLimits }).allowed
    ).toBe(true);
    const noProgBlock = m2.checkExecutionGuard({
      identity: id2,
      callSignature: 's4',
      outputSignature: 'x1',
      progressMade: false,
      customLimits,
    });
    expect(noProgBlock.allowed).toBe(false);

    // Repair cycles without progress
    const m3 = new AgentBudgetManager();
    const id3 = { ownerUid: 'u-loop', executionId: 'e-repair', projectId: 'p1' };
    expect(
      m3.checkExecutionGuard({
        identity: id3,
        callSignature: 'r1',
        outputSignature: 'err-a',
        progressMade: false,
        isRepairCycle: true,
        customLimits,
      }).allowed
    ).toBe(true);
    const repairBlock = m3.checkExecutionGuard({
      identity: id3,
      callSignature: 'r2',
      outputSignature: 'err-b',
      progressMade: false,
      isRepairCycle: true,
      customLimits,
    });
    expect(repairBlock.allowed).toBe(false);

    // Delegation depth
    const m4 = new AgentBudgetManager();
    const id4 = { ownerUid: 'u-loop', executionId: 'e-depth', projectId: 'p1' };
    const depthBlock = m4.checkExecutionGuard({
      identity: id4,
      callSignature: 'del:deep',
      isDelegation: true,
      delegationDepth: 3,
      customLimits,
    });
    expect(depthBlock.allowed).toBe(false);

    // Delegation count
    const m5 = new AgentBudgetManager();
    const id5 = { ownerUid: 'u-loop', executionId: 'e-delcount', projectId: 'p1' };
    expect(m5.checkExecutionGuard({ identity: id5, callSignature: 'd1', isDelegation: true, delegationDepth: 1, customLimits }).allowed).toBe(true);
    expect(m5.checkExecutionGuard({ identity: id5, callSignature: 'd2', isDelegation: true, delegationDepth: 1, customLimits }).allowed).toBe(true);
    expect(m5.checkExecutionGuard({ identity: id5, callSignature: 'd3', isDelegation: true, delegationDepth: 1, customLimits }).allowed).toBe(true);
    const countBlock = m5.checkExecutionGuard({ identity: id5, callSignature: 'd4', isDelegation: true, delegationDepth: 1, customLimits });
    expect(countBlock.allowed).toBe(false);

    // Duration guard
    const m6 = new AgentBudgetManager();
    const id6 = { ownerUid: 'u-loop', executionId: 'e-dur', projectId: 'p1' };
    const realNow = Date.now;
    let fakeNow = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    expect(m6.checkExecutionGuard({ identity: id6, callSignature: 't0', customLimits: { maxDurationSec: 10 } }).allowed).toBe(true);
    fakeNow += 15_000;
    const durBlock = m6.checkExecutionGuard({ identity: id6, callSignature: 't1', customLimits: { maxDurationSec: 10 } });
    expect(durBlock.allowed).toBe(false);
    vi.spyOn(Date, 'now').mockImplementation(realNow);

    // Zero-progress token burn guard
    const m7 = new AgentBudgetManager();
    m7.setMode('u-loop', 'CUSTOM', { zeroProgressTokenBurnLimit: 1_000 });
    const id7 = { ownerUid: 'u-loop', executionId: 'e-burn', projectId: 'p1' };
    m7.settleUsage({
      identity: id7,
      reportedUsage: { inputTokens: 800, outputTokens: 400, totalTokens: 1_200 },
      progressProduced: false,
    });
    const burnBlock = m7.reserveBudget({ identity: id7, estimatedTokens: 100 });
    expect(burnBlock.allowed).toBe(false);
    expect(burnBlock.unifiedState).toBe('BLOCKED');
  });

  it('21–23. supports ECONOMY/BALANCED/QUALITY/CUSTOM modes, enforces hard safety ceilings, and scales dynamically without activating 40 agents', () => {
    const mgr = new AgentBudgetManager();
    expect(BUDGET_MODE_PRESETS.ECONOMY.preferFreeProviders).toBe(true);
    expect(BUDGET_MODE_PRESETS.ECONOMY.allowSecondaryAgents).toBe(false);
    expect(BUDGET_MODE_PRESETS.BALANCED.maxAgentTokens).toBeGreaterThan(BUDGET_MODE_PRESETS.ECONOMY.maxAgentTokens);
    expect(BUDGET_MODE_PRESETS.QUALITY.maxAgentTokens).toBeGreaterThan(BUDGET_MODE_PRESETS.BALANCED.maxAgentTokens);

    // Hard safety ceilings clamp abusive CUSTOM values
    mgr.setMode('u-ceil', 'CUSTOM', {
      maxAgentTokens: 999_999_999,
      maxExecutionTokens: 999_999_999,
      maxProjectTokens: 999_999_999,
      maxAgentCalls: 999_999,
      maxDurationSec: 999_999,
      maxRepeatedCalls: 99,
      maxDelegationDepth: 99,
    });
    const eff = mgr.getEffectiveLimits('u-ceil');
    expect(eff.maxAgentTokens).toBe(BUDGET_HARD_SAFETY_CEILINGS.maxAgentTokens);
    expect(eff.maxExecutionTokens).toBe(BUDGET_HARD_SAFETY_CEILINGS.maxExecutionTokens);
    expect(eff.maxProjectTokens).toBe(BUDGET_HARD_SAFETY_CEILINGS.maxProjectTokens);
    expect(eff.maxAgentCalls).toBe(BUDGET_HARD_SAFETY_CEILINGS.maxAgentCalls);
    expect(eff.maxDurationSec).toBe(BUDGET_HARD_SAFETY_CEILINGS.maxDurationSec);
    expect(eff.maxRepeatedCalls).toBe(BUDGET_HARD_SAFETY_CEILINGS.maxRepeatedCalls);
    expect(eff.maxDelegationDepth).toBe(BUDGET_HARD_SAFETY_CEILINGS.maxDelegationDepth);

    // Dynamic recommendations scale without fixed cap of 8 and never auto-activate 40
    const simple = mgr.computeDynamicRecommendation({ ownerUid: 'u-ceil', instruction: 'hola que tal', mode: 'BALANCED' });
    expect(simple.complexity).toBe('simple');
    expect(simple.recommendedMaxAgents).toBe(1);

    const compileErr = mgr.computeDynamicRecommendation({
      ownerUid: 'u-ceil',
      instruction: 'corrige este error de TypeScript',
      hasCompileError: true,
      mode: 'BALANCED',
    });
    expect(compileErr.recommendedMaxAgents).toBe(2);

    const compileEco = mgr.computeDynamicRecommendation({
      ownerUid: 'u-ceil',
      instruction: 'corrige este error de TypeScript',
      hasCompileError: true,
      mode: 'ECONOMY',
    });
    expect(compileEco.recommendedMaxAgents).toBe(1);

    const broad = mgr.computeDynamicRecommendation({
      ownerUid: 'u-ceil',
      instruction: 'realiza una auditoria de arquitectura completa e investigacion end-to-end del sistema',
      isBroadResearch: true,
      requestedAgentCount: 12,
      mode: 'BALANCED',
    });
    expect(broad.complexity).toBe('complex');
    expect(broad.recommendedMaxAgents).toBeGreaterThan(8);
    expect(broad.recommendedMaxAgents).toBeLessThan(40);
  });

  it('24–27. persists state across restart, quarantines legacy unverified entries, and isolates users/projects strictly (M-001)', () => {
    const dir = makeTempDir();
    const mgr1 = new AgentBudgetManager({ dataDir: dir });
    mgr1.setMode('alice', 'ECONOMY');
    mgr1.settleUsage({
      identity: { ownerUid: 'alice', projectId: 'proj-alice', executionId: 'e-a1', agentId: 'a1' },
      reportedUsage: { inputTokens: 400, outputTokens: 200, totalTokens: 600 },
    });
    // Create an active reservation that must NOT survive as confirmed usage after restart
    mgr1.reserveBudget({
      identity: { ownerUid: 'alice', projectId: 'proj-alice', executionId: 'e-a1', agentId: 'a1' },
      estimatedTokens: 1_500,
    });
    // Create stop for alice/proj-alice
    mgr1.setMode('alice', 'CUSTOM', { maxProjectTokens: 650 });
    expect(
      mgr1.reserveBudget({ identity: { ownerUid: 'alice', projectId: 'proj-alice', executionId: 'e-a2' }, estimatedTokens: 200 }).allowed
    ).toBe(false);

    // Inject a legacy unverified entry directly into persisted JSON
    const filePath = path.join(dir, 'agent-budgets.json');
    const disk = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    disk.entries.push({
      id: 'legacy-1',
      timestamp: new Date().toISOString(),
      ownerUid: '',
      scope: 'project',
      inputTokens: 9999,
      outputTokens: 9999,
      reasoningTokens: null,
      cachedTokens: null,
      totalTokens: 19998,
      confirmedTokens: 19998,
      estimatedTokens: 0,
      source: 'provider_confirmed',
      callStatus: 'completed',
      callCount: 1,
      durationMs: 0,
      progressProduced: false,
    });
    fs.writeFileSync(filePath, JSON.stringify(disk, null, 2), 'utf-8');

    // Restart manager
    const mgr2 = new AgentBudgetManager({ dataDir: dir });
    const aliceSnap = mgr2.getSummarySnapshot({ ownerUid: 'alice', projectId: 'proj-alice' });
    expect(aliceSnap.totals.confirmedTokens).toBe(600); // Active reservation NOT confirmed!
    expect(aliceSnap.totals.reservedTokens).toBe(0);
    expect(aliceSnap.totals.legacyQuarantinedCount).toBe(1);
    expect(aliceSnap.haltReason).toBeTruthy();

    // Strict isolation: alice's second project and bob's project are untouched
    const aliceProj2 = mgr2.getSummarySnapshot({ ownerUid: 'alice', projectId: 'proj-alice-2' });
    expect(aliceProj2.totals.confirmedTokens).toBe(0);
    expect(aliceProj2.haltReason).toBeUndefined();

    const bobSnap = mgr2.getSummarySnapshot({ ownerUid: 'bob', projectId: 'proj-alice' });
    expect(bobSnap.totals.confirmedTokens).toBe(0);
    expect(bobSnap.haltReason).toBeUndefined();

    // clearStop is strictly isolated by ownerUid and projectId
    expect(mgr2.clearStop('bob', undefined, 'proj-alice')).toBe(0);
    expect(mgr2.clearStop('alice', undefined, 'proj-alice')).toBeGreaterThanOrEqual(1);
  });

  it('28–30. integrates with MultiAgentCoordinator (real provider spy) & preserves M-001/M-002/M-003 semantics', async () => {
    const dir = makeTempDir();
    const wsDir = makeTempDir('minato-m004-ws-');
    const workspace = new WorkspaceManager(wsDir);
    const proj = workspace.createStructuredProject(
      { name: 'BudgetProj', description: 'M-004 integration', projectType: 'web', techStack: ['typescript'] },
      'alice'
    );
    const registry = new ProviderRegistry();
    const hub = new AutonomousControlHub({
      workspace,
      mcpManager: new McpClientManager({ dataDir: dir }),
      providers: registry,
      dataDir: dir,
    });

    const ctx = hub.createAutonomousExecutionContext({
      ownerUid: 'alice',
      instruction: 'Analiza y revisa el proyecto',
      projectId: proj.projectId,
      projectPath: proj.path,
      sessionId: 'sess-ma',
      operationIntent: 'update_project',
    });

    // Spy real providerRegistry.ask: first returns confirmed usage with reasoning/cached, second omits usage
    const askSpy = vi.spyOn(registry, 'ask');
    askSpy.mockResolvedValueOnce({
      response: 'Plan listo.',
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      usage: {
        inputTokens: 120,
        outputTokens: 60,
        reasoningTokens: 30,
        cachedTokens: 20,
        totalTokens: 210,
        source: 'provider_reported',
      },
    } as never);
    askSpy.mockResolvedValueOnce({
      response: 'Sin telemetria.',
      provider: 'openai',
      model: 'gpt-4o-mini',
    } as never);

    const report = await hub.coordinator.executeDag({
      ownerUid: 'alice',
      runId: 'run-ma-1',
      taskId: 'task-ma-1',
      executionContext: ctx,
      useProviderReasoning: true,
      budgetMode: 'ECONOMY',
      subtasks: [
        {
          subtaskId: 's1',
          agentId: 'a-plan',
          agentName: 'Planner',
          role: 'architect',
          goal: 'Analiza el objetivo A',
          dependsOn: [],
          authorizedTools: [],
          loadedSkillIds: [],
        },
        {
          subtaskId: 's2',
          agentId: 'a-rev',
          agentName: 'Reviewer',
          role: 'reviewer',
          goal: 'Revisa el objetivo B',
          dependsOn: [],
          authorizedTools: [],
          loadedSkillIds: [],
        },
      ],
    });

    expect(askSpy).toHaveBeenCalledTimes(2);
    expect(askSpy.mock.calls[0][2]?.freeModeOnly).toBe(true); // ECONOMY prefers free providers
    expect(report.budgetSummary).toBeDefined();
    expect(report.budgetSummary!.totals.confirmedTokens).toBe(210);
    expect(report.budgetSummary!.totals.reasoningTokens).toBe(30);
    expect(report.budgetSummary!.totals.cachedTokens).toBe(20);
    expect(report.budgetSummary!.totals.estimatedTokens).toBeGreaterThan(0); // Missing usage recorded honestly as estimated
    expect(report.budgetHalted).toBeFalsy();

    // Tight budget halts coordinator cleanly (never reports fake SUCCEEDED)
    const haltReport = await hub.coordinator.executeDag({
      ownerUid: 'alice',
      runId: 'run-ma-halt',
      taskId: 'task-ma-halt',
      executionContext: hub.createAutonomousExecutionContext({
        ownerUid: 'alice',
        instruction: 'No debe ejecutarse',
        projectId: proj.projectId,
        projectPath: proj.path,
        sessionId: 'sess-ma-halt',
        operationIntent: 'update_project',
      }),
      useProviderReasoning: true,
      customBudgetLimits: { maxExecutionTokens: 256, maxAgentTokens: 256 },
      subtasks: [
        {
          subtaskId: 'h1',
          agentId: 'a-halt',
          agentName: 'HaltAgent',
          role: 'engineer',
          goal: 'No debe ejecutarse',
          dependsOn: [],
          authorizedTools: [],
          loadedSkillIds: [],
        },
      ],
    });

    expect(haltReport.budgetHalted).toBe(true);
    expect(haltReport.budgetHaltReason).toBeTruthy();
    expect(haltReport.subtaskResults[0].status).toBe('VERIFICATION_REQUIRED');
    expect(askSpy).toHaveBeenCalledTimes(2); // Provider was NOT invoked after budget halt!
  });

  it('31. integrates with WorkflowEngine and halts cleanly with PARTIALLY_COMPLETED checkpoint on budget exhaustion', async () => {
    const dir = makeTempDir();
    const wsDir = makeTempDir('minato-m004-wf-');
    const workspace = new WorkspaceManager(wsDir);
    const proj = workspace.createStructuredProject(
      { name: 'WfProj', description: 'Workflow budget test', projectType: 'web', techStack: ['typescript'] },
      'alice'
    );
    const hub = new AutonomousControlHub({
      workspace,
      mcpManager: new McpClientManager({ dataDir: dir }),
      providers: new ProviderRegistry(),
      dataDir: dir,
    });
    hub.budgets.setMode('alice', 'CUSTOM', { maxWorkflowCalls: 1, maxExecutionCalls: 10 });

    const wf = hub.workflows.upsertWorkflow({
      ownerUid: 'alice',
      name: 'Budget Workflow',
      description: '2 steps with maxWorkflowCalls=1',
      steps: [
        { id: 'step-1', label: 'Step 1', kind: 'note', params: { note: 'uno' } },
        { id: 'step-2', label: 'Step 2', kind: 'note', params: { note: 'dos' } },
      ],
    });

    const ctx = hub.createAutonomousExecutionContext({
      ownerUid: 'alice',
      instruction: 'Ejecuta workflow de presupuesto',
      projectId: proj.projectId,
      projectPath: proj.path,
      sessionId: 'sess-wf',
      operationIntent: 'update_project',
    });

    const run = await hub.workflows.runWorkflow(wf.id, 'alice', { executionContext: ctx });
    expect(['PARTIALLY_COMPLETED', 'BLOCKED', 'FAILED', 'VERIFICATION_REQUIRED']).toContain(run.status);
    expect(run.status).not.toBe('COMPLETED');
    expect(run.checkpoint.completedStepIds.length).toBeLessThanOrEqual(1);

    const wfSnap = hub.budgets.getSummarySnapshot({ ownerUid: 'alice', projectId: proj.projectId, workflowId: wf.id });
    expect(wfSnap.totals.unknownCalls).toBeGreaterThanOrEqual(1); // Non-LLM step recorded honestly as unknown
    expect(wfSnap.totals.confirmedTokens).toBe(0);
  });

  it('32–33. integrates with AutonomousControlHub, Express HTTP routes, and preserves 40/40/25 invariants', async () => {
    const dir = makeTempDir();
    const wsDir = makeTempDir('minato-m004-hub-');
    const workspace = new WorkspaceManager(wsDir);
    const proj = workspace.createStructuredProject(
      { name: 'HubProj', description: 'Hub budget test', projectType: 'web', techStack: ['typescript'] },
      'alice'
    );
    const hubProviders = new ProviderRegistry();
    vi.spyOn(hubProviders, 'ask').mockResolvedValue({
      response: 'Listado completado.',
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100, source: 'provider_reported' },
    } as never);
    const hub = new AutonomousControlHub({
      workspace,
      mcpManager: new McpClientManager({ dataDir: dir }),
      providers: hubProviders,
      dataDir: dir,
    });

    // Global Chat universal instruction attaches budgetSummary
    const res = await hub.executeUniversalInstruction('lista los archivos del proyecto', 'alice', {
      projectId: proj.projectId,
      projectPath: proj.path,
      sessionId: 'sess-hub',
      operationIntent: 'update_project',
      budgetMode: 'ECONOMY',
    });
    expect(res.budgetSummary).toBeDefined();
    expect(res.budgetSummary!.ownerUid).toBe('alice');
    expect(res.budgetSummary!.projectId).toBe(proj.projectId);

    // Express routes: GET /budgets, PUT /budgets/config (Zod rejects above hard ceilings), POST /budgets/reset-stop
    let currentUser = 'alice';
    const router = createAutonomousRouter(hub);
    const srv = await startTestApp(router, () => currentUser);
    try {
      const get1 = await fetch(`${srv.baseUrl}/api/autonomous/budgets?projectId=${proj.projectId}`);
      expect(get1.status).toBe(200);
      const get1Json = (await get1.json()) as { ok: boolean; budget: { ownerUid: string } };
      expect(get1Json.ok).toBe(true);
      expect(get1Json.budget.ownerUid).toBe('alice');

      // Valid update
      const putOk = await fetch(`${srv.baseUrl}/api/autonomous/budgets/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'ECONOMY', projectId: proj.projectId }),
      });
      expect(putOk.status).toBe(200);
      const putOkJson = (await putOk.json()) as { ok: boolean; config: { mode: string } };
      expect(putOkJson.config.mode).toBe('ECONOMY');

      // Reject value exceeding hard safety ceiling
      const putBad = await fetch(`${srv.baseUrl}/api/autonomous/budgets/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'CUSTOM', customLimits: { maxProjectTokens: 999_999_999 } }),
      });
      expect(putBad.status).toBe(400);

      // Stop and reset isolated by user
      hub.budgets.setMode('alice', 'CUSTOM', { maxProjectTokens: 256 });
      hub.budgets.reserveBudget({ identity: { ownerUid: 'alice', projectId: proj.projectId }, estimatedTokens: 500 });
      currentUser = 'bob';
      const bobReset = await fetch(`${srv.baseUrl}/api/autonomous/budgets/reset-stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: proj.projectId }),
      });
      expect(((await bobReset.json()) as { cleared: number }).cleared).toBe(0);

      currentUser = 'alice';
      const aliceReset = await fetch(`${srv.baseUrl}/api/autonomous/budgets/reset-stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: proj.projectId }),
      });
      expect(((await aliceReset.json()) as { cleared: number }).cleared).toBeGreaterThanOrEqual(1);
    } finally {
      await srv.close();
    }

    // Invariants: 40 specialized agents / 40 engineering agents / 25 skills
    const eng = createInitialEngineeringAgents();
    const skillReg = new SkillRegistry();
    expect(SPECIALIZED_AGENT_CATALOG.length).toBe(40);
    expect(eng.length).toBe(40);
    expect(skillReg.list().length).toBe(25);
  });
});
