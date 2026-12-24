import { Router } from 'express';
import { z } from 'zod';
import { redactSecrets } from '../cryptoVault.ts';
import type { AutonomousControlHub } from '../autonomous/autonomousControlHub.ts';
import { resolveOwnerUid } from '../security.ts';
import { parseWithSchema } from '../validation.ts';

const resourceProfileSchema = z.object({
  profile: z.enum(['LIGHT', 'BALANCED', 'ADVANCED']),
});

const approvalDecisionSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
});

const pointSchema = z.object({
  x: z.number().finite().min(0).max(16384),
  y: z.number().finite().min(0).max(16384),
});

const desktopActionSchema = z.object({
  action: z.enum([
    'probe',
    'list_windows',
    'focus_window',
    'screenshot',
    'clipboard_read',
    'clipboard_write',
    'type_text',
    'key_shortcut',
    'launch_app',
    'atspi_probe',
    'atspi_tree',
    'mouse_move',
    'click',
    'double_click',
    'right_click',
    'scroll',
    'drag',
    'verify_action',
  ]),
  target: z.string().max(160).optional(),
  text: z.string().max(2000).optional(),
  x: z.number().finite().min(0).max(16384).optional(),
  y: z.number().finite().min(0).max(16384).optional(),
  from: pointSchema.optional(),
  to: pointSchema.optional(),
  direction: z.enum(['up', 'down', 'left', 'right']).optional(),
  amount: z.number().int().min(1).max(20).optional(),
  coordinateSpace: z.enum(['logical', 'physical']).optional(),
  verifyVisual: z.boolean().optional(),
  actionId: z.string().max(100).optional(),
  approvalId: z.string().max(100).optional(),
});

const browserOpenSchema = z.object({
  url: z.string().trim().url('URL inválida.').max(1000),
  tabId: z.string().max(100).optional(),
  preferEngine: z.enum(['auto', 'http_dom', 'cdp_remote', 'firefox_webdriver']).optional(),
});

const browserActionSchema = z.object({
  tabId: z.string().max(100).optional(),
  action: z.enum([
    'navigate',
    'back',
    'forward',
    'reload',
    'click',
    'type',
    'select',
    'scroll',
    'wait',
    'submit_form',
    'screenshot',
    'get_dom',
  ]),
  url: z.string().max(1000).optional(),
  selector: z.string().max(300).optional(),
  text: z.string().max(2000).optional(),
  value: z.string().max(500).optional(),
  amount: z.number().int().min(50).max(2000).optional(),
  direction: z.enum(['up', 'down']).optional(),
  timeoutMs: z.number().int().min(500).max(20000).optional(),
  approvalId: z.string().max(100).optional(),
});

const browserEndpointsSchema = z.object({
  cdpEndpointUrl: z.string().max(300).optional(),
  firefoxWebDriverUrl: z.string().max(300).optional(),
});

const browserResearchSchema = z.object({
  query: z.string().trim().min(2).max(400),
  maxSources: z.number().int().min(1).max(5).optional(),
});

const browserPolicySchema = z.object({
  domain: z.string().trim().min(2).max(200),
  mode: z.enum(['ask', 'auto_read', 'blocked']),
});

const executeUniversalSchema = z.object({
  instruction: z.string().trim().min(1).max(4000),
  approvalId: z.string().max(100).optional(),
  maxSources: z.number().int().min(1).max(8).optional(),
  writeReportToWorkspace: z.boolean().optional(),
  projectId: z.string().max(160).optional(),
  projectPath: z.string().max(600).optional(),
  sessionId: z.string().max(160).optional(),
  operationIntent: z.enum(['new_project', 'update_project', 'unselected']).optional(),
  plannedProjectId: z.string().max(160).optional(),
  plannedSessionId: z.string().max(160).optional(),
});

const toolDispatchSchema = z.object({
  toolId: z.string().trim().min(2).max(160),
  args: z.record(z.string(), z.unknown()).optional(),
  taskId: z.string().max(120).optional(),
  parentTaskId: z.string().max(120).optional(),
  agentId: z.string().max(120).optional(),
  approvalId: z.string().max(120).optional(),
  readOnly: z.boolean().optional(),
  timeoutMs: z.number().int().min(500).max(120_000).optional(),
  projectId: z.string().max(160).optional(),
  projectPath: z.string().max(600).optional(),
  sessionId: z.string().max(160).optional(),
  operationIntent: z.enum(['new_project', 'update_project', 'unselected']).optional(),
});

const workflowStepSchema = z.object({
  id: z.string().max(64).optional(),
  label: z.string().trim().min(1).max(120),
  kind: z.enum([
    'browser_open',
    'browser_research',
    'workspace_list',
    'workspace_read',
    'workspace_write',
    'workspace_organize_scan',
    'computer_probe',
    'mcp_call',
    'approval_gate',
    'verify_file_exists',
    'note',
  ]),
  params: z.record(z.string(), z.unknown()).default({}),
  expectedPostcondition: z.string().max(200).optional(),
  retryable: z.boolean().optional(),
  dependsOn: z.array(z.string().max(64)).max(20).optional(),
  condition: z
    .object({
      previousStepId: z.string().max(64).optional(),
      outputContains: z.string().max(200).optional(),
    })
    .optional(),
  irreversible: z.boolean().optional(),
  idempotent: z.boolean().optional(),
  precondition: z.string().max(200).optional(),
  compensationHint: z.string().max(260).optional(),
});

