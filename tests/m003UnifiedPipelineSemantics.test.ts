import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AutonomousControlHub } from '../server/autonomous/autonomousControlHub.ts';
import { ExecutionVerifier } from '../server/autonomous/executionVerifier.ts';
import {
  assertPipelineTransition,
  buildUnifiedPipelineEvent,
  canDeclarePipelineSucceeded,
  canTransitionPipelineState,
  extractIdentityFromContext,
  isFailurePipelineState,
  isTerminalPipelineState,
  mapUnifiedStateToLegacyTaskStatus,
  mapUnifiedStateToLegacyToolStatus,
  normalizePipelineState as normalizeBackendState,
  PIPELINE_ALLOWED_TRANSITIONS,
  PIPELINE_STATE_DEFINITIONS,
  recoverInterruptedPipelineState,
  verifyContextIdentityContinuity,
  type UnifiedPipelineState,
} from '../server/autonomous/pipelineSemantics.ts';
import { ToolCapabilityRegistry } from '../server/capabilities/toolRegistry.ts';
import { SkillRegistry } from '../server/engineering/skills/registry.ts';
import { McpClientManager } from '../server/mcp/client.ts';
import { MultiAgentMessageBus } from '../server/orchestrator/messageBus.ts';
import { WorkspaceManager } from '../server/workspace.ts';
import {
  getPipelineStateClasses,
  getPipelineStateLabelEs,
  getPipelineStateTone,
  isVerifiedSucceeded,
  normalizePipelineState as normalizeFrontendState,
} from '../src/utils/pipelineSemantics.ts';

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'minato-m003-'));
  tmpDirs.push(dir);
  return dir;
}

