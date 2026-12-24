import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AutonomousControlHub } from '../server/autonomous/autonomousControlHub.ts';
import { ErrorRecoveryEngine } from '../server/autonomous/errorRecovery.ts';
import {
  classifyMemoryRecordIdentity,
  isExplicitGlobalRecord,
  resolveValidatedMemoryScope,
} from '../server/autonomous/memoryIsolation.ts';
import { TaskMemoryStore } from '../server/autonomous/taskMemory.ts';
import { ToolCapabilityRegistry } from '../server/capabilities/toolRegistry.ts';
import {
  ContinuousLearningEngine,
  resolveEffectiveLearningScope,
} from '../server/engineering/learning/engine.ts';
import { SkillRegistry } from '../server/engineering/skills/registry.ts';
import { ErrorIntelligenceVault } from '../server/errorIntelligenceVault.ts';
import { ExecutionHistoryStore } from '../server/executionHistory.ts';
import { McpClientManager } from '../server/mcp/client.ts';
import { UnifiedOperationalMemory } from '../server/operationalMemory.ts';
import { MultiAgentMessageBus } from '../server/orchestrator/messageBus.ts';
import { TaskContinuityManager } from '../server/taskContinuity.ts';
import type { GlobalChatRun } from '../server/types.ts';
import { WorkspaceManager } from '../server/workspace.ts';

const tmpDirs: string[] = [];

function makeTmpDir(prefix = 'minato-m001-p3-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeFakeRun(overrides: Partial<GlobalChatRun> = {}): GlobalChatRun {
  return {
    id: overrides.id || `run-${Math.random().toString(36).slice(2, 8)}`,
    sessionId: overrides.sessionId || 'sess-default',
    instruction: overrides.instruction || 'Revisar arquitectura del proyecto',
    mode: 'auto',
    coordinationMode: 'auto',
    selectionScope: 'selected',
    selectedAgentIds: ['agent-developer'],
    allowWorkspaceWrite: false,
    maxRounds: 2,
    orchestratorProvider: 'local',
    orchestratorModel: 'mock-model',
    status: 'running',
    rounds: [
      {
        round: 1,
        startedAt: new Date().toISOString(),
        executions: [
          {
            agentId: 'agent-developer',
            agentName: 'Developer',
            role: 'developer',
            providerName: 'local',
            modelId: 'mock-model',
            status: 'completed',
            output: overrides.finalSynthesis || 'AVANCE_SECRETO_PROYECTO_A',
            startedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
            durationMs: 12,
          },
        ],
      },
    ],
    startedAt: new Date().toISOString(),
    ...overrides,
  } as GlobalChatRun;
}