const workflowUpsertSchema = z.object({
  id: z.string().max(100).optional(),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(500).optional(),
  category: z.enum(['automation', 'research', 'workspace', 'files', 'desktop', 'custom']).optional(),
  variables: z.record(z.string().max(64), z.string().max(500)).optional(),
  steps: z.array(workflowStepSchema).min(1).max(30),
  scheduleIntervalMinutes: z.number().int().min(5).max(1440).nullable().optional(),
  scheduleEnabled: z.boolean().optional(),
});

const customToolSchema = z.object({
  name: z.string().trim().min(2).max(100),
  category: z.enum(['dependency', 'compiler', 'incremental_build', 'webgl_3d', 'verification', 'custom']).default('custom'),
  description: z.string().trim().min(4).max(400),
});

const memoryUpsertSchema = z.object({
  id: z.string().max(100).optional(),
  projectId: z.string().max(120).optional(),
  canonicalProjectRoot: z.string().max(600).optional(),
  scope: z.enum(['project', 'user', 'global']).optional(),
  isGlobal: z.boolean().optional(),
  kind: z.enum(['procedure', 'error_solution', 'tool_metric', 'preference']),
  title: z.string().trim().min(2).max(180),
  summary: z.string().trim().min(2).max(1200),
  tags: z.array(z.string().max(40)).max(24).optional(),
  engine: z.string().max(40).optional(),
  toolName: z.string().max(80).optional(),
  procedureSteps: z.array(z.string().max(260)).max(30).optional(),
  verified: z.boolean().optional(),
  ttlMs: z.number().int().min(1000).max(365 * 24 * 60 * 60 * 1000).optional(),
});