function createIsolatedStack(ownerUid = 'm003-user-a') {
  const root = makeTmpDir();
  const dataDir = path.join(root, 'data');
  const wsRoot = path.join(root, 'workspace');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(wsRoot, { recursive: true });

  const workspace = new WorkspaceManager(wsRoot);
  const project = workspace.createStructuredProject(
    {
      name: 'Proyecto M003 A',
      description: 'Proyecto aislado para pruebas M-003',
      projectType: 'web',
      techStack: ['typescript'],
    },
    ownerUid
  );
  const projectB = workspace.createStructuredProject(
    {
      name: 'Proyecto M003 B',
      description: 'Segundo proyecto aislado para cruces M-003',
      projectType: 'web',
      techStack: ['typescript'],
    },
    ownerUid
  );

  const skillRegistry = new SkillRegistry();
  const toolRegistry = new ToolCapabilityRegistry();
  const mcpManager = new McpClientManager({ dataDir });
  const messageBus = new MultiAgentMessageBus();

  const hub = new AutonomousControlHub({
    dataDir,
    workspace,
    mcpManager,
    messageBus,
    skillRegistry,
    toolRegistry,
    autoRestoreSchedules: false,
  });

  const ctxA = hub.createAutonomousExecutionContext({
    ownerUid,
    instruction: 'inspeccionar archivos del proyecto A',
    projectId: project.projectId,
    projectPath: project.projectRoot,
    sessionId: 'sess-m003-a',
    operationIntent: 'READ',
    mode: 'read',
    readOnly: true,
    authorizedRead: true,
    authorizedWrite: false,
    canMutateFiles: false,
  });

  const ctxAWrite = hub.createAutonomousExecutionContext({
    ownerUid,
    instruction: 'escribir informe en proyecto A',
    projectId: project.projectId,
    projectPath: project.projectRoot,
    sessionId: 'sess-m003-a-write',
    operationIntent: 'update_project',
    mode: 'PROJECT_CONTEXT',
    readOnly: false,
    authorizedRead: true,
    authorizedWrite: true,
    canMutateFiles: true,
  });

  const ctxB = hub.createAutonomousExecutionContext({
    ownerUid,
    instruction: 'inspeccionar archivos del proyecto B',
    projectId: projectB.projectId,
    projectPath: projectB.projectRoot,
    sessionId: 'sess-m003-b',
    operationIntent: 'READ',
    mode: 'read',
    readOnly: true,
    authorizedRead: true,
    authorizedWrite: false,
    canMutateFiles: false,
  });

  return { root, dataDir, wsRoot, workspace, project, projectB, hub, ownerUid, ctxA, ctxAWrite, ctxB };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('M-003 — Unificación de Semántica de Pipelines', () => {
  it('1-3. Contrato compartido, todos los estados canónicos y paridad backend/frontend', () => {
    const expectedStates: UnifiedPipelineState[] = [
      'IDENTIFIED',
      'PLANNING',
      'READY',
      'WAITING_APPROVAL',
      'QUEUED',
      'RUNNING',
      'SIMULATED',
      'SUCCEEDED',
      'FAILED',
      'TIMED_OUT',
      'CANCELLED',
      'VERIFICATION_FAILED',
      'BLOCKED',
    ];
    expect(Object.keys(PIPELINE_STATE_DEFINITIONS).sort()).toEqual([...expectedStates].sort());
    expect(Object.keys(PIPELINE_ALLOWED_TRANSITIONS).sort()).toEqual([...expectedStates].sort());

    const sampleInputs: Array<[string, { verified?: boolean; simulated?: boolean } | undefined]> = [
      ['NOT_STARTED', undefined],
      ['DISCOVERED', undefined],
      ['ANALYZING', undefined],
      ['READY', undefined],
      ['REQUIRES_APPROVAL', undefined],
      ['PENDING', undefined],
      ['RUNNING', undefined],
      ['SIMULATED', undefined],
      ['EXECUTED', { verified: true }],
      ['EXECUTED', { verified: false }],
      ['EXECUTED', undefined],
      ['COMPLETED', { verified: true }],
      ['COMPLETED', { verified: false }],
      ['PARTIALLY_COMPLETED', undefined],
      ['VERIFICATION_REQUIRED', undefined],
      ['TIMEOUT', undefined],
      ['TIMED_OUT', undefined],
      ['user_cancelled', undefined],
      ['interrupted', undefined],
      ['DENIED', undefined],
      ['UNAVAILABLE', undefined],
      ['UNSUPPORTED', undefined],
      ['ok', { verified: true }],
      ['ok', { simulated: true }],
      ['error', undefined],
    ];

    for (const [raw, opts] of sampleInputs) {
      const b = normalizeBackendState(raw, opts);
      const f = normalizeFrontendState(raw, opts);
      expect(f).toBe(b);
      expect(getPipelineStateLabelEs(f).length).toBeGreaterThan(2);
      expect(getPipelineStateClasses(raw, opts).length).toBeGreaterThan(5);
      expect(getPipelineStateTone(f)).toBeTruthy();
    }
    expect(isTerminalPipelineState('SUCCEEDED')).toBe(true);
    expect(isTerminalPipelineState('RUNNING')).toBe(false);
    expect(isFailurePipelineState('VERIFICATION_FAILED')).toBe(true);
    expect(isFailurePipelineState('SIMULATED')).toBe(false);
    expect(mapUnifiedStateToLegacyTaskStatus('SUCCEEDED')).toBe('COMPLETED');
    expect(mapUnifiedStateToLegacyToolStatus('VERIFICATION_FAILED')).toBe('VERIFICATION_FAILED');
  });

  it('4-6. Transiciones válidas permitidas y transiciones prohibidas rechazadas', () => {
    // Valid chain
    expect(canTransitionPipelineState('IDENTIFIED', 'PLANNING')).toBe(true);
    expect(canTransitionPipelineState('PLANNING', 'READY')).toBe(true);
    expect(canTransitionPipelineState('READY', 'WAITING_APPROVAL')).toBe(true);
    expect(canTransitionPipelineState('WAITING_APPROVAL', 'RUNNING')).toBe(true);
    expect(canTransitionPipelineState('RUNNING', 'SUCCEEDED')).toBe(true);
    expect(assertPipelineTransition('RUNNING', 'SUCCEEDED', { verified: true, hasVerifiedEvidence: true }).ok).toBe(true);

    // Forbidden transitions
    expect(canTransitionPipelineState('WAITING_APPROVAL', 'SUCCEEDED')).toBe(false);
    expect(canTransitionPipelineState('IDENTIFIED', 'SUCCEEDED')).toBe(false);
    expect(canTransitionPipelineState('SUCCEEDED', 'RUNNING')).toBe(false);
    expect(canTransitionPipelineState('FAILED', 'SUCCEEDED')).toBe(false);
    expect(canTransitionPipelineState('CANCELLED', 'RUNNING')).toBe(false);
    expect(canTransitionPipelineState('SIMULATED', 'SUCCEEDED')).toBe(false);
    expect(canTransitionPipelineState('VERIFICATION_FAILED', 'SUCCEEDED')).toBe(false);

    const blocked = assertPipelineTransition('RUNNING', 'SUCCEEDED', { verified: false, simulated: false });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.fallbackState).toBe('VERIFICATION_FAILED');

    const simBlocked = assertPipelineTransition('RUNNING', 'SUCCEEDED', { simulated: true });
    expect(simBlocked.ok).toBe(false);
    if (!simBlocked.ok) expect(simBlocked.fallbackState).toBe('SIMULATED');
  });

  it('7-9. Continuidad de identidad M-001 (ownerUid, projectId, sessionId, runId, executionId) y rechazo de desajuste', async () => {
    const { hub, ownerUid, ctxA, ctxB } = createIsolatedStack();

    const expected = extractIdentityFromContext(ctxA);
    expect(verifyContextIdentityContinuity(expected, extractIdentityFromContext(ctxA), { requireProject: true }).ok).toBe(true);

    const crossOwner = verifyContextIdentityContinuity(expected, { ...expected, ownerUid: 'otro-usuario' });
    expect(crossOwner.ok).toBe(false);

    const droppedProject = verifyContextIdentityContinuity(expected, { ...expected, projectId: undefined }, { requireProject: true });
    expect(droppedProject.ok).toBe(false);

    const crossProject = verifyContextIdentityContinuity(expected, extractIdentityFromContext(ctxB));
    expect(crossProject.ok).toBe(false);

    const crossSession = verifyContextIdentityContinuity(expected, { ...expected, sessionId: 'sess-otra' });
    expect(crossSession.ok).toBe(false);

    // Real integration: Dispatcher blocks when taskId belongs to Project A but dispatch carries Project B context
    const taskA = hub.verifier.createTask({
      ownerUid,
      projectId: ctxA.projectId,
      projectPath: ctxA.projectPath,
      canonicalProjectRoot: ctxA.canonicalProjectRoot,
      sessionId: ctxA.sessionId,
      executionContext: ctxA,
      goal: 'Tarea aislada en Proyecto A',
      engine: 'workspace',
      agentName: 'Tester',
      status: 'RUNNING',
    });

    const mismatchDispatch = await hub.dispatcher.dispatchTool(
      {
        toolId: 'native:workspace.inspect',
        taskId: taskA.id,
        executionContext: ctxB,
        readOnly: true,
        args: {},
      },
      ownerUid
    );
    expect(mismatchDispatch.ok).toBe(false);
    expect(mismatchDispatch.status).toBe('BLOCKED');
    expect(mismatchDispatch.unifiedState).toBe('BLOCKED');
    expect(mismatchDispatch.verified).toBe(false);
  });

  it('10-12. Coherencia en aprobaciones y prohibición de saltar WAITING_APPROVAL -> COMPLETED', () => {
    const dataDir = makeTmpDir();
    const verifier = new ExecutionVerifier({ dataDir });
    const task = verifier.createTask({
      ownerUid: 'u1',
      projectId: 'p1',
      sessionId: 's1',
      goal: 'Operación sensible pendiente de aprobación',
      engine: 'workspace',
      agentName: 'Tester',
      status: 'WAITING_APPROVAL',
    });
    expect(task.unifiedState).toBe('WAITING_APPROVAL');

    const file = path.join(dataDir, 'ev.txt');
    fs.writeFileSync(file, 'proof verified', 'utf-8');
    const v = verifier.verifyFileExists(file, 'check', 'verified');

    const jumped = verifier.updateTask(task.id, { addEvidence: v.evidence, status: 'COMPLETED' });
    expect(jumped?.status).toBe('WAITING_APPROVAL');
    expect(jumped?.unifiedState).toBe('WAITING_APPROVAL');
    expect(jumped?.verified).toBe(false);
    expect(jumped?.errors.some((e) => /transición prohibida/i.test(e))).toBe(true);

    // Legitimate path: WAITING_APPROVAL -> RUNNING -> COMPLETED
    const running = verifier.updateTask(task.id, { status: 'RUNNING' });
    expect(running?.unifiedState).toBe('RUNNING');
    const done = verifier.updateTask(task.id, { status: 'COMPLETED' });
    expect(done?.status).toBe('COMPLETED');
    expect(done?.unifiedState).toBe('SUCCEEDED');
    expect(done?.verified).toBe(true);

    // Reopening terminal COMPLETED -> RUNNING must be blocked
    const reopened = verifier.updateTask(task.id, { status: 'RUNNING' });
    expect(reopened?.status).toBe('COMPLETED');
    expect(reopened?.unifiedState).toBe('SUCCEEDED');
    expect(reopened?.errors.some((e) => /transición prohibida/i.test(e))).toBe(true);
  });

  it('13-16. Ejecución real verificada, simulación separada (SIMULATED), sin falsos positivos y compatibilidad EXECUTED', async () => {
    const { hub, ownerUid, ctxAWrite } = createIsolatedStack();
    const apprReq = hub.permissions.requestApproval({
      ownerUid,
      projectId: ctxAWrite.projectId,
      projectPath: ctxAWrite.projectPath,
      canonicalProjectRoot: ctxAWrite.canonicalProjectRoot,
      sessionId: ctxAWrite.sessionId,
      operationIntent: 'update_project',
      category: 'file_write',
      title: 'Approve M-003 write',
      description: 'Test write verification',
      target: 'm003_verified.txt',
      payloadSummary: {
        toolId: 'native:workspace.write',
        projectId: ctxAWrite.projectId,
        sessionId: ctxAWrite.sessionId,
        canonicalProjectRoot: ctxAWrite.canonicalProjectRoot,
        operationIntent: 'update_project',
      },
    });
    hub.permissions.resolveApproval(apprReq.id, ownerUid, 'approved', 'm003-test');

    const writeRes = await hub.dispatcher.dispatchTool(
      {
        toolId: 'native:workspace.write',
        executionContext: ctxAWrite,
        approvalId: apprReq.id,
        args: { relPath: 'm003_verified.txt', content: 'verificado por M-003' },
      },
      ownerUid
    );
    expect(writeRes.ok).toBe(true);
    expect(writeRes.verified).toBe(true);
    expect(writeRes.unifiedState).toBe('SUCCEEDED');
    expect(writeRes.evidences.some((e) => e.verified && Boolean(e.sha256))).toBe(true);

    // Compatibility rule: EXECUTED is SUCCEEDED ONLY when explicitly verified
    expect(normalizeBackendState('EXECUTED', { verified: true })).toBe('SUCCEEDED');
    expect(normalizeBackendState('EXECUTED', { verified: false })).toBe('VERIFICATION_FAILED');
    expect(normalizeBackendState('EXECUTED')).toBe('VERIFICATION_FAILED');
    expect(normalizeFrontendState('EXECUTED')).toBe('VERIFICATION_FAILED');
    expect(isVerifiedSucceeded('EXECUTED', { verified: false })).toBe(false);
    expect(isVerifiedSucceeded('EXECUTED', { verified: true })).toBe(true);

    // Simulation MUST stay SIMULATED and never become SUCCEEDED
    expect(canDeclarePipelineSucceeded({ ok: true, verified: true, simulated: true }).ok).toBe(false);
    expect(normalizeBackendState('SUCCEEDED', { verified: true, simulated: true })).toBe('SIMULATED');
    expect(normalizeFrontendState('COMPLETED', { verified: true, simulated: true })).toBe('SIMULATED');
  });

  it('17-20. Errores, cancelaciones, timeouts y verificación fallida propagados con estado unificado', async () => {
    const { hub, ownerUid, ctxA } = createIsolatedStack();

    // Missing tool -> unavailable -> BLOCKED
    const missingRes = await hub.dispatcher.dispatchTool(
      {
        toolId: 'native:nonexistent.tool',
        executionContext: ctxA,
      },
      ownerUid
    );
    expect(missingRes.ok).toBe(false);
    expect(missingRes.verified).toBe(false);
    expect(missingRes.unifiedState).toBe('BLOCKED');

    // Aborted signal -> CANCELLED
    const ac = new AbortController();
    ac.abort();
    const cancelRes = await hub.dispatcher.dispatchTool(
      {
        toolId: 'native:workspace.inspect',
        executionContext: ctxA,
        readOnly: true,
      },
      ownerUid,
      ac.signal
    );
    expect(cancelRes.ok).toBe(false);
    expect(cancelRes.status).toBe('CANCELLED');
    expect(cancelRes.unifiedState).toBe('CANCELLED');

    // Timeout normalization
    expect(normalizeBackendState('TIMEOUT')).toBe('TIMED_OUT');
    expect(normalizeFrontendState('TIMEOUT')).toBe('TIMED_OUT');
  });

  it('21-22. Eventos correlacionados con redacción de secretos y propagación por AutonomousControlHub', () => {
    const { hub, ownerUid, ctxA } = createIsolatedStack();
    const secretVal = 'sk-super-secret-value-1234567890abcdef';

    const directEvt = buildUnifiedPipelineEvent({
      executionId: 'exec-1',
      runId: 'run-1',
      projectId: ctxA.projectId,
      sessionId: ctxA.sessionId,
      ownerUid,
      component: 'test',
      operation: 'secret_check',
      previousState: 'RUNNING',
      currentState: 'FAILED',
      result: `token=${secretVal}`,
      error: `Bearer ${secretVal}`,
      evidenceReference: 'ev-1',
    });
    expect(directEvt.result).not.toContain(secretVal);
    expect(directEvt.error).not.toContain(secretVal);
    expect(directEvt.executionId).toBe('exec-1');
    expect(directEvt.projectId).toBe(ctxA.projectId);

    const emitted = hub.emitEvent('task_update', ownerUid, {
      executionId: ctxA.executionId,
      runId: ctxA.runId,
      projectId: ctxA.projectId,
      sessionId: ctxA.sessionId,
      status: 'FAILED',
      previousState: 'RUNNING',
      error: `Fallo con clave ${secretVal}`,
    });
    expect(emitted.currentState).toBe('FAILED');
    expect(emitted.previousState).toBe('RUNNING');
    expect(emitted.projectId).toBe(ctxA.projectId);
    expect(emitted.sessionId).toBe(ctxA.sessionId);
    expect(emitted.error).not.toContain(secretVal);
  });

  it('23-25. Persistencia, recuperación tras reinicio y no promoción de registros históricos sin verificar', () => {
    const dataDir = makeTmpDir();
    const persistFile = path.join(dataDir, 'autonomous-execution-history.json');

    // Seed historical unverified COMPLETED record + interrupted RUNNING record
    fs.writeFileSync(
      persistFile,
      JSON.stringify({
        tasks: [
          {
            id: 'task-hist-unverified',
            ownerUid: 'u1',
            projectId: 'p1',
            goal: 'Histórico sin evidencia',
            engine: 'workspace',
            agentName: 'Legacy',
            status: 'COMPLETED',
            actionsExecuted: [],
            toolsUsed: [],
            errors: [],
            evidences: [],
            verificationChecks: [],
            verified: false,
            durationMs: 10,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
          {
            id: 'task-interrupted',
            ownerUid: 'u1',
            projectId: 'p1',
            goal: 'Interrumpida en reinicio',
            engine: 'workflow',
            agentName: 'Workflow Engine',
            status: 'RUNNING',
            actionsExecuted: [],
            toolsUsed: [],
            errors: [],
            evidences: [],
            verificationChecks: [],
            verified: true,
            durationMs: 50,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
        receipts: [],
        activity: [],
        auditEvents: [],
      }),
      'utf-8'
    );

    const reloaded = new ExecutionVerifier({ dataDir });
    const hist = reloaded.getTask('task-hist-unverified', 'u1');
    expect(hist?.verified).toBe(false);
    expect(hist?.unifiedState).toBe('VERIFICATION_FAILED');
    expect(hist?.unifiedState).not.toBe('SUCCEEDED');

    const interrupted = reloaded.getTask('task-interrupted', 'u1');
    expect(interrupted?.status).toBe('PARTIALLY_COMPLETED');
    expect(interrupted?.verified).toBe(false);
    expect(interrupted?.unifiedState).toBe('VERIFICATION_FAILED');
    expect(recoverInterruptedPipelineState('RUNNING', false)).toBe('FAILED');
    expect(recoverInterruptedPipelineState('RUNNING', true)).toBe('PARTIALLY_COMPLETED');
    expect(recoverInterruptedPipelineState('COMPLETED', false)).toBe('VERIFICATION_REQUIRED');
  });

  it('26-28. Integración real Chat Global (Hub), WorkflowEngine (idempotencia/aislamiento) y recuperación de workflow interrumpido', async () => {
    const { dataDir, workspace, hub, ownerUid, ctxA, ctxB } = createIsolatedStack();

    // Real Hub instruction execution emits correlated event + unifiedState + identity preservation
    const receivedEvents: Array<{ projectId?: string; currentState?: string; sessionId?: string }> = [];
    const unsub = hub.subscribe((ev) => {
      if (ev.type === 'task_update' && ev.ownerUid === ownerUid) {
        receivedEvents.push({
          projectId: ev.projectId,
          sessionId: ev.sessionId,
          currentState: ev.currentState,
        });
      }
    });
    try {
      const execRes = await hub.executeUniversalInstruction(
        'listar archivos del proyecto',
        ownerUid,
        {
          projectId: ctxA.projectId,
          projectPath: ctxA.projectPath,
          sessionId: ctxA.sessionId,
          operationIntent: 'update_project',
        }
      );
      expect(execRes.projectId).toBe(ctxA.projectId);
      expect(execRes.sessionId).toBe(ctxA.sessionId);
      expect(execRes.unifiedState).toBeDefined();
      if (execRes.ok) {
        expect(execRes.unifiedState).toBe('SUCCEEDED');
        expect(execRes.verified).toBe(true);
      } else {
        expect(execRes.unifiedState).not.toBe('SUCCEEDED');
      }
      expect(
        receivedEvents.some((e) => e.projectId === ctxA.projectId && e.sessionId === ctxA.sessionId && Boolean(e.currentState))
      ).toBe(true);
    } finally {
      unsub();
    }

    // WorkflowEngine: resume identity mismatch is blocked (M-001 + M-003) & duplicate idempotencyKey returns existing run
    const wf = hub.workflows.upsertWorkflow({
      ownerUid,
      name: 'WF M003 Check',
      description: 'Validación de idempotencia y aislamiento',
      steps: [{ id: 's1', label: 'Pausa verificación', kind: 'wait', params: { ms: 10 } }],
    });
    const run1 = await hub.workflows.runWorkflow(wf.id, ownerUid, {
      idempotencyKey: 'idem-m003-1',
      executionContext: ctxA,
    });
    const runDup = await hub.workflows.runWorkflow(wf.id, ownerUid, {
      idempotencyKey: 'idem-m003-1',
      executionContext: ctxA,
    });
    expect(runDup.id).toBe(run1.id);

    await expect(
      hub.workflows.runWorkflow(wf.id, ownerUid, {
        resumeFromRun: run1,
        executionContext: ctxB,
      })
    ).rejects.toThrow(/identidad|aislamiento/i);

    // Reloading a RUNNING workflow run with zero verified steps recovers as FAILED (never SUCCEEDED)
    const wfPath = path.join(dataDir, 'autonomous-workflows.json');
    fs.writeFileSync(
      wfPath,
      JSON.stringify({
        workflows: [wf],
        runs: [
          {
            ...run1,
            id: 'wfr-crashed',
            status: 'RUNNING',
            stepResults: [],
            checkpoint: undefined,
          },
        ],
      }),
      'utf-8'
    );
    const hubReloaded = new AutonomousControlHub({
      dataDir,
      workspace,
      mcpManager: new McpClientManager({ dataDir }),
      messageBus: new MultiAgentMessageBus(),
      skillRegistry: new SkillRegistry(),
      toolRegistry: new ToolCapabilityRegistry(),
      autoRestoreSchedules: false,
    });
    const crashedRun = hubReloaded.workflows.listRuns(ownerUid).find((r) => r.id === 'wfr-crashed');
    expect(crashedRun?.status).toBe('FAILED');
  });
});
