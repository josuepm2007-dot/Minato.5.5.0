import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from '../cryptoVault.ts';
import type { McpClientManager } from '../mcp/client.ts';
import type { WorkspaceManager } from '../workspace.ts';
import type { BrowserAutomationEngine } from './browserAutomationEngine.ts';
import type { ComputerUseEngine } from './computerUseEngine.ts';
import type { ErrorRecoveryEngine } from './errorRecovery.ts';
import { computeFileSha256Safe, type ExecutionVerifier } from './executionVerifier.ts';
import {
  validateAutonomousExecutionContext,
  validateNoContextOverrideArgs,
  type AutonomousPermissionManager,
} from './permissionManager.ts';
import {
  extractIdentityFromContext,
  recoverInterruptedPipelineState,
  verifyContextIdentityContinuity,
} from './pipelineSemantics.ts';
import type { AgentBudgetManager } from './agentBudgetManager.ts';
import type { TaskMemoryStore } from './taskMemory.ts';
import type {
  AutonomousExecutionContext,
  AutonomousTaskStatus,
  FileOrganizationProposal,
  WorkflowDefinition,
  WorkflowRunRecord,
  WorkflowStep,
} from './types.ts';

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomUUID().slice(0, 6)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tmp, filePath);
}

const FILE_CATEGORY_RULES: Array<{ category: string; exts: string[]; keywords?: RegExp }> = [
  { category: 'Facturas_Finanzas', exts: ['.pdf', '.csv', '.xlsx'], keywords: /(factura|invoice|recibo|receipt|pago|presupuesto|balance)/i },
  { category: 'Contratos_Legal', exts: ['.pdf', '.docx', '.doc'], keywords: /(contrato|contract|acuerdo|legal|politica|nda)/i },
  { category: 'Educacion_Guias', exts: ['.pdf', '.epub', '.md'], keywords: /(curso|guia|manual|tutorial|libro|apunte|python|javascript)/i },
  { category: 'Documentos_PDF', exts: ['.pdf'] },
  { category: 'Imagenes_Media', exts: ['.png', '.jpg', '.jpeg', '.webp', '.svg', '.gif', '.mp4', '.mp3'] },
  { category: 'Codigo_Proyectos', exts: ['.ts', '.tsx', '.js', '.jsx', '.py', '.json', '.html', '.css'] },
  { category: 'Archivos_Comprimidos', exts: ['.zip', '.tar', '.gz', '.7z', '.rar'] },
  { category: 'Otros_Documentos', exts: ['.txt', '.md', '.docx', '.doc', '.odt'] },
];

function classifyFileCategory(fileName: string): { category: string; reason: string } {
  const lower = fileName.toLowerCase();
  const ext = path.extname(lower);
  for (const rule of FILE_CATEGORY_RULES) {
    if (rule.keywords && rule.exts.includes(ext) && rule.keywords.test(lower)) {
      return { category: rule.category, reason: `Coincide con palabra clave y extensión ${ext}` };
    }
  }
  for (const rule of FILE_CATEGORY_RULES) {
    if (!rule.keywords && rule.exts.includes(ext)) {
      return { category: rule.category, reason: `Clasificado por extensión ${ext}` };
    }
  }
  return { category: 'General', reason: 'Sin categoría específica detectada' };
}

export class WorkflowEngine {
  private readonly persistPath?: string;
  private readonly permissions: AutonomousPermissionManager;
  private readonly verifier: ExecutionVerifier;
  private readonly recovery: ErrorRecoveryEngine;
  private readonly taskMemory: TaskMemoryStore;
  private readonly browser: BrowserAutomationEngine;
  private readonly computerUse: ComputerUseEngine;
  private readonly workspace: WorkspaceManager;
  private readonly mcpManager: McpClientManager;
  private readonly budgetManager?: AgentBudgetManager;

  private workflows = new Map<string, WorkflowDefinition>();
  private runs = new Map<string, WorkflowRunRecord>();
  private proposals = new Map<string, FileOrganizationProposal>();
  private recordingSessions = new Map<string, { ownerUid: string; name: string; steps: WorkflowStep[]; startedAt: string }>();
  private scheduleTimers = new Map<string, ReturnType<typeof setInterval>>();
  private recoveredOverdueWorkflowIds = new Set<string>();
  private pendingApprovalWorkflowIds = new Set<string>();
  private recoveredExecutedCount = 0;
  private activeScheduledSlots = new Set<string>();

  constructor(options: {
    dataDir?: string;
    permissions: AutonomousPermissionManager;
    verifier: ExecutionVerifier;
    recovery: ErrorRecoveryEngine;
    taskMemory: TaskMemoryStore;
    browser: BrowserAutomationEngine;
    computerUse: ComputerUseEngine;
    workspace: WorkspaceManager;
    mcpManager: McpClientManager;
    budgetManager?: AgentBudgetManager;
    autoRestoreSchedules?: boolean;
  }) {
    this.permissions = options.permissions;
    this.verifier = options.verifier;
    this.recovery = options.recovery;
    this.taskMemory = options.taskMemory;
    this.browser = options.browser;
    this.computerUse = options.computerUse;
    this.workspace = options.workspace;
    this.mcpManager = options.mcpManager;
    this.budgetManager = options.budgetManager;

    if (options.dataDir) {
      this.persistPath = path.join(options.dataDir, 'autonomous-workflows.json');
      this.loadFromDisk();
      if (options.autoRestoreSchedules !== false) {
        this.restoreSchedulesAfterRestart();
      }
    }
  }

