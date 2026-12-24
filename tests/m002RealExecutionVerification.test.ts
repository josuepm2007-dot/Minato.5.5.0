import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AutonomousControlHub } from '../server/autonomous/autonomousControlHub.ts';
import { ExecutionVerifier } from '../server/autonomous/executionVerifier.ts';
import { UniversalExecutionDispatcher } from '../server/autonomous/universalDispatcher.ts';
import { ToolCapabilityRegistry } from '../server/capabilities/toolRegistry.ts';
import { SkillRegistry } from '../server/engineering/skills/registry.ts';
import { McpClientManager } from '../server/mcp/client.ts';
import { MultiAgentMessageBus } from '../server/orchestrator/messageBus.ts';
import { createAutonomousRouter } from '../server/routes/autonomous.ts';
import { WorkspaceManager } from '../server/workspace.ts';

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

function createIsolatedStack() {
  const dataDir = makeTempDir('minato-m002-data-');
  const wsRoot = makeTempDir('minato-m002-ws-');
  const workspace = new WorkspaceManager(wsRoot);
  const ownerUid = 'm002-test-user';
  const proj = workspace.createStructuredProject(
    { name: 'M002Demo', description: 'Isolated M-002 test project', projectType: 'web', techStack: ['TypeScript'] },
    ownerUid
  );
  const projectRoot = fs.realpathSync(proj.path);
  fs.writeFileSync(
    path.join(projectRoot, 'package.json'),
    JSON.stringify({ name: 'm002-demo', version: '1.0.0', scripts: { test: 'echo ok' } }, null, 2),
    'utf-8'
  );
  fs.writeFileSync(path.join(projectRoot, 'index.ts'), 'export const value = 1;\n', 'utf-8');

  const toolRegistry = new ToolCapabilityRegistry();
  const skillRegistry = new SkillRegistry();
  const hub = new AutonomousControlHub({
    dataDir,
    workspace,
    mcpManager: new McpClientManager({ dataDir }),
    messageBus: new MultiAgentMessageBus(),
    skillRegistry,
    toolRegistry,
    autoRestoreSchedules: false,
  });

  const ctx = hub.createAutonomousExecutionContext({
    ownerUid,
    instruction: 'Crear y verificar archivos en M002Demo',
    projectId: proj.projectId,
    projectPath: projectRoot,
    sessionId: 'm002-sess-1',
    operationIntent: 'update_project',
    mode: 'PROJECT_CONTEXT',
    readOnly: false,
    authorizedRead: true,
    authorizedWrite: true,
    canMutateFiles: true,
  });

  const approve = (category: Parameters<typeof hub.permissions.requestApproval>[0]['category'], target: string, toolId: string) => {
    const req = hub.permissions.requestApproval({
      ownerUid,
      projectId: proj.projectId,
      projectPath: projectRoot,
      canonicalProjectRoot: projectRoot,
      sessionId: ctx.sessionId,
      operationIntent: 'update_project',
      category,
      title: `Approve ${toolId}`,
      description: `Test approval for ${target}`,
      target,
      payloadSummary: { toolId, projectId: proj.projectId, sessionId: ctx.sessionId, canonicalProjectRoot: projectRoot, operationIntent: 'update_project' },
    });
    hub.permissions.resolveApproval(req.id, ownerUid, 'approved', 'm002-test');
    return req.id;
  };

  return { hub, ownerUid, projectId: proj.projectId, projectRoot, ctx, toolRegistry, approve };
}

