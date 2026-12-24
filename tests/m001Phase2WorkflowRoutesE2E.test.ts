import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { AutonomousControlHub } from '../server/autonomous/autonomousControlHub.ts';
import { ToolCapabilityRegistry } from '../server/capabilities/toolRegistry.ts';
import { SkillRegistry } from '../server/engineering/skills/registry.ts';
import { McpClientManager } from '../server/mcp/client.ts';
import { MultiAgentMessageBus } from '../server/orchestrator/messageBus.ts';
import { createAutonomousRouter } from '../server/routes/autonomous.ts';
import { WorkspaceManager } from '../server/workspace.ts';

const tmpDirs: string[] = [];

function makeTmpDir(prefix = 'minato-m001-p2-e2e-'): string {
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

async function createE2eHarness() {
  const dataDir = makeTmpDir('minato-wf-e2e-data-');
  const wsRoot = makeTmpDir('minato-wf-e2e-ws-');
  const outsideDir = makeTmpDir('minato-wf-e2e-out-');
  const workspace = new WorkspaceManager(wsRoot);
  const hub = new AutonomousControlHub({
    dataDir,
    workspace,
    mcpManager: new McpClientManager({ dataDir }),
    messageBus: new MultiAgentMessageBus(),
    toolRegistry: new ToolCapabilityRegistry(),
    skillRegistry: new SkillRegistry(),
    autoRestoreSchedules: false,
  });

  const app = express();
  app.use(express.json());
  // Inject authenticated test session UID from header so resolveOwnerUid() enforces real user isolation
  app.use((req, _res, next) => {
    const uid = String(req.headers['x-test-uid'] || '').trim();
    if (uid) {
      (req as unknown as { minatoSession: { uid: string; role: string } }).minatoSession = {
        uid,
        role: 'user',
      };
    }
    next();
  });
  app.use('/api/autonomous', createAutonomousRouter(hub));
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}/api/autonomous`;

  const user1 = 'e2e-user-1';
  const user2 = 'e2e-user-2';
  const projectA = workspace.createStructuredProject(
    { name: 'E2eProjA', description: 'Authorized project A', projectType: 'web', techStack: ['TypeScript'] },
    user1
  );
  const projectB = workspace.createStructuredProject(
    { name: 'E2eProjB', description: 'Other project same user', projectType: 'web', techStack: ['TypeScript'] },
    user1
  );
  const projectC = workspace.createStructuredProject(
    { name: 'E2eProjC', description: 'Other user project', projectType: 'web', techStack: ['TypeScript'] },
    user2
  );

  // Seed files in projects & outsideDir
  fs.writeFileSync(path.join(projectA.path, 'allowed.txt'), 'ALLOWED_A_CONTENT', 'utf8');
  fs.writeFileSync(path.join(projectA.path, 'factura_mayo.pdf'), '%PDF-1.4 factura', 'utf8');
  fs.mkdirSync(path.join(projectA.path, 'downloads'), { recursive: true });
  fs.writeFileSync(path.join(projectA.path, 'downloads', 'factura_mayo.pdf'), '%PDF-1.4 factura', 'utf8');
  fs.writeFileSync(path.join(projectB.path, 'secret-b.txt'), 'SECRET_B_CONTENT', 'utf8');
  fs.writeFileSync(path.join(projectC.path, 'secret-c.txt'), 'SECRET_C_CONTENT', 'utf8');
  const outsideSecret = path.join(outsideDir, 'outside-secret.txt');
  fs.writeFileSync(outsideSecret, 'OUTSIDE_SECRET_CONTENT', 'utf8');

  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    hub.shutdown();
  };

  return {
    base,
    hub,
    workspace,
    outsideDir,
    outsideSecret,
    user1,
    user2,
    projectA,
    projectB,
    projectC,
    close,
  };
}

describe('M-001 Fase 2 — Pruebas E2E HTTP reales para rutas de workflows', () => {
  it('1 & 11. Ejecuta POST /workflows/:id/run con contexto válido y persiste el contexto durante la ejecución', async () => {
    const h = await createE2eHarness();
    try {
      const wf = h.hub.workflows.upsertWorkflow({
        ownerUid: h.user1,
        name: 'Read Allowed Project File',
        category: 'workspace',
        steps: [
          { id: 'r1', label: 'Leer allowed.txt', kind: 'workspace_read', params: { path: 'allowed.txt' } },
          { id: 'v1', label: 'Verificar allowed.txt', kind: 'verify_file_exists', params: { path: 'allowed.txt', contains: 'ALLOWED_A' } },
        ],
      });

      const res = await fetch(`${h.base}/workflows/${wf.id}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': h.user1 },
        body: JSON.stringify({
          projectId: h.projectA.projectId,
          projectPath: h.projectA.path,
          sessionId: 'sess-e2e-run-1',
          operationIntent: 'update_project',
        }),
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as {
        ok: boolean;
        run: {
          status: string;
          projectId?: string;
          canonicalProjectRoot?: string;
          sessionId?: string;
          checkpoint?: { projectId?: string; canonicalProjectRoot?: string; sessionId?: string };
          stepResults: Array<{ status: string; output?: string }>;
        };
      };
      expect(json.ok).toBe(true);
      expect(json.run.status).toBe('COMPLETED');
      expect(json.run.projectId).toBe(h.projectA.projectId);
      expect(json.run.canonicalProjectRoot).toBe(fs.realpathSync(h.projectA.path));
      expect(json.run.sessionId).toBe('sess-e2e-run-1');
      expect(json.run.checkpoint?.projectId).toBe(h.projectA.projectId);
      expect(json.run.checkpoint?.canonicalProjectRoot).toBe(fs.realpathSync(h.projectA.path));
      expect(json.run.checkpoint?.sessionId).toBe('sess-e2e-run-1');
      expect(json.run.stepResults.every((s) => s.status === 'COMPLETED')).toBe(true);
    } finally {
      await h.close();
    }
  });

  it('2 & 12. Rechaza contexto ausente en POST /workflows/:id/run y en POST /workflows/organize/propose sin operar en disco', async () => {
    const h = await createE2eHarness();
    try {
      const wf = h.hub.workflows.upsertWorkflow({
        ownerUid: h.user1,
        name: 'Requires Context WF',
        category: 'workspace',
        steps: [{ id: 's1', label: 'Listar raíz', kind: 'workspace_list', params: { path: '.' } }],
      });

      const runRes = await fetch(`${h.base}/workflows/${wf.id}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': h.user1 },
        body: JSON.stringify({}),
      });
      const runJson = (await runRes.json()) as { ok: boolean; run?: { status: string } };
      expect(runJson.ok).toBe(false);
      expect(runJson.run?.status).toBe('FAILED');

      const propRes = await fetch(`${h.base}/workflows/organize/propose`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': h.user1 },
        body: JSON.stringify({}),
      });
      expect(propRes.status).toBeGreaterThanOrEqual(400);
      expect(fs.existsSync(path.join(h.projectA.path, 'downloads', 'Facturas_Finanzas'))).toBe(false);

      // Sending another user's projectPath alone MUST also be rejected
      const crossUserPathRes = await fetch(`${h.base}/workflows/organize/propose`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': h.user2 },
        body: JSON.stringify({ projectPath: h.projectA.path }),
      });
      expect(crossUserPathRes.status).toBeGreaterThanOrEqual(400);
      expect(fs.existsSync(path.join(h.projectA.path, 'downloads', 'Facturas_Finanzas'))).toBe(false);
    } finally {
      await h.close();
    }
  });

  it('3, 4 & 12. Rechaza projectId de otro proyecto y ownerUid incorrecto en workflows HTTP', async () => {
    const h = await createE2eHarness();
    try {
      const wf = h.hub.workflows.upsertWorkflow({
        ownerUid: h.user1,
        name: 'Scoped WF',
        category: 'workspace',
        steps: [{ id: 's1', label: 'Leer archivo', kind: 'workspace_read', params: { path: 'allowed.txt' } }],
      });

      // projectId de A con projectPath de B -> 409
      const mismatchRes = await fetch(`${h.base}/workflows/${wf.id}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': h.user1 },
        body: JSON.stringify({
          projectId: h.projectA.projectId,
          projectPath: h.projectB.path,
          sessionId: 'sess-mismatch',
        }),
      });
      expect(mismatchRes.status).toBe(409);

      // user2 intentando ejecutar workflow sobre projectA de user1 -> rechazado
      const wrongOwnerProp = await fetch(`${h.base}/workflows/organize/propose`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': h.user2 },
        body: JSON.stringify({
          projectId: h.projectA.projectId,
          projectPath: h.projectA.path,
          sessionId: 'sess-wrong-owner',
        }),
      });
      expect(wrongOwnerProp.status).toBeGreaterThanOrEqual(400);
      expect(fs.readFileSync(path.join(h.projectB.path, 'secret-b.txt'), 'utf8')).toBe('SECRET_B_CONTENT');
      expect(fs.readFileSync(path.join(h.projectC.path, 'secret-c.txt'), 'utf8')).toBe('SECRET_C_CONTENT');
    } finally {
      await h.close();
    }
  });

  it('5 & 12. Rechaza rutas externas y path traversal en POST /workflows/:id/run y POST /workflows/organize/propose', async () => {
    const h = await createE2eHarness();
    try {
      const wfAbs = h.hub.workflows.upsertWorkflow({
        ownerUid: h.user1,
        name: 'External Absolute Read',
        category: 'workspace',
        steps: [{ id: 's1', label: 'Leer secreto externo', kind: 'workspace_read', params: { path: h.outsideSecret } }],
      });
      const absRes = await fetch(`${h.base}/workflows/${wfAbs.id}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': h.user1 },
        body: JSON.stringify({
          projectId: h.projectA.projectId,
          projectPath: h.projectA.path,
          sessionId: 'sess-ext-abs',
        }),
      });
      const absJson = (await absRes.json()) as {
        ok: boolean;
        run: { status: string; stepResults: Array<{ output?: string }> };
      };
      expect(absJson.ok).toBe(false);
      expect(absJson.run.status).toBe('FAILED');
      expect(JSON.stringify(absJson)).not.toContain('OUTSIDE_SECRET_CONTENT');

      const extOrg = await fetch(`${h.base}/workflows/organize/propose`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': h.user1 },
        body: JSON.stringify({
          projectId: h.projectA.projectId,
          projectPath: h.outsideDir,
          sessionId: 'sess-ext-org',
        }),
      });
      expect(extOrg.status).toBeGreaterThanOrEqual(400);
      expect(fs.readFileSync(h.outsideSecret, 'utf8')).toBe('OUTSIDE_SECRET_CONTENT');
    } finally {
      await h.close();
    }
  });

  it('6 & 11. Rechaza cambio de proyecto al reanudar mediante POST /workflows/runs/:runId/resume', async () => {
    const h = await createE2eHarness();
    try {
      const wf = h.hub.workflows.upsertWorkflow({
        ownerUid: h.user1,
        name: 'Gate Resume WF',
        category: 'workspace',
        steps: [
          { id: 'g1', label: 'Puerta de aprobación', kind: 'approval_gate', params: { title: 'Aprobar', target: 'allowed.txt' } },
          { id: 'n1', label: 'Nota final', kind: 'note', params: { text: 'OK' } },
        ],
      });

      const startRes = await fetch(`${h.base}/workflows/${wf.id}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': h.user1 },
        body: JSON.stringify({
          projectId: h.projectA.projectId,
          projectPath: h.projectA.path,
          sessionId: 'sess-resume-lock',
          operationIntent: 'update_project',
        }),
      });
      expect(startRes.status).toBe(200);
      const startJson = (await startRes.json()) as {
        run: { id: string; status: string; pendingApprovalId?: string; projectId?: string };
      };
      expect(startJson.run.status).toBe('WAITING_APPROVAL');
      expect(startJson.run.pendingApprovalId).toBeTruthy();
      expect(startJson.run.projectId).toBe(h.projectA.projectId);

      // Resolver aprobación
      h.hub.permissions.resolveApproval(startJson.run.pendingApprovalId!, h.user1, 'approved', h.user1);

      // Intentar reanudar cambiando a projectB -> debe fallar
      const switchRes = await fetch(`${h.base}/workflows/runs/${startJson.run.id}/resume`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': h.user1 },
        body: JSON.stringify({
          projectId: h.projectB.projectId,
          projectPath: h.projectB.path,
          sessionId: 'sess-resume-lock',
          approvalId: startJson.run.pendingApprovalId,
        }),
      });
      expect(switchRes.status).toBeGreaterThanOrEqual(400);

      // Reanudar con el proyecto y sesión originales -> debe completar
      const okResume = await fetch(`${h.base}/workflows/runs/${startJson.run.id}/resume`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': h.user1 },
        body: JSON.stringify({
          projectId: h.projectA.projectId,
          projectPath: h.projectA.path,
          sessionId: 'sess-resume-lock',
          approvalId: startJson.run.pendingApprovalId,
        }),
      });
      expect(okResume.status).toBe(200);
      const okJson = (await okResume.json()) as { ok: boolean; run: { status: string; projectId?: string } };
      expect(okJson.ok).toBe(true);
      expect(okJson.run.status).toBe('COMPLETED');
      expect(okJson.run.projectId).toBe(h.projectA.projectId);
    } finally {
      await h.close();
    }
  });

  it('7, 8, 9, 10 & 12. Bloquea escrituras/organización sin aprobación, acepta válida de un solo uso y rechaza otra sesión o replay', async () => {
    const h = await createE2eHarness();
    try {
      // A) workflow workspace_write sin aprobación -> bloqueado y archivo NO existe
      const wfWrite = h.hub.workflows.upsertWorkflow({
        ownerUid: h.user1,
        name: 'Write File WF',
        category: 'workspace',
        steps: [{ id: 'w1', label: 'Crear salida', kind: 'workspace_write', params: { path: 'wf-out.txt', content: 'HELLO_E2E_WF' } }],
      });
      const outPath = path.join(h.projectA.path, 'wf-out.txt');
      const unapprovedWrite = await fetch(`${h.base}/workflows/${wfWrite.id}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': h.user1 },
        body: JSON.stringify({
          projectId: h.projectA.projectId,
          projectPath: h.projectA.path,
          sessionId: 'sess-write-1',
          operationIntent: 'update_project',
        }),
      });
      const unapprovedJson = (await unapprovedWrite.json()) as {
        run: { status: string; pendingApprovalId?: string };
      };
      expect(unapprovedJson.run.status).toBe('WAITING_APPROVAL');
      expect(unapprovedJson.run.pendingApprovalId).toBeTruthy();
      expect(fs.existsSync(outPath)).toBe(false);

      // Resolver aprobación ligada a sess-write-1
      h.hub.permissions.resolveApproval(unapprovedJson.run.pendingApprovalId!, h.user1, 'approved', h.user1);

      // 9. Intentar usar esa aprobación desde otra sesión -> rechazado y archivo sigue sin existir
      const wrongSessionWrite = await fetch(`${h.base}/workflows/${wfWrite.id}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': h.user1 },
        body: JSON.stringify({
          projectId: h.projectA.projectId,
          projectPath: h.projectA.path,
          sessionId: 'sess-other-hijack',
          operationIntent: 'update_project',
          approvalId: unapprovedJson.run.pendingApprovalId,
        }),
      });
      const wrongSessJson = (await wrongSessionWrite.json()) as { run: { status: string } };
      expect(wrongSessJson.run.status).toBe('WAITING_APPROVAL');
      expect(fs.existsSync(outPath)).toBe(false);

      // 8. Ejecutar con la sesión correcta -> éxito y archivo creado
      const validWrite = await fetch(`${h.base}/workflows/${wfWrite.id}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': h.user1 },
        body: JSON.stringify({
          projectId: h.projectA.projectId,
          projectPath: h.projectA.path,
          sessionId: 'sess-write-1',
          operationIntent: 'update_project',
          approvalId: unapprovedJson.run.pendingApprovalId,
        }),
      });
      expect(validWrite.status).toBe(200);
      const validJson = (await validWrite.json()) as { ok: boolean; run: { status: string } };
      expect(validJson.ok).toBe(true);
      expect(validJson.run.status).toBe('COMPLETED');
      expect(fs.readFileSync(outPath, 'utf8')).toBe('HELLO_E2E_WF');

      // 10. Reutilizar (replay) la misma aprobación -> rechazado
      const replayWrite = await fetch(`${h.base}/workflows/${wfWrite.id}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': h.user1 },
        body: JSON.stringify({
          projectId: h.projectA.projectId,
          projectPath: h.projectA.path,
          sessionId: 'sess-write-1',
          operationIntent: 'update_project',
          approvalId: unapprovedJson.run.pendingApprovalId,
        }),
      });
      const replayJson = (await replayWrite.json()) as { run: { status: string } };
      expect(replayJson.run.status).toBe('WAITING_APPROVAL');

      // 10b. readOnly: true explícito SIEMPRE bloquea workspace_write incluso con proyecto válido y aprobación
      const wfRoBlocked = h.hub.workflows.upsertWorkflow({
        ownerUid: h.user1,
        name: 'RO Blocked WF',
        category: 'workspace',
        steps: [{ id: 'w1', label: 'No debe escribir', kind: 'workspace_write', params: { path: 'wf-ro-blocked.txt', content: 'SHOULD_NOT_EXIST' } }],
      });
      const roRes = await fetch(`${h.base}/workflows/${wfRoBlocked.id}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': h.user1 },
        body: JSON.stringify({
          projectId: h.projectA.projectId,
          projectPath: h.projectA.path,
          sessionId: 'sess-write-ro',
          operationIntent: 'update_project',
          readOnly: true,
        }),
      });
      const roJson = (await roRes.json()) as { ok: boolean; run: { status: string } };
      expect(roJson.ok).toBe(false);
      expect(roJson.run.status).toBe('FAILED');
      expect(fs.existsSync(path.join(h.projectA.path, 'wf-ro-blocked.txt'))).toBe(false);

      // B) POST /workflows/organize/propose & /organize/execute
      // Subdirectorio mezclado con projectId raíz debe rechazarse con 409 (validación estricta de identidad)
      const mismatchOrgRes = await fetch(`${h.base}/workflows/organize/propose`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': h.user1 },
        body: JSON.stringify({
          projectId: h.projectA.projectId,
          projectPath: path.join(h.projectA.path, 'downloads'),
          sessionId: 'sess-org-e2e',
          operationIntent: 'update_project',
        }),
      });
      expect(mismatchOrgRes.status).toBe(409);

      const propRes = await fetch(`${h.base}/workflows/organize/propose`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': h.user1 },
        body: JSON.stringify({
          projectId: h.projectA.projectId,
          projectPath: h.projectA.path,
          sessionId: 'sess-org-e2e',
          operationIntent: 'update_project',
        }),
      });
      expect(propRes.status).toBe(200);
      const propJson = (await propRes.json()) as {
        ok: boolean;
        proposal: {
          id: string;
          totalFilesScanned: number;
          moves: Array<{ sourceRelPath: string; targetRelPath: string }>;
        };
        approval: { id: string };
      };
      expect(propJson.ok).toBe(true);
      expect(propJson.proposal.totalFilesScanned).toBeGreaterThanOrEqual(1);
      expect(
        propJson.proposal.moves.some(
          (m) => m.sourceRelPath === 'factura_mayo.pdf' && m.targetRelPath === 'Facturas_Finanzas/factura_mayo.pdf'
        )
      ).toBe(true);

      // Sin aprobar -> 403 y archivo intacto
      const execNoApr = await fetch(`${h.base}/workflows/organize/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': h.user1 },
        body: JSON.stringify({
          proposalId: propJson.proposal.id,
          projectId: h.projectA.projectId,
          projectPath: h.projectA.path,
          sessionId: 'sess-org-e2e',
          operationIntent: 'update_project',
        }),
      });
      expect(execNoApr.status).toBe(403);
      expect(fs.existsSync(path.join(h.projectA.path, 'factura_mayo.pdf'))).toBe(true);

      // Aprobar y ejecutar con otra sesión -> 403
      h.hub.permissions.resolveApproval(propJson.approval.id, h.user1, 'approved', h.user1);
      const execWrongSess = await fetch(`${h.base}/workflows/organize/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': h.user1 },
        body: JSON.stringify({
          proposalId: propJson.proposal.id,
          approvalId: propJson.approval.id,
          projectId: h.projectA.projectId,
          projectPath: h.projectA.path,
          sessionId: 'sess-org-other',
          operationIntent: 'update_project',
        }),
      });
      expect(execWrongSess.status).toBe(403);
      expect(fs.existsSync(path.join(h.projectA.path, 'factura_mayo.pdf'))).toBe(true);

      // Aprobar y ejecutar con sesión/proyecto válidos -> 200 y archivo movido
      const execOk = await fetch(`${h.base}/workflows/organize/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': h.user1 },
        body: JSON.stringify({
          proposalId: propJson.proposal.id,
          approvalId: propJson.approval.id,
          projectId: h.projectA.projectId,
          projectPath: h.projectA.path,
          sessionId: 'sess-org-e2e',
          operationIntent: 'update_project',
        }),
      });
      expect(execOk.status).toBe(200);
      const execOkJson = (await execOk.json()) as { ok: boolean; status: string; moved: number };
      expect(execOkJson.ok).toBe(true);
      expect(execOkJson.status).toBe('COMPLETED');
      expect(execOkJson.moved).toBe(propJson.proposal.totalFilesScanned);
      expect(fs.existsSync(path.join(h.projectA.path, 'Facturas_Finanzas', 'factura_mayo.pdf'))).toBe(true);
      expect(fs.existsSync(path.join(h.projectA.path, 'factura_mayo.pdf'))).toBe(false);

      // Replay de la misma aprobación en organize/execute -> 403
      const execReplay = await fetch(`${h.base}/workflows/organize/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': h.user1 },
        body: JSON.stringify({
          proposalId: propJson.proposal.id,
          approvalId: propJson.approval.id,
          projectId: h.projectA.projectId,
          projectPath: h.projectA.path,
          sessionId: 'sess-org-e2e',
          operationIntent: 'update_project',
        }),
      });
      expect(execReplay.status).toBe(403);
    } finally {
      await h.close();
    }
  });
});