function createHarness() {
  const dataDir = makeTmpDir('minato-p3-data-');
  const workspaceRoot = makeTmpDir('minato-p3-ws-');
  const projADir = path.join(workspaceRoot, 'project-a');
  const projBDir = path.join(workspaceRoot, 'project-b');
  fs.mkdirSync(projADir, { recursive: true });
  fs.mkdirSync(projBDir, { recursive: true });
  fs.writeFileSync(path.join(projADir, 'package.json'), JSON.stringify({ name: 'project-a' }));
  fs.writeFileSync(path.join(projBDir, 'package.json'), JSON.stringify({ name: 'project-b' }));

  const workspace = new WorkspaceManager(workspaceRoot);
  const projA = workspace.createStructuredProject(
    { name: 'ProjectA', description: 'Authorized A', projectType: 'web', techStack: ['TypeScript'] },
    'owner-1'
  );
  const projB = workspace.createStructuredProject(
    { name: 'ProjectB', description: 'Other project same user', projectType: 'web', techStack: ['TypeScript'] },
    'owner-1'
  );
  const projU2 = workspace.createStructuredProject(
    { name: 'ProjectU2', description: 'Other user project', projectType: 'web', techStack: ['TypeScript'] },
    'owner-2'
  );

  const errorVault = new ErrorIntelligenceVault(dataDir);
  const taskMemory = new TaskMemoryStore({ dataDir });
  const recovery = new ErrorRecoveryEngine({ errorVault, taskMemory });
  const continuity = new TaskContinuityManager(dataDir);
  const executionHistory = new ExecutionHistoryStore(dataDir);
  const learning = new ContinuousLearningEngine();
  const operationalMemory = new UnifiedOperationalMemory(dataDir, {
    continuity,
    errorVault,
    learning,
  });

  const hub = new AutonomousControlHub({
    dataDir,
    workspace,
    mcpManager: new McpClientManager({ dataDir }),
    messageBus: new MultiAgentMessageBus(),
    toolRegistry: new ToolCapabilityRegistry(),
    skillRegistry: new SkillRegistry(),
    errorVault,
    autoRestoreSchedules: false,
  });

  const ctxA = hub.createAutonomousExecutionContext({
    ownerUid: 'owner-1',
    instruction: 'Inspeccionar proyecto A',
    projectId: projA.projectId,
    projectPath: projA.path,
    sessionId: 'sess-proj-a',
    requestedReadOnly: true,
  });
  const ctxB = hub.createAutonomousExecutionContext({
    ownerUid: 'owner-1',
    instruction: 'Inspeccionar proyecto B',
    projectId: projB.projectId,
    projectPath: projB.path,
    sessionId: 'sess-proj-b',
    requestedReadOnly: true,
  });
  const ctxU2 = hub.createAutonomousExecutionContext({
    ownerUid: 'owner-2',
    instruction: 'Inspeccionar proyecto de usuario 2',
    projectId: projU2.projectId,
    projectPath: projU2.path,
    sessionId: 'sess-u2',
    requestedReadOnly: true,
  });

  return {
    dataDir,
    workspaceRoot,
    projA,
    projB,
    projU2,
    ctxA,
    ctxB,
    ctxU2,
    errorVault,
    taskMemory,
    recovery,
    continuity,
    executionHistory,
    learning,
    operationalMemory,
    hub,
  };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
});

