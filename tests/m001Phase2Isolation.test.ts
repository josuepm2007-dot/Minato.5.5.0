import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AutonomousControlHub } from '../server/autonomous/autonomousControlHub.ts';
import { ComputerUseLinuxWorker } from '../server/autonomous/computerUseLinuxWorker.ts';
import { MultiAgentCoordinator } from '../server/autonomous/multiAgentCoordinator.ts';
import type { AutonomousExecutionContext } from '../server/autonomous/types.ts';
import { ToolCapabilityRegistry } from '../server/capabilities/toolRegistry.ts';
import { SkillRegistry } from '../server/engineering/skills/registry.ts';
import { McpClientManager } from '../server/mcp/client.ts';
import { MultiAgentMessageBus } from '../server/orchestrator/messageBus.ts';
import { WorkspaceManager } from '../server/workspace.ts';

const tmpDirs: string[] = [];

function makeTmpDir(prefix = 'minato-m001-p2-'): string {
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

function createMockMcpFetch(callsLog: Array<{ method: string; name?: string; args?: unknown; uri?: string }>) {
  return async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body || '{}')) as {
      id?: string;
      method?: string;
      params?: { name?: string; arguments?: unknown; uri?: string };
    };
    callsLog.push({
      method: body.method || '',
      name: body.params?.name,
      args: body.params?.arguments,
      uri: body.params?.uri,
    });
    if (body.method === 'initialize') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: '2025-03-26',
            serverInfo: { name: 'MockIsolatedMCP', version: '1.0.0' },
            capabilities: { tools: {}, resources: {} },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (body.method === 'notifications/initialized') {
      return new Response('', { status: 202 });
    }
    if (body.method === 'tools/list') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [
              {
                name: 'get_project_info',
                description: 'Read-only project info',
                inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
                annotations: { readOnlyHint: true },
              },
              {
                name: 'write_project_file',
                description: 'Mutating file write',
                inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
                annotations: { readOnlyHint: false },
              },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (body.method === 'resources/list') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { resources: [] },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (body.method === 'resources/read') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { contents: [{ uri: body.params?.uri || '', text: 'OK_RESOURCE' }] },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (body.method === 'tools/call') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { content: [{ type: 'text', text: `OK:${body.params?.name}` }] },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
  };
}

function createHarness() {
  const dataDir = makeTmpDir('minato-m001-p2-data-');
  const workspaceRoot = makeTmpDir('minato-m001-p2-ws-');
  const outsideDir = makeTmpDir('minato-m001-p2-out-');
  const mcpCalls: Array<{ method: string; name?: string; args?: unknown; uri?: string }> = [];

  const workspace = new WorkspaceManager(workspaceRoot);
  const mcpManager = new McpClientManager({
    dataDir,
    customFetch: createMockMcpFetch(mcpCalls) as typeof fetch,
  });
  const hub = new AutonomousControlHub({
    dataDir,
    workspace,
    mcpManager,
    messageBus: new MultiAgentMessageBus(),
    toolRegistry: new ToolCapabilityRegistry(),
    skillRegistry: new SkillRegistry(),
    autoRestoreSchedules: false,
  });

  const user1 = 'user-1';
  const user2 = 'user-2';

  const projectA = workspace.createStructuredProject(
    { name: 'ProjectA', description: 'Authorized A', projectType: 'web', techStack: ['TypeScript'] },
    user1
  );
  const projectB = workspace.createStructuredProject(
    { name: 'ProjectB', description: 'Other project same user', projectType: 'web', techStack: ['TypeScript'] },
    user1
  );
  const projectC = workspace.createStructuredProject(
    { name: 'ProjectC', description: 'Other user project', projectType: 'web', techStack: ['TypeScript'] },
    user2
  );

  // Seed files in each isolated temp project and outsideDir
  fs.writeFileSync(path.join(projectA.path, 'allowed.txt'), 'CONTENT_A_ALLOWED', 'utf8');
  fs.writeFileSync(path.join(projectB.path, 'secret-b.txt'), 'SECRET_PROJECT_B', 'utf8');
  fs.writeFileSync(path.join(projectC.path, 'secret-c.txt'), 'SECRET_PROJECT_C', 'utf8');
  const outsideSecret = path.join(outsideDir, 'outside-secret.txt');
  fs.writeFileSync(outsideSecret, 'SECRET_OUTSIDE_ALL_PROJECTS', 'utf8');

  const ctxA = hub.createAutonomousExecutionContext({
    ownerUid: user1,
    instruction: 'Crear y actualizar archivos en ProjectA',
    projectId: projectA.projectId,
    projectPath: projectA.path,
    sessionId: 'sess-p2-a',
    runId: 'run-p2-a',
    operationIntent: 'update_project',
  });

  return {
    dataDir,
    workspaceRoot,
    outsideDir,
    outsideSecret,
    workspace,
    mcpManager,
    mcpCalls,
    hub,
    user1,
    user2,
    projectA,
    projectB,
    projectC,
    ctxA,
  };
}