export function createAutonomousRouter(hub: AutonomousControlHub): Router {
  const router = Router();

  // --- Dashboard & Control ---
  router.get('/dashboard', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    res.json({ ok: true, snapshot: hub.getDashboardSnapshot(ownerUid) });
  });

  router.post('/profile', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(resourceProfileSchema, req.body || {});
      const limits = hub.permissions.setResourceProfile(ownerUid, parsed.profile);
      res.json({ ok: true, profile: parsed.profile, limits });
    } catch (err) {
      res.status(400).json({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  router.post('/intent-preview', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const instruction = String((req.body as { instruction?: unknown })?.instruction || '');
    res.json({ ok: true, analysis: hub.analyzeAutonomousIntent(instruction, ownerUid) });
  });

  router.post('/execute', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(executeUniversalSchema, req.body || {});
      const result = await hub.executeUniversalInstruction(parsed.instruction, ownerUid, {
        approvalId: parsed.approvalId,
        maxSources: parsed.maxSources,
        writeReportToWorkspace: parsed.writeReportToWorkspace,
        projectId: parsed.projectId?.trim() || undefined,
        projectPath: parsed.projectPath?.trim() || undefined,
        sessionId: parsed.sessionId?.trim() || undefined,
        operationIntent: parsed.operationIntent,
        plannedProjectId: parsed.plannedProjectId?.trim() || undefined,
        plannedSessionId: parsed.plannedSessionId?.trim() || undefined,
      });
      res.status(result.status === 'WAITING_APPROVAL' ? 202 : result.ok ? 200 : 400).json(result);
    } catch (err) {
      const rawStatus =
        (err as { status?: unknown; statusCode?: unknown })?.status ??
        (err as { statusCode?: unknown })?.statusCode;
      const status = typeof rawStatus === 'number' ? rawStatus : 400;
      res.status(status).json({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  router.post('/stop', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const taskId = String((req.body as { taskId?: unknown })?.taskId || '').trim();
    if (taskId) {
      const stopped = hub.permissions.cancelTask(taskId, ownerUid);
      if (stopped) {
        const prevTask = hub.verifier.getTask(taskId, ownerUid);
        const updated = hub.verifier.updateTask(taskId, {
          status: 'CANCELLED',
          addAction: 'Cancelada mediante botón Detener.',
        });
        hub.emitEvent('task_update', ownerUid, {
          taskId,
          projectId: updated?.projectId || prevTask?.projectId,
          sessionId: updated?.sessionId || prevTask?.sessionId,
          executionId: updated?.executionId || prevTask?.executionId,
          runId: updated?.runId || prevTask?.runId,
          component: 'routes.stop',
          operation: 'cancel_task',
          previousState: prevTask?.unifiedState || 'RUNNING',
          currentState: updated?.unifiedState || 'CANCELLED',
          status: updated?.status || 'CANCELLED',
          verified: false,
          result: 'Cancelada explícitamente por el usuario.',
        });
      }
      res.json({ ok: true, stoppedCount: stopped ? 1 : 0 });
      return;
    }
    const stoppedCount = hub.permissions.cancelAllForOwner(ownerUid);
    res.json({ ok: true, stoppedCount });
  });

  // Real-time SSE progress stream (scoped to caller ownerUid)
  router.get('/events', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const writeEvent = (ev: { eventId: string; type: string; payload: Record<string, unknown>; timestamp: string }) => {
      res.write(`id: ${ev.eventId}\n`);
      res.write(`event: ${ev.type}\n`);
      res.write(`data: ${JSON.stringify(ev)}\n\n`);
    };

    const lastEventId = String(
      req.headers['last-event-id'] || req.query.lastEventId || ''
    ).trim();
    const sentIds = new Set<string>();

    writeEvent({
      eventId: `init-${Date.now()}`,
      type: 'heartbeat',
      payload: { connected: true, replayedFrom: lastEventId || undefined },
      timestamp: new Date().toISOString(),
    });

    if (lastEventId) {
      const missed = hub.replayEventsSince(ownerUid, lastEventId);
      for (const ev of missed) {
        if (sentIds.has(ev.eventId)) continue;
        sentIds.add(ev.eventId);
        writeEvent(ev);
      }
    }

    const unsubscribe = hub.subscribe((ev) => {
      if (ev.ownerUid !== ownerUid && ev.ownerUid !== '*') return;
      if (sentIds.has(ev.eventId)) return;
      sentIds.add(ev.eventId);
      if (sentIds.size > 400) {
        const first = sentIds.values().next().value;
        if (first) sentIds.delete(first);
      }
      writeEvent(ev);
    });

    const keepAlive = setInterval(() => {
      res.write(`: ping ${Date.now()}\n\n`);
    }, 20_000);
    keepAlive.unref?.();

    req.on('close', () => {
      clearInterval(keepAlive);
      unsubscribe();
      res.end();
    });
  });

  // External repositories audit matrix (honest status)
  router.get('/audit/repos', (_req, res) => {
    res.json({ ok: true, repos: hub.getExternalRepoAuditMatrix() });
  });

  // --- Permissions & Approvals ---
  const summarizeLinkedTask = (taskId: string | undefined, ownerUid: string) => {
    if (!taskId) return null;
    const t = hub.verifier.getTask(taskId, ownerUid);
    if (!t) return null;
    return {
      id: t.id,
      goal: t.goal,
      engine: t.engine,
      agentName: t.agentName,
      status: t.status,
      verified: t.verified,
      toolsUsed: t.toolsUsed,
      resultSummary: t.resultSummary,
      errors: t.errors,
      evidencesCount: t.evidences.length,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
    };
  };

  router.get('/approvals', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const status = String(req.query.status || '').trim() as
      | 'pending'
      | 'approved'
      | 'rejected'
      | 'expired'
      | '';
    const list = hub.permissions.listApprovals(ownerUid, status || undefined).map((apr) => ({
      ...apr,
      linkedTask: summarizeLinkedTask(apr.taskId, ownerUid),
    }));
    res.json({
      ok: true,
      approvals: list,
    });
  });

  router.get('/approvals/:id', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const approval = hub.permissions.getApproval(req.params.id, ownerUid);
    if (!approval) {
      res.status(404).json({ error: 'Solicitud de aprobación no encontrada.' });
      return;
    }
    res.json({
      ok: true,
      approval,
      linkedTask: summarizeLinkedTask(approval.taskId, ownerUid),
    });
  });

  router.post('/approvals/:id/resolve', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(approvalDecisionSchema, req.body || {});
      const approval = hub.permissions.resolveApproval(
        req.params.id,
        ownerUid,
        parsed.decision,
        ownerUid
      );

      // Update linked task state accurately WITHOUT auto-executing sensitive operations
      if (approval.taskId) {
        const linked = hub.verifier.getTask(approval.taskId, ownerUid);
        if (linked && (linked.status === 'WAITING_APPROVAL' || linked.status === 'PENDING')) {
          if (parsed.decision === 'rejected') {
            hub.verifier.updateTask(approval.taskId, {
              status: 'CANCELLED',
              addAction: `Aprobación rechazada explícitamente por el usuario (${approval.id}).`,
              addError: `Operación rechazada por el usuario (${approval.id}).`,
              resultSummary: `Cancelada: solicitud ${approval.id} rechazada por el usuario.`,
            });
          } else {
            hub.verifier.updateTask(approval.taskId, {
              addAction: `Aprobación explícita concedida (${approval.id}). Lista para ejecución autorizada de un solo uso.`,
              resultSummary: `Autorizada (${approval.id}); pendiente de ejecución explícita.`,
            });
          }
          hub.emitEvent('task_update', ownerUid, {
            taskId: approval.taskId,
            approvalId: approval.id,
            projectId: approval.projectId || linked.projectId,
            sessionId: linked.sessionId,
            executionId: linked.executionId,
            runId: linked.runId,
            component: 'routes.approvals',
            operation: 'approval_resolve',
            previousState: linked.unifiedState || 'WAITING_APPROVAL',
            currentState: parsed.decision === 'rejected' ? 'CANCELLED' : 'READY',
            status: parsed.decision === 'rejected' ? 'CANCELLED' : linked.status,
            decision: parsed.decision,
            verified: false,
            result:
              parsed.decision === 'rejected'
                ? 'Aprobación rechazada explícitamente.'
                : 'Aprobación concedida; pendiente de ejecución explícita.',
          });
        }
      }

      hub.verifier.recordActivity({
        ownerUid,
        taskId: approval.taskId,
        engine: 'permission',
        agentName: 'Permission Manager',
        action: `approval_${parsed.decision}`,
        status: parsed.decision === 'approved' ? 'COMPLETED' : 'CANCELLED',
        durationMs: 0,
        detail: `${approval.title} (${approval.riskLevel})`,
        evidenceCount: 0,
      });

      hub.verifier.recordAuditEvent({
        ownerUid,
        actor: ownerUid,
        taskId: approval.taskId,
        capability: `approval:${approval.category}`,
        decision: parsed.decision === 'approved' ? 'allowed' : 'denied',
        riskLevel: approval.riskLevel,
        payload: { approvalId: approval.id, target: approval.target, decision: parsed.decision },
      });

      hub.emitEvent('approval', ownerUid, {
        approval,
        decision: parsed.decision,
        taskId: approval.taskId,
      });

      res.json({
        ok: true,
        approval,
        linkedTask: summarizeLinkedTask(approval.taskId, ownerUid),
      });
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      const statusCode = /no encontrada/i.test(msg)
        ? 404
        : /ya fue resuelta|expirad/i.test(msg)
          ? 409
          : 400;
      res.status(statusCode).json({ error: msg });
    }
  });

  // --- Computer Use Engine ---
  router.get('/computer-use/probe', async (req, res) => {
    const force = String(req.query.force || '') === '1';
    const report = await hub.computerUse.probeEnvironment(force);
    res.json({ ok: true, report });
  });

  router.post('/computer-use/action', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(desktopActionSchema, req.body || {});
      const result = await hub.computerUse.executeAction(parsed, ownerUid);
      res.status(result.requiresApproval ? 403 : result.ok ? 200 : 400).json(result);
    } catch (err) {
      res.status(400).json({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  router.get('/computer-use/worker-status', async (_req, res) => {
    const status = await hub.linuxWorker.probe();
    res.json({ ok: true, worker: status });
  });

  router.post('/computer-use/worker-connect', async (req, res) => {
    try {
      const timeoutMs = Number((req.body as { timeoutMs?: unknown })?.timeoutMs || 8000);
      const status = await hub.linuxWorker.connect({
        timeoutMs: Number.isFinite(timeoutMs) ? Math.max(1000, Math.min(30_000, timeoutMs)) : 8000,
      });
      res.status(status.connected ? 200 : 503).json({ ok: status.connected, worker: status });
    } catch (err) {
      res.status(500).json({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  // --- Browser Automation Engine ---
  router.get('/browser/status', async (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const status = await hub.browser.getStatus(ownerUid);
    res.json({
      ok: true,
      status,
      tabs: hub.browser.listTabs(ownerUid),
      history: hub.browser.listHistory(ownerUid),
    });
  });

  router.post('/browser/open', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(browserOpenSchema, req.body || {});
      const tab = await hub.browser.openAndExtract({
        url: parsed.url,
        tabId: parsed.tabId,
        preferEngine: parsed.preferEngine,
        ownerUid,
      });
      res.json({ ok: true, tab, tabs: hub.browser.listTabs(ownerUid) });
    } catch (err) {
      res.status(400).json({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  router.post('/browser/action', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(browserActionSchema, req.body || {});
      const result = await hub.browser.performAction(parsed, ownerUid);
      res.status(result.requiresApproval ? 403 : result.ok ? 200 : 400).json({
        ...result,
        tabs: hub.browser.listTabs(ownerUid),
      });
    } catch (err) {
      res.status(400).json({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  router.post('/browser/endpoints', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(browserEndpointsSchema, req.body || {});
      hub.browser.configureEndpoints(parsed);
      const status = await hub.browser.getStatus(ownerUid);
      res.json({ ok: true, status });
    } catch (err) {
      res.status(400).json({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  router.delete('/browser/tabs/:tabId', async (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const removed = await hub.browser.closeTabAsync(req.params.tabId, ownerUid);
    res.json({ ok: removed, tabs: hub.browser.listTabs(ownerUid) });
  });

  router.post('/browser/research', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(browserResearchSchema, req.body || {});
      const report = await hub.browser.researchAndCompare({
        query: parsed.query,
        maxSources: parsed.maxSources,
        ownerUid,
      });
      res.json({ ok: true, report, tabs: hub.browser.listTabs(ownerUid) });
    } catch (err) {
      res.status(400).json({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  router.get('/browser/policy', (_req, res) => {
    res.json({ ok: true, policies: hub.browser.getSitePolicies() });
  });

  router.post('/browser/policy', (req, res) => {
    try {
      const parsed = parseWithSchema(browserPolicySchema, req.body || {});
      const policy = hub.browser.setSitePolicy(parsed.domain, parsed.mode);
      res.json({ ok: true, policy, policies: hub.browser.getSitePolicies() });
    } catch (err) {
      res.status(400).json({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  router.delete('/browser/policy/:domain', (req, res) => {
    const removed = hub.browser.removeSitePolicy(req.params.domain);
    res.json({ ok: removed, policies: hub.browser.getSitePolicies() });
  });

  // --- Workflows & File Organizer ---
  router.get('/workflows', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    res.json({
      ok: true,
      workflows: hub.workflows.listWorkflows(ownerUid),
      runs: hub.workflows.listRuns(ownerUid),
      recording: hub.workflows.getRecordingState(ownerUid),
    });
  });

  router.post('/workflows', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(workflowUpsertSchema, req.body || {});
      const normalizedSteps = parsed.steps.map((s, idx) => ({
        ...s,
        id: s.id?.trim() || `step-${idx + 1}`,
      }));
      const wf = hub.workflows.upsertWorkflow({ ...parsed, steps: normalizedSteps, ownerUid });
      res.json({ ok: true, workflow: wf, workflows: hub.workflows.listWorkflows(ownerUid) });
    } catch (err) {
      res.status(400).json({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  router.delete('/workflows/:id', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const removed = hub.workflows.deleteWorkflow(req.params.id, ownerUid);
    if (!removed) {
      res.status(404).json({ error: 'Flujo no encontrado.' });
      return;
    }
    res.json({ ok: true, workflows: hub.workflows.listWorkflows(ownerUid) });
  });

  router.get('/workflows/scheduler', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    res.json({ ok: true, scheduler: hub.workflows.getSchedulerStatus(ownerUid) });
  });

  router.post('/workflows/recover-overdue', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const autoExecuteSafe = (req.body as { autoExecuteSafe?: unknown })?.autoExecuteSafe !== false;
      const result = await hub.workflows.recoverOverdueWorkflows({ ownerUid, autoExecuteSafe });
      res.json({
        ok: true,
        ...result,
        scheduler: hub.workflows.getSchedulerStatus(ownerUid),
      });
    } catch (err) {
      res.status(400).json({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  router.get('/recovery-context', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const q = String(req.query.q || '').trim();
    const projectId = String(req.query.projectId || '').trim() || undefined;
    const projectPath = String(req.query.projectPath || '').trim() || undefined;
    res.json({
      ok: true,
      ...hub.findRecoveryContext(ownerUid, q, {
        projectId,
        projectPath,
      }),
    });
  });

  router.post('/workflows/:id/run', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const body = (req.body || {}) as {
        approvalId?: unknown;
        projectId?: unknown;
        projectPath?: unknown;
        sessionId?: unknown;
        operationIntent?: unknown;
        readOnly?: unknown;
      };
      const approvalId = String(body.approvalId || '').trim() || undefined;
      const projectId = typeof body.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : undefined;
      const projectPath = typeof body.projectPath === 'string' && body.projectPath.trim() ? body.projectPath.trim() : undefined;
      const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined;
      const operationIntent =
        body.operationIntent === 'new_project' || body.operationIntent === 'update_project' || body.operationIntent === 'unselected'
          ? body.operationIntent
          : undefined;
      const wf = hub.workflows.getWorkflow(req.params.id, ownerUid);
      const hasWriteSteps = Boolean(wf && wf.steps.some((s) => s.kind === 'workspace_write'));
      const executionContext = hub.createAutonomousExecutionContext({
        ownerUid,
        instruction: `workflow:${req.params.id}`,
        projectId,
        projectPath,
        sessionId,
        operationIntent,
        approvalId,
        requestedReadOnly: typeof body.readOnly === 'boolean' ? body.readOnly : undefined,
        allowExplicitWorkflowWrite: hasWriteSteps,
      });
      const run = await hub.workflows.runWorkflow(req.params.id, ownerUid, {
        approvalId,
        executionContext,
      });
      res.json({ ok: run.status !== 'FAILED', run });
    } catch (err) {
      const rawStatus =
        (err as { status?: unknown; statusCode?: unknown })?.status ??
        (err as { statusCode?: unknown })?.statusCode;
      const status = typeof rawStatus === 'number' ? rawStatus : 400;
      res.status(status).json({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  router.post('/workflows/runs/:runId/resume', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const body = (req.body || {}) as {
        approvalId?: unknown;
        projectId?: unknown;
        projectPath?: unknown;
        sessionId?: unknown;
        operationIntent?: unknown;
        readOnly?: unknown;
      };
      const approvalId = String(body.approvalId || '').trim() || undefined;
      const projectId = typeof body.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : undefined;
      const projectPath = typeof body.projectPath === 'string' && body.projectPath.trim() ? body.projectPath.trim() : undefined;
      const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined;
      const operationIntent =
        body.operationIntent === 'new_project' || body.operationIntent === 'update_project' || body.operationIntent === 'unselected'
          ? body.operationIntent
          : undefined;
      const prevRun = hub.workflows.listRuns(ownerUid, 200).find((r) => r.id === req.params.runId);
      const wf = prevRun ? hub.workflows.getWorkflow(prevRun.workflowId, ownerUid) : null;
      const hasWriteSteps = Boolean(wf && wf.steps.some((s) => s.kind === 'workspace_write'));
      const executionContext =
        projectId || projectPath || sessionId || operationIntent !== undefined || approvalId !== undefined
          ? hub.createAutonomousExecutionContext({
              ownerUid,
              instruction: `workflow_resume:${req.params.runId}`,
              projectId,
              projectPath,
              sessionId,
              operationIntent,
              approvalId,
              requestedReadOnly: typeof body.readOnly === 'boolean' ? body.readOnly : undefined,
              allowExplicitWorkflowWrite: hasWriteSteps,
            })
          : undefined;
      const run = await hub.workflows.resumeRun(req.params.runId, ownerUid, {
        approvalId,
        executionContext,
      });
      res.json({ ok: run.status !== 'FAILED', run });
    } catch (err) {
      const rawStatus =
        (err as { status?: unknown; statusCode?: unknown })?.status ??
        (err as { statusCode?: unknown })?.statusCode;
      const status = typeof rawStatus === 'number' ? rawStatus : 400;
      res.status(status).json({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  router.post('/workflows/record/start', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const name = String((req.body as { name?: unknown })?.name || 'Procedimiento grabado');
    res.json({ ok: true, ...hub.workflows.startRecording(ownerUid, name) });
  });

  router.post('/workflows/record/step', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const step = parseWithSchema(workflowStepSchema, req.body || {});
      const count = hub.workflows.recordStep(ownerUid, step);
      res.json({ ok: true, stepCount: count });
    } catch (err) {
      res.status(400).json({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  router.post('/workflows/record/stop', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const workflow = hub.workflows.stopRecordingAndSave(ownerUid);
      res.json({ ok: true, workflow });
    } catch (err) {
      res.status(400).json({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  router.post('/workflows/organize/propose', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const body = (req.body || {}) as {
        projectPath?: unknown;
        projectId?: unknown;
        sessionId?: unknown;
        operationIntent?: unknown;
      };
      const projectPath = typeof body.projectPath === 'string' && body.projectPath.trim() ? body.projectPath.trim() : undefined;
      const projectId = typeof body.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : undefined;
      const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined;
      const operationIntent =
        body.operationIntent === 'new_project' || body.operationIntent === 'update_project' || body.operationIntent === 'unselected'
          ? body.operationIntent
          : undefined;
      const executionContext = hub.createAutonomousExecutionContext({
        ownerUid,
        instruction: 'workflow:organize_propose',
        projectId,
        projectPath,
        sessionId,
        operationIntent,
      });
      const proposal = hub.workflows.proposeFileOrganization(
        projectPath || executionContext.canonicalProjectRoot || '',
        ownerUid,
        executionContext
      );
      const approval = hub.workflows.requestOrganizationApproval(proposal.id, ownerUid, executionContext);
      res.json({ ok: true, proposal, approval });
    } catch (err) {
      const rawStatus =
        (err as { status?: unknown; statusCode?: unknown })?.status ??
        (err as { statusCode?: unknown })?.statusCode;
      const status = typeof rawStatus === 'number' ? rawStatus : 400;
      res.status(status).json({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  router.post('/workflows/organize/execute', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const body = (req.body || {}) as {
        proposalId?: unknown;
        approvalId?: unknown;
        projectId?: unknown;
        projectPath?: unknown;
        sessionId?: unknown;
        operationIntent?: unknown;
      };
      const projectId = typeof body.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : undefined;
      const projectPath = typeof body.projectPath === 'string' && body.projectPath.trim() ? body.projectPath.trim() : undefined;
      const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined;
      const operationIntent =
        body.operationIntent === 'new_project' || body.operationIntent === 'update_project' || body.operationIntent === 'unselected'
          ? body.operationIntent
          : undefined;
      const executionContext = hub.createAutonomousExecutionContext({
        ownerUid,
        instruction: 'workflow:organize_execute',
        projectId,
        projectPath,
        sessionId,
        operationIntent,
        approvalId: body.approvalId ? String(body.approvalId) : undefined,
        allowExplicitWorkflowWrite: true,
      });
      const result = hub.workflows.executeFileOrganization(
        String(body.proposalId || ''),
        body.approvalId ? String(body.approvalId) : undefined,
        ownerUid,
        executionContext
      );
      res.json({ ok: result.status !== 'FAILED', ...result });
    } catch (err) {
      const rawStatus =
        (err as { status?: unknown; statusCode?: unknown })?.status ??
        (err as { statusCode?: unknown })?.statusCode;
      const status = typeof rawStatus === 'number' ? rawStatus : 403;
      res.status(status).json({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  // --- Tool Registry (Unified MCP + Capabilities + ACP Agents) ---
  router.get('/tools', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    res.json({
      ok: true,
      mcpServers: hub.mcpManager.listServers(ownerUid),
      mcpActivity: hub.mcpManager.listActivity(ownerUid, 30),
      capabilities: hub.toolRegistry?.list() || [],
      acpAgents: hub.acp.listAgentCapabilities(),
      acpCompatibility: hub.acp.getCompatibilityReport(),
      acpEnvelopes: hub.acp.listEnvelopes(),
      skills: hub.skillRegistry?.list() || [],
    });
  });

  router.get('/tools/universal', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const tools = hub.dispatcher.listTools(ownerUid);
    res.json({ ok: true, count: tools.length, tools });
  });

  router.get('/tools/readiness', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const toolId = String(req.query.toolId || '').trim() || undefined;
      const report = await hub.dispatcher.checkToolReadiness(ownerUid, toolId);
      res.json({ ok: true, ...report });
    } catch (err) {
      res.status(500).json({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  router.post('/tools/select', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const body = (req.body || {}) as {
        intent?: unknown;
        engines?: unknown;
        agentRole?: unknown;
        agentSpecialty?: unknown;
        allowedTools?: unknown;
        maxTools?: unknown;
        includeUnavailable?: unknown;
        readOnly?: unknown;
        taskId?: unknown;
      };
      const intent = String(body.intent || '').trim();
      if (!intent) {
        res.status(400).json({ error: 'intent requerido.' });
        return;
      }
      const taskId = typeof body.taskId === 'string' && body.taskId.trim() ? body.taskId.trim() : undefined;
      const linkedPolicy = taskId ? hub.verifier.getEffectivePolicy(taskId, ownerUid) : undefined;
      const inferredReadOnly =
        body.readOnly === undefined ? hub.analyzeAutonomousIntent(intent, ownerUid).isReadOnly === true : false;
      const effectiveReadOnly =
        body.readOnly === true || linkedPolicy?.isReadOnly === true || inferredReadOnly;
      const { selected, blockedTools } = hub.dispatcher.selectToolsWithPolicy({
        intent,
        ownerUid,
        engines: Array.isArray(body.engines) ? body.engines.map(String) : undefined,
        agentRole: typeof body.agentRole === 'string' ? body.agentRole : undefined,
        agentSpecialty: typeof body.agentSpecialty === 'string' ? body.agentSpecialty : undefined,
        allowedTools: Array.isArray(body.allowedTools) ? body.allowedTools.map(String) : undefined,
        maxTools: typeof body.maxTools === 'number' ? body.maxTools : undefined,
        includeUnavailable: body.includeUnavailable === true,
        readOnly: effectiveReadOnly,
      });
      res.json({ ok: true, count: selected.length, readOnly: effectiveReadOnly, selected, blockedTools });
    } catch (err) {
      res.status(400).json({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  router.post('/tools/dispatch', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(toolDispatchSchema, req.body || {});
      const executionContext = hub.createAutonomousExecutionContext({
        ownerUid,
        instruction: `dispatch:${parsed.toolId}`,
        projectId: parsed.projectId?.trim() || undefined,
        projectPath: parsed.projectPath?.trim() || undefined,
        sessionId: parsed.sessionId?.trim() || undefined,
        operationIntent: parsed.operationIntent,
        approvalId: parsed.approvalId,
        requestedReadOnly: parsed.readOnly,
      });
      const result = await hub.dispatcher.dispatchTool(
        {
          ...parsed,
          readOnly: parsed.readOnly === true || executionContext.readOnly,
          executionContext,
        },
        ownerUid
      );
      const statusCode =
        result.status === 'BLOCKED'
          ? 403
          : result.status === 'WAITING_APPROVAL'
            ? 202
            : result.status === 'UNAVAILABLE'
              ? 503
              : result.ok
                ? 200
                : 400;
      res.status(statusCode).json(result);
    } catch (err) {
      const rawStatus =
        (err as { status?: unknown; statusCode?: unknown })?.status ??
        (err as { statusCode?: unknown })?.statusCode;
      const status = typeof rawStatus === 'number' ? rawStatus : 400;
      res.status(status).json({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  router.get('/tools/executions', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const limit = Number(req.query.limit || 60);
    res.json({ ok: true, executions: hub.dispatcher.listExecutions(ownerUid, limit) });
  });

  router.get('/skills/lifecycle', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const limit = Number(req.query.limit || 40);
    res.json({ ok: true, runs: hub.skillEngine.listRecent(ownerUid, limit) });
  });

  router.get('/multiagent/runs', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const limit = Number(req.query.limit || 30);
    res.json({ ok: true, runs: hub.coordinator.listRecentRuns(ownerUid, limit) });
  });

  router.get('/acp/compatibility', (_req, res) => {
    res.json({ ok: true, compatibility: hub.acp.getCompatibilityReport() });
  });

  router.post('/acp/cancel', (req, res) => {
    const runId = String((req.body as { runId?: unknown })?.runId || '').trim();
    if (!runId) {
      res.status(400).json({ error: 'runId requerido.' });
      return;
    }
    const envelope = hub.acp.cancelRun(runId);
    res.json({ ok: true, envelope });
  });

  router.post('/tools/custom', (req, res) => {
    try {
      if (!hub.toolRegistry) {
        res.status(501).json({ error: 'Registro de capacidades no inicializado.' });
        return;
      }
      const parsed = parseWithSchema(customToolSchema, req.body || {});
      const cap = hub.toolRegistry.registerDynamicCapability({
        name: parsed.name,
        category: parsed.category,
        description: parsed.description,
        selfTestSummary: 'Registrada desde Autonomous Control Tool Registry (pendiente de autotest y ejecutor real).',
        verified: false,
      });
      res.json({ ok: true, capability: cap, capabilities: hub.toolRegistry.list() });
    } catch (err) {
      res.status(400).json({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  // --- Task Memory ---
  router.get('/memory', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const kind = String(req.query.kind || '').trim() as
      | 'procedure'
      | 'error_solution'
      | 'tool_metric'
      | 'preference'
      | '';
    const query = String(req.query.query || '').trim();
    const projectId = String(req.query.projectId || '').trim();
    const canonicalProjectRoot = String(req.query.canonicalProjectRoot || req.query.projectPath || '').trim();
    const includeExplicitGlobal =
      String(req.query.includeExplicitGlobal || '') === '1' ||
      String(req.query.includeExplicitGlobal || '') === 'true';
    const verifiedOnly = String(req.query.verifiedOnly || '') === '1' || String(req.query.verifiedOnly || '') === 'true';
    res.json({
      ok: true,
      entries: hub.taskMemory.list(ownerUid, {
        kind: kind || undefined,
        query: query || undefined,
        projectId: projectId || undefined,
        canonicalProjectRoot: canonicalProjectRoot || undefined,
        includeExplicitGlobal: includeExplicitGlobal || undefined,
        verifiedOnly: verifiedOnly || undefined,
      }),
      stats: hub.taskMemory.stats(ownerUid),
    });
  });

  router.post('/memory', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(memoryUpsertSchema, req.body || {});
      const entry = hub.taskMemory.upsert({ ...parsed, ownerUid });
      res.json({ ok: true, entry });
    } catch (err) {
      res.status(400).json({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  router.delete('/memory/:id', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const removed = hub.taskMemory.delete(req.params.id, ownerUid);
    if (!removed) {
      res.status(404).json({ error: 'Entrada de memoria no encontrada.' });
      return;
    }
    res.json({ ok: true });
  });

  // --- Tasks & Activity Logs ---
  router.get('/tasks', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const limit = Number(req.query.limit || 60);
    res.json({ ok: true, tasks: hub.verifier.listTasks(ownerUid, limit) });
  });

  router.get('/tasks/:taskId/receipt', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const receipt = hub.verifier.getReceipt(req.params.taskId, ownerUid);
    if (!receipt) {
      res.status(404).json({ error: 'Recibo de tarea no encontrado.' });
      return;
    }
    res.json({ ok: true, receipt });
  });

  router.get('/audit-events', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const limit = Number(req.query.limit || 100);
    res.json({ ok: true, events: hub.verifier.listAuditEvents(ownerUid, limit) });
  });

  router.get('/activity', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const limit = Number(req.query.limit || 80);
    const engine = String(req.query.engine || '').trim().toLowerCase();
    const status = String(req.query.status || '').trim().toUpperCase();
    const agent = String(req.query.agent || '').trim().toLowerCase();
    const q = String(req.query.q || '').trim().toLowerCase();
    let list = hub.verifier.listActivity(ownerUid, Math.min(200, Math.max(limit, 80)));
    if (engine) list = list.filter((a) => a.engine.toLowerCase() === engine);
    if (status) list = list.filter((a) => a.status.toUpperCase() === status);
    if (agent) list = list.filter((a) => a.agentName.toLowerCase().includes(agent));
    if (q) {
      list = list.filter((a) =>
        `${a.action} ${a.detail} ${a.agentName} ${a.toolName || ''}`.toLowerCase().includes(q)
      );
    }
    res.json({ ok: true, activity: list.slice(0, Math.max(1, Math.min(200, limit))) });
  });

  const budgetConfigSchema = z.object({
    mode: z.enum(['ECONOMY', 'BALANCED', 'QUALITY', 'CUSTOM']),
    projectId: z.string().max(160).optional(),
    customLimits: z
      .object({
        maxAgentTokens: z.number().int().min(256).max(200_000).optional(),
        maxAgentCalls: z.number().int().min(1).max(80).optional(),
        maxExecutionTokens: z.number().int().min(256).max(500_000).optional(),
        maxExecutionCalls: z.number().int().min(1).max(160).optional(),
        maxTaskTokens: z.number().int().min(256).max(800_000).optional(),
        maxTaskCalls: z.number().int().min(1).max(250).optional(),
        maxWorkflowTokens: z.number().int().min(256).max(1_500_000).optional(),
        maxWorkflowCalls: z.number().int().min(1).max(400).optional(),
        maxSessionTokens: z.number().int().min(256).max(3_000_000).optional(),
        maxSessionCalls: z.number().int().min(1).max(800).optional(),
        maxProjectTokens: z.number().int().min(256).max(10_000_000).optional(),
        maxProjectCalls: z.number().int().min(1).max(2_500).optional(),
        maxDurationSec: z.number().int().min(5).max(600).optional(),
        preferFreeProviders: z.boolean().optional(),
        allowSecondaryAgents: z.boolean().optional(),
      })
      .optional(),
  });

  router.get('/budgets', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const projectId = typeof req.query.projectId === 'string' && req.query.projectId.trim() ? req.query.projectId.trim() : undefined;
    const sessionId = typeof req.query.sessionId === 'string' && req.query.sessionId.trim() ? req.query.sessionId.trim() : undefined;
    const executionId = typeof req.query.executionId === 'string' && req.query.executionId.trim() ? req.query.executionId.trim() : undefined;
    const taskId = typeof req.query.taskId === 'string' && req.query.taskId.trim() ? req.query.taskId.trim() : undefined;
    const workflowId = typeof req.query.workflowId === 'string' && req.query.workflowId.trim() ? req.query.workflowId.trim() : undefined;
    const snapshot = hub.budgets.getSummarySnapshot({
      ownerUid,
      projectId,
      sessionId,
      executionId,
      taskId,
      workflowId,
    });
    res.json({ ok: true, budget: snapshot });
  });

  router.put('/budgets/config', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(budgetConfigSchema, req.body || {});
      const cfg = hub.budgets.setMode(ownerUid, parsed.mode, parsed.customLimits, parsed.projectId);
      const snapshot = hub.budgets.getSummarySnapshot({ ownerUid, projectId: parsed.projectId });
      res.json({ ok: true, config: cfg, budget: snapshot });
    } catch (err) {
      res.status(400).json({ error: redactSecrets(err instanceof Error ? err.message : String(err)) });
    }
  });

  router.post('/budgets/reset-stop', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const body = (req.body || {}) as { scopeKey?: unknown; projectId?: unknown };
    const scopeKey = typeof body.scopeKey === 'string' && body.scopeKey.trim() ? body.scopeKey.trim() : undefined;
    const projectId = typeof body.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : undefined;
    const cleared = hub.budgets.clearStop(ownerUid, scopeKey, projectId);
    res.json({ ok: true, cleared });
  });

  return router;
}
