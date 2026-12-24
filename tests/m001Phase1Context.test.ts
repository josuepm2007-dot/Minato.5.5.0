import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AutonomousControlHub } from '../server/autonomous/autonomousControlHub.ts';
import { MultiAgentCoordinator } from '../server/autonomous/multiAgentCoordinator.ts';
import type { ToolDispatchRequest, ToolDispatchResult } from '../server/autonomous/types.ts';
import { ToolCapabilityRegistry } from '../server/capabilities/toolRegistry.ts';
import { SkillRegistry } from '../server/engineering/skills/registry.ts';
import { McpClientManager } from '../server/mcp/client.ts';
import { MultiAgentMessageBus } from '../server/orchestrator/messageBus.ts';
import { WorkspaceManager } from '../server/workspace.ts';
import { AutonomousPlanLifecycleController } from '../src/utils/autonomousPlanState.ts';

const tmpDirs: string[] = [];

function makeTmpDir(prefix = 'minato-m001-p1-'): string {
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
      // ignore cleanup failures
    }
  }
});

function createIsolatedHarness() {
  const dataDir = makeTmpDir('minato-m001-data-');
  const workspaceRoot = makeTmpDir('minato-m001-ws-');
  const workspace = new WorkspaceManager(workspaceRoot);
  const hub = new AutonomousControlHub({
    dataDir,
    workspace,
    mcpManager: new McpClientManager({ dataDir }),
    messageBus: new MultiAgentMessageBus(),
    toolRegistry: new ToolCapabilityRegistry(),
    skillRegistry: new SkillRegistry(),
  });
  return { dataDir, workspaceRoot, workspace, hub };
}