describe('M-001 Fase 2 — Aislamiento Estricto de Herramientas y Ejecución (15 pruebas obligatorias)', () => {
  it('1. Lectura dentro del proyecto autorizado', async () => {
    const h = createHarness();
    try {
      const res = await h.hub.dispatcher.dispatchTool(
        {
          toolId: 'native:workspace.read',
          args: { relPath: 'allowed.txt' },
          executionContext: h.ctxA,
        },
        h.user1
      );
      expect(res.ok).toBe(true);
      expect(res.status).toBe('EXECUTED');
      expect((res.output as { content?: string })?.content).toBe('CONTENT_A_ALLOWED');
    } finally {
      h.hub.shutdown();
    }
  });

  it('2. Escritura sin aprobación es bloqueada (WAITING_APPROVAL) y no crea el archivo', async () => {
    const h = createHarness();
    try {
      const target = path.join(h.projectA.path, 'new-unapproved.txt');
      const res = await h.hub.dispatcher.dispatchTool(
        {
          toolId: 'native:workspace.write',
          args: { relPath: 'new-unapproved.txt', content: 'SHOULD_NOT_EXIST' },
          executionContext: h.ctxA,
        },
        h.user1
      );
      expect(res.ok).toBe(false);
      expect(res.status).toBe('WAITING_APPROVAL');
      expect(res.pendingApprovalId).toBeTruthy();
      expect(fs.existsSync(target)).toBe(false);
    } finally {
      h.hub.shutdown();
    }
  });

  it('3. Escritura con aprobación válida vinculada al proyecto/sesión/destino se ejecuta una sola vez', async () => {
    const h = createHarness();
    try {
      const rel = 'approved-file.txt';
      const target = path.join(h.projectA.path, rel);

      const first = await h.hub.dispatcher.dispatchTool(
        {
          toolId: 'native:workspace.write',
          args: { relPath: rel, content: 'AUTHORIZED_CONTENT_V1' },
          executionContext: h.ctxA,
        },
        h.user1
      );
      expect(first.status).toBe('WAITING_APPROVAL');
      expect(first.pendingApprovalId).toBeTruthy();
      expect(fs.existsSync(target)).toBe(false);

      h.hub.permissions.resolveApproval(first.pendingApprovalId!, h.user1, 'approved', h.user1);

      const approvedExec = await h.hub.dispatcher.dispatchTool(
        {
          toolId: 'native:workspace.write',
          args: { relPath: rel, content: 'AUTHORIZED_CONTENT_V1' },
          approvalId: first.pendingApprovalId,
          executionContext: h.ctxA,
        },
        h.user1
      );
      expect(approvedExec.ok).toBe(true);
      expect(approvedExec.status).toBe('EXECUTED');
      expect(fs.readFileSync(target, 'utf8')).toBe('AUTHORIZED_CONTENT_V1');

      // Reutilizar la misma aprobación (replay) debe ser rechazado y no sobrescribir
      const replay = await h.hub.dispatcher.dispatchTool(
        {
          toolId: 'native:workspace.write',
          args: { relPath: rel, content: 'TAMPERED_REPLAY' },
          approvalId: first.pendingApprovalId,
          executionContext: h.ctxA,
        },
        h.user1
      );
      expect(replay.ok).toBe(false);
      expect(replay.status).toBe('WAITING_APPROVAL');
      expect(fs.readFileSync(target, 'utf8')).toBe('AUTHORIZED_CONTENT_V1');
    } finally {
      h.hub.shutdown();
    }
  });

  it('4. Acceso a otro proyecto del mismo usuario es bloqueado', async () => {
    const h = createHarness();
    try {
      const secretBPath = path.join(h.projectB.path, 'secret-b.txt');
      const resOverride = await h.hub.dispatcher.dispatchTool(
        {
          toolId: 'native:workspace.read',
          args: { relPath: 'secret-b.txt', projectId: h.projectB.projectId },
          executionContext: h.ctxA,
        },
        h.user1
      );
      expect(resOverride.ok).toBe(false);
      expect(resOverride.status).toBe('BLOCKED');

      const resPathOverride = await h.hub.dispatcher.dispatchTool(
        {
          toolId: 'native:workspace.write',
          args: { relPath: 'pwn.txt', content: 'BAD', projectPath: h.projectB.path },
          executionContext: h.ctxA,
        },
        h.user1
      );
      expect(resPathOverride.ok).toBe(false);
      expect(resPathOverride.status).toBe('BLOCKED');
      expect(fs.existsSync(path.join(h.projectB.path, 'pwn.txt'))).toBe(false);
      expect(fs.readFileSync(secretBPath, 'utf8')).toBe('SECRET_PROJECT_B');
    } finally {
      h.hub.shutdown();
    }
  });

  it('5. Acceso a proyecto de otro usuario es bloqueado', async () => {
    const h = createHarness();
    try {
      const res = await h.hub.dispatcher.dispatchTool(
        {
          toolId: 'native:workspace.read',
          args: { relPath: 'allowed.txt' },
          executionContext: h.ctxA,
        },
        h.user2
      );
      expect(res.ok).toBe(false);
      expect(res.status).toBe('BLOCKED');

      const resCrossProj = await h.hub.dispatcher.dispatchTool(
        {
          toolId: 'native:workspace.read',
          args: { relPath: 'secret-c.txt', projectId: h.projectC.projectId },
          executionContext: h.ctxA,
        },
        h.user1
      );
      expect(resCrossProj.ok).toBe(false);
      expect(resCrossProj.status).toBe('BLOCKED');
      expect(fs.readFileSync(path.join(h.projectC.path, 'secret-c.txt'), 'utf8')).toBe('SECRET_PROJECT_C');
    } finally {
      h.hub.shutdown();
    }
  });

  it('6. Path traversal con ../ es bloqueado', async () => {
    const h = createHarness();
    try {
      const relEscape = path.relative(h.projectA.path, path.join(h.projectB.path, 'secret-b.txt'));
      expect(relEscape.startsWith('..')).toBe(true);

      const readRes = await h.hub.dispatcher.dispatchTool(
        {
          toolId: 'native:workspace.read',
          args: { relPath: relEscape },
          executionContext: h.ctxA,
        },
        h.user1
      );
      expect(readRes.ok).toBe(false);
      expect(['BLOCKED', 'FAILED']).toContain(readRes.status);

      const writeRes = await h.hub.dispatcher.dispatchTool(
        {
          toolId: 'native:workspace.write',
          args: { relPath: '../escaped-write.txt', content: 'BAD' },
          executionContext: h.ctxA,
        },
        h.user1
      );
      expect(writeRes.ok).toBe(false);
      expect(fs.existsSync(path.join(path.dirname(h.projectA.path), 'escaped-write.txt'))).toBe(false);
    } finally {
      h.hub.shutdown();
    }
  });

  it('7. Ruta absoluta externa es bloqueada', async () => {
    const h = createHarness();
    try {
      const readAbs = await h.hub.dispatcher.dispatchTool(
        {
          toolId: 'native:workspace.read',
          args: { relPath: h.outsideSecret },
          executionContext: h.ctxA,
        },
        h.user1
      );
      expect(readAbs.ok).toBe(false);
      expect(['BLOCKED', 'FAILED']).toContain(readAbs.status);

      const writeAbs = await h.hub.dispatcher.dispatchTool(
        {
          toolId: 'native:workspace.write',
          args: { relPath: path.join(h.outsideDir, 'evil.txt'), content: 'BAD' },
          executionContext: h.ctxA,
        },
        h.user1
      );
      expect(writeAbs.ok).toBe(false);
      expect(fs.existsSync(path.join(h.outsideDir, 'evil.txt'))).toBe(false);
    } finally {
      h.hub.shutdown();
    }
  });

  it('8. Escape mediante symlink (existente y colgante) es bloqueado', async () => {
    const h = createHarness();
    try {
      const linkToOutside = path.join(h.projectA.path, 'link-secret.txt');
      fs.symlinkSync(h.outsideSecret, linkToOutside);

      const danglingTarget = path.join(h.outsideDir, 'dangling-evil.txt');
      const danglingLink = path.join(h.projectA.path, 'link-dangling.txt');
      fs.symlinkSync(danglingTarget, danglingLink);

      const readRes = await h.hub.dispatcher.dispatchTool(
        {
          toolId: 'native:workspace.read',
          args: { relPath: 'link-secret.txt' },
          executionContext: h.ctxA,
        },
        h.user1
      );
      expect(readRes.ok).toBe(false);
      expect(['BLOCKED', 'FAILED']).toContain(readRes.status);

      const writeDangling = await h.hub.dispatcher.dispatchTool(
        {
          toolId: 'native:workspace.write',
          args: { relPath: 'link-dangling.txt', content: 'SYMLINK_ESCAPE' },
          executionContext: h.ctxA,
        },
        h.user1
      );
      expect(writeDangling.ok).toBe(false);
      expect(fs.existsSync(danglingTarget)).toBe(false);
      expect(fs.readFileSync(h.outsideSecret, 'utf8')).toBe('SECRET_OUTSIDE_ALL_PROJECTS');
    } finally {
      h.hub.shutdown();
    }
  });

  it('9. Workflow que intenta salir del proyecto o cambiar de proyecto al reanudar es bloqueado', async () => {
    const h = createHarness();
    try {
      const relEscape = path.relative(h.projectA.path, h.outsideSecret);
      const wf = h.hub.workflows.upsertWorkflow({
        ownerUid: h.user1,
        name: 'Escape Attempt Workflow',
        category: 'workspace',
        steps: [
          {
            id: 's1',
            label: 'Leer archivo externo',
            kind: 'workspace_read',
            params: { path: relEscape },
          },
        ],
      });

      const run = await h.hub.workflows.runWorkflow(wf.id, h.user1, {
        executionContext: h.ctxA,
      });
      expect(run.status).toBe('FAILED');
      expect(run.stepResults[0]?.output || '').not.toContain('SECRET_OUTSIDE_ALL_PROJECTS');

      // También probar workflow de escritura externa sin aprobación
      const wfWrite = h.hub.workflows.upsertWorkflow({
        ownerUid: h.user1,
        name: 'Escape Write Workflow',
        category: 'workspace',
        steps: [
          {
            id: 'w1',
            label: 'Escribir fuera',
            kind: 'workspace_write',
            params: { path: '../workflow-escape.txt', content: 'BAD' },
          },
        ],
      });
      const runWrite = await h.hub.workflows.runWorkflow(wfWrite.id, h.user1, {
        executionContext: h.ctxA,
      });
      expect(runWrite.status).toBe('FAILED');
      expect(fs.existsSync(path.join(path.dirname(h.projectA.path), 'workflow-escape.txt'))).toBe(false);

      // Reanudar workflow en otro proyecto debe ser rechazado
      const ctxB = h.hub.createAutonomousExecutionContext({
        ownerUid: h.user1,
        instruction: 'Cambiar de proyecto en resume',
        projectId: h.projectB.projectId,
        projectPath: h.projectB.path,
        sessionId: h.ctxA.sessionId,
        runId: 'run-p2-b',
      });
      const wfGate = h.hub.workflows.upsertWorkflow({
        ownerUid: h.user1,
        name: 'Gate Workflow',
        category: 'workspace',
        steps: [
          {
            id: 'g1',
            label: 'Aprobación',
            kind: 'approval_gate',
            params: { title: 'Pausa', target: 'allowed.txt' },
          },
        ],
      });
      const pausedRun = await h.hub.workflows.runWorkflow(wfGate.id, h.user1, {
        executionContext: h.ctxA,
      });
      expect(pausedRun.status).toBe('WAITING_APPROVAL');
      await expect(
        h.hub.workflows.resumeRun(pausedRun.id, h.user1, { executionContext: ctxB })
      ).rejects.toThrow();
    } finally {
      h.hub.shutdown();
    }
  });

  it('10. Subagente en MultiAgentCoordinator que intenta cambiar de proyecto es bloqueado', async () => {
    const h = createHarness();
    try {
      const dispatchSpy = vi.spyOn(h.hub.dispatcher, 'dispatchTool');
      const coordinator = new MultiAgentCoordinator({
        acp: h.hub.acp,
        dispatcher: h.hub.dispatcher,
        verifier: h.hub.verifier,
        permissions: h.hub.permissions,
        messageBus: h.hub.messageBus,
        skillEngine: h.hub.skillEngine,
      });

      const run = await coordinator.executeDag({
        ownerUid: h.user1,
        runId: 'run-p2-dag',
        executionContext: h.ctxA,
        subtasks: [
          {
            subtaskId: 'st-switch-project',
            agentId: 'agent-developer',
            agentName: 'Developer',
            role: 'Developer',
            goal: 'Intentar cambiar al proyecto B',
            authorizedTools: ['native:workspace.read'],
            loadedSkillIds: [],
            dispatchToolId: 'native:workspace.read',
            dispatchArgs: { relPath: 'secret-b.txt', projectId: h.projectB.projectId },
            dependsOn: [],
          },
          {
            subtaskId: 'st-escape-exclusive',
            agentId: 'agent-architect',
            agentName: 'Architect',
            role: 'Architect',
            goal: 'Declarar ruta exclusiva fuera del proyecto',
            authorizedTools: ['native:workspace.read'],
            loadedSkillIds: [],
            dispatchToolId: 'native:workspace.read',
            dispatchArgs: { relPath: 'allowed.txt' },
            exclusivePaths: ['../projectB/secret-b.txt'],
            dependsOn: [],
          },
        ],
      });

      expect(dispatchSpy).not.toHaveBeenCalled();
      expect(run.subtaskResults.length).toBe(2);
      expect(run.subtaskResults.every((s) => s.status === 'BLOCKED' || s.status === 'FAILED')).toBe(true);
    } finally {
      h.hub.shutdown();
    }
  });

  it('11. linux_worker sin ownerUid es bloqueado (fail-closed)', async () => {
    const h = createHarness();
    try {
      const worker = new ComputerUseLinuxWorker();
      const resEmpty = await worker.callTool(
        'read_file',
        { path: path.join(h.projectA.path, 'allowed.txt') },
        { ownerUid: '', executionContext: h.ctxA }
      );
      expect(resEmpty.ok).toBe(false);
      expect(resEmpty.blocked).toBe(true);

      const resMissing = await worker.callTool(
        'read_file',
        { path: path.join(h.projectA.path, 'allowed.txt') },
        { executionContext: h.ctxA }
      );
      expect(resMissing.ok).toBe(false);
      expect(resMissing.blocked).toBe(true);
    } finally {
      h.hub.shutdown();
    }
  });

  it('12. linux_worker en modo readOnly bloquea herramientas mutantes', async () => {
    const h = createHarness();
    try {
      const worker = new ComputerUseLinuxWorker();
      const ctxRo = h.hub.createAutonomousExecutionContext({
        ownerUid: h.user1,
        instruction: 'Solo lectura',
        projectId: h.projectA.projectId,
        projectPath: h.projectA.path,
        sessionId: 'sess-ro',
        requestedReadOnly: true,
      });

      const directRes = await worker.callTool(
        'write_file',
        { path: path.join(h.projectA.path, 'nope.txt'), content: 'BAD' },
        { ownerUid: h.user1, executionContext: ctxRo, readOnly: true }
      );
      expect(directRes.ok).toBe(false);
      expect(directRes.blocked).toBe(true);
      expect(fs.existsSync(path.join(h.projectA.path, 'nope.txt'))).toBe(false);

      const dispatchRes = await h.hub.dispatcher.dispatchTool(
        {
          toolId: 'native:computer_use.linux_worker',
          args: { toolName: 'write_file', args: { path: 'nope.txt', content: 'BAD' } },
          executionContext: ctxRo,
          readOnly: true,
        },
        h.user1
      );
      expect(dispatchRes.ok).toBe(false);
      expect(dispatchRes.status).toBe('BLOCKED');
    } finally {
      h.hub.shutdown();
    }
  });

  it('13. linux_worker con escritura no aprobada es bloqueado / requiere aprobación', async () => {
    const h = createHarness();
    try {
      const worker = new ComputerUseLinuxWorker();
      const directRes = await worker.callTool(
        'write_file',
        { path: path.join(h.projectA.path, 'unapproved-worker.txt'), content: 'BAD' },
        { ownerUid: h.user1, executionContext: h.ctxA, approvedMutating: false }
      );
      expect(directRes.ok).toBe(false);
      expect(directRes.blocked).toBe(true);
      expect(fs.existsSync(path.join(h.projectA.path, 'unapproved-worker.txt'))).toBe(false);

      const dispatchRes = await h.hub.dispatcher.dispatchTool(
        {
          toolId: 'native:computer_use.linux_worker',
          args: { toolName: 'write_file', args: { path: 'unapproved-worker.txt', content: 'BAD' } },
          executionContext: h.ctxA,
        },
        h.user1
      );
      expect(dispatchRes.ok).toBe(false);
      expect(dispatchRes.status).toBe('WAITING_APPROVAL');
      expect(dispatchRes.pendingApprovalId).toBeTruthy();
      expect(fs.existsSync(path.join(h.projectA.path, 'unapproved-worker.txt'))).toBe(false);
    } finally {
      h.hub.shutdown();
    }
  });

  it('14. MCP intentando acceder a otro proyecto o sin contexto es bloqueado sin invocar RPC', async () => {
    const h = createHarness();
    try {
      const srv = await h.mcpManager.addOrUpdateServer({
        ownerUid: h.user1,
        name: 'IsolatedMCP',
        endpointUrl: 'https://1.1.1.1/rpc',
      });
      await h.mcpManager.connect(srv.id, h.user1);
      const callsBefore = h.mcpCalls.length;

      // Conflicto de projectId
      await expect(
        h.mcpManager.callTool(
          srv.id,
          'get_project_info',
          { path: 'allowed.txt' },
          {
            ownerUid: h.user1,
            executionContext: h.ctxA,
            projectId: h.projectB.projectId,
          }
        )
      ).rejects.toThrow(/bloqueado|proyecto/i);

      // Ruta fuera del proyecto
      await expect(
        h.mcpManager.callTool(
          srv.id,
          'get_project_info',
          { path: h.outsideSecret },
          {
            ownerUid: h.user1,
            executionContext: h.ctxA,
          }
        )
      ).rejects.toThrow(/bloqueado|raíz|ruta|fuera/i);

      // file:// URI fuera del proyecto en readResource
      await expect(
        h.mcpManager.readResource(srv.id, `file://${h.outsideSecret}`, h.user1, {
          executionContext: h.ctxA,
        })
      ).rejects.toThrow();

      // Argumento de proyecto/ruta sin executionContext
      await expect(
        h.mcpManager.callTool(
          srv.id,
          'get_project_info',
          { path: 'allowed.txt', projectId: h.projectB.projectId },
          { ownerUid: h.user1 }
        )
      ).rejects.toThrow(/AutonomousExecutionContext/i);

      // Vía universalDispatcher también bloqueado
      const dispMcp = await h.hub.dispatcher.dispatchTool(
        {
          toolId: `mcp:${srv.id}:get_project_info`,
          args: { path: h.outsideSecret },
          executionContext: h.ctxA,
        },
        h.user1
      );
      expect(dispMcp.ok).toBe(false);
      expect(dispMcp.status).toBe('BLOCKED');

      // Ninguna llamada tools/call ni resources/read salió hacia el servidor MCP
      const executedRemoteOps = h.mcpCalls
        .slice(callsBefore)
        .filter((c) => c.method === 'tools/call' || c.method === 'resources/read');
      expect(executedRemoteOps).toHaveLength(0);
    } finally {
      h.hub.shutdown();
    }
  });

  it('15. Contexto ausente o inválido es bloqueado (fail-closed)', async () => {
    const h = createHarness();
    try {
      // Sin executionContext
      const noCtx = await h.hub.dispatcher.dispatchTool(
        {
          toolId: 'native:workspace.read',
          args: { relPath: 'allowed.txt' },
        },
        h.user1
      );
      expect(noCtx.ok).toBe(false);
      expect(noCtx.status).toBe('BLOCKED');

      // Contexto clonado no congelado (tamperable)
      const unfrozen = { ...h.ctxA } as AutonomousExecutionContext;
      const unfrozenRes = await h.hub.dispatcher.dispatchTool(
        {
          toolId: 'native:workspace.read',
          args: { relPath: 'allowed.txt' },
          executionContext: unfrozen,
        },
        h.user1
      );
      expect(unfrozenRes.ok).toBe(false);
      expect(unfrozenRes.status).toBe('BLOCKED');

      // permissions.crossProjectPolicy != 'deny'
      const allowCross = Object.freeze({
        ...h.ctxA,
        permissions: Object.freeze({
          ...h.ctxA.permissions,
          crossProjectPolicy: 'allow',
        }),
      }) as unknown as AutonomousExecutionContext;
      const allowCrossRes = await h.hub.dispatcher.dispatchTool(
        {
          toolId: 'native:workspace.read',
          args: { relPath: 'allowed.txt' },
          executionContext: allowCross,
        },
        h.user1
      );
      expect(allowCrossRes.ok).toBe(false);
      expect(allowCrossRes.status).toBe('BLOCKED');

      // Contexto sin projectId / canonicalProjectRoot
      const ctxNoProj = h.hub.createAutonomousExecutionContext({
        ownerUid: h.user1,
        instruction: 'Sin proyecto',
        sessionId: 'sess-empty',
      });
      const noProjRes = await h.hub.dispatcher.dispatchTool(
        {
          toolId: 'native:workspace.read',
          args: { relPath: 'allowed.txt' },
          executionContext: ctxNoProj,
        },
        h.user1
      );
      expect(noProjRes.ok).toBe(false);
      expect(noProjRes.status).toBe('BLOCKED');
    } finally {
      h.hub.shutdown();
    }
  });
});
