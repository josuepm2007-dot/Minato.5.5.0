import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AutonomousPlanLifecycleController,
  normalizePlanContextBinding,
  validateApprovalContextMatch,
  validateContextCoherence,
  validateIdentityMatch,
  validateResumeOrRetryContext,
  type KnownProjectIdentity,
  type PlanContextBinding,
} from '../src/utils/autonomousPlanState';
import { AutonomousControlHub } from '../server/autonomous/autonomousControlHub';
import { ToolCapabilityRegistry } from '../server/capabilities/toolRegistry';
import { SkillRegistry } from '../server/engineering/skills/registry';
import { McpClientManager } from '../server/mcp/client';
import { MultiAgentMessageBus } from '../server/orchestrator/messageBus';
import { WorkspaceManager } from '../server/workspace';

interface TestPlan {
  rationale: string;
  riskLevel: 'LOW' | 'CONTROLLED' | 'SENSITIVE';
  engines: string[];
}

const SAMPLE_PLAN: TestPlan = {
  rationale: 'Actualizar módulo de autenticación',
  riskLevel: 'CONTROLLED',
  engines: ['workspace'],
};

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('M-001 Fase 4 — Aislamiento estricto del frontend', () => {
  const projectA: KnownProjectIdentity = {
    projectId: 'proj-alpha',
    path: '/workspace/alpha',
    canonicalProjectRoot: '/workspace/alpha',
  };
  const projectB: KnownProjectIdentity = {
    projectId: 'proj-beta',
    path: '/workspace/beta',
    canonicalProjectRoot: '/workspace/beta',
  };
  const knownProjects = [projectA, projectB];

  const ctxAlphaS1: PlanContextBinding = {
    ownerUid: 'user-1',
    projectId: 'proj-alpha',
    projectPath: '/workspace/alpha',
    canonicalProjectRoot: '/workspace/alpha',
    sessionId: 'sess-alpha-1',
  };
  const ctxAlphaS2: PlanContextBinding = {
    ...ctxAlphaS1,
    sessionId: 'sess-alpha-2',
  };
  const ctxBetaS1: PlanContextBinding = {
    ownerUid: 'user-1',
    projectId: 'proj-beta',
    projectPath: '/workspace/beta',
    canonicalProjectRoot: '/workspace/beta',
    sessionId: 'sess-beta-1',
  };
  const ctxOtherOwnerAlpha: PlanContextBinding = {
    ...ctxAlphaS1,
    ownerUid: 'user-2',
  };

  it('1. plan creado para proyecto A puede reutilizarse dentro de A con misma identidad', () => {
    const ctrl = new AutonomousPlanLifecycleController<TestPlan>();
    const instruction = 'Refactorizar src/auth.ts en alpha';
    const req = ctrl.beginRequest(instruction, ctxAlphaS1);
    const bound = ctrl.commitResponse(
      req.seq,
      req.instructionSnapshot,
      instruction,
      SAMPLE_PLAN,
      undefined,
      req.bindingSnapshot,
      ctxAlphaS1,
      {
        ...ctxAlphaS1,
        runId: 'run-alpha-1',
        executionId: 'exec-alpha-1',
      }
    );

    expect(bound).not.toBeNull();
    expect(bound?.ownerUid).toBe('user-1');
    expect(bound?.projectId).toBe('proj-alpha');
    expect(bound?.canonicalProjectRoot).toBe('/workspace/alpha');
    expect(bound?.runId).toBe('run-alpha-1');
    expect(bound?.executionId).toBe('exec-alpha-1');

    const check = ctrl.validateForExecution(instruction, bound!.planId, ctxAlphaS1, {
      requiresMutation: true,
      knownProjects,
      requireOwner: true,
      requireSession: true,
    });
    expect(check.ok).toBe(true);
    if (check.ok) {
      expect(check.plan.planId).toBe(bound!.planId);
    }
  });

  it('2. plan de proyecto A bloquea ejecución desde proyecto B', () => {
    const ctrl = new AutonomousPlanLifecycleController<TestPlan>();
    const instruction = 'Actualizar configuración en alpha';
    const req = ctrl.beginRequest(instruction, ctxAlphaS1);
    const bound = ctrl.commitResponse(
      req.seq,
      req.instructionSnapshot,
      instruction,
      SAMPLE_PLAN,
      undefined,
      req.bindingSnapshot,
      ctxAlphaS1
    )!;

    const check = ctrl.validateForExecution(instruction, bound.planId, ctxBetaS1, {
      requiresMutation: true,
      knownProjects,
      requireOwner: true,
      requireSession: true,
    });
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.reason).toBe('project_mismatch');
    }
  });

  it('3. plan de sesión A bloquea ejecución desde sesión B', () => {
    const ctrl = new AutonomousPlanLifecycleController<TestPlan>();
    const instruction = 'Aplicar parche en sesión 1';
    const req = ctrl.beginRequest(instruction, ctxAlphaS1);
    const bound = ctrl.commitResponse(
      req.seq,
      req.instructionSnapshot,
      instruction,
      SAMPLE_PLAN,
      undefined,
      req.bindingSnapshot,
      ctxAlphaS1
    )!;

    const check = ctrl.validateForExecution(instruction, bound.planId, ctxAlphaS2, {
      requiresMutation: true,
      knownProjects,
      requireOwner: true,
      requireSession: true,
    });
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.reason).toBe('session_mismatch');
    }
  });

  it('4. cambio de proyecto invalida el plan anterior y no resucita al volver a A', () => {
    const ctrl = new AutonomousPlanLifecycleController<TestPlan>();
    const instruction = 'Editar README de alpha';
    const req = ctrl.beginRequest(instruction, ctxAlphaS1);
    const bound = ctrl.commitResponse(
      req.seq,
      req.instructionSnapshot,
      instruction,
      SAMPLE_PLAN,
      undefined,
      req.bindingSnapshot,
      ctxAlphaS1
    )!;

    expect(ctrl.onContextChange(ctxBetaS1)).toBe(true);
    expect(ctrl.getActivePlan()).toBeNull();

    // Switching back to A does not resurrect the invalidated plan
    expect(ctrl.onContextChange(ctxAlphaS1)).toBe(false);
    expect(ctrl.getActivePlan()).toBeNull();

    const check = ctrl.validateForExecution(instruction, bound.planId, ctxAlphaS1);
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.reason).toBe('no_plan');
    }

    const archived = ctrl.getInvalidatedHistory();
    expect(archived).toHaveLength(1);
    expect(archived[0].planId).toBe(bound.planId);
    expect(archived[0].invalidated).toBe(true);
    expect(archived[0].invalidationReason).toBe('project_changed');
  });

  it('5. cambio de sesión invalida el plan anterior y cancela requests en vuelo', () => {
    const ctrl = new AutonomousPlanLifecycleController<TestPlan>();
    const instruction = 'Analizar dependencias';
    const req = ctrl.beginRequest(instruction, ctxAlphaS1);
    expect(req.signal.aborted).toBe(false);

    expect(ctrl.onContextChange(ctxAlphaS2)).toBe(true);
    expect(req.signal.aborted).toBe(true);

    // Late response from session 1 must be discarded
    const late = ctrl.commitResponse(
      req.seq,
      req.instructionSnapshot,
      instruction,
      SAMPLE_PLAN,
      undefined,
      req.bindingSnapshot,
      ctxAlphaS1
    );
    expect(late).toBeNull();
    expect(ctrl.getActivePlan()).toBeNull();
  });

  it('6. cambio de usuario (ownerUid) bloquea e invalida el plan anterior', () => {
    const ctrl = new AutonomousPlanLifecycleController<TestPlan>();
    const instruction = 'Actualizar secretos locales';
    const req = ctrl.beginRequest(instruction, ctxAlphaS1);
    const bound = ctrl.commitResponse(
      req.seq,
      req.instructionSnapshot,
      instruction,
      SAMPLE_PLAN,
      undefined,
      req.bindingSnapshot,
      ctxAlphaS1
    )!;

    // Cross-owner validation fails before context switch
    const mismatch = ctrl.validateForExecution(instruction, bound.planId, ctxOtherOwnerAlpha, {
      requireOwner: true,
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.reason).toBe('owner_mismatch');
    }

    // Switching owner invalidates the active plan
    expect(ctrl.onContextChange(ctxOtherOwnerAlpha)).toBe(true);
    expect(ctrl.getActivePlan()).toBeNull();
    expect(ctrl.getActivePlanForContext(ctxAlphaS1)).toBeNull();
    expect(ctrl.getActivePlanForContext(ctxOtherOwnerAlpha)).toBeNull();
  });

  it('7. aprobación emitida para proyecto A es rechazada en proyecto B', () => {
    const result = validateApprovalContextMatch(
      {
        approvalId: 'apr-alpha-1',
        ownerUid: 'user-1',
        projectId: 'proj-alpha',
        projectPath: '/workspace/alpha',
        canonicalProjectRoot: '/workspace/alpha',
        sessionId: 'sess-alpha-1',
        instruction: 'Escribir archivo en alpha',
      },
      ctxBetaS1,
      {
        requireOwner: true,
        requiresMutation: true,
        knownProjects,
      }
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('project_mismatch');
    }
  });

  it('8. aprobación emitida para una ejecución (runId/executionId) es rechazada en otra', () => {
    const byRun = validateApprovalContextMatch(
      {
        approvalId: 'apr-run-1',
        ...ctxAlphaS1,
        runId: 'run-1',
        executionId: 'exec-1',
      },
      {
        ...ctxAlphaS1,
        runId: 'run-2',
        executionId: 'exec-1',
      },
      {
        requireOwner: true,
        requireRunMatch: true,
      }
    );
    expect(byRun.ok).toBe(false);
    if (!byRun.ok) {
      expect(byRun.reason).toBe('run_mismatch');
    }

    const byExec = validateApprovalContextMatch(
      {
        approvalId: 'apr-exec-1',
        ...ctxAlphaS1,
        runId: 'run-1',
        executionId: 'exec-1',
      },
      {
        ...ctxAlphaS1,
        runId: 'run-1',
        executionId: 'exec-2',
      },
      {
        requireOwner: true,
        requireExecutionMatch: true,
      }
    );
    expect(byExec.ok).toBe(false);
    if (!byExec.ok) {
      expect(byExec.reason).toBe('execution_mismatch');
    }
  });

  it('9. contexto sin projectId bloquea mutaciones fail-closed', () => {
    const result = validateContextCoherence(
      {
        ownerUid: 'user-1',
        sessionId: 'sess-unscoped',
        projectPath: '/workspace/alpha',
      },
      {
        requiresMutation: true,
        requireOwner: true,
        requireSession: true,
      }
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('incomplete_context');
    }
  });

  it('10. projectId y projectPath contradictorios son bloqueados', () => {
    const result = validateContextCoherence(
      {
        ownerUid: 'user-1',
        sessionId: 'sess-alpha-1',
        projectId: 'proj-alpha',
        projectPath: '/workspace/beta',
      },
      {
        requiresMutation: true,
        knownProjects,
        requireOwner: true,
        requireSession: true,
      }
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('contradictory_context');
    }
  });

  it('11. canonicalProjectRoot contradictorio es bloqueado', () => {
    const result = validateContextCoherence(
      {
        ownerUid: 'user-1',
        sessionId: 'sess-alpha-1',
        projectId: 'proj-alpha',
        projectPath: '/workspace/alpha',
        canonicalProjectRoot: '/workspace/beta',
      },
      {
        requiresMutation: true,
        knownProjects,
        requireOwner: true,
        requireSession: true,
      }
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('canonical_root_mismatch');
    }

    // commitResponse also rejects mismatched server canonicalProjectRoot fail-closed
    const ctrl = new AutonomousPlanLifecycleController<TestPlan>();
    const req = ctrl.beginRequest('Editar archivo', ctxAlphaS1);
    const rejected = ctrl.commitResponse(
      req.seq,
      req.instructionSnapshot,
      'Editar archivo',
      SAMPLE_PLAN,
      undefined,
      req.bindingSnapshot,
      ctxAlphaS1,
      {
        ...ctxAlphaS1,
        canonicalProjectRoot: '/workspace/beta',
      }
    );
    expect(rejected).toBeNull();
    expect(ctrl.getActivePlan()).toBeNull();
  });

  it('12. reanudación de plan/ejecución revalida identidad completa fail-closed', () => {
    const okResume = validateResumeOrRetryContext(
      {
        ...ctxAlphaS1,
        runId: 'run-alpha-9',
        executionId: 'exec-alpha-9',
      },
      {
        ...ctxAlphaS1,
        runId: 'run-alpha-9',
        executionId: 'exec-alpha-9',
      },
      {
        requiresMutation: true,
        knownProjects,
        requireOwner: true,
        requireSession: true,
        requireRunMatch: true,
        requireExecutionMatch: true,
      }
    );
    expect(okResume.ok).toBe(true);

    const badProjectResume = validateResumeOrRetryContext(
      {
        ...ctxAlphaS1,
        runId: 'run-alpha-9',
        executionId: 'exec-alpha-9',
      },
      {
        ...ctxBetaS1,
        runId: 'run-alpha-9',
        executionId: 'exec-alpha-9',
      },
      {
        requiresMutation: true,
        knownProjects,
        requireOwner: true,
        requireSession: true,
      }
    );
    expect(badProjectResume.ok).toBe(false);
    if (!badProjectResume.ok) {
      expect(badProjectResume.reason).toBe('project_mismatch');
    }

    const badSessionResume = validateResumeOrRetryContext(
      {
        ...ctxAlphaS1,
        runId: 'run-alpha-9',
      },
      {
        ...ctxAlphaS2,
        runId: 'run-alpha-9',
      },
      {
        requireOwner: true,
        requireSession: true,
      }
    );
    expect(badSessionResume.ok).toBe(false);
    if (!badSessionResume.ok) {
      expect(badSessionResume.reason).toBe('session_mismatch');
    }
  });

  it('13. reintento de ejecución conserva el contexto original y bloquea desvío', () => {
    const original = normalizePlanContextBinding({
      ...ctxAlphaS1,
      runId: 'run-retry-1',
      executionId: 'exec-retry-1',
    });

    const driftedCheck = validateResumeOrRetryContext(
      original,
      {
        ...original,
        projectPath: '/workspace/beta',
        canonicalProjectRoot: '/workspace/beta',
      },
      {
        requiresMutation: true,
        requireOwner: true,
        requireSession: true,
        requireRunMatch: true,
        requireExecutionMatch: true,
      }
    );
    expect(driftedCheck.ok).toBe(false);
    if (!driftedCheck.ok) {
      expect(driftedCheck.reason).toBe('project_mismatch');
    }

    const validRetry = validateIdentityMatch(
      original,
      { ...original },
      {
        requiresMutation: true,
        requireOwner: true,
        requireSession: true,
        requireRunMatch: true,
        requireExecutionMatch: true,
      }
    );
    expect(validRetry.ok).toBe(true);
    if (validRetry.ok) {
      expect(validRetry.binding.projectId).toBe('proj-alpha');
      expect(validRetry.binding.sessionId).toBe('sess-alpha-1');
      expect(validRetry.binding.runId).toBe('run-retry-1');
      expect(validRetry.binding.executionId).toBe('exec-retry-1');
    }
  });

  it('14. recuperación de historial no mezcla proyectos e invalida no destruye histórico', () => {
    const ctrl = new AutonomousPlanLifecycleController<TestPlan>();

    const rA = ctrl.beginRequest('Plan A', ctxAlphaS1);
    const planA = ctrl.commitResponse(
      rA.seq,
      rA.instructionSnapshot,
      'Plan A',
      SAMPLE_PLAN,
      undefined,
      rA.bindingSnapshot,
      ctxAlphaS1
    )!;
    ctrl.updateActivePlanApproval('apr-alpha-1', ctxAlphaS1);
    expect(ctrl.getActivePlan()?.approvalId).toBe('apr-alpha-1');

    // Switch to B -> A is archived without approvalId
    ctrl.onContextChange(ctxBetaS1);
    const rB = ctrl.beginRequest('Plan B', ctxBetaS1);
    const planB = ctrl.commitResponse(
      rB.seq,
      rB.instructionSnapshot,
      'Plan B',
      {
        ...SAMPLE_PLAN,
        rationale: 'Plan exclusivo de beta',
      },
      undefined,
      rB.bindingSnapshot,
      ctxBetaS1
    )!;

    // Switch to A session 2 -> B is archived
    ctrl.onContextChange(ctxAlphaS2);
    const rA2 = ctrl.beginRequest('Plan A2', ctxAlphaS2);
    const planA2 = ctrl.commitResponse(
      rA2.seq,
      rA2.instructionSnapshot,
      'Plan A2',
      SAMPLE_PLAN,
      undefined,
      rA2.bindingSnapshot,
      ctxAlphaS2
    )!;
    ctrl.clearActivePlan('manual_reset');

    const histAlphaS1 = ctrl.getHistoryForContext(ctxAlphaS1);
    expect(histAlphaS1).toHaveLength(1);
    expect(histAlphaS1[0].planId).toBe(planA.planId);
    expect(histAlphaS1[0].approvalId).toBeUndefined();
    expect(histAlphaS1[0].invalidated).toBe(true);

    const histBetaS1 = ctrl.getHistoryForContext(ctxBetaS1);
    expect(histBetaS1).toHaveLength(1);
    expect(histBetaS1[0].planId).toBe(planB.planId);

    const histAlphaS2 = ctrl.getHistoryForContext(ctxAlphaS2);
    expect(histAlphaS2).toHaveLength(1);
    expect(histAlphaS2[0].planId).toBe(planA2.planId);

    // Cross-owner history stays isolated
    expect(ctrl.getHistoryForContext(ctxOtherOwnerAlpha)).toHaveLength(0);
  });

  it('15. dos proyectos con sesiones intercaladas mantienen cero contaminación', () => {
    const ctrl = new AutonomousPlanLifecycleController<TestPlan>();

    const r1 = ctrl.beginRequest('Alfa 1', ctxAlphaS1);
    const p1 = ctrl.commitResponse(
      r1.seq,
      r1.instructionSnapshot,
      'Alfa 1',
      SAMPLE_PLAN,
      undefined,
      r1.bindingSnapshot,
      ctxAlphaS1
    )!;
    expect(ctrl.getActivePlanForContext(ctxBetaS1)).toBeNull();

    ctrl.onContextChange(ctxBetaS1);
    const r2 = ctrl.beginRequest('Beta 1', ctxBetaS1);
    const p2 = ctrl.commitResponse(
      r2.seq,
      r2.instructionSnapshot,
      'Beta 1',
      SAMPLE_PLAN,
      undefined,
      r2.bindingSnapshot,
      ctxBetaS1
    )!;
    expect(ctrl.validateForExecution('Alfa 1', p1.planId, ctxBetaS1).ok).toBe(false);
    expect(ctrl.getActivePlanForContext(ctxAlphaS1)).toBeNull();
    expect(ctrl.getActivePlanForContext(ctxBetaS1)?.planId).toBe(p2.planId);

    ctrl.onContextChange(ctxAlphaS2);
    const r3 = ctrl.beginRequest('Alfa 2', ctxAlphaS2);
    const p3 = ctrl.commitResponse(
      r3.seq,
      r3.instructionSnapshot,
      'Alfa 2',
      SAMPLE_PLAN,
      undefined,
      r3.bindingSnapshot,
      ctxAlphaS2
    )!;
    expect(ctrl.validateForExecution('Beta 1', p2.planId, ctxAlphaS2).ok).toBe(false);
    expect(ctrl.getActivePlanForContext(ctxAlphaS1)).toBeNull();
    expect(ctrl.getActivePlanForContext(ctxBetaS1)).toBeNull();
    expect(ctrl.getActivePlanForContext(ctxAlphaS2)?.planId).toBe(p3.planId);

    // Trying to approve on wrong context returns false and does not mutate active plan
    expect(ctrl.updateActivePlanApproval('apr-wrong', ctxBetaS1)).toBe(false);
    expect(ctrl.getActivePlan()?.approvalId).toBeUndefined();
    expect(ctrl.updateActivePlanApproval('apr-a2', ctxAlphaS2)).toBe(true);
    expect(ctrl.getActivePlan()?.approvalId).toBe('apr-a2');
  });

  it('integración backend: AutonomousControlHub rechaza payload frontend con plannedProjectId/plannedSessionId divergente', async () => {
    const dataDir = makeTempDir('minato-m001-p4-data-');
    const workspaceRoot = makeTempDir('minato-m001-p4-ws-');
    const workspace = new WorkspaceManager(workspaceRoot);
    const mcpManager = new McpClientManager(dataDir);

    const hub = new AutonomousControlHub({
      dataDir,
      workspace,
      mcpManager,
      messageBus: new MultiAgentMessageBus(),
      toolRegistry: new ToolCapabilityRegistry(),
      skillRegistry: new SkillRegistry(),
      autoRestoreSchedules: false,
    });

    const projectA = workspace.createStructuredProject(
      { name: 'Alpha', description: 'Alpha', projectType: 'web', techStack: ['TypeScript'] },
      'user-1'
    );
    const projectB = workspace.createStructuredProject(
      { name: 'Beta', description: 'Beta', projectType: 'web', techStack: ['TypeScript'] },
      'user-1'
    );

    await expect(
      hub.executeUniversalInstruction(
        'Inspecciona los archivos del proyecto',
        'user-1',
        {
          projectId: projectB.projectId,
          projectPath: projectB.path,
          sessionId: 'sess-beta-1',
          operationIntent: 'update_project',
          plannedProjectId: projectA.projectId,
          plannedSessionId: 'sess-beta-1',
        }
      )
    ).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/Conflicto de aislamiento/i),
    });

    await expect(
      hub.executeUniversalInstruction(
        'Inspecciona los archivos del proyecto',
        'user-1',
        {
          projectId: projectA.projectId,
          projectPath: projectA.path,
          sessionId: 'sess-alpha-2',
          operationIntent: 'update_project',
          plannedProjectId: projectA.projectId,
          plannedSessionId: 'sess-alpha-1',
        }
      )
    ).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/Conflicto de aislamiento/i),
    });
  });

  it('cableado frontend: App, GlobalChatTab, AutonomousControlTab y AutonomousApprovalPanel aplican el contrato unificado', () => {
    const appSrc = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8');
    const chatSrc = fs.readFileSync(path.resolve('src/components/GlobalChatTab.tsx'), 'utf8');
    const controlSrc = fs.readFileSync(path.resolve('src/components/AutonomousControlTab.tsx'), 'utf8');
    const approvalSrc = fs.readFileSync(path.resolve('src/components/AutonomousApprovalPanel.tsx'), 'utf8');

    expect(appSrc).toContain("ownerUid={cloudUser?.uid || 'local'}");
    expect(chatSrc).toContain('validateApprovalContextMatch');
    expect(chatSrc).toContain('validateContextCoherence');
    expect(chatSrc).toContain('workspaceProjectDrifted');
    expect(chatSrc).toContain('serverCanonicalProjectRoot');
    expect(controlSrc).toContain('AutonomousPlanLifecycleController');
    expect(controlSrc).toContain('validateApprovalContextMatch');
    expect(controlSrc).toContain('validateContextCoherence');
    expect(controlSrc).toContain('validateResumeOrRetryContext');
    expect(controlSrc).toContain('contextMismatchError={selectedApprovalMismatch}');
    expect(controlSrc).not.toContain("const controlSessionId = 'autonomous-control';");
    expect(controlSrc).not.toContain("projectPath: orgPath.trim() || '.'");
    expect(approvalSrc).toContain('data-testid="approval-context-mismatch"');
  });
});