describe('M-002 — Verificación Real de Ejecución de Herramientas', () => {
  it('1-4. Distingue capacidades con ejecutor real de capacidades solo de catálogo (UNSUPPORTED)', () => {
    const reg = new ToolCapabilityRegistry();
    expect(reg.hasExecutableAdapter('dependency_preflight')).toBe(true);
    expect(reg.hasExecutableAdapter('truncation_detector')).toBe(true);
    expect(reg.hasExecutableAdapter('web_research_multi_engine')).toBe(false);
    expect(reg.hasExecutableAdapter('mcp_jsonrpc_client')).toBe(false);

    const tools = reg.listUniversalTools({
      browserStatus: { httpDomAvailable: true, cdpConnected: false, firefoxWebDriverConnected: false },
    });
    const catalogOnly = tools.find((t) => t.id === 'cap:web_research_multi_engine')!;
    expect(catalogOnly.available).toBe(false);
    expect(catalogOnly.executable).toBe(false);
    expect(catalogOnly.hasRealExecutor).toBe(false);
    expect(catalogOnly.readinessState).toBe('UNSUPPORTED');

    const realCap = tools.find((t) => t.id === 'cap:dependency_preflight')!;
    expect(realCap.available).toBe(true);
    expect(realCap.executable).toBe(true);
    expect(realCap.hasRealExecutor).toBe(true);
    expect(realCap.readinessState).toBe('READY');

    const browserInteract = tools.find((t) => t.id === 'native:browser.interact')!;
    expect(browserInteract.available).toBe(false);
    expect(browserInteract.status).toBe('unavailable');

    const catalogRun = reg.executeCapability('web_research_multi_engine', process.cwd());
    expect(catalogRun.ok).toBe(false);
    expect(catalogRun.sha256).toBeUndefined();
    expect(catalogRun.metrics?.executed).toBe(false);
    expect(catalogRun.metrics?.status).toBe('UNSUPPORTED');

    const unknownRun = reg.executeCapability('no_existe_esta_cap', process.cwd());
    expect(unknownRun.ok).toBe(false);
    expect(unknownRun.metrics?.executed).toBe(false);
    expect(unknownRun.metrics?.status).toBe('UNAVAILABLE');
  });

  it('5-7. runSelfTest y resolveMissingCapability nunca declaran verificación ficticia', () => {
    const reg = new ToolCapabilityRegistry();
    const selfCatalog = reg.runSelfTest('mcp_jsonrpc_client', process.cwd());
    expect(selfCatalog.ok).toBe(false);
    expect(selfCatalog.detail).toMatch(/no ejecutado/i);

    const selfUnknown = reg.runSelfTest('cap_inexistente', process.cwd());
    expect(selfUnknown.ok).toBe(false);

    const plan = reg.resolveMissingCapability('Motor cuántico ficticio', process.cwd());
    expect(plan.selectedStrategy).toBe('register_dynamic');
    const created = reg.get(plan.resolvedCapabilityId!)!;
    expect(created.verified).toBe(false);
    expect(reg.runSelfTest(created.id, process.cwd()).ok).toBe(false);
  });

  it('8. POST /api/autonomous/tools/custom registra capacidades dinámicas con verified=false', async () => {
    const { hub } = createIsolatedStack();
    const app = express();
    app.use(express.json());
    app.use('/api/autonomous', createAutonomousRouter(hub));
    const server = app.listen(0);
    try {
      const port = (server.address() as { port: number }).port;
      const res = await fetch(`http://127.0.0.1:${port}/api/autonomous/tools/custom`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'CustomSinEjecutor',
          category: 'custom',
          description: 'Capacidad de prueba sin ejecutor real',
        }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; capability: { verified: boolean } };
      expect(body.ok).toBe(true);
      expect(body.capability.verified).toBe(false);
    } finally {
      server.close();
      hub.shutdown();
    }
  });

  it('9-10. Dispatcher rechaza cap:* sin ejecutor como UNSUPPORTED y acepta ejecutor real con SHA-256', async () => {
    const { hub, ownerUid, ctx } = createIsolatedStack();
    try {
      const unsup = await hub.dispatcher.dispatchTool(
        { toolId: 'cap:web_research_multi_engine', executionContext: ctx, args: { relPath: '.' } },
        ownerUid
      );
      expect(unsup.ok).toBe(false);
      expect(unsup.verified).toBe(false);
      expect(unsup.status).toBe('UNSUPPORTED');
      expect(unsup.canonicalStatus).toBe('UNSUPPORTED');

      const real = await hub.dispatcher.dispatchTool(
        { toolId: 'cap:dependency_preflight', executionContext: ctx, args: { relPath: '.' } },
        ownerUid
      );
      expect(real.ok).toBe(true);
      expect(real.verified).toBe(true);
      expect(real.status).toBe('EXECUTED');
      expect(real.canonicalStatus).toBe('SUCCEEDED');
      expect(real.evidences[0]?.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(real.verification?.method).toBe('capability_scan_hash');

      const events = hub.verifier.listAuditEvents(ownerUid, 20);
      expect(events.some((e) => e.decision === 'unsupported')).toBe(true);
      expect(events.some((e) => e.decision === 'verified')).toBe(true);
    } finally {
      hub.shutdown();
    }
  });

  it('11. Sonda computer_use.linux_worker sin binario devuelve UNAVAILABLE y verified=false', async () => {
    const { hub, ownerUid } = createIsolatedStack();
    try {
      vi.spyOn(hub.linuxWorker, 'probe').mockResolvedValue({
        stage: 'NOT_DETECTED',
        detected: false,
        available: false,
        connected: false,
        executable: false,
        verified: false,
        toolsCount: 0,
        tools: [],
        checkedAt: new Date().toISOString(),
      });
      const res = await hub.dispatcher.dispatchTool(
        { toolId: 'native:computer_use.linux_worker', args: { connect: false } },
        ownerUid
      );
      expect(res.ok).toBe(false);
      expect(res.verified).toBe(false);
      expect(res.status).toBe('UNAVAILABLE');
      expect(res.evidences[0]?.verified).toBe(false);
    } finally {
      hub.shutdown();
    }
  });

  it('12-16. organize_propose y workflow.run nunca reportan éxito ante estados pendientes, parciales o cancelados', async () => {
    const { hub, ownerUid, ctx } = createIsolatedStack();
    try {
      const prop = await hub.dispatcher.dispatchTool(
        { toolId: 'native:workflow.organize_propose', executionContext: ctx, args: {} },
        ownerUid
      );
      expect(prop.status).toBe('WAITING_APPROVAL');
      expect(prop.ok).toBe(false);
      expect(prop.verified).toBe(false);
      expect(prop.pendingApprovalId).toBeTruthy();
      expect(prop.evidences[0]?.verified).toBe(false);

      const baseRun = {
        id: 'wfr-1',
        workflowId: 'wf-1',
        workflowName: 'Test WF',
        ownerUid,
        stepResults: [{ stepId: 's1', status: 'COMPLETED' }],
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
      };

      vi.spyOn(hub.workflows, 'runWorkflow').mockResolvedValueOnce({
        ...baseRun,
        status: 'PARTIALLY_COMPLETED',
      } as never);
      const partialRes = await hub.dispatcher.dispatchTool(
        { toolId: 'native:workflow.run', executionContext: ctx, args: { workflowId: 'wf-1' } },
        ownerUid
      );
      expect(partialRes.ok).toBe(false);
      expect(partialRes.verified).toBe(false);
      expect(partialRes.status).toBe('FAILED');

      vi.spyOn(hub.workflows, 'runWorkflow').mockResolvedValueOnce({
        ...baseRun,
        status: 'WAITING_APPROVAL',
        pendingApprovalId: 'apr-wf-1',
      } as never);
      const waitRes = await hub.dispatcher.dispatchTool(
        { toolId: 'native:workflow.run', executionContext: ctx, args: { workflowId: 'wf-1' } },
        ownerUid
      );
      expect(waitRes.ok).toBe(false);
      expect(waitRes.verified).toBe(false);
      expect(waitRes.status).toBe('WAITING_APPROVAL');

      vi.spyOn(hub.workflows, 'runWorkflow').mockResolvedValueOnce({
        ...baseRun,
        status: 'CANCELLED',
      } as never);
      const cancelRes = await hub.dispatcher.dispatchTool(
        { toolId: 'native:workflow.run', executionContext: ctx, args: { workflowId: 'wf-1' } },
        ownerUid
      );
      expect(cancelRes.ok).toBe(false);
      expect(cancelRes.verified).toBe(false);
      expect(cancelRes.status).toBe('CANCELLED');

      vi.spyOn(hub.workflows, 'runWorkflow').mockResolvedValueOnce({
        ...baseRun,
        status: 'COMPLETED',
      } as never);
      const okRes = await hub.dispatcher.dispatchTool(
        { toolId: 'native:workflow.run', executionContext: ctx, args: { workflowId: 'wf-1' } },
        ownerUid
      );
      expect(okRes.ok).toBe(true);
      expect(okRes.verified).toBe(true);
      expect(okRes.status).toBe('EXECUTED');
      expect(okRes.canonicalStatus).toBe('SUCCEEDED');
    } finally {
      hub.shutdown();
    }
  });

  it('17-18. workspace.inspect falla para directorio inexistente y entrega hash real si existe', async () => {
    const { hub, ownerUid, ctx } = createIsolatedStack();
    try {
      const missing = await hub.dispatcher.dispatchTool(
        { toolId: 'native:workspace.inspect', executionContext: ctx, args: { relPath: 'no-existe' } },
        ownerUid
      );
      expect(missing.ok).toBe(false);
      expect(missing.verified).toBe(false);
      expect(missing.status).toBe('FAILED');

      const ok = await hub.dispatcher.dispatchTool(
        { toolId: 'native:workspace.inspect', executionContext: ctx, args: { relPath: '.' } },
        ownerUid
      );
      expect(ok.ok).toBe(true);
      expect(ok.verified).toBe(true);
      expect(ok.canonicalStatus).toBe('SUCCEEDED');
      expect(ok.evidences[0]?.sha256).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      hub.shutdown();
    }
  });

  it('19-21. workspace.write verifica existencia, SHA-256 exacto y diff real en creación, modificación e idempotencia', async () => {
    const { hub, ownerUid, ctx, approve } = createIsolatedStack();
    try {
      const c1 = 'linea 1\nlinea 2\n';
      const sha1 = crypto.createHash('sha256').update(c1).digest('hex');
      const r1 = await hub.dispatcher.dispatchTool(
        {
          toolId: 'native:workspace.write',
          executionContext: ctx,
          approvalId: approve('file_write', 'nota.txt', 'native:workspace.write'),
          args: { relPath: 'nota.txt', content: c1 },
        },
        ownerUid
      );
      expect(r1.ok).toBe(true);
      expect(r1.verified).toBe(true);
      expect(r1.canonicalStatus).toBe('SUCCEEDED');
      expect(r1.verification?.existsBefore).toBe(false);
      expect(r1.verification?.existsAfter).toBe(true);
      expect(r1.verification?.hashMatches).toBe(true);
      expect(r1.verification?.observedSha256).toBe(sha1);
      expect(r1.verification?.expectedSha256).toBe(sha1);
      expect(r1.verification?.changed).toBe(true);
      expect(r1.verification?.diffSummary).toMatch(/creado/i);

      const c2 = 'linea 1\nlinea 2 modificada\nlinea 3\n';
      const sha2 = crypto.createHash('sha256').update(c2).digest('hex');
      const r2 = await hub.dispatcher.dispatchTool(
        {
          toolId: 'native:workspace.write',
          executionContext: ctx,
          approvalId: approve('file_write', 'nota.txt', 'native:workspace.write'),
          args: { relPath: 'nota.txt', content: c2 },
        },
        ownerUid
      );
      expect(r2.ok).toBe(true);
      expect(r2.verification?.previousSha256).toBe(sha1);
      expect(r2.verification?.observedSha256).toBe(sha2);
      expect(r2.verification?.changed).toBe(true);
      expect(r2.verification?.diffSummary).toMatch(/modificado/i);

      const r3 = await hub.dispatcher.dispatchTool(
        {
          toolId: 'native:workspace.write',
          executionContext: ctx,
          approvalId: approve('file_write', 'nota.txt', 'native:workspace.write'),
          args: { relPath: 'nota.txt', content: c2 },
        },
        ownerUid
      );
      expect(r3.ok).toBe(true);
      expect(r3.verification?.changed).toBe(false);
      expect(r3.verification?.diffSummary).toMatch(/sin cambios/i);
    } finally {
      hub.shutdown();
    }
  });

  it('22-25. verifyFileWritten/verifyFileDeleted detectan archivo ausente o corrupto y workspace.delete verifica eliminación con SHA-256 previo', async () => {
    const verifier = new ExecutionVerifier();
    const dir = makeTempDir('minato-m002-ver-');
    const missingPath = path.join(dir, 'ausente.txt');
    const missingCheck = verifier.verifyFileWritten(missingPath, 'abc', null, 'ausente');
    expect(missingCheck.check.passed).toBe(false);
    expect(missingCheck.evidence.verificationStatus).toBe('verification_failed');

    const corruptPath = path.join(dir, 'corrupt.txt');
    fs.writeFileSync(corruptPath, 'REAL_TRUNCADO', 'utf-8');
    const corruptCheck = verifier.verifyFileWritten(corruptPath, 'CONTENIDO_ESPERADO_COMPLETO', null, 'corrupt');
    expect(corruptCheck.check.passed).toBe(false);
    expect(corruptCheck.verification.hashMatches).toBe(false);
    expect(corruptCheck.evidence.verificationStatus).toBe('verification_failed');

    const stillThere = verifier.verifyFileDeleted(corruptPath, 'no-borrado');
    expect(stillThere.check.passed).toBe(false);
    expect(stillThere.evidence.verificationStatus).toBe('verification_failed');

    const { hub, ownerUid, ctx, projectRoot, approve } = createIsolatedStack();
    try {
      const targetFile = path.join(projectRoot, 'temp-del.txt');
      fs.writeFileSync(targetFile, 'adios\n', 'utf-8');
      const expectedPrevSha = crypto.createHash('sha256').update('adios\n').digest('hex');
      const delRes = await hub.dispatcher.dispatchTool(
        {
          toolId: 'native:workspace.delete',
          executionContext: ctx,
          approvalId: approve('file_delete', 'temp-del.txt', 'native:workspace.delete'),
          args: { relPath: 'temp-del.txt' },
        },
        ownerUid
      );
      expect(delRes.ok).toBe(true);
      expect(delRes.verified).toBe(true);
      expect(delRes.verification?.previousSha256).toBe(expectedPrevSha);
      expect(delRes.verification?.existsAfter).toBe(false);
    } finally {
      hub.shutdown();
    }
  });

  it('26-27. createEvidence y updateTask bloquean evidencias simuladas, vacías o con verification_failed', () => {
    const verifier = new ExecutionVerifier();
    const simEv = verifier.createEvidence({
      type: 'tool_response',
      label: 'Sim',
      verified: true,
      simulated: true,
      detail: 'respuesta simulada',
    });
    expect(simEv.verified).toBe(false);
    expect(simEv.verificationStatus).toBe('simulated');

    const emptyEv = verifier.createEvidence({
      type: 'command_output',
      label: 'Empty',
      verified: true,
      detail: '   ',
    });
    expect(emptyEv.verified).toBe(false);
    expect(emptyEv.verificationStatus).toBe('unverified');

    const noProofFileEv = verifier.createEvidence({
      type: 'file_verified',
      label: 'No proof',
      verified: true,
      detail: 'archivo supuesto',
    });
    expect(noProofFileEv.verified).toBe(false);
    expect(noProofFileEv.verificationStatus).toBe('verification_failed');

    const task = verifier.createTask({
      ownerUid: 'u1',
      goal: 'No completar con simulación',
      engine: 'workspace',
      agentName: 'Test',
      status: 'RUNNING',
    });
    const updated = verifier.updateTask(task.id, { status: 'COMPLETED', addEvidence: simEv });
    expect(updated?.status).toBe('FAILED');
    expect(updated?.verified).toBe(false);
  });

  it('28-30. MCP respuesta vacía devuelve VERIFICATION_FAILED y auditoría distingue estados', async () => {
    const { hub, ownerUid, ctx } = createIsolatedStack();
    try {
      vi.spyOn(hub.mcpManager, 'listServers').mockReturnValue([
        {
          id: 'srv-test',
          name: 'SrvTest',
          status: 'connected',
          tools: [{ name: 'empty_tool', description: 'empty', readOnly: true }],
        } as never,
      ]);
      vi.spyOn(hub.mcpManager, 'isToolMutating').mockReturnValue(false);
      vi.spyOn(hub.mcpManager, 'callTool').mockResolvedValue({
        isError: false,
        content: [],
      } as never);

      const res = await hub.dispatcher.dispatchTool(
        { toolId: 'mcp:srv-test:empty_tool', executionContext: ctx, args: {} },
        ownerUid
      );
      expect(res.ok).toBe(false);
      expect(res.verified).toBe(false);
      expect(res.status).toBe('VERIFICATION_FAILED');
      expect(res.canonicalStatus).toBe('VERIFICATION_FAILED');
      expect(hub.verifier.listAuditEvents(ownerUid, 10).some((e) => e.decision === 'verification_failed')).toBe(true);
    } finally {
      hub.shutdown();
    }
  });

  it('31. makeResult fail-closed degrada cualquier SIMULATED o EXECUTED sin evidencia y mkdir registra diff real', async () => {
    const { hub, ownerUid, ctx, approve } = createIsolatedStack();
    try {
      const dispatcher = hub.dispatcher as unknown as {
        makeResult: (
          req: { toolId: string },
          id: string,
          t0: number,
          partial: Record<string, unknown>
        ) => { ok: boolean; verified: boolean; status: string; canonicalStatus: string };
      };
      const forged = dispatcher.makeResult({ toolId: 'test:fake' }, 'd1', Date.now(), {
        ok: true,
        status: 'EXECUTED',
        engine: 'orchestrator',
        evidences: [],
      });
      expect(forged.ok).toBe(false);
      expect(forged.verified).toBe(false);
      expect(forged.status).toBe('VERIFICATION_FAILED');

      const sim = dispatcher.makeResult({ toolId: 'test:sim' }, 'd2', Date.now(), {
        ok: true,
        status: 'EXECUTED',
        simulated: true,
        engine: 'orchestrator',
        evidences: [{ id: 'e1', type: 'tool_response', label: 'x', verified: false, simulated: true, detail: 'sim', timestamp: new Date().toISOString() }],
      });
      expect(sim.ok).toBe(false);
      expect(sim.verified).toBe(false);
      expect(sim.status).toBe('SIMULATED');

      const mk1 = await hub.dispatcher.dispatchTool(
        {
          toolId: 'native:workspace.mkdir',
          executionContext: ctx,
          approvalId: approve('file_write', 'sub/dir', 'native:workspace.mkdir'),
          args: { relPath: 'sub/dir' },
        },
        ownerUid
      );
      expect(mk1.ok).toBe(true);
      expect(mk1.verified).toBe(true);
      expect(mk1.verification?.changed).toBe(true);

      const mk2 = await hub.dispatcher.dispatchTool(
        {
          toolId: 'native:workspace.mkdir',
          executionContext: ctx,
          approvalId: approve('file_write', 'sub/dir', 'native:workspace.mkdir'),
          args: { relPath: 'sub/dir' },
        },
        ownerUid
      );
      expect(mk2.ok).toBe(true);
      expect(mk2.verification?.changed).toBe(false);
      expect(mk2.verification?.diffSummary).toMatch(/sin cambios/i);

      // Ensure UniversalExecutionDispatcher import is used cleanly
      expect(hub.dispatcher).toBeInstanceOf(UniversalExecutionDispatcher);
    } finally {
      hub.shutdown();
    }
  });
});