describe('M-001 Fase 1 — AutonomousExecutionContext y vinculación sesión/proyecto', () => {
  it('vincula e invalida planes autónomos en frontend ante cambios de proyecto o sesión', () => {
    const controller = new AutonomousPlanLifecycleController<{ selectedAgentIds: string[] }>();
    const bindA = { sessionId: 'sess-1', projectId: 'proj-a', projectPath: '/ws/proj-a' };
    const bindB = { sessionId: 'sess-1', projectId: 'proj-b', projectPath: '/ws/proj-b' };
    const bindOtherSession = { sessionId: 'sess-2', projectId: 'proj-a', projectPath: '/ws/proj-a' };

    const req = controller.beginRequest('Inspecciona arquitectura', bindA);
    const committed = controller.commitResponse(
      req.seq,
      req.instructionSnapshot,
      'Inspecciona arquitectura',
      { selectedAgentIds: ['agent-architect'] },
      'apr-1',
      req.bindingSnapshot,
      bindA
    );
    expect(committed).not.toBeNull();
    expect(committed?.projectId).toBe('proj-a');
    expect(committed?.sessionId).toBe('sess-1');

    // Coincidencia exacta permite ejecutar
    const okCheck = controller.validateForExecution(
      'Inspecciona arquitectura',
      committed!.planId,
      bindA
    );
    expect(okCheck.ok).toBe(true);

    // Cambio de proyecto sin onContextChange debe ser rechazado por project_mismatch
    const projMismatch = controller.validateForExecution(
      'Inspecciona arquitectura',
      committed!.planId,
      bindB
    );
    expect(projMismatch.ok).toBe(false);
    if (!projMismatch.ok) {
      expect(projMismatch.reason).toBe('project_mismatch');
    }

    // Cambio de sesión sin onContextChange debe ser rechazado por session_mismatch
    const sessMismatch = controller.validateForExecution(
      'Inspecciona arquitectura',
      committed!.planId,
      bindOtherSession
    );
    expect(sessMismatch.ok).toBe(false);
    if (!sessMismatch.ok) {
      expect(sessMismatch.reason).toBe('session_mismatch');
    }

    // Al cambiar de contexto, el plan se invalida y no resucita al volver al proyecto A
    expect(controller.onContextChange(bindB)).toBe(true);
    expect(controller.getActivePlan()).toBeNull();
    expect(controller.onContextChange(bindA)).toBe(false);
    expect(controller.getActivePlan()).toBeNull();

    // Una respuesta en vuelo descartada si el proyecto cambió antes de commitResponse
    const req2 = controller.beginRequest('Auditar rutas', bindA);
    const discarded = controller.commitResponse(
      req2.seq,
      req2.instructionSnapshot,
      'Auditar rutas',
      { selectedAgentIds: ['agent-analyst'] },
      undefined,
      req2.bindingSnapshot,
      bindB
    );
    expect(discarded).toBeNull();
  });

  it('crea AutonomousExecutionContext inmutable para proyecto válido y bloquea mutaciones sin proyecto', () => {
    const { workspace, hub } = createIsolatedHarness();
    try {
      const ownerA = 'owner-a';
      const projA = workspace.createStructuredProject(
        {
          name: 'ProyectoA',
          description: 'Proyecto aislado A',
          projectType: 'web',
          techStack: ['React', 'TypeScript'],
        },
        ownerA
      );

      // Contexto válido con proyecto verificado
      const ctxA = hub.createAutonomousExecutionContext({
        ownerUid: ownerA,
        instruction: 'Crea un componente en el proyecto',
        projectId: projA.projectId,
        projectPath: projA.path,
        sessionId: 'sess-a',
        runId: 'run-a',
      });
      expect(Object.isFrozen(ctxA)).toBe(true);
      expect(Object.isFrozen(ctxA.permissions)).toBe(true);
      expect(Object.isFrozen(ctxA.approvalInfo)).toBe(true);
      expect(ctxA.mode).toBe('EXPLICIT_PATH_CONTEXT');
      expect(ctxA.ownerUid).toBe(ownerA);
      expect(ctxA.projectId).toBe(projA.projectId);
      expect(ctxA.canonicalProjectRoot).toBe(fs.realpathSync(projA.path));
      expect(ctxA.readOnly).toBe(false);
      expect(ctxA.permissions.canMutateFiles).toBe(true);

      // Sin proyecto: permitido solo lectura, mutaciones bloqueadas
      const ctxNoProj = hub.createAutonomousExecutionContext({
        ownerUid: ownerA,
        instruction: 'Consulta general sin proyecto',
        sessionId: 'sess-unscoped',
      });
      expect(Object.isFrozen(ctxNoProj)).toBe(true);
      expect(ctxNoProj.mode).toBe('INDEPENDENT_CONTEXT');
      expect(ctxNoProj.projectId).toBe('');
      expect(ctxNoProj.projectPath).toBe('');
      expect(ctxNoProj.canonicalProjectRoot).toBe('');
      expect(ctxNoProj.readOnly).toBe(true);
      expect(ctxNoProj.permissions.canMutateFiles).toBe(false);

      // Intentar mutar el objeto congelado debe fallar en modo estricto
      expect(() => {
        (ctxA as { projectId: string }).projectId = 'tampered';
      }).toThrow();
    } finally {
      hub.shutdown();
    }
  });

  it('rechaza projectId inexistente, otro owner, ruta manipulada y conflicto con el plan (409)', () => {
    const { workspace, hub } = createIsolatedHarness();
    try {
      const ownerA = 'owner-a';
      const ownerB = 'owner-b';
      const projA = workspace.createStructuredProject(
        { name: 'ProjA', description: 'A', projectType: 'web', techStack: ['TypeScript'] },
        ownerA
      );
      const projB = workspace.createStructuredProject(
        { name: 'ProjB', description: 'B', projectType: 'web', techStack: ['TypeScript'] },
        ownerA
      );

      // Proyecto inexistente -> 404
      expect(() =>
        hub.createAutonomousExecutionContext({
          ownerUid: ownerA,
          instruction: 'Inspecciona proyecto',
          projectId: 'proj-does-not-exist',
          sessionId: 's1',
        })
      ).toThrow();
      try {
        hub.createAutonomousExecutionContext({
          ownerUid: ownerA,
          instruction: 'Inspecciona proyecto',
          projectId: 'proj-does-not-exist',
          sessionId: 's1',
        });
      } catch (err) {
        expect((err as { statusCode?: number }).statusCode).toBe(404);
      }

      // Otro usuario intentando abrir projA -> rechazado
      expect(() =>
        hub.createAutonomousExecutionContext({
          ownerUid: ownerB,
          instruction: 'Inspecciona proyecto',
          projectId: projA.projectId,
          projectPath: projA.path,
          sessionId: 's1',
        })
      ).toThrow();

      // projectId de A con projectPath de B -> 409
      let pathConflictStatus: number | undefined;
      try {
        hub.createAutonomousExecutionContext({
          ownerUid: ownerA,
          instruction: 'Inspecciona proyecto',
          projectId: projA.projectId,
          projectPath: projB.path,
          sessionId: 's1',
        });
      } catch (err) {
        pathConflictStatus = (err as { statusCode?: number }).statusCode;
      }
      expect(pathConflictStatus).toBe(409);

      // plannedProjectId distinto al proyecto activo -> 409
      let plannedProjStatus: number | undefined;
      try {
        hub.createAutonomousExecutionContext({
          ownerUid: ownerA,
          instruction: 'Ejecuta tarea planificada',
          projectId: projB.projectId,
          projectPath: projB.path,
          sessionId: 's1',
          plannedProjectId: projA.projectId,
        });
      } catch (err) {
        plannedProjStatus =
          (err as { status?: number; statusCode?: number }).status ??
          (err as { statusCode?: number }).statusCode;
      }
      expect(plannedProjStatus).toBe(409);

      // plannedSessionId distinto a la sesión activa -> 409
      let plannedSessStatus: number | undefined;
      try {
        hub.createAutonomousExecutionContext({
          ownerUid: ownerA,
          instruction: 'Ejecuta tarea planificada',
          projectId: projA.projectId,
          projectPath: projA.path,
          sessionId: 's2',
          plannedSessionId: 's1',
        });
      } catch (err) {
        plannedSessStatus =
          (err as { status?: number; statusCode?: number }).status ??
          (err as { statusCode?: number }).statusCode;
      }
      expect(plannedSessStatus).toBe(409);
    } finally {
      hub.shutdown();
    }
  });

  it('bloquea reutilización de aprobaciones entre proyectos/sesiones distintos y bloquea reportes sin proyecto', async () => {
    const { workspace, hub } = createIsolatedHarness();
    try {
      const ownerA = 'owner-a';
      const projA = workspace.createStructuredProject(
        { name: 'ProjAlpha', description: 'Alpha', projectType: 'web', techStack: ['TypeScript'] },
        ownerA
      );
      const projB = workspace.createStructuredProject(
        { name: 'ProjBeta', description: 'Beta', projectType: 'web', techStack: ['TypeScript'] },
        ownerA
      );

      // Sin proyecto activo: writeReportToWorkspace=true debe ser bloqueado y readOnly=true
      const unscoped = await hub.executeUniversalInstruction(
        'Inspecciona el workspace actual en solo lectura',
        ownerA,
        {
          sessionId: 'sess-none',
          writeReportToWorkspace: true,
        }
      );
      expect(unscoped.executionContext?.mode).toBe('INDEPENDENT_CONTEXT');
      expect(unscoped.executionContext?.readOnly).toBe(true);
      expect(unscoped.executionContext?.permissions.canMutateFiles).toBe(false);
      expect(unscoped.artifactsCreated).toEqual([]);

      // Aprobación ligada al proyecto A y sesión s1
      const apr = hub.permissions.requestApproval({
        ownerUid: ownerA,
        category: 'file_move',
        title: 'Mover archivos en ProjAlpha',
        description: 'Organización autorizada solo en ProjAlpha',
        target: projA.path,
        payloadSummary: {
          projectId: projA.projectId,
          projectPath: projA.path,
          sessionId: 'sess-a',
        },
      });
      hub.permissions.resolveApproval(apr.id, ownerA, 'approved');

      // Intentar usar aprobación de projA en projB -> HTTP 403
      let crossProjectStatus: number | undefined;
      try {
        await hub.executeUniversalInstruction(
          'Elimina archivos antiguos y mueve mis PDFs',
          ownerA,
          {
            projectId: projB.projectId,
            projectPath: projB.path,
            sessionId: 'sess-a',
            approvalId: apr.id,
          }
        );
      } catch (err) {
        crossProjectStatus =
          (err as { status?: number; statusCode?: number }).status ??
          (err as { statusCode?: number }).statusCode;
      }
      expect(crossProjectStatus).toBe(403);

      // Intentar usar aprobación de sess-a en sess-other -> HTTP 403
      let crossSessionStatus: number | undefined;
      try {
        await hub.executeUniversalInstruction(
          'Elimina archivos antiguos y mueve mis PDFs',
          ownerA,
          {
            projectId: projA.projectId,
            projectPath: projA.path,
            sessionId: 'sess-other',
            approvalId: apr.id,
          }
        );
      } catch (err) {
        crossSessionStatus =
          (err as { status?: number; statusCode?: number }).status ??
          (err as { statusCode?: number }).statusCode;
      }
      expect(crossSessionStatus).toBe(403);
    } finally {
      hub.shutdown();
    }
  });

  it('MultiAgentCoordinator propaga executionContext inmutable y rechaza ownerUid inconsistente', async () => {
    const { workspace, hub } = createIsolatedHarness();
    try {
      const ownerA = 'owner-a';
      const projA = workspace.createStructuredProject(
        { name: 'ProjDag', description: 'DAG', projectType: 'web', techStack: ['TypeScript'] },
        ownerA
      );
      const ctxA = hub.createAutonomousExecutionContext({
        ownerUid: ownerA,
        instruction: 'Inspecciona arquitectura en modo DAG',
        projectId: projA.projectId,
        projectPath: projA.path,
        sessionId: 'sess-dag',
        runId: 'run-dag',
        requestedReadOnly: true,
      });

      const dispatchedRequests: ToolDispatchRequest[] = [];
      const mockDispatcher = {
        dispatchTool: vi.fn(async (req: ToolDispatchRequest): Promise<ToolDispatchResult> => {
          dispatchedRequests.push(req);
          return {
            ok: true,
            toolId: req.toolId,
            kind: 'native',
            engine: 'workspace',
            status: 'COMPLETED',
            summary: 'ok',
            durationMs: 5,
            evidences: [{ type: 'workspace_read', detail: 'ok' }],
          };
        }),
      };

      const coordinator = new MultiAgentCoordinator({
        acp: hub.acp,
        dispatcher: mockDispatcher as never,
        verifier: hub.verifier,
        permissions: hub.permissions,
        messageBus: hub.messageBus,
        skillEngine: hub.skillEngine,
      });

      // ownerUid distinto al executionContext debe ser rechazado
      await expect(
        coordinator.executeDag({
          ownerUid: 'owner-intruder',
          runId: 'run-dag',
          subtasks: [],
          executionContext: ctxA,
        })
      ).rejects.toThrow(/otro usuario/i);

      // En ejecución válida, todas las llamadas a dispatchTool reciben executionContext y readOnly=true
      await coordinator.executeDag({
        ownerUid: ownerA,
        runId: 'run-dag',
        executionContext: ctxA,
        subtasks: [
          {
            subtaskId: 'st-1',
            agentId: 'agent-architect',
            agentName: 'Arquitecto',
            role: 'Arquitecto',
            goal: 'Inspeccionar arquitectura en solo lectura',
            authorizedTools: ['native:workspace.inspect'],
            loadedSkillIds: [],
            dispatchToolId: 'native:workspace.inspect',
            dispatchArgs: {},
            dependsOn: [],
          },
        ],
      });

      expect(dispatchedRequests.length).toBeGreaterThanOrEqual(1);
      for (const req of dispatchedRequests) {
        expect(req.executionContext).toBe(ctxA);
        expect(req.readOnly).toBe(true);
      }
    } finally {
      hub.shutdown();
    }
  });
});