  private loadFromDisk(): void {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.persistPath, 'utf-8')) as {
        workflows?: WorkflowDefinition[];
        runs?: WorkflowRunRecord[];
      };
      if (Array.isArray(raw.workflows)) {
        for (const wf of raw.workflows) {
          if (wf?.id) this.workflows.set(wf.id, wf);
        }
      }
      if (Array.isArray(raw.runs)) {
        for (const r of raw.runs) {
          if (!r?.id) continue;
          // Recover any run left RUNNING during a previous crash/restart honestly with its checkpoint intact
          if (r.status === 'RUNNING') {
            const hasPartialProgress =
              (Array.isArray(r.stepResults) && r.stepResults.some((sr) => sr.status === 'COMPLETED')) ||
              Boolean(r.checkpoint?.completedStepIds?.length);
            const recoveredStatus = recoverInterruptedPipelineState(r.status, hasPartialProgress);
            this.runs.set(r.id, {
              ...r,
              status: recoveredStatus,
              finishedAt: new Date().toISOString(),
            });
          } else {
            this.runs.set(r.id, r);
          }
        }
      }
    } catch {
      // Ignore corrupt store
    }
  }

  restoreSchedulesAfterRestart(nowMs = Date.now()): { restored: number; overdue: string[] } {
    let restored = 0;
    const overdue: string[] = [];
    for (const wf of this.workflows.values()) {
      if (!wf.scheduleEnabled || !wf.scheduleIntervalMinutes || wf.scheduleIntervalMinutes < 5) {
        continue;
      }
      if (wf.nextRunAt && Date.parse(wf.nextRunAt) <= nowMs) {
        const slot = `${wf.id}:${wf.nextRunAt}`;
        if (wf.lastScheduledSlot !== slot) {
          this.recoveredOverdueWorkflowIds.add(wf.id);
          overdue.push(wf.id);
        }
      } else if (!wf.nextRunAt) {
        wf.nextRunAt = new Date(nowMs + wf.scheduleIntervalMinutes * 60_000).toISOString();
      }
      this.syncScheduleTimer(wf);
      restored += 1;
    }
    if (restored > 0) this.saveToDisk();
    return { restored, overdue };
  }

  private isWorkflowApprovalGated(wf: WorkflowDefinition): boolean {
    return wf.steps.some(
      (s) =>
        s.kind === 'approval_gate' ||
        s.kind === 'workspace_write' ||
        s.kind === 'mcp_call' ||
        Boolean(s.irreversible)
    );
  }

  async recoverOverdueWorkflows(options?: {
    ownerUid?: string;
    autoExecuteSafe?: boolean;
  }): Promise<{ executed: string[]; awaitingApproval: string[]; skipped: string[] }> {
    const ownerFilter = options?.ownerUid?.trim();
    const autoExecuteSafe = options?.autoExecuteSafe !== false;
    const executed: string[] = [];
    const awaitingApproval: string[] = [];
    const skipped: string[] = [];
    const nowMs = Date.now();

    for (const wfId of Array.from(this.recoveredOverdueWorkflowIds)) {
      const wf = this.workflows.get(wfId);
      if (!wf) {
        this.recoveredOverdueWorkflowIds.delete(wfId);
        this.pendingApprovalWorkflowIds.delete(wfId);
        continue;
      }
      if (ownerFilter && wf.ownerUid !== ownerFilter) continue;

      const slot = `sched:${wf.id}:${wf.nextRunAt || 'overdue'}`;
      if (wf.lastScheduledSlot === slot || this.activeScheduledSlots.has(slot)) {
        this.recoveredOverdueWorkflowIds.delete(wf.id);
        skipped.push(wf.id);
        continue;
      }

      if (this.isWorkflowApprovalGated(wf) || !autoExecuteSafe) {
        if (!this.pendingApprovalWorkflowIds.has(wf.id)) {
          this.permissions.requestApproval({
            ownerUid: wf.ownerUid,
            category: 'workflow_run',
            title: `Aprobar recuperación de flujo vencido: ${wf.name}`,
            description: `El flujo programado "${wf.name}" quedó vencido tras el reinicio y contiene pasos controlados o mutables.`,
            target: wf.id,
            payloadSummary: {
              workflowId: wf.id,
              slot,
              steps: wf.steps.map((s) => `${s.label} (${s.kind})`),
            },
          });
          this.pendingApprovalWorkflowIds.add(wf.id);
        }
        awaitingApproval.push(wf.id);
        continue;
      }

      this.activeScheduledSlots.add(slot);
      try {
        const intervalMin = Math.max(5, Math.min(1440, wf.scheduleIntervalMinutes || 60));
        wf.lastScheduledSlot = slot;
        wf.nextRunAt = new Date(nowMs + intervalMin * 60_000).toISOString();
        this.recoveredOverdueWorkflowIds.delete(wf.id);
        this.pendingApprovalWorkflowIds.delete(wf.id);
        this.saveToDisk();
        await this.runWorkflow(wf.id, wf.ownerUid, { idempotencyKey: slot });
        this.recoveredExecutedCount += 1;
        executed.push(wf.id);
      } catch {
        skipped.push(wf.id);
      } finally {
        this.activeScheduledSlots.delete(slot);
      }
    }

    return { executed, awaitingApproval, skipped };
  }

  getSchedulerStatus(ownerUid = 'local'): {
    scheduledActive: number;
    recoveredOverdueCount: number;
    recoveredExecutedCount: number;
    pendingApprovalCount: number;
    overdueWorkflowIds: string[];
    schedules: Array<{
      id: string;
      name: string;
      intervalMinutes: number;
      nextRunAt: string | null;
      overdue: boolean;
      awaitingApproval: boolean;
    }>;
  } {
    const mine = this.listWorkflows(ownerUid).filter(
      (w) => w.scheduleEnabled && w.scheduleIntervalMinutes && w.scheduleIntervalMinutes >= 5
    );
    const overdueIds = mine
      .filter((w) => this.recoveredOverdueWorkflowIds.has(w.id))
      .map((w) => w.id);
    const pendingApprovalIds = mine
      .filter((w) => this.pendingApprovalWorkflowIds.has(w.id))
      .map((w) => w.id);
    return {
      scheduledActive: mine.length,
      recoveredOverdueCount: overdueIds.length,
      recoveredExecutedCount: this.recoveredExecutedCount,
      pendingApprovalCount: pendingApprovalIds.length,
      overdueWorkflowIds: overdueIds,
      schedules: mine.map((w) => ({
        id: w.id,
        name: w.name,
        intervalMinutes: w.scheduleIntervalMinutes!,
        nextRunAt: w.nextRunAt || null,
        overdue: this.recoveredOverdueWorkflowIds.has(w.id),
        awaitingApproval: this.pendingApprovalWorkflowIds.has(w.id),
      })),
    };
  }

  private saveToDisk(): void {
    if (!this.persistPath) return;
    try {
      writeJsonAtomic(this.persistPath, {
        workflows: Array.from(this.workflows.values()),
        runs: Array.from(this.runs.values())
          .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
          .slice(0, 120),
      });
    } catch {
      // Non-fatal
    }
  }

  listWorkflows(ownerUid = 'local'): WorkflowDefinition[] {
    return Array.from(this.workflows.values())
      .filter((w) => w.ownerUid === ownerUid)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  getWorkflow(id: string, ownerUid = 'local'): WorkflowDefinition | null {
    const wf = this.workflows.get(id);
    if (!wf || wf.ownerUid !== ownerUid) return null;
    return wf;
  }

  upsertWorkflow(input: {
    id?: string;
    ownerUid?: string;
    name: string;
    description?: string;
    category?: WorkflowDefinition['category'];
    steps: WorkflowStep[];
    variables?: Record<string, string>;
    scheduleIntervalMinutes?: number | null;
    scheduleEnabled?: boolean;
  }): WorkflowDefinition {
    const ownerUid = input.ownerUid?.trim() || 'local';
    const existing = input.id ? this.workflows.get(input.id) : undefined;
    if (existing && existing.ownerUid !== ownerUid) {
      throw new Error('No autorizado para modificar este flujo.');
    }
    const now = new Date().toISOString();
    const id = existing?.id || input.id?.trim() || `wf-${crypto.randomUUID().slice(0, 8)}`;
    const intervalMin = input.scheduleIntervalMinutes ?? existing?.scheduleIntervalMinutes ?? null;
    const schedEnabled = Boolean(input.scheduleEnabled ?? existing?.scheduleEnabled ?? false);
    const nextRunAt =
      schedEnabled && intervalMin && intervalMin >= 5
        ? new Date(Date.now() + Math.max(5, Math.min(1440, intervalMin)) * 60_000).toISOString()
        : null;
    const nextVersion = existing ? (existing.version ?? 1) + 1 : 1;
    const wf: WorkflowDefinition = {
      id,
      ownerUid,
      version: nextVersion,
      name: input.name.trim().slice(0, 120),
      description: (input.description || '').trim().slice(0, 500),
      category: input.category || existing?.category || 'automation',
      variables: input.variables ?? existing?.variables,
      steps: input.steps.map((s, idx) => ({
        ...s,
        id: s.id?.trim() || `step-${idx + 1}`,
        label: s.label.trim().slice(0, 120),
        params: this.scrubValueSecrets(s.params) as Record<string, unknown>,
      })),
      scheduleIntervalMinutes: intervalMin,
      scheduleEnabled: schedEnabled,
      nextRunAt,
      lastScheduledSlot: existing?.lastScheduledSlot ?? null,
      lastRunAt: existing?.lastRunAt,
      lastStatus: existing?.lastStatus,
      runCount: existing?.runCount ?? 0,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    this.workflows.set(id, wf);
    this.recoveredOverdueWorkflowIds.delete(id);
    this.syncScheduleTimer(wf);
    this.saveToDisk();

    this.taskMemory.upsert({
      ownerUid,
      scope: 'user',
      kind: 'procedure',
      title: `Workflow: ${wf.name}`,
      summary: wf.description || `Flujo de ${wf.steps.length} paso(s).`,
      engine: 'workflow',
      tags: ['workflow', wf.category],
      procedureSteps: wf.steps.map((s) => `${s.label} (${s.kind})`),
      verified: wf.lastStatus === 'COMPLETED',
    });

    return wf;
  }

  deleteWorkflow(id: string, ownerUid = 'local'): boolean {
    const wf = this.workflows.get(id);
    if (!wf || wf.ownerUid !== ownerUid) return false;
    this.clearScheduleTimer(id);
    this.workflows.delete(id);
    this.saveToDisk();
    return true;
  }

  private clearScheduleTimer(workflowId: string): void {
    const timer = this.scheduleTimers.get(workflowId);
    if (timer) {
      clearInterval(timer);
      this.scheduleTimers.delete(workflowId);
    }
  }

  private syncScheduleTimer(wf: WorkflowDefinition): void {
    this.clearScheduleTimer(wf.id);
    if (!wf.scheduleEnabled || !wf.scheduleIntervalMinutes || wf.scheduleIntervalMinutes < 5) {
      return;
    }
    const intervalMin = Math.max(5, Math.min(1440, wf.scheduleIntervalMinutes));
    const intervalMs = intervalMin * 60_000;
    const timer = setInterval(() => {
      const slot = `${wf.id}:${new Date(Math.floor(Date.now() / intervalMs) * intervalMs).toISOString()}`;
      if (this.activeScheduledSlots.has(slot) || wf.lastScheduledSlot === slot) return;
      this.activeScheduledSlots.add(slot);
      wf.lastScheduledSlot = slot;
      wf.nextRunAt = new Date(Date.now() + intervalMs).toISOString();
      this.recoveredOverdueWorkflowIds.delete(wf.id);
      this.saveToDisk();
      this.runWorkflow(wf.id, wf.ownerUid, { idempotencyKey: slot })
        .catch(() => {})
        .finally(() => {
          this.activeScheduledSlots.delete(slot);
        });
    }, intervalMs);
    timer.unref();
    this.scheduleTimers.set(wf.id, timer);
  }

  shutdown(): void {
    for (const timer of this.scheduleTimers.values()) {
      clearInterval(timer);
    }
    this.scheduleTimers.clear();
    this.activeScheduledSlots.clear();
  }

  listRuns(ownerUid = 'local', limit = 40): WorkflowRunRecord[] {
    return Array.from(this.runs.values())
      .filter((r) => r.ownerUid === ownerUid)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, Math.max(1, Math.min(120, limit)));
  }

  // --- Action Recorder ---
  startRecording(ownerUid = 'local', name: string): { recording: boolean; name: string; startedAt: string } {
    const startedAt = new Date().toISOString();
    this.recordingSessions.set(ownerUid, { ownerUid, name: name.trim() || 'Flujo grabado', steps: [], startedAt });
    return { recording: true, name, startedAt };
  }

  private scrubValueSecrets(value: unknown): unknown {
    if (typeof value === 'string') return redactSecrets(value);
    if (Array.isArray(value)) return value.map((item) => this.scrubValueSecrets(item));
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (/^(api[-_]?key|token|secret|password|authorization|cookie|bearer)$/i.test(k)) {
          out[k] = '[REDACTED]';
        } else {
          out[k] = this.scrubValueSecrets(v);
        }
      }
      return out;
    }
    return value;
  }

  private interpolateParams(
    params: Record<string, unknown>,
    variables: Record<string, string>
  ): Record<string, unknown> {
    if (Object.keys(variables).length === 0) return params;
    const replaceStr = (s: string) =>
      s.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_m, key: string) =>
        Object.prototype.hasOwnProperty.call(variables, key) ? variables[key] : `{{${key}}}`
      );
    const walk = (val: unknown): unknown => {
      if (typeof val === 'string') return replaceStr(val);
      if (Array.isArray(val)) return val.map(walk);
      if (val && typeof val === 'object') {
        const res: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          res[k] = walk(v);
        }
        return res;
      }
      return val;
    };
    return walk(params) as Record<string, unknown>;
  }

  recordStep(ownerUid = 'local', step: Omit<WorkflowStep, 'id'>): number {
    const sess = this.recordingSessions.get(ownerUid);
    if (!sess) throw new Error('No hay sesión de grabación activa.');
    sess.steps.push({
      ...step,
      label: redactSecrets(step.label),
      params: this.scrubValueSecrets(step.params) as Record<string, unknown>,
      id: `rec-${sess.steps.length + 1}`,
    });
    return sess.steps.length;
  }

  stopRecordingAndSave(ownerUid = 'local'): WorkflowDefinition {
    const sess = this.recordingSessions.get(ownerUid);
    if (!sess) throw new Error('No hay sesión de grabación activa.');
    this.recordingSessions.delete(ownerUid);
    if (sess.steps.length === 0) {
      throw new Error('No se registraron acciones durante la grabación.');
    }
    return this.upsertWorkflow({
      ownerUid,
      name: sess.name,
      description: `Procedimiento creado mediante grabadora (${sess.steps.length} paso(s)).`,
      category: 'automation',
      steps: sess.steps,
    });
  }

  getRecordingState(ownerUid = 'local') {
    const sess = this.recordingSessions.get(ownerUid);
    return sess
      ? { recording: true, name: sess.name, stepCount: sess.steps.length, startedAt: sess.startedAt }
      : { recording: false, stepCount: 0 };
  }

  // --- Real Project-Isolated File Organization Analyzer & Approved Executor ---
  proposeFileOrganization(
    projectPath: string,
    ownerUid = 'local',
    executionContext?: Readonly<AutonomousExecutionContext>
  ): FileOrganizationProposal {
    const ctxCheck = validateAutonomousExecutionContext(executionContext, {
      requireProject: true,
      expectedOwnerUid: ownerUid,
      requireCanonicalRootExists: true,
    });
    if (!ctxCheck.valid) {
      throw new Error(`Operación bloqueada en WorkflowEngine: ${ctxCheck.reason}`);
    }
    const ctx = ctxCheck.context;
    if (!ctx.permissions.authorizedRead) {
      throw new Error('Operación bloqueada: el contexto no autoriza lectura del proyecto.');
    }
    const resolvedDir = this.permissions.assertPathWithinRoot(
      projectPath || ctx.canonicalProjectRoot,
      ctx.canonicalProjectRoot
    );
    if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
      throw new Error('El directorio seleccionado no existe dentro del proyecto autorizado.');
    }

    const entries = fs.readdirSync(resolvedDir, { withFileTypes: true });
    const moves: FileOrganizationProposal['moves'] = [];
    const categories: Record<string, number> = {};

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (entry.name.startsWith('.') || entry.name === 'package.json' || entry.name === 'package-lock.json') {
        continue;
      }
      const absFile = path.join(resolvedDir, entry.name);
      const stat = fs.statSync(absFile);
      const { category, reason } = classifyFileCategory(entry.name);
      const targetRelPath = `${category}/${entry.name}`;
      moves.push({
        sourceRelPath: entry.name,
        targetRelPath,
        category,
        sizeBytes: stat.size,
        reason,
      });
      categories[category] = (categories[category] || 0) + 1;
    }

    const proposal: FileOrganizationProposal = {
      id: `org-${crypto.randomUUID().slice(0, 8)}`,
      ownerUid,
      projectId: ctx.projectId,
      canonicalProjectRoot: ctx.canonicalProjectRoot,
      sessionId: ctx.sessionId,
      projectPath: resolvedDir,
      totalFilesScanned: moves.length,
      moves,
      categories,
      createdAt: new Date().toISOString(),
    };
    this.proposals.set(proposal.id, proposal);
    return proposal;
  }

  requestOrganizationApproval(
    proposalId: string,
    ownerUid = 'local',
    executionContext?: Readonly<AutonomousExecutionContext>
  ) {
    const prop = this.proposals.get(proposalId);
    if (!prop || prop.ownerUid !== ownerUid) throw new Error('Propuesta de organización no encontrada.');
    if (executionContext) {
      const ctxCheck = validateAutonomousExecutionContext(executionContext, {
        requireProject: true,
        expectedOwnerUid: ownerUid,
        expectedProjectId: prop.projectId,
        expectedCanonicalProjectRoot: prop.canonicalProjectRoot,
      });
      if (!ctxCheck.valid) {
        throw new Error(`Operación bloqueada: ${ctxCheck.reason}`);
      }
    }
    return this.permissions.requestApproval({
      ownerUid,
      projectId: prop.projectId || executionContext?.projectId || undefined,
      projectPath: prop.projectPath,
      canonicalProjectRoot: prop.canonicalProjectRoot || executionContext?.canonicalProjectRoot || undefined,
      sessionId: prop.sessionId || executionContext?.sessionId || undefined,
      operationIntent: executionContext?.operationIntent,
      category: 'file_move',
      title: `Aprobar organización de ${prop.totalFilesScanned} archivo(s)`,
      description: `Moverá ${prop.totalFilesScanned} archivo(s) a ${Object.keys(prop.categories).length} categoría(s) dentro del proyecto autorizado.`,
      target: prop.projectPath,
      payloadSummary: {
        proposalId,
        projectId: prop.projectId,
        canonicalProjectRoot: prop.canonicalProjectRoot,
        sessionId: prop.sessionId,
        categories: prop.categories,
        moveCount: prop.moves.length,
      },
    });
  }

  executeFileOrganization(
    proposalId: string,
    approvalId: string | undefined,
    ownerUid = 'local',
    executionContext?: Readonly<AutonomousExecutionContext>
  ): { status: AutonomousTaskStatus; moved: number; failed: number; taskId: string } {
    const prop = this.proposals.get(proposalId);
    if (!prop || prop.ownerUid !== ownerUid) throw new Error('Propuesta de organización no encontrada.');
    const ctxCheck = validateAutonomousExecutionContext(executionContext, {
      requireProject: true,
      expectedOwnerUid: ownerUid,
      expectedProjectId: prop.projectId,
      expectedCanonicalProjectRoot: prop.canonicalProjectRoot,
      requireCanonicalRootExists: true,
    });
    if (!ctxCheck.valid) {
      throw new Error(`Operación bloqueada en WorkflowEngine: ${ctxCheck.reason}`);
    }
    const ctx = ctxCheck.context;
    if (ctx.readOnly || !ctx.permissions.canMutateFiles || !ctx.permissions.authorizedWrite) {
      throw new Error('Operación bloqueada: el contexto no autoriza modificar archivos del proyecto.');
    }
    if (
      !this.permissions.consumeApprovedRequest(approvalId, ownerUid, 'file_move', {
        expectedProjectId: ctx.projectId,
        expectedSessionId: ctx.sessionId,
        expectedCanonicalProjectRoot: ctx.canonicalProjectRoot,
        expectedOperationIntent: ctx.operationIntent,
        expectedTarget: prop.projectPath,
        requireScopeBinding: true,
      })
    ) {
      throw new Error('Se requiere aprobación explícita válida para este proyecto y sesión antes de mover archivos.');
    }

    const projectRoot = ctx.canonicalProjectRoot;
    const task = this.verifier.createTask({
      ownerUid,
      projectId: ctx.projectId,
      canonicalProjectRoot: projectRoot,
      sessionId: ctx.sessionId,
      executionContext: ctx,
      goal: `Organizar ${prop.totalFilesScanned} archivo(s) por categoría`,
      engine: 'workflow',
      agentName: 'Workflow Engine',
      status: 'RUNNING',
    });

    let moved = 0;
    let failed = 0;
    const t0 = Date.now();

    for (const m of prop.moves) {
      try {
        const src = this.permissions.assertPathWithinRoot(
          path.join(prop.projectPath, m.sourceRelPath),
          projectRoot
        );
        const dest = this.permissions.assertPathWithinRoot(
          path.join(prop.projectPath, m.targetRelPath),
          projectRoot
        );
        if (!fs.existsSync(src)) {
          failed += 1;
          continue;
        }
        const beforeHash = computeFileSha256Safe(src);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.renameSync(src, dest);
        const afterHash = computeFileSha256Safe(dest);
        const verified = Boolean(fs.existsSync(dest) && !fs.existsSync(src) && beforeHash === afterHash);
        const ev = this.verifier.createEvidence({
          type: 'file_moved',
          label: `${m.sourceRelPath} → ${m.targetRelPath}`,
          verified,
          sha256: afterHash,
          path: dest,
          detail: verified ? 'Movimiento e integridad SHA-256 verificados.' : 'No se pudo verificar la integridad tras el movimiento.',
        });
        this.verifier.updateTask(task.id, {
          addEvidence: ev,
          addCheck: { check: `Mover ${m.sourceRelPath}`, passed: verified, detail: ev.detail, evidenceId: ev.id },
        });
        if (verified) moved += 1;
        else failed += 1;
      } catch (err) {
        failed += 1;
        this.verifier.updateTask(task.id, {
          addError: `${m.sourceRelPath}: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    const finalStatus: AutonomousTaskStatus =
      moved > 0 && failed === 0 ? 'COMPLETED' : moved > 0 ? 'PARTIALLY_COMPLETED' : 'FAILED';
    this.verifier.updateTask(task.id, {
      status: finalStatus,
      durationMs: Date.now() - t0,
      resultSummary: `${moved} movido(s) y verificado(s), ${failed} fallo(s).`,
    });

    return { status: finalStatus, moved, failed, taskId: task.id };
  }

  // --- Workflow Executor with Checkpoint/Resume, Idempotency & Context Isolation ---
  async resumeRun(
    runId: string,
    ownerUid = 'local',
    options?: { approvalId?: string; executionContext?: Readonly<AutonomousExecutionContext> }
  ): Promise<WorkflowRunRecord> {
    const prevRun = this.runs.get(runId);
    if (!prevRun || prevRun.ownerUid !== ownerUid) {
      throw new Error('Ejecución de flujo no encontrada.');
    }
    if (prevRun.status === 'COMPLETED' || prevRun.status === 'CANCELLED') {
      return prevRun;
    }
    const ctxToUse = options?.executionContext ?? prevRun.executionContext;
    if (ctxToUse) {
      const check = validateAutonomousExecutionContext(ctxToUse, {
        requireProject: false,
        expectedOwnerUid: ownerUid,
        expectedSessionId: prevRun.sessionId ?? prevRun.checkpoint?.sessionId,
      });
      if (!check.valid) {
        throw new Error(`No se puede reanudar el workflow: ${check.reason}`);
      }
      const prevProj = prevRun.projectId ?? prevRun.checkpoint?.projectId;
      const prevRoot = prevRun.canonicalProjectRoot ?? prevRun.checkpoint?.canonicalProjectRoot;
      if (prevProj && check.context.projectId !== prevProj) {
        throw new Error('Conflicto de aislamiento: el workflow no puede reanudarse en otro proyecto.');
      }
      if (prevRoot && check.context.canonicalProjectRoot && path.resolve(check.context.canonicalProjectRoot) !== path.resolve(prevRoot)) {
        throw new Error('Conflicto de aislamiento: canonicalProjectRoot no coincide con el checkpoint del workflow.');
      }
    }
    const startIndex = prevRun.checkpoint?.nextStepIndex ?? prevRun.currentStepIndex ?? 0;
    return this.runWorkflow(prevRun.workflowId, ownerUid, {
      approvalId: options?.approvalId,
      executionContext: ctxToUse,
      resumeFromRun: prevRun,
      startStepIndex: startIndex,
    });
  }

  async runWorkflow(
    workflowId: string,
    ownerUid = 'local',
    options?: {
      approvalId?: string;
      idempotencyKey?: string;
      resumeFromRun?: WorkflowRunRecord;
      startStepIndex?: number;
      executionContext?: Readonly<AutonomousExecutionContext>;
    }
  ): Promise<WorkflowRunRecord> {
    const wf = this.getWorkflow(workflowId, ownerUid);
    if (!wf) throw new Error('Flujo no encontrado.');

    // Idempotency guard: prevent duplicate execution for the same scheduled slot or key
    if (options?.idempotencyKey) {
      const existingByKey = Array.from(this.runs.values()).find(
        (r) => r.ownerUid === ownerUid && r.idempotencyKey === options.idempotencyKey
      );
      if (existingByKey) {
        return existingByKey;
      }
    }

    const ctx = options?.executionContext;
    if (ctx !== undefined) {
      const ctxCheck = validateAutonomousExecutionContext(ctx, {
        requireProject: false,
        expectedOwnerUid: ownerUid,
      });
      if (!ctxCheck.valid) {
        throw new Error(`Operación bloqueada en WorkflowEngine: ${ctxCheck.reason}`);
      }
      if (options?.resumeFromRun) {
        const continuity = verifyContextIdentityContinuity(
          {
            ownerUid: options.resumeFromRun.ownerUid,
            projectId: options.resumeFromRun.projectId,
            canonicalProjectRoot: options.resumeFromRun.canonicalProjectRoot,
            sessionId: options.resumeFromRun.sessionId,
          },
          extractIdentityFromContext(ctxCheck.context)
        );
        if (!continuity.ok) {
          throw new Error(`Operación bloqueada en WorkflowEngine: ${continuity.reason}`);
        }
      }
    }
    const lockedProjectId = ctx?.projectId || options?.resumeFromRun?.projectId || '';
    const lockedProjectPath = ctx?.projectPath || options?.resumeFromRun?.projectPath || '';
    const lockedCanonicalRoot = ctx?.canonicalProjectRoot || options?.resumeFromRun?.canonicalProjectRoot || '';
    const lockedSessionId = ctx?.sessionId || options?.resumeFromRun?.sessionId || '';

    const limits = this.permissions.getResourceLimits(ownerUid);
    const task = this.verifier.createTask({
      ownerUid,
      projectId: lockedProjectId || undefined,
      projectPath: lockedProjectPath || undefined,
      canonicalProjectRoot: lockedCanonicalRoot || undefined,
      sessionId: lockedSessionId || undefined,
      executionContext: ctx,
      goal: options?.resumeFromRun ? `Reanudar workflow: ${wf.name}` : `Workflow: ${wf.name}`,
      engine: 'workflow',
      agentName: 'Workflow Engine',
      status: 'RUNNING',
    });

    const controller = this.permissions.registerActiveTask(task.id, ownerUid, wf.name);
    const startedAt = new Date().toISOString();
    const t0 = Date.now();
    const baseResults = options?.resumeFromRun ? [...options.resumeFromRun.stepResults] : [];
    const completedStepIds = new Set<string>(
      options?.resumeFromRun?.checkpoint?.completedStepIds ||
        baseResults.filter((s) => s.status === 'COMPLETED').map((s) => s.stepId)
    );
    const startIndex = Math.max(0, Math.min(wf.steps.length, options?.startStepIndex ?? 0));

    const run: WorkflowRunRecord = options?.resumeFromRun
      ? {
          ...options.resumeFromRun,
          taskId: task.id,
          projectId: lockedProjectId || undefined,
          projectPath: lockedProjectPath || undefined,
          canonicalProjectRoot: lockedCanonicalRoot || undefined,
          sessionId: lockedSessionId || undefined,
          executionContext: ctx ?? options.resumeFromRun.executionContext,
          status: 'RUNNING',
          currentStepIndex: startIndex,
          stepResults: baseResults,
          pendingApprovalId: undefined,
        }
      : {
          id: `wfr-${crypto.randomUUID().slice(0, 8)}`,
          ownerUid,
          workflowId: wf.id,
          workflowName: wf.name,
          taskId: task.id,
          projectId: lockedProjectId || undefined,
          projectPath: lockedProjectPath || undefined,
          canonicalProjectRoot: lockedCanonicalRoot || undefined,
          sessionId: lockedSessionId || undefined,
          executionContext: ctx,
          idempotencyKey: options?.idempotencyKey,
          status: 'RUNNING',
          currentStepIndex: startIndex,
          stepResults: baseResults,
          startedAt,
          durationMs: 0,
        };
    this.runs.set(run.id, run);
    this.saveToDisk();

    try {
      for (let i = startIndex; i < wf.steps.length; i += 1) {
        if (controller.signal.aborted) {
          run.status = 'CANCELLED';
          break;
        }
        // Fail-closed invariant: verify context did not shift between workflow steps
        if (
          ctx &&
          (ctx.ownerUid !== ownerUid ||
            ctx.projectId !== lockedProjectId ||
            ctx.canonicalProjectRoot !== lockedCanonicalRoot ||
            ctx.sessionId !== lockedSessionId)
        ) {
          run.status = 'FAILED';
          run.stepResults.push({
            stepId: wf.steps[i].id,
            label: wf.steps[i].label,
            kind: wf.steps[i].kind,
            status: 'FAILED',
            error: 'Conflicto de aislamiento: AutonomousExecutionContext cambió entre pasos del workflow.',
            durationMs: 0,
          });
          break;
        }
        run.currentStepIndex = i;
        const step = wf.steps[i];
        const st0 = Date.now();

        // Never re-run already completed irreversible steps during resume
        if (step.irreversible && completedStepIds.has(step.id)) {
          continue;
        }

        // Check step dependencies
        if (Array.isArray(step.dependsOn) && step.dependsOn.some((dep) => !completedStepIds.has(dep))) {
          run.stepResults.push({
            stepId: step.id,
            label: step.label,
            kind: step.kind,
            status: 'FAILED',
            error: `Dependencia no completada: ${step.dependsOn.filter((d) => !completedStepIds.has(d)).join(', ')}`,
            durationMs: 0,
          });
          run.status = 'FAILED';
          break;
        }

        // Check optional condition against previous step output
        if (step.condition?.outputContains) {
          const prevRef = step.condition.previousStepId
            ? run.stepResults.find((r) => r.stepId === step.condition?.previousStepId)
            : run.stepResults[run.stepResults.length - 1];
          const prevOut = String(prevRef?.output || '').toLowerCase();
          if (!prevOut.includes(step.condition.outputContains.toLowerCase())) {
            run.stepResults.push({
              stepId: step.id,
              label: step.label,
              kind: step.kind,
              status: 'COMPLETED',
              output: `Paso omitido por condición no cumplida ("${step.condition.outputContains}").`,
              durationMs: 0,
            });
            completedStepIds.add(step.id);
            run.checkpoint = {
              runId: run.id,
              workflowId: wf.id,
              taskId: task.id,
              nextStepIndex: i + 1,
              completedStepIds: Array.from(completedStepIds),
              lastOutput: run.stepResults[run.stepResults.length - 1]?.output,
              contextVersion: (run.checkpoint?.contextVersion ?? 0) + 1,
              savedAt: new Date().toISOString(),
            };
            this.saveToDisk();
            continue;
          }
        }

        if (this.budgetManager) {
          const stepIdentity = {
            ownerUid,
            projectId: lockedProjectId || undefined,
            canonicalProjectRoot: lockedCanonicalRoot || undefined,
            sessionId: lockedSessionId || undefined,
            workflowId: wf.id,
            taskId: task.id,
            executionId: run.id,
            agentId: 'workflow-engine',
            agentName: 'Workflow Engine',
          };
          const guard = this.budgetManager.checkExecutionGuard({
            identity: stepIdentity,
            callSignature: `wf:${wf.id}:${step.id}:${step.kind}`,
          });
          if (!guard.allowed) {
            run.status = completedStepIds.size > 0 ? 'PARTIALLY_COMPLETED' : 'FAILED';
            run.finishedAt = new Date().toISOString();
            run.durationMs = Date.now() - t0;
            this.verifier.updateTask(task.id, {
              status: run.status,
              addError: guard.reason,
              resultSummary: guard.reason,
            });
            this.saveToDisk();
            break;
          }
          const reserve = this.budgetManager.reserveBudget({
            identity: stepIdentity,
            estimatedTokens: 0,
            estimatedCalls: 1,
          });
          if (!reserve.allowed) {
            run.status = completedStepIds.size > 0 ? 'PARTIALLY_COMPLETED' : 'FAILED';
            run.finishedAt = new Date().toISOString();
            run.durationMs = Date.now() - t0;
            this.verifier.updateTask(task.id, {
              status: run.status,
              addError: reserve.reason || 'Presupuesto de workflow agotado.',
              resultSummary: reserve.reason || 'Presupuesto de workflow agotado.',
            });
            this.saveToDisk();
            break;
          }
          // Record workflow step call as unknown token consumption (non-LLM step) so zero tokens aren't fabricated as confirmed
          this.budgetManager.settleUsage({
            reservationId: reserve.reservation?.reservationId,
            identity: stepIdentity,
            callStatus: 'completed',
            progressProduced: true,
            operation: `workflow_step:${step.kind}`,
          });
        }

        if (step.kind === 'approval_gate') {
          const approved = this.permissions.consumeApprovedRequest(
            options?.approvalId,
            ownerUid,
            'workflow_run',
            {
              expectedProjectId: lockedProjectId || undefined,
              expectedSessionId: lockedSessionId || undefined,
              expectedCanonicalProjectRoot: lockedCanonicalRoot || undefined,
              expectedOperationIntent: ctx?.operationIntent,
              expectedTarget: wf.id,
              requireScopeBinding: Boolean(lockedProjectId),
            }
          );
          if (!approved) {
            const apr = this.permissions.requestApproval({
              ownerUid,
              taskId: task.id,
              projectId: lockedProjectId || undefined,
              projectPath: lockedProjectPath || undefined,
              canonicalProjectRoot: lockedCanonicalRoot || undefined,
              sessionId: lockedSessionId || undefined,
              operationIntent: ctx?.operationIntent,
              category: 'workflow_run',
              title: `Aprobación requerida en "${wf.name}"`,
              description: step.label,
              target: wf.id,
              payloadSummary: {
                workflowId: wf.id,
                stepId: step.id,
                ...(lockedProjectId ? { projectId: lockedProjectId } : {}),
                ...(lockedCanonicalRoot ? { canonicalProjectRoot: lockedCanonicalRoot } : {}),
                ...(lockedSessionId ? { sessionId: lockedSessionId } : {}),
              },
            });
            run.status = 'WAITING_APPROVAL';
            run.pendingApprovalId = apr.id;
            run.stepResults.push({
              stepId: step.id,
              label: step.label,
              kind: step.kind,
              status: 'WAITING_APPROVAL',
              output: `Esperando aprobación (${apr.id})`,
              durationMs: Date.now() - st0,
            });
            run.checkpoint = {
              runId: run.id,
              workflowId: wf.id,
              taskId: task.id,
              projectId: lockedProjectId || undefined,
              projectPath: lockedProjectPath || undefined,
              canonicalProjectRoot: lockedCanonicalRoot || undefined,
              sessionId: lockedSessionId || undefined,
              nextStepIndex: i,
              completedStepIds: Array.from(completedStepIds),
              contextVersion: (run.checkpoint?.contextVersion ?? 0) + 1,
              savedAt: new Date().toISOString(),
            };
            this.verifier.updateTask(task.id, { status: 'WAITING_APPROVAL', addAction: `Pausado en ${step.label}` });
            break;
          }
          run.stepResults.push({
            stepId: step.id,
            label: step.label,
            kind: step.kind,
            status: 'COMPLETED',
            output: 'Aprobación verificada.',
            durationMs: Date.now() - st0,
          });
          completedStepIds.add(step.id);
          run.checkpoint = {
            runId: run.id,
            workflowId: wf.id,
            taskId: task.id,
            projectId: lockedProjectId || undefined,
            projectPath: lockedProjectPath || undefined,
            canonicalProjectRoot: lockedCanonicalRoot || undefined,
            sessionId: lockedSessionId || undefined,
            nextStepIndex: i + 1,
            completedStepIds: Array.from(completedStepIds),
            lastOutput: 'Aprobación verificada.',
            contextVersion: (run.checkpoint?.contextVersion ?? 0) + 1,
            savedAt: new Date().toISOString(),
          };
          this.saveToDisk();
          continue;
        }

        const canRetry = Boolean(step.retryable) && step.idempotent !== false;
        const maxAttempts = canRetry ? limits.maxStepRetries + 1 : 1;
        const resolvedStep: WorkflowStep = wf.variables
          ? { ...step, params: this.interpolateParams(step.params, wf.variables) }
          : step;

        let preApprovedWrite = false;
        if (resolvedStep.kind === 'workspace_write') {
          let stepCtx: Readonly<AutonomousExecutionContext>;
          let rel = '';
          try {
            stepCtx = this.requireStepProjectContext(ownerUid, ctx, resolvedStep.params);
            if (stepCtx.readOnly || !stepCtx.permissions.canMutateFiles || !stepCtx.permissions.authorizedWrite) {
              throw new Error('Escritura en workflow bloqueada: el contexto es de solo lectura o no autoriza mutaciones.');
            }
            rel = String(resolvedStep.params.path || '');
            this.permissions.assertPathWithinRoot(rel, stepCtx.canonicalProjectRoot, { rejectAbsolute: true });
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            run.stepResults.push({
              stepId: step.id,
              label: step.label,
              kind: step.kind,
              status: 'FAILED',
              output: msg,
              durationMs: Date.now() - st0,
            });
            run.status = 'FAILED';
            this.verifier.updateTask(task.id, { status: 'FAILED', addError: msg });
            break;
          }

          const approved = this.permissions.consumeApprovedRequest(options?.approvalId, ownerUid, 'file_write', {
            expectedProjectId: stepCtx.projectId,
            expectedSessionId: stepCtx.sessionId,
            expectedCanonicalProjectRoot: stepCtx.canonicalProjectRoot,
            expectedOperationIntent: stepCtx.operationIntent,
            expectedTarget: rel,
            requireScopeBinding: true,
          });
          if (!approved) {
            const apr = this.permissions.requestApproval({
              ownerUid,
              taskId: task.id,
              projectId: stepCtx.projectId,
              projectPath: stepCtx.projectPath,
              canonicalProjectRoot: stepCtx.canonicalProjectRoot,
              sessionId: stepCtx.sessionId,
              operationIntent: stepCtx.operationIntent,
              category: 'file_write',
              title: `Aprobar escritura en "${wf.name}"`,
              description: `El paso "${step.label}" solicitó escribir "${rel}" dentro del proyecto autorizado.`,
              target: rel,
              payloadSummary: {
                workflowId: wf.id,
                stepId: step.id,
                relPath: rel,
                projectId: stepCtx.projectId,
                projectPath: stepCtx.projectPath,
                canonicalProjectRoot: stepCtx.canonicalProjectRoot,
                sessionId: stepCtx.sessionId,
                ...(stepCtx.operationIntent ? { operationIntent: stepCtx.operationIntent } : {}),
              },
            });
            run.status = 'WAITING_APPROVAL';
            run.pendingApprovalId = apr.id;
            run.stepResults.push({
              stepId: step.id,
              label: step.label,
              kind: step.kind,
              status: 'WAITING_APPROVAL',
              output: `Esperando aprobación file_write (${apr.id})`,
              durationMs: Date.now() - st0,
            });
            run.checkpoint = {
              runId: run.id,
              workflowId: wf.id,
              taskId: task.id,
              projectId: lockedProjectId || undefined,
              projectPath: lockedProjectPath || undefined,
              canonicalProjectRoot: lockedCanonicalRoot || undefined,
              sessionId: lockedSessionId || undefined,
              nextStepIndex: i,
              completedStepIds: Array.from(completedStepIds),
              contextVersion: (run.checkpoint?.contextVersion ?? 0) + 1,
              savedAt: new Date().toISOString(),
            };
            this.verifier.updateTask(task.id, { status: 'WAITING_APPROVAL', addAction: `Pausado en ${step.label}` });
            break;
          }
          preApprovedWrite = true;
        }

        let lastErr: unknown = null;
        let stepDone = false;

        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
          try {
            const outcome = await this.executeSingleStep(
              resolvedStep,
              ownerUid,
              controller.signal,
              ctx,
              options?.approvalId,
              preApprovedWrite
            );
            const deviationDetected = Boolean(
              step.expectedPostcondition &&
                !outcome.output.toLowerCase().includes(step.expectedPostcondition.toLowerCase())
            );
            run.stepResults.push({
              stepId: step.id,
              label: step.label,
              kind: step.kind,
              status: deviationDetected ? 'PARTIALLY_COMPLETED' : 'COMPLETED',
              output: outcome.output,
              deviationDetected,
              durationMs: Date.now() - st0,
              evidence: outcome.evidence,
            });
            this.verifier.updateTask(task.id, {
              addAction: step.label,
              addTool: step.kind,
              addEvidence: outcome.evidence,
              addCheck: {
                check: step.label,
                passed: !deviationDetected && outcome.evidence.verified,
                detail: deviationDetected
                  ? `Desviación detectada: salida no contiene "${step.expectedPostcondition}".`
                  : outcome.evidence.detail,
                evidenceId: outcome.evidence.id,
              },
            });
            if (!deviationDetected) completedStepIds.add(step.id);
            run.checkpoint = {
              runId: run.id,
              workflowId: wf.id,
              taskId: task.id,
              projectId: lockedProjectId || undefined,
              projectPath: lockedProjectPath || undefined,
              canonicalProjectRoot: lockedCanonicalRoot || undefined,
              sessionId: lockedSessionId || undefined,
              nextStepIndex: i + 1,
              completedStepIds: Array.from(completedStepIds),
              variables: wf.variables,
              lastOutput: outcome.output.slice(0, 400),
              contextVersion: (run.checkpoint?.contextVersion ?? 0) + 1,
              savedAt: new Date().toISOString(),
            };
            this.saveToDisk();
            stepDone = true;
            break;
          } catch (err) {
            lastErr = err;
            const diag = this.recovery.diagnoseAndRecord({
              ownerUid,
              projectId: lockedProjectId || undefined,
              canonicalProjectRoot: lockedCanonicalRoot || undefined,
              executionContext: ctx || undefined,
              engine: 'workflow',
              agentName: 'Workflow Engine',
              toolName: step.kind,
              error: err,
              attempt,
              maxRetries: maxAttempts - 1,
              isIdempotent: step.idempotent,
              compensationHint: step.compensationHint,
            });
            if (!diag.shouldRetry || controller.signal.aborted) break;
            await new Promise((r) => setTimeout(r, diag.suggestedBackoffMs));
          }
        }

        if (!stepDone) {
          const msg = lastErr instanceof Error ? lastErr.message : String(lastErr || 'Error en paso');
          run.stepResults.push({
            stepId: step.id,
            label: step.label,
            kind: step.kind,
            status: 'FAILED',
            error: msg,
            durationMs: Date.now() - st0,
          });
          this.verifier.updateTask(task.id, { addError: `${step.label}: ${msg}` });
          run.status = 'FAILED';
          break;
        }
      }

      if (run.status === 'RUNNING') {
        const hasPartial = run.stepResults.some((s) => s.status === 'PARTIALLY_COMPLETED');
        run.status = hasPartial ? 'PARTIALLY_COMPLETED' : 'COMPLETED';
      }
      run.finishedAt = run.status === 'WAITING_APPROVAL' ? undefined : new Date().toISOString();
      run.durationMs = Date.now() - t0;

      wf.lastRunAt = new Date().toISOString();
      wf.lastStatus = run.status;
      wf.runCount += 1;
      wf.updatedAt = wf.lastRunAt;

      if (run.status !== 'WAITING_APPROVAL') {
        this.verifier.updateTask(task.id, {
          status: run.status,
          durationMs: run.durationMs,
          resultSummary: `${run.stepResults.filter((s) => s.status === 'COMPLETED').length}/${wf.steps.length} paso(s) completados.`,
        });
      }

      this.saveToDisk();
      return run;
    } finally {
      this.permissions.unregisterActiveTask(task.id);
    }
  }

  private requireStepProjectContext(
    ownerUid: string,
    executionContext?: Readonly<AutonomousExecutionContext>,
    stepParams?: Record<string, unknown>
  ): Readonly<AutonomousExecutionContext> {
    const check = validateAutonomousExecutionContext(executionContext, {
      requireProject: true,
      expectedOwnerUid: ownerUid,
      requireCanonicalRootExists: true,
    });
    if (!check.valid) {
      throw new Error(`Paso de workflow bloqueado (fail-closed): ${check.reason}`);
    }
    const overrideCheck = validateNoContextOverrideArgs(stepParams, check.context);
    if (!overrideCheck.ok) {
      throw new Error(`Paso de workflow bloqueado: ${overrideCheck.reason}`);
    }
    return check.context;
  }

  private async executeSingleStep(
    step: WorkflowStep,
    ownerUid: string,
    signal: AbortSignal,
    executionContext?: Readonly<AutonomousExecutionContext>,
    approvalId?: string,
    preApprovedWrite = false
  ): Promise<{ output: string; evidence: ReturnType<ExecutionVerifier['createEvidence']> }> {
    if (step.kind === 'browser_open') {
      const url = String(step.params.url || '');
      const tab = await this.browser.openAndExtract({ url, ownerUid, signal });
      return {
        output: `${tab.title} — ${tab.linksCount} enlaces, ${tab.headings.length} encabezados.`,
        evidence: this.verifier.createEvidence({
          type: 'dom_extract',
          label: `Browser: ${tab.title}`,
          verified: tab.status === 'ready',
          url: tab.url,
          detail: `Extraído correctamente (${tab.extractedTextPreview.length} chars).`,
        }),
      };
    }

    if (step.kind === 'browser_research') {
      const query = String(step.params.query || '');
      const maxSources = Number(step.params.maxSources || 3);
      const res = await this.browser.researchAndCompare({ query, maxSources, ownerUid, signal });
      return {
        output: `Investigadas ${res.totalSourcesOpened} fuente(s) para "${query}".`,
        evidence: this.verifier.createEvidence({
          type: 'report',
          label: `Research: ${query}`,
          verified: res.totalSourcesOpened > 0,
          detail: `${res.totalSourcesOpened}/${res.sources.length} fuente(s) verificadas.`,
        }),
      };
    }

    if (step.kind === 'computer_probe') {
      const probe = await this.computerUse.probeEnvironment(true);
      return {
        output: `Sesión: ${probe.sessionType}, Display: ${probe.hasDisplaySession ? 'sí' : 'no'}`,
        evidence: this.verifier.createEvidence({
          type: 'desktop_probe',
          label: 'Sondeo de escritorio',
          verified: true,
          detail: `${probe.desktop} / ${probe.sessionType}`,
        }),
      };
    }

    if (step.kind === 'workspace_list') {
      const ctx = this.requireStepProjectContext(ownerUid, executionContext, step.params);
      if (!ctx.permissions.authorizedRead) {
        throw new Error('Paso de workflow bloqueado: sin permiso authorizedRead.');
      }
      const rel = String(step.params.path || '.');
      const abs = this.permissions.assertPathWithinRoot(rel, ctx.canonicalProjectRoot, { rejectAbsolute: true });
      const entries = fs.existsSync(abs) ? fs.readdirSync(abs) : [];
      return {
        output: entries.slice(0, 40).join(', ') || '(directorio vacío)',
        evidence: this.verifier.createEvidence({
          type: 'file_verified',
          label: `Listado de ${rel}`,
          verified: fs.existsSync(abs),
          path: abs,
          detail: `${entries.length} elemento(s) encontrado(s).`,
        }),
      };
    }

    if (step.kind === 'workspace_read') {
      const ctx = this.requireStepProjectContext(ownerUid, executionContext, step.params);
      if (!ctx.permissions.authorizedRead) {
        throw new Error('Paso de workflow bloqueado: sin permiso authorizedRead.');
      }
      const rel = String(step.params.path || '');
      const abs = this.permissions.assertPathWithinRoot(rel, ctx.canonicalProjectRoot, { rejectAbsolute: true });
      const content = fs.readFileSync(abs, 'utf-8');
      return {
        output: content.slice(0, 500),
        evidence: this.verifier.createEvidence({
          type: 'file_verified',
          label: `Lectura de ${rel}`,
          verified: true,
          path: abs,
          sha256: computeFileSha256Safe(abs),
          detail: `Leídos ${content.length} caracteres.`,
        }),
      };
    }

    if (step.kind === 'workspace_write') {
      const ctx = this.requireStepProjectContext(ownerUid, executionContext, step.params);
      if (ctx.readOnly || !ctx.permissions.canMutateFiles || !ctx.permissions.authorizedWrite) {
        throw new Error('Escritura en workflow bloqueada: el contexto es de solo lectura o no autoriza mutaciones.');
      }
      const rel = String(step.params.path || '');
      const content = String(step.params.content || '');
      const abs = this.permissions.assertPathWithinRoot(rel, ctx.canonicalProjectRoot, { rejectAbsolute: true });
      const approved = preApprovedWrite
        ? true
        : this.permissions.consumeApprovedRequest(approvalId, ownerUid, 'file_write', {
            expectedProjectId: ctx.projectId,
            expectedSessionId: ctx.sessionId,
            expectedCanonicalProjectRoot: ctx.canonicalProjectRoot,
            expectedOperationIntent: ctx.operationIntent,
            expectedTarget: rel,
            requireScopeBinding: true,
          });
      if (!approved) {
        throw new Error(
          `Escritura en workflow bloqueada: "${rel}" requiere aprobación file_write válida vinculada a este proyecto y sesión.`
        );
      }
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf-8');
      const v = this.verifier.verifyFileExists(abs, `Escritura verificada: ${rel}`);
      return { output: `Escrito ${rel} (${content.length} chars)`, evidence: v.evidence };
    }

    if (step.kind === 'workspace_organize_scan') {
      const ctx = this.requireStepProjectContext(ownerUid, executionContext, step.params);
      const rel = String(step.params.path || ctx.canonicalProjectRoot);
      const prop = this.proposeFileOrganization(rel, ownerUid, ctx);
      return {
        output: `Propuesta ${prop.id}: ${prop.totalFilesScanned} archivo(s) en ${Object.keys(prop.categories).length} categoría(s).`,
        evidence: this.verifier.createEvidence({
          type: 'report',
          label: `Análisis de organización (${prop.id})`,
          verified: true,
          detail: `${prop.totalFilesScanned} archivo(s) clasificados sin modificar disco.`,
        }),
      };
    }

    if (step.kind === 'verify_file_exists') {
      const ctx = this.requireStepProjectContext(ownerUid, executionContext, step.params);
      const rel = String(step.params.path || '');
      const abs = this.permissions.assertPathWithinRoot(rel, ctx.canonicalProjectRoot, { rejectAbsolute: true });
      const v = this.verifier.verifyFileExists(abs, `Verificar ${rel}`, step.params.contains ? String(step.params.contains) : undefined);
      return { output: v.check.detail, evidence: v.evidence };
    }

    if (step.kind === 'mcp_call') {
      const ctx = this.requireStepProjectContext(ownerUid, executionContext, step.params);
      const serverId = String(step.params.serverId || '');
      const toolName = String(step.params.toolName || '');
      const args = (step.params.arguments as Record<string, unknown>) || {};
      const res = await this.mcpManager.callTool(serverId, toolName, args, {
        ownerUid,
        executionContext: ctx,
        projectId: ctx.projectId,
        sessionId: ctx.sessionId,
        canonicalProjectRoot: ctx.canonicalProjectRoot,
        readOnly: ctx.readOnly,
        approvedMutating: false,
        signal,
      });
      const text = res.content.map((c) => c.text || '').join(' ').slice(0, 400);
      return {
        output: text || 'OK',
        evidence: this.verifier.createEvidence({
          type: 'tool_response',
          label: `MCP ${toolName}`,
          verified: !res.isError,
          detail: text || 'Respuesta MCP recibida.',
        }),
      };
    }

    return {
      output: String(step.params.text || step.label),
      evidence: this.verifier.createEvidence({
        type: 'report',
        label: step.label,
        verified: true,
        detail: 'Paso de nota ejecutado.',
      }),
    };
  }
}