describe('M-001 Fase 3 — Aislamiento estricto de memoria, historial y continuidad por proyecto', () => {
  it('1. recupera memoria autorizada del proyecto correcto', () => {
    const h = createHarness();
    h.taskMemory.upsert({
      executionContext: h.ctxA,
      kind: 'procedure',
      title: 'Migración exclusiva proyecto A',
      summary: 'DETALLE_PRIVADO_A ejecutar npm run migrate en A',
      verified: true,
    });

    const hits = h.taskMemory.list('owner-1', {
      query: 'migración',
      executionContext: h.ctxA,
    });
    expect(hits).toHaveLength(1);
    expect(hits[0].summary).toContain('DETALLE_PRIVADO_A');
    expect(hits[0].projectId).toBe(h.projA.projectId);
    expect(hits[0].identityClass).toBe('complete');
  });

  it('2. bloquea memoria de otro proyecto del mismo usuario', () => {
    const h = createHarness();
    h.taskMemory.upsert({
      executionContext: h.ctxA,
      kind: 'procedure',
      title: 'Clave interna de despliegue A',
      summary: 'SECRETO_FUNCIONAL_SOLO_PROYECTO_A',
      verified: true,
    });

    const hitsInB = h.taskMemory.list('owner-1', {
      query: 'despliegue',
      executionContext: h.ctxB,
    });
    expect(hitsInB).toHaveLength(0);
    expect(JSON.stringify(hitsInB)).not.toContain('SECRETO_FUNCIONAL_SOLO_PROYECTO_A');
  });

  it('3. bloquea memoria de otro usuario incluso con igual ruta o texto', () => {
    const h = createHarness();
    h.taskMemory.upsert({
      executionContext: h.ctxA,
      kind: 'error_solution',
      title: 'Fix compartido aparente',
      summary: 'SECRETO_DE_OWNER_1',
      verified: true,
    });

    const hitsU2 = h.taskMemory.list('owner-2', {
      query: 'aparente',
      executionContext: h.ctxU2,
    });
    expect(hitsU2).toHaveLength(0);
    expect(JSON.stringify(hitsU2)).not.toContain('SECRETO_DE_OWNER_1');
  });

  it('4. bloquea creación y consulta de registros sin ownerUid', () => {
    const h = createHarness();
    expect(() =>
      h.taskMemory.upsert({
        ownerUid: '',
        kind: 'procedure',
        title: 'Sin dueño',
        summary: 'Debe rechazarse',
      })
    ).toThrow(/ownerUid/i);

    expect(() =>
      h.executionHistory.record({
        ownerUid: '',
        source: 'agent',
        agentName: 'Dev',
        operation: 'op',
        providerName: 'local',
        modelId: 'm',
        status: 'completed',
      })
    ).toThrow(/ownerUid/i);

    expect(() =>
      h.continuity.saveCheckpoint({
        ownerUid: '',
        taskId: 't1',
        run: makeFakeRun({ id: 'run-no-owner' }),
        currentRound: 1,
        status: 'active',
        completedAgentIds: [],
        failedAgentIds: [],
      })
    ).toThrow(/ownerUid/i);

    // Registros huérfanos en disco tampoco se exponen en búsquedas
    const memFile = path.join(h.dataDir, 'autonomous-task-memory.json');
    fs.writeFileSync(
      memFile,
      JSON.stringify({
        entries: [
          {
            id: 'legacy-no-owner',
            ownerUid: '',
            kind: 'procedure',
            title: 'Legacy sin dueño',
            summary: 'DATO_HUERFANO_PRIVADO',
            tags: [],
            verified: false,
            isAuthority: false,
            usageCount: 0,
            successCount: 0,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
      })
    );
    const reloaded = new TaskMemoryStore({ dataDir: h.dataDir });
    const hits = reloaded.list('owner-1', { query: 'legacy', executionContext: h.ctxA });
    expect(hits).toHaveLength(0);
    expect(reloaded.auditIdentityClasses().unknown).toBe(1);
  });

  it('5. excluye registros sin projectId de contextos privados y los preserva intactos en disco', () => {
    const h = createHarness();
    const memFile = path.join(h.dataDir, 'autonomous-task-memory.json');
    fs.writeFileSync(
      memFile,
      JSON.stringify({
        entries: [
          {
            id: 'legacy-partial-1',
            ownerUid: 'owner-1',
            kind: 'procedure',
            title: 'Nota antigua sin projectId',
            summary: 'LEGACY_SIN_PROJECT_ID',
            tags: ['legacy'],
            verified: true,
            isAuthority: false,
            usageCount: 0,
            successCount: 0,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
      })
    );

    const reloaded = new TaskMemoryStore({ dataDir: h.dataDir });
    const audit = reloaded.auditIdentityClasses();
    expect(audit.partial).toBe(1);

    // Excluido del contexto privado de proyecto A
    const privateHits = reloaded.list('owner-1', {
      query: 'antigua',
      executionContext: h.ctxA,
    });
    expect(privateHits).toHaveLength(0);
    expect(JSON.stringify(privateHits)).not.toContain('LEGACY_SIN_PROJECT_ID');

    // Preservado en disco (no borrado ni fabricado projectId)
    const onDisk = JSON.parse(fs.readFileSync(memFile, 'utf-8')) as {
      entries: Array<{ id: string; projectId?: string }>;
    };
    const legacy = onDisk.entries.find((e) => e.id === 'legacy-partial-1');
    expect(legacy).toBeDefined();
    expect(legacy?.projectId).toBeUndefined();
  });

  it('6. recupera memoria global únicamente cuando está explícitamente clasificada como global', () => {
    const h = createHarness();
    const globalEntry = h.taskMemory.upsert({
      ownerUid: 'system',
      scope: 'global',
      isGlobal: true,
      kind: 'procedure',
      title: 'Regla global explícita TypeScript',
      summary: 'GLOBAL_EXPLICITO_VALIDO usar strict true',
      verified: true,
    });
    expect(isExplicitGlobalRecord(globalEntry)).toBe(true);
    expect(classifyMemoryRecordIdentity(globalEntry)).toBe('explicit_global');

    // Sin opt-in explícito, no aparece
    expect(
      h.taskMemory.list('owner-1', {
        query: 'TypeScript',
        executionContext: h.ctxA,
        includeExplicitGlobal: false,
      })
    ).toHaveLength(0);

    // Con opt-in explícito sí aparece en contexto autorizado
    const globalHits = h.taskMemory.list('owner-1', {
      query: 'TypeScript',
      executionContext: h.ctxA,
      includeExplicitGlobal: true,
    });
    expect(globalHits).toHaveLength(1);
    expect(globalHits[0].summary).toContain('GLOBAL_EXPLICITO_VALIDO');

    // Un registro legado sin scope/isGlobal NUNCA se clasifica como global
    expect(
      classifyMemoryRecordIdentity({ ownerUid: 'owner-1', scope: 'global', isGlobal: false })
    ).not.toBe('explicit_global');
  });

  it('7. bloquea errores privados de otro proyecto en ErrorRecoveryEngine y ErrorIntelligenceVault', () => {
    const h = createHarness();
    h.errorVault.recordError({
      ownerUid: 'owner-1',
      projectId: h.projA.projectId,
      canonicalProjectRoot: h.ctxA.canonicalProjectRoot,
      scope: 'project',
      agent: 'Developer',
      errorType: 'build_error',
      technicalMessage: 'TIMEOUT_EN_PROYECTO_A_ESPECIFICO',
      solutionAppliedOrProposed: 'SOLUCION_SECRETA_SOLO_PROYECTO_A',
      status: 'resolved',
    });
    h.taskMemory.recordErrorSolution({
      executionContext: h.ctxA,
      errorSignature: 'TIMEOUT_EN_PROYECTO_A_ESPECIFICO',
      solution: 'SOLUCION_MEMORIA_SECRETA_PROYECTO_A',
      verified: true,
    });

    const diagB = h.recovery.diagnoseAndRecord({
      executionContext: h.ctxB,
      engine: 'workspace',
      agentName: 'Developer',
      toolName: 'native:workspace.inspect',
      error: 'TIMEOUT_EN_PROYECTO_A_ESPECIFICO',
    });
    expect(JSON.stringify(diagB.knownSolutions)).not.toContain('SOLUCION_SECRETA_SOLO_PROYECTO_A');
    expect(JSON.stringify(diagB.knownSolutions)).not.toContain('SOLUCION_MEMORIA_SECRETA_PROYECTO_A');

    const vaultB = h.errorVault.listPaged({
      ownerUid: 'owner-1',
      projectId: h.projB.projectId,
      canonicalProjectRoot: h.ctxB.canonicalProjectRoot,
    });
    expect(JSON.stringify(vaultB.entries)).not.toContain('SOLUCION_SECRETA_SOLO_PROYECTO_A');
  });

  it('8. separa estrictamente errores por usuario en ErrorIntelligenceVault', () => {
    const h = createHarness();
    h.errorVault.recordError({
      ownerUid: 'owner-1',
      projectId: h.projA.projectId,
      canonicalProjectRoot: h.ctxA.canonicalProjectRoot,
      scope: 'project',
      agent: 'Developer',
      errorType: 'auth_error',
      technicalMessage: 'ERROR_PRIVADO_USUARIO_UNO',
      solutionAppliedOrProposed: 'TOKEN_FIX_OWNER_1',
    });

    const u2Vault = h.errorVault.listPaged({
      ownerUid: 'owner-2',
      projectId: h.projU2.projectId,
      canonicalProjectRoot: h.ctxU2.canonicalProjectRoot,
    });
    expect(u2Vault.entries).toHaveLength(0);
    expect(JSON.stringify(u2Vault)).not.toContain('ERROR_PRIVADO_USUARIO_UNO');
  });

  it('9. separa UnifiedOperationalMemory (entradas, checkpoints, vault y patrones legacy vs shared)', () => {
    const h = createHarness();
    h.operationalMemory.record({
      executionContext: h.ctxA,
      category: 'execution',
      title: 'Objetivo A',
      summary: 'RESUMEN_OPERATIVO_PROYECTO_A',
    });
    h.operationalMemory.record({
      executionContext: h.ctxB,
      category: 'execution',
      title: 'Objetivo B',
      summary: 'RESUMEN_OPERATIVO_PROYECTO_B',
    });
    h.continuity.saveCheckpoint({
      executionContext: h.ctxA,
      taskId: 'task-a',
      run: makeFakeRun({ id: 'run-op-a', sessionId: 'sess-proj-a', instruction: 'CHK_SECRETO_A' }),
      currentRound: 1,
      status: 'active',
      completedAgentIds: [],
      failedAgentIds: ['agent-qa'],
    });
    h.errorVault.recordError({
      ownerUid: 'owner-1',
      projectId: h.projA.projectId,
      canonicalProjectRoot: h.ctxA.canonicalProjectRoot,
      scope: 'project',
      agent: 'QA',
      errorType: 'runtime_error',
      technicalMessage: 'VAULT_SECRETO_PROYECTO_A',
      status: 'pending',
    });

    // Verificar que aprendizaje sin dueño ni scope nunca se promueve a shared
    expect(
      resolveEffectiveLearningScope({
        id: 'legacy-learn',
        state: 'Validated',
        category: 'build',
        title: 'Legacy',
        problemSignature: 'x',
        recommendedAction: 'y',
        evidenceIds: [],
        occurrences: 1,
        successRate: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as never)
    ).toBe('legacy_unowned');

    const snapB = h.operationalMemory.buildResumeSnapshot('owner-1', h.projB.path, {
      executionContext: h.ctxB,
    });
    const serializedB = JSON.stringify(snapB);
    expect(serializedB).toContain('RESUMEN_OPERATIVO_PROYECTO_B');
    expect(serializedB).not.toContain('RESUMEN_OPERATIVO_PROYECTO_A');
    expect(serializedB).not.toContain('CHK_SECRETO_A');
    expect(serializedB).not.toContain('VAULT_SECRETO_PROYECTO_A');

    // Sin proyecto activo, no mezcla entradas privadas de A ni B
    const snapUnscoped = h.operationalMemory.buildResumeSnapshot('owner-1');
    expect(snapUnscoped.recentEntries).toHaveLength(0);
    expect(snapUnscoped.projectState).toBeNull();
    expect(snapUnscoped.projectPath).toBe('unscoped');
  });

  it('10. bloquea continuidad de tareas de otro proyecto', () => {
    const h = createHarness();
    h.continuity.saveCheckpoint({
      executionContext: h.ctxA,
      taskId: 'task-a-1',
      run: makeFakeRun({ id: 'run-cont-a', sessionId: 'sess-proj-a' }),
      currentRound: 1,
      status: 'interrupted',
      completedAgentIds: ['agent-developer'],
      failedAgentIds: ['agent-qa'],
    });

    const listB = h.continuity.listCheckpoints(20, 'owner-1', {
      executionContext: h.ctxB,
    });
    expect(listB).toHaveLength(0);
    expect(h.continuity.getCheckpointByRunId('run-cont-a', { executionContext: h.ctxB })).toBeNull();
  });

  it('11. bloquea reanudación de checkpoint con projectId diferente', () => {
    const h = createHarness();
    h.continuity.saveCheckpoint({
      executionContext: h.ctxA,
      taskId: 'task-a-2',
      run: makeFakeRun({ id: 'run-res-a', sessionId: 'sess-proj-a' }),
      currentRound: 1,
      status: 'interrupted',
      completedAgentIds: ['agent-developer'],
      failedAgentIds: ['agent-qa'],
    });

    expect(() =>
      h.continuity.buildResumeContext('run-res-a', {
        executionContext: h.ctxB,
      })
    ).toThrow(/otro proyecto|projectId/i);

    const okCtx = h.continuity.buildResumeContext('run-res-a', {
      executionContext: h.ctxA,
    });
    expect(okCtx.completedOutputs['agent-developer']).toContain('AVANCE_SECRETO_PROYECTO_A');
  });

  it('12. bloquea listado y exportación de historial de otro usuario', () => {
    const h = createHarness();
    h.executionHistory.record({
      executionContext: h.ctxA,
      source: 'global_chat',
      agentName: 'Developer',
      operation: 'OP_PRIVADA_OWNER_1',
      providerName: 'local',
      modelId: 'm',
      status: 'completed',
    });

    expect(h.executionHistory.list({ ownerUid: 'owner-2' })).toHaveLength(0);
    expect(h.executionHistory.exportMarkdown({ ownerUid: 'owner-2' }).content).not.toContain(
      'OP_PRIVADA_OWNER_1'
    );
    expect(h.executionHistory.exportJson({ ownerUid: 'owner-2' }).content).not.toContain(
      'OP_PRIVADA_OWNER_1'
    );
  });

  it('13. bloquea historial de otro proyecto en listado, exportación y sonda por runId', () => {
    const h = createHarness();
    h.executionHistory.record({
      executionContext: h.ctxA,
      runId: 'shared-probe-run-id',
      source: 'agent',
      agentName: 'Architect',
      operation: 'DETALLE_HISTORIAL_PROYECTO_A',
      providerName: 'local',
      modelId: 'm',
      status: 'completed',
    });

    const listB = h.executionHistory.list({
      executionContext: h.ctxB,
      runId: 'shared-probe-run-id',
    });
    expect(listB).toHaveLength(0);
    expect(
      h.executionHistory.exportMarkdown({ executionContext: h.ctxB, runId: 'shared-probe-run-id' })
        .content
    ).not.toContain('DETALLE_HISTORIAL_PROYECTO_A');
    expect(
      h.executionHistory.exportJson({ executionContext: h.ctxB, runId: 'shared-probe-run-id' })
        .content
    ).not.toContain('DETALLE_HISTORIAL_PROYECTO_A');
  });

  it('14. bloquea lectura de checkpoint perteneciente a otro proyecto', () => {
    const h = createHarness();
    h.continuity.saveCheckpoint({
      executionContext: h.ctxA,
      taskId: 't-cp-a',
      run: makeFakeRun({ id: 'run-cp-a', sessionId: 'sess-proj-a' }),
      currentRound: 1,
      status: 'active',
      completedAgentIds: [],
      failedAgentIds: [],
    });

    expect(
      h.continuity.getCheckpointByRunId('run-cp-a', {
        ownerUid: 'owner-1',
        projectId: h.projB.projectId,
        canonicalProjectRoot: h.ctxB.canonicalProjectRoot,
      })
    ).toBeNull();
  });

  it('15. bloquea checkpoint legado sin ownerUid verificable', () => {
    const h = createHarness();
    const cpFile = path.join(h.dataDir, 'task-checkpoints.json');
    fs.writeFileSync(
      cpFile,
      JSON.stringify([
        {
          id: 'chk-no-owner',
          taskId: 't-orphan',
          runId: 'run-no-owner-disk',
          sessionId: 'sess-orphan',
          instruction: 'ORPHAN_SECRET_CHECKPOINT',
          instructionFingerprint: 'abc',
          status: 'interrupted',
          currentRound: 1,
          maxRounds: 2,
          completedAgentIds: [],
          failedAgentIds: ['agent-dev'],
          cancelledByUser: false,
          repairAttemptCount: 0,
          maxRepairAttempts: 3,
          snapshotRun: makeFakeRun({ id: 'run-no-owner-disk' }),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ])
    );

    const reloaded = new TaskContinuityManager(h.dataDir);
    expect(reloaded.listCheckpoints(20, 'owner-1')).toHaveLength(0);
    expect(() =>
      reloaded.buildResumeContext('run-no-owner-disk', { executionContext: h.ctxA })
    ).toThrow(/ownerUid verificable/i);
  });

  it('16. bloquea restauración y actualización cuando el contexto contradice el checkpoint o historial', () => {
    const h = createHarness();
    h.continuity.saveCheckpoint({
      executionContext: h.ctxA,
      taskId: 't-orig',
      run: makeFakeRun({ id: 'run-immutable', sessionId: 'sess-proj-a' }),
      currentRound: 1,
      status: 'active',
      completedAgentIds: [],
      failedAgentIds: [],
    });

    expect(() =>
      h.continuity.saveCheckpoint({
        executionContext: h.ctxB,
        taskId: 't-orig',
        run: makeFakeRun({ id: 'run-immutable', sessionId: 'sess-proj-b' }),
        currentRound: 2,
        status: 'active',
        completedAgentIds: [],
        failedAgentIds: [],
      })
    ).toThrow(/projectId/i);

    h.executionHistory.record({
      id: 'exec-immutable',
      executionContext: h.ctxA,
      source: 'agent',
      agentName: 'Dev',
      operation: 'original',
      providerName: 'local',
      modelId: 'm',
      status: 'running',
    });

    expect(() =>
      h.executionHistory.record({
        id: 'exec-immutable',
        executionContext: h.ctxB,
        source: 'agent',
        agentName: 'Dev',
        operation: 'tampered',
        providerName: 'local',
        modelId: 'm',
        status: 'completed',
      })
    ).toThrow(/projectId/i);
  });

  it('17. entrega únicamente contexto aislado del proyecto al subagente mediante findRecoveryContext', () => {
    const h = createHarness();
    h.hub.taskMemory.upsert({
      executionContext: h.ctxA,
      kind: 'procedure',
      title: 'Guía despliegue secreto A',
      summary: 'PAYLOAD_ENTREGA_SOLO_A',
      verified: true,
    });
    h.hub.taskMemory.upsert({
      executionContext: h.ctxB,
      kind: 'procedure',
      title: 'Guía despliegue B',
      summary: 'PAYLOAD_ENTREGA_SOLO_B',
      verified: true,
    });
    h.errorVault.recordError({
      ownerUid: 'owner-1',
      projectId: h.projA.projectId,
      canonicalProjectRoot: h.ctxA.canonicalProjectRoot,
      scope: 'project',
      agent: 'Developer',
      errorType: 'build_error',
      technicalMessage: 'despliegue fallo A',
      solutionAppliedOrProposed: 'VAULT_ENTREGA_SOLO_A',
      status: 'resolved',
    });

    const deliveredToB = h.hub.findRecoveryContext('owner-1', 'despliegue', {
      executionContext: h.ctxB,
    });
    const textB = JSON.stringify(deliveredToB);
    expect(textB).toContain('Guía despliegue B');
    expect(textB).not.toContain('PAYLOAD_ENTREGA_SOLO_A');
    expect(textB).not.toContain('VAULT_ENTREGA_SOLO_A');
  });

  it('18. aísla memoria entre dos sesiones vinculadas a proyectos distintos', () => {
    const h = createHarness();
    h.operationalMemory.record({
      executionContext: h.ctxA,
      category: 'conversation',
      title: 'Sesión A',
      summary: 'MENSAJE_EXCLUSIVO_SESION_PROYECTO_A',
    });
    h.operationalMemory.record({
      executionContext: h.ctxB,
      category: 'conversation',
      title: 'Sesión B',
      summary: 'MENSAJE_EXCLUSIVO_SESION_PROYECTO_B',
    });

    const fromA = h.operationalMemory.query({
      ownerUid: 'owner-1',
      executionContext: h.ctxA,
      sessionId: 'sess-proj-a',
    });
    const fromB = h.operationalMemory.query({
      ownerUid: 'owner-1',
      executionContext: h.ctxB,
      sessionId: 'sess-proj-b',
    });
    expect(JSON.stringify(fromA)).toContain('MENSAJE_EXCLUSIVO_SESION_PROYECTO_A');
    expect(JSON.stringify(fromA)).not.toContain('MENSAJE_EXCLUSIVO_SESION_PROYECTO_B');
    expect(JSON.stringify(fromB)).toContain('MENSAJE_EXCLUSIVO_SESION_PROYECTO_B');
    expect(JSON.stringify(fromB)).not.toContain('MENSAJE_EXCLUSIVO_SESION_PROYECTO_A');
  });

  it('19. bloquea overrides de ownerUid, projectId o canonicalProjectRoot que contradigan executionContext', () => {
    const h = createHarness();
    expect(() =>
      resolveValidatedMemoryScope({
        executionContext: h.ctxA,
        ownerUid: 'owner-2',
      })
    ).toThrow(/contradice/i);

    expect(() =>
      resolveValidatedMemoryScope({
        executionContext: h.ctxA,
        projectId: h.projB.projectId,
      })
    ).toThrow(/contradice/i);

    expect(() =>
      resolveValidatedMemoryScope({
        executionContext: h.ctxA,
        canonicalProjectRoot: h.ctxB.canonicalProjectRoot,
      })
    ).toThrow(/no coincide/i);

    expect(() =>
      h.taskMemory.list('owner-1', {
        executionContext: h.ctxA,
        projectId: h.projB.projectId,
      })
    ).toThrow(/contradice/i);
  });

  it('20. garantiza cero contaminación cruzada tras múltiples ejecuciones intercaladas', () => {
    const h = createHarness();
    for (let i = 0; i < 6; i++) {
      const ctx = i % 2 === 0 ? h.ctxA : h.ctxB;
      const tag = i % 2 === 0 ? `TAG_A_${i}` : `TAG_B_${i}`;
      h.taskMemory.upsert({
        executionContext: ctx,
        kind: 'procedure',
        title: `Iteración común ${i}`,
        summary: `contenido intercalado ${tag}`,
        verified: true,
      });
      h.operationalMemory.record({
        executionContext: ctx,
        category: 'execution',
        title: `Run común ${i}`,
        summary: `resultado intercalado ${tag}`,
      });
      h.executionHistory.record({
        executionContext: ctx,
        source: 'agent',
        agentName: 'Developer',
        operation: `op_${tag}`,
        providerName: 'local',
        modelId: 'm',
        status: 'completed',
      });
      h.continuity.saveCheckpoint({
        executionContext: ctx,
        taskId: `task-${i}`,
        run: makeFakeRun({ id: `run-mix-${i}`, sessionId: ctx.sessionId, instruction: `instr_${tag}` }),
        currentRound: 1,
        status: 'interrupted',
        completedAgentIds: [],
        failedAgentIds: ['agent-qa'],
      });
    }

    const memA = JSON.stringify(h.taskMemory.list('owner-1', { executionContext: h.ctxA }));
    const memB = JSON.stringify(h.taskMemory.list('owner-1', { executionContext: h.ctxB }));
    const opA = JSON.stringify(
      h.operationalMemory.buildResumeSnapshot('owner-1', h.projA.path, { executionContext: h.ctxA })
    );
    const opB = JSON.stringify(
      h.operationalMemory.buildResumeSnapshot('owner-1', h.projB.path, { executionContext: h.ctxB })
    );
    const histA = JSON.stringify(h.executionHistory.list({ executionContext: h.ctxA }));
    const histB = JSON.stringify(h.executionHistory.list({ executionContext: h.ctxB }));

    expect(memA).toContain('TAG_A_0');
    expect(memA).not.toContain('TAG_B_');
    expect(memB).toContain('TAG_B_1');
    expect(memB).not.toContain('TAG_A_');
    expect(opA).not.toContain('TAG_B_');
    expect(opB).not.toContain('TAG_A_');
    expect(histA).not.toContain('TAG_B_');
    expect(histB).not.toContain('TAG_A_');
  });
});
