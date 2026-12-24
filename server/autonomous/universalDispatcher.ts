import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ToolCapabilityRegistry } from '../capabilities/toolRegistry.ts';
import type { McpClientManager } from '../mcp/client.ts';
import type { WorkspaceManager } from '../workspace.ts';
import type { BrowserAutomationEngine } from './browserAutomationEngine.ts';
import type { ComputerUseEngine } from './computerUseEngine.ts';
import { isLinuxWorkerToolReadOnly, type ComputerUseLinuxWorker } from './computerUseLinuxWorker.ts';
import type { ErrorRecoveryEngine } from './errorRecovery.ts';
import { computeFileSha256Safe, type ExecutionVerifier } from './executionVerifier.ts';
import {
  validateAutonomousExecutionContext,
  validateNoContextOverrideArgs,
  validatePathArgsWithinRoot,
  type AutonomousPermissionManager,
} from './permissionManager.ts';
import {
  extractIdentityFromContext,
  normalizePipelineState,
  verifyContextIdentityContinuity,
} from './pipelineSemantics.ts';
import type {
  AutonomousExecutionContext,
  BlockedToolSummary,
  BrowserInteractiveActionRequest,
  DesktopActionRequest,
  EvidenceItem,
  PermissionCategory,
  ToolDispatchRequest,
  ToolDispatchResult,
  ToolDispatchStatus,
  ToolReadinessState,
  UniversalToolDescriptor,
} from './types.ts';
import {
  getReadOnlyBlockReason,
  isSensitiveSecretPath,
  isToolReadOnlySafe,
  READ_ONLY_ALLOWED_PERMISSIONS,
  READ_ONLY_ALLOWED_TOOL_IDS,
  READ_ONLY_BLOCKED_TOOL_IDS,
} from './executionPolicy.ts';
import type { WorkflowEngine } from './workflowEngine.ts';

export {
  getReadOnlyBlockReason,
  isToolReadOnlySafe,
  READ_ONLY_ALLOWED_PERMISSIONS,
  READ_ONLY_ALLOWED_TOOL_IDS,
  READ_ONLY_BLOCKED_TOOL_IDS,
};

const execFileAsync = promisify(execFile);

const ALLOWED_TEST_RUNNER_SCRIPTS = new Set(['test', 'build', 'typecheck', 'lint']);

interface ToolExecutionStats {
  count: number;
  successCount: number;
  lastStatus: ToolDispatchStatus;
  lastExecutedAt: string;
}

const TOOL_CAPABILITY_TAGS: Record<string, string[]> = {
  'native:computer_use.probe': ['desktop', 'probe', 'wayland', 'kde', 'diagnostics'],
  'native:computer_use.interact': ['desktop', 'click', 'type', 'screenshot', 'windows', 'control'],
  'native:computer_use.linux_worker': ['desktop', 'mcp', 'stdio', 'rust', 'linux', 'worker'],
  'native:browser.extract': ['browser', 'web', 'dom', 'extract', 'url', 'read'],
  'native:browser.research': ['browser', 'web', 'research', 'compare', 'search'],
  'native:browser.interact': ['browser', 'click', 'type', 'form', 'firefox', 'chromium', 'cdp'],
  'native:workflow.status': ['workflow', 'automation', 'schedule', 'list', 'status', 'audit', 'read'],
  'native:workflow.engine': ['workflow', 'automation', 'schedule', 'list', 'replay'],
  'native:workflow.run': ['workflow', 'execute', 'run', 'automation'],
  'native:workflow.organize_propose': ['workflow', 'files', 'organize', 'propose'],
  'native:workspace.inspect': ['workspace', 'inspect', 'structure', 'project', 'audit'],
  'native:workspace.list': ['workspace', 'list', 'files', 'directory'],
  'native:workspace.read': ['workspace', 'read', 'file', 'content'],
  'native:workspace.write': ['workspace', 'write', 'file', 'create', 'edit', 'report'],
  'native:workspace.mkdir': ['workspace', 'mkdir', 'directory', 'folder', 'create'],
  'native:workspace.delete': ['workspace', 'delete', 'remove', 'file'],
  'native:workspace.test_runner': ['workspace', 'test', 'build', 'lint', 'typecheck', 'qa', 'verify'],
  'native:workspace.git_status': ['workspace', 'git', 'status', 'repo'],
  'native:workspace.git_diff': ['workspace', 'git', 'diff', 'changes'],
};

const TOOL_COST_TIER: Record<string, 'low' | 'medium' | 'high'> = {
  'native:workspace.inspect': 'low',
  'native:workspace.list': 'low',
  'native:workspace.read': 'low',
  'native:workspace.git_status': 'low',
  'native:workspace.git_diff': 'low',
  'native:computer_use.probe': 'low',
  'native:workflow.status': 'low',
  'native:workflow.engine': 'low',
  'native:workspace.mkdir': 'medium',
  'native:workspace.write': 'medium',
  'native:workspace.delete': 'medium',
  'native:browser.extract': 'medium',
  'native:workflow.organize_propose': 'medium',
  'native:workspace.test_runner': 'high',
  'native:browser.research': 'high',
  'native:browser.interact': 'high',
  'native:computer_use.interact': 'high',
  'native:computer_use.linux_worker': 'high',
  'native:workflow.run': 'high',
};

/**
 * Universal Execution Dispatcher 3.0 (MINATO 4.6.0)
 *
 * Connects ToolCapabilityRegistry -> Real Readiness Check -> Contextual Selection ->
 * Argument Validation -> Permission Validation -> Real Tool Adapter -> Bounded Retry ->
 * Result Verification -> Audit & Execution Record.
 * Never claims READY purely from catalog registration and never fabricates execution results.
 */
export class UniversalExecutionDispatcher {
  private readonly toolRegistry?: ToolCapabilityRegistry;
  private readonly computerUse: ComputerUseEngine;
  private readonly linuxWorker: ComputerUseLinuxWorker;
  private readonly browser: BrowserAutomationEngine;
  private readonly workflows: WorkflowEngine;
  private readonly workspace: WorkspaceManager;
  private readonly mcpManager: McpClientManager;
  private readonly permissions: AutonomousPermissionManager;
  private readonly verifier: ExecutionVerifier;
  private readonly recovery: ErrorRecoveryEngine;
  private readonly stats = new Map<string, ToolExecutionStats>();
  private readonly history: Array<{ ownerUid: string; result: ToolDispatchResult }> = [];
  private cachedGitAvailable: { checkedAt: number; available: boolean } | null = null;
  private static readonly MAX_HISTORY = 250;

  constructor(options: {
    toolRegistry?: ToolCapabilityRegistry;
    computerUse: ComputerUseEngine;
    linuxWorker: ComputerUseLinuxWorker;
    browser: BrowserAutomationEngine;
    workflows: WorkflowEngine;
    workspace: WorkspaceManager;
    mcpManager: McpClientManager;
    permissions: AutonomousPermissionManager;
    verifier: ExecutionVerifier;
    recovery: ErrorRecoveryEngine;
  }) {
    this.toolRegistry = options.toolRegistry;
    this.computerUse = options.computerUse;
    this.linuxWorker = options.linuxWorker;
    this.browser = options.browser;
    this.workflows = options.workflows;
    this.workspace = options.workspace;
    this.mcpManager = options.mcpManager;
    this.permissions = options.permissions;
    this.verifier = options.verifier;
    this.recovery = options.recovery;
  }

  /**
   * Lists every discoverable tool enriched with live availability, adapter tags,
   * and real execution counters.
   */
  listTools(ownerUid = 'local', canonicalProjectRoot?: string): UniversalToolDescriptor[] {
    const cuStatus = this.computerUse.getSummaryStatus();
    const browserStatus = {
      httpDomAvailable: true,
      ...this.browser.getCachedSummary(),
    };
    const workflowsCount = this.workflows.listWorkflows(ownerUid).length;
    const mcpServers = this.mcpManager.listServers(ownerUid);
    const workerStatus = this.linuxWorker.getStatus();

    const baseTools = this.toolRegistry
      ? this.toolRegistry.listUniversalTools({
          mcpServers,
          computerUseStatus: cuStatus,
          browserStatus,
          workflowsCount,
        })
      : [];

    const extraNativeTools: UniversalToolDescriptor[] = [
      {
        id: 'native:computer_use.linux_worker',
        name: 'computer-use-linux MCP Worker',
        description: `Worker stdio JSON-RPC 2.0 (${workerStatus.stage}) para backend nativo Rust Linux.`,
        category: 'desktop_worker',
        capabilities: TOOL_CAPABILITY_TAGS['native:computer_use.linux_worker'],
        requirements: ['binario computer-use-linux en PATH o MINATO_COMPUTER_USE_LINUX_BIN'],
        engine: 'computer_use',
        source: 'native',
        inputSchemaSummary: '{ toolName?: string, args?: object, connect?: boolean }',
        outputSchemaSummary: 'ComputerUseLinuxWorkerStatus | ToolCallResult',
        permissions: ['desktop_input', 'screen_capture'],
        riskLevel: 'CONTROLLED',
        status:
          workerStatus.executable || workerStatus.verified
            ? 'ready'
            : workerStatus.detected
              ? 'partial'
              : 'unavailable',
        available: workerStatus.detected,
        executable: workerStatus.executable,
        timeoutMs: 15_000,
        cancellable: true,
      },
      {
        id: 'native:browser.research',
        name: 'Browser Multi-Source Research',
        description: 'Investigación y comparación multi-fuente segura con políticas por sitio y protección anti-inyección.',
        category: 'browser_research',
        capabilities: TOOL_CAPABILITY_TAGS['native:browser.research'],
        requirements: ['conectividad HTTP/HTTPS saliente'],
        engine: 'browser',
        source: 'native',
        inputSchemaSummary: '{ query: string, maxSources?: number }',
        outputSchemaSummary: 'BrowserResearchComparison',
        permissions: ['web_read', 'browser_navigate'],
        riskLevel: 'LOW',
        status: 'ready',
        available: true,
        executable: true,
        timeoutMs: 45_000,
        cancellable: true,
      },
      {
        id: 'native:workflow.status',
        name: 'Workflow Status & Scheduler Inspector (Read-Only)',
        description: 'Consulta de solo lectura de flujos guardados y estado del programador sin ejecutar ni modificar archivos.',
        category: 'workflow_read',
        capabilities: TOOL_CAPABILITY_TAGS['native:workflow.status'],
        requirements: ['registro de workflows'],
        engine: 'workflow',
        source: 'native',
        inputSchemaSummary: '{}',
        outputSchemaSummary: '{ workflows, scheduler }',
        permissions: ['file_read'],
        riskLevel: 'LOW',
        status: 'ready',
        available: true,
        executable: true,
        timeoutMs: 10_000,
        cancellable: true,
      },
      {
        id: 'native:workflow.run',
        name: 'Workflow Runner',
        description: 'Ejecución real de un flujo guardado con checkpoints, variables e idempotencia.',
        category: 'workflow_execution',
        capabilities: TOOL_CAPABILITY_TAGS['native:workflow.run'],
        requirements: ['workflowId existente'],
        engine: 'workflow',
        source: 'native',
        inputSchemaSummary: '{ workflowId: string, approvalId?: string }',
        outputSchemaSummary: 'WorkflowRunRecord',
        permissions: ['workflow_run'],
        riskLevel: 'CONTROLLED',
        status: 'ready',
        available: true,
        executable: true,
        timeoutMs: 60_000,
        cancellable: true,
      },
      {
        id: 'native:workflow.organize_propose',
        name: 'File Organization Proposal',
        description: 'Escaneo seguro (solo lectura) y solicitud de aprobación para organizar archivos del workspace.',
        category: 'workflow_files',
        capabilities: TOOL_CAPABILITY_TAGS['native:workflow.organize_propose'],
        requirements: ['workspace accesible'],
        engine: 'workflow',
        source: 'native',
        inputSchemaSummary: '{ projectPath?: string }',
        outputSchemaSummary: 'FileOrganizationProposal + ApprovalRequestRecord',
        permissions: ['file_read', 'file_move'],
        riskLevel: 'CONTROLLED',
        status: 'ready',
        available: true,
        executable: true,
        timeoutMs: 30_000,
        cancellable: true,
      },
      {
        id: 'native:workspace.inspect',
        name: 'Workspace Structure Inspector',
        description: 'Inspección real de solo lectura de la raíz y archivos clave del sandbox del usuario.',
        category: 'workspace_read',
        capabilities: TOOL_CAPABILITY_TAGS['native:workspace.inspect'],
        requirements: ['sandbox root'],
        engine: 'workspace',
        source: 'native',
        inputSchemaSummary: '{ relPath?: string }',
        outputSchemaSummary: '{ root, entries, keyFiles }',
        permissions: ['file_read'],
        riskLevel: 'LOW',
        status: 'ready',
        available: true,
        executable: true,
        timeoutMs: 15_000,
        cancellable: true,
      },
      {
        id: 'native:workspace.list',
        name: 'Workspace Directory List',
        description: 'Listado confinado por UID dentro del sandbox con verificación realpath.',
        category: 'workspace_read',
        capabilities: TOOL_CAPABILITY_TAGS['native:workspace.list'],
        requirements: ['sandbox root'],
        engine: 'workspace',
        source: 'native',
        inputSchemaSummary: '{ relPath?: string }',
        outputSchemaSummary: '{ entries: string[] }',
        permissions: ['file_read'],
        riskLevel: 'LOW',
        status: 'ready',
        available: true,
        executable: true,
        timeoutMs: 10_000,
        cancellable: true,
      },
      {
        id: 'native:workspace.read',
        name: 'Workspace Safe Read',
        description: 'Lectura segura de archivo dentro del sandbox con cálculo SHA-256.',
        category: 'workspace_read',
        capabilities: TOOL_CAPABILITY_TAGS['native:workspace.read'],
        requirements: ['relPath dentro del sandbox'],
        engine: 'workspace',
        source: 'native',
        inputSchemaSummary: '{ relPath: string, maxBytes?: number }',
        outputSchemaSummary: '{ relPath, content, sha256, sizeBytes }',
        permissions: ['file_read'],
        riskLevel: 'LOW',
        status: 'ready',
        available: true,
        executable: true,
        timeoutMs: 10_000,
        cancellable: true,
      },
      {
        id: 'native:workspace.write',
        name: 'Workspace Safe Write (Conflict Guard)',
        description: 'Escritura confinada por UID con detección optimista de conflicto (expectedSha256) y verificación posterior.',
        category: 'workspace_write',
        capabilities: TOOL_CAPABILITY_TAGS['native:workspace.write'],
        requirements: ['relPath dentro del sandbox', 'content string'],
        engine: 'workspace',
        source: 'native',
        inputSchemaSummary: '{ relPath: string, content: string, expectedSha256?: string, overwrite?: boolean }',
        outputSchemaSummary: '{ relPath, sha256, sizeBytes, verified }',
        permissions: ['file_write'],
        riskLevel: 'CONTROLLED',
        status: 'ready',
        available: true,
        executable: true,
        timeoutMs: 15_000,
        cancellable: true,
      },
      {
        id: 'native:workspace.git_status',
        name: 'Workspace Git Status (Read-Only)',
        description: 'Ejecuta `git status --short --branch` vía execFile con allowlist estricta de solo lectura.',
        category: 'workspace_git',
        capabilities: TOOL_CAPABILITY_TAGS['native:workspace.git_status'],
        requirements: ['git CLI', 'repositorio Git en sandbox'],
        engine: 'workspace',
        source: 'native',
        inputSchemaSummary: '{ relPath?: string }',
        outputSchemaSummary: '{ branch, output, clean }',
        permissions: ['file_read'],
        riskLevel: 'LOW',
        status: 'ready',
        available: true,
        executable: true,
        timeoutMs: 10_000,
        cancellable: true,
      },
      {
        id: 'native:workspace.git_diff',
        name: 'Workspace Git Diff (Read-Only)',
        description: 'Ejecuta `git diff --stat` vía execFile con allowlist estricta de solo lectura.',
        category: 'workspace_git',
        capabilities: TOOL_CAPABILITY_TAGS['native:workspace.git_diff'],
        requirements: ['git CLI', 'repositorio Git en sandbox'],
        engine: 'workspace',
        source: 'native',
        inputSchemaSummary: '{ relPath?: string, statOnly?: boolean }',
        outputSchemaSummary: '{ diff }',
        permissions: ['file_read'],
        riskLevel: 'LOW',
        status: 'ready',
        available: true,
        executable: true,
        timeoutMs: 10_000,
        cancellable: true,
      },
      {
        id: 'native:workspace.mkdir',
        name: 'Workspace Create Directory',
        description: 'Crea directorios de forma segura y confinada por UID dentro del sandbox.',
        category: 'workspace_write',
        capabilities: TOOL_CAPABILITY_TAGS['native:workspace.mkdir'],
        requirements: ['relPath dentro del sandbox'],
        engine: 'workspace',
        source: 'native',
        inputSchemaSummary: '{ relPath: string }',
        outputSchemaSummary: '{ relPath, absPath, created }',
        permissions: ['file_write'],
        riskLevel: 'CONTROLLED',
        status: 'ready',
        available: true,
        executable: true,
        timeoutMs: 10_000,
        cancellable: true,
      },
      {
        id: 'native:workspace.delete',
        name: 'Workspace Safe Delete (Approval-Gated)',
        description: 'Eliminación confinada por UID con aprobación obligatoria de un solo uso y verificación posterior.',
        category: 'workspace_write',
        capabilities: TOOL_CAPABILITY_TAGS['native:workspace.delete'],
        requirements: ['relPath dentro del sandbox', 'approvalId válido'],
        engine: 'workspace',
        source: 'native',
        inputSchemaSummary: '{ relPath: string, approvalId: string }',
        outputSchemaSummary: '{ relPath, deleted, verified }',
        permissions: ['file_delete'],
        riskLevel: 'SENSITIVE',
        status: 'ready',
        available: true,
        executable: true,
        timeoutMs: 10_000,
        cancellable: true,
      },
      {
        id: 'native:workspace.test_runner',
        name: 'Workspace Safe Script Runner (Allowlist)',
        description: 'Ejecuta únicamente scripts permitidos (test, build, typecheck, lint) vía execFile con shell=false.',
        category: 'workspace_verify',
        capabilities: TOOL_CAPABILITY_TAGS['native:workspace.test_runner'],
        requirements: ['package.json con el script permitido', 'npm CLI'],
        engine: 'workspace',
        source: 'native',
        inputSchemaSummary: '{ script: "test" | "build" | "typecheck" | "lint", relPath?: string }',
        outputSchemaSummary: '{ script, exitOk, stdout, stderr }',
        permissions: ['command_exec'],
        riskLevel: 'CONTROLLED',
        status: 'ready',
        available: true,
        executable: true,
        timeoutMs: 90_000,
        cancellable: true,
      },
    ];

    const hasGitRepoInSandbox = this.detectGitRepoSync(ownerUid, '.', canonicalProjectRoot);
    const gitBinKnown = this.cachedGitAvailable?.available;
    const nowIso = new Date().toISOString();

    const merged = new Map<string, UniversalToolDescriptor>();
    for (const t of [...baseTools, ...extraNativeTools]) {
      const st = this.stats.get(t.id);
      let readinessState: ToolReadinessState;
      let readinessReason: string | undefined;
      let status = t.status;
      let available = t.available;
      let executable = t.executable ?? t.available;

      if (t.id === 'native:workspace.git_status' || t.id === 'native:workspace.git_diff') {
        if (gitBinKnown === false) {
          readinessState = 'UNAVAILABLE';
          readinessReason = 'Binario git no encontrado en PATH.';
          status = 'unavailable';
          available = false;
          executable = false;
        } else if (!hasGitRepoInSandbox) {
          readinessState = 'UNAVAILABLE';
          readinessReason = 'El sandbox actual no contiene un repositorio Git (.git).';
          status = 'unavailable';
          available = false;
          executable = false;
        } else {
          readinessState = 'READY';
          readinessReason = 'Repositorio Git detectado en sandbox.';
        }
      } else if (t.id === 'native:computer_use.linux_worker') {
        if (workerStatus.verified && workerStatus.isRealBinaryVerified) {
          readinessState = 'READY';
          readinessReason = 'Worker real computer-use-linux verificado.';
        } else if (workerStatus.executable) {
          readinessState = 'READY';
          readinessReason = workerStatus.protocolTestOnly
            ? 'Worker MCP stdio de prueba conectado (no binario real Rust).'
            : 'Worker MCP stdio ejecutable.';
        } else if (workerStatus.detected) {
          readinessState = 'AVAILABLE';
          readinessReason = `Binario detectado en etapa ${workerStatus.stage}; falta conectar MCP.`;
        } else {
          readinessState = 'UNAVAILABLE';
          readinessReason = 'Binario computer-use-linux no detectado en PATH ni MINATO_COMPUTER_USE_LINUX_BIN.';
        }
      } else if (t.id === 'native:computer_use.interact') {
        if (cuStatus.status === 'ready') {
          readinessState = 'READY';
          readinessReason = cuStatus.summary;
        } else if (cuStatus.status === 'partial') {
          readinessState = 'AVAILABLE';
          readinessReason = cuStatus.summary;
        } else {
          readinessState = 'UNAVAILABLE';
          readinessReason = cuStatus.summary || 'Sin sesión gráfica o herramientas de control de escritorio.';
          executable = false;
        }
      } else if (t.id === 'native:browser.interact') {
        if (browserStatus.cdpConnected || browserStatus.firefoxWebDriverConnected) {
          readinessState = 'READY';
          readinessReason = browserStatus.firefoxWebDriverConnected
            ? 'Firefox WebDriver/BiDi conectado.'
            : 'Chromium CDP conectado.';
        } else {
          readinessState = 'AVAILABLE';
          readinessReason = 'Sin sesión CDP/WebDriver activa; solo HTTP/DOM básico disponible.';
        }
      } else if (t.id === 'native:workspace.test_runner') {
        const hasPkg = this.detectSandboxPackageJson(ownerUid, '.', canonicalProjectRoot);
        if (!hasPkg) {
          readinessState = 'UNAVAILABLE';
          readinessReason = 'No existe package.json en la raíz del sandbox del usuario.';
          status = 'partial';
          executable = false;
        } else {
          readinessState = 'READY';
          readinessReason = 'package.json detectado; allowlist: test, build, typecheck, lint.';
        }
      } else if (t.readinessState === 'UNSUPPORTED') {
        readinessState = 'UNSUPPORTED';
        readinessReason =
          t.readinessReason || 'Capacidad registrada en catálogo sin adaptador ejecutable.';
        status = 'unavailable';
        available = false;
        executable = false;
      } else if (!available) {
        readinessState = 'UNAVAILABLE';
        readinessReason = t.readinessReason || 'Adaptador o servicio subyacente no disponible.';
      } else if (status === 'ready' && executable) {
        readinessState = 'READY';
      } else if (status === 'partial') {
        readinessState = 'AVAILABLE';
      } else {
        readinessState = 'DISCOVERED';
      }

      const successRate =
        st && st.count > 0 ? Number((st.successCount / st.count).toFixed(2)) : undefined;

      merged.set(t.id, {
        ...t,
        status,
        available,
        executable,
        readinessState,
        readinessReason,
        costTier: TOOL_COST_TIER[t.id] || (t.source === 'mcp' ? 'medium' : 'low'),
        successRate,
        checkedAt: nowIso,
        category: t.category || t.engine,
        capabilities: t.capabilities || TOOL_CAPABILITY_TAGS[t.id] || [t.engine, t.source],
        executionCount: st?.count ?? 0,
        lastExecutionStatus: st?.lastStatus,
        lastExecutedAt: st?.lastExecutedAt,
      });
    }
    return Array.from(merged.values());
  }

  private detectGitRepoSync(_ownerUid: string, relPath = '.', canonicalProjectRoot?: string): boolean {
    if (!canonicalProjectRoot || !canonicalProjectRoot.trim()) {
      return false;
    }
    try {
      const rootResolved = path.resolve(canonicalProjectRoot);
      let dir = path.resolve(rootResolved, relPath);
      if (dir !== rootResolved && !dir.startsWith(`${rootResolved}${path.sep}`)) {
        return false;
      }
      for (let i = 0; i < 6; i += 1) {
        if (fs.existsSync(path.join(dir, '.git'))) return true;
        if (dir === rootResolved || path.dirname(dir) === dir) break;
        dir = path.dirname(dir);
      }
      return false;
    } catch {
      return false;
    }
  }

  private detectSandboxPackageJson(_ownerUid: string, relPath = '.', canonicalProjectRoot?: string): boolean {
    if (!canonicalProjectRoot || !canonicalProjectRoot.trim()) {
      return false;
    }
    try {
      const rootResolved = path.resolve(canonicalProjectRoot);
      const dir = path.resolve(rootResolved, relPath);
      if (dir !== rootResolved && !dir.startsWith(`${rootResolved}${path.sep}`)) {
        return false;
      }
      return fs.existsSync(path.join(dir, 'package.json'));
    } catch {
      return false;
    }
  }

  private async isGitBinaryAvailable(): Promise<boolean> {
    if (this.cachedGitAvailable && Date.now() - this.cachedGitAvailable.checkedAt < 60_000) {
      return this.cachedGitAvailable.available;
    }
    try {
      await execFileAsync('which', ['git'], { timeout: 2500 });
      this.cachedGitAvailable = { checkedAt: Date.now(), available: true };
      return true;
    } catch {
      this.cachedGitAvailable = { checkedAt: Date.now(), available: false };
      return false;
    }
  }

  /**
   * Actively probes REAL runtime readiness for a single tool (or all tools if omitted).
   */
  async checkToolReadiness(
    ownerUid = 'local',
    toolId?: string,
    canonicalProjectRoot?: string
  ): Promise<{
    toolId?: string;
    tools: Array<{
      id: string;
      readinessState: ToolReadinessState;
      available: boolean;
      executable: boolean;
      reason?: string;
      costTier?: 'low' | 'medium' | 'high';
      successRate?: number;
      checkedAt: string;
    }>;
  }> {
    await this.isGitBinaryAvailable();
    await this.linuxWorker.probe();
    const list = this.listTools(ownerUid, canonicalProjectRoot).filter((t) => !toolId || t.id === toolId);
    return {
      toolId,
      tools: list.map((t) => ({
        id: t.id,
        readinessState: t.readinessState || (t.available ? 'AVAILABLE' : 'UNAVAILABLE'),
        available: t.available,
        executable: Boolean(t.executable),
        reason: t.readinessReason,
        costTier: t.costTier,
        successRate: t.successRate,
        checkedAt: t.checkedAt || new Date().toISOString(),
      })),
    };
  }

  /**
   * Contextual tool selection with explicit read-only policy enforcement.
   * Returns both selected tools (with reasons) and blocked tools (with block reasons).
   */
  selectToolsWithPolicy(options: {
    intent: string;
    ownerUid?: string;
    engines?: string[];
    agentRole?: string;
    agentSpecialty?: string;
    allowedTools?: string[];
    maxTools?: number;
    includeUnavailable?: boolean;
    readOnly?: boolean;
    canonicalProjectRoot?: string;
  }): {
    selected: Array<{ tool: UniversalToolDescriptor; score: number; reasons: string[] }>;
    blockedTools: BlockedToolSummary[];
  } {
    const ownerUid = options.ownerUid || 'local';
    const tools = this.listTools(ownerUid, options.canonicalProjectRoot);
    const intentTokens = Array.from(
      new Set(
        String(options.intent || '')
          .toLowerCase()
          .split(/[^a-z0-9áéíóúñ._-]+/i)
          .filter((t) => t.length >= 3)
      )
    );
    const roleText = `${options.agentRole || ''} ${options.agentSpecialty || ''}`.toLowerCase();
    const roleTokens = Array.from(
      new Set(roleText.split(/[^a-z0-9áéíóúñ_-]+/i).filter((t) => t.length >= 3))
    );
    const engineSet = new Set(options.engines || []);
    const allowedSet = new Set((options.allowedTools || []).map((a) => a.toLowerCase()));

    const scored: Array<{ tool: UniversalToolDescriptor; score: number; reasons: string[] }> = [];
    const blockedTools: BlockedToolSummary[] = [];

    for (const tool of tools) {
      const readiness = tool.readinessState || (tool.available ? 'AVAILABLE' : 'UNAVAILABLE');
      if (!options.includeUnavailable && (readiness === 'UNAVAILABLE' || readiness === 'BLOCKED')) {
        continue;
      }

      if (options.readOnly) {
        const blockReason = getReadOnlyBlockReason(tool);
        if (blockReason) {
          blockedTools.push({
            id: tool.id,
            name: tool.name,
            riskLevel: tool.riskLevel,
            permissions: [...tool.permissions],
            reason: blockReason,
          });
          continue;
        }
      }

      let score = 0;
      const reasons: string[] = [];
      const hay = `${tool.id} ${tool.name} ${tool.description} ${(tool.capabilities || []).join(' ')}`.toLowerCase();

      // 1. Objective alignment
      let intentHits = 0;
      for (const tok of intentTokens) {
        if (hay.includes(tok)) intentHits += 1;
      }
      if (intentHits > 0) {
        score += Math.min(8, intentHits * 2);
        reasons.push(`coincidencia con intención (${intentHits})`);
      }

      // 2. Engine affinity
      if (engineSet.has(tool.engine)) {
        score += 3;
        reasons.push(`motor:${tool.engine}`);
      }

      // 3. Agent role/specialty & allowedTools compatibility
      let roleHits = 0;
      for (const tok of roleTokens) {
        if (hay.includes(tok)) roleHits += 1;
      }
      if (roleHits > 0) {
        score += Math.min(6, roleHits * 1.5);
        reasons.push(`afinidad con rol (${roleHits})`);
      }
      if (
        allowedSet.size > 0 &&
        (allowedSet.has(tool.id.toLowerCase()) ||
          Array.from(allowedSet).some((a) => tool.id.toLowerCase().includes(a) || (tool.capabilities || []).some((c) => a.includes(c))))
      ) {
        score += 2.5;
        reasons.push('autorizada por agente');
      }

      // 4. Real readiness boost / penalty
      if (readiness === 'READY') {
        score += 3;
        reasons.push('estado:READY');
      } else if (readiness === 'AVAILABLE') {
        score += 1;
        reasons.push('estado:AVAILABLE');
      } else {
        score -= 5;
        reasons.push(`estado:${readiness}`);
      }

      // 5. Risk & cost preference (prefer low-risk, low-cost when tied)
      if (tool.riskLevel === 'LOW') {
        score += 1;
        if (options.readOnly) reasons.push('solo lectura verificable');
      } else if (tool.riskLevel === 'SENSITIVE') {
        score -= 1.5;
      }

      if (tool.costTier === 'low') score += 0.8;
      else if (tool.costTier === 'high') score -= 0.5;

      // 6. Historical reliability
      if (typeof tool.successRate === 'number') {
        score += (tool.successRate - 0.5) * 2;
        reasons.push(`éxito histórico:${Math.round(tool.successRate * 100)}%`);
      }

      if (score > 0.5) {
        scored.push({ tool, score: Number(score.toFixed(2)), reasons });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    const maxTools = Math.max(1, Math.min(20, options.maxTools ?? 6));
    return {
      selected: scored.slice(0, maxTools),
      blockedTools,
    };
  }

  /**
   * Contextual tool selection (Dispatcher 3.0): evaluates objective tokens, engine affinity,
   * agent specialty/allowedTools, real readinessState, risk level, historical success rate, and cost tier.
   */
  selectToolsContextual(options: {
    intent: string;
    ownerUid?: string;
    engines?: string[];
    agentRole?: string;
    agentSpecialty?: string;
    allowedTools?: string[];
    maxTools?: number;
    includeUnavailable?: boolean;
    readOnly?: boolean;
    canonicalProjectRoot?: string;
  }): Array<{ tool: UniversalToolDescriptor; score: number; reasons: string[] }> {
    return this.selectToolsWithPolicy(options).selected;
  }

  /**
   * Matches tools dynamically against an intent string using contextual scoring (backward compatible).
   */
  matchToolsForIntent(intent: string, ownerUid = 'local', readOnly?: boolean): UniversalToolDescriptor[] {
    return this.selectToolsContextual({ intent, ownerUid, maxTools: 12, readOnly }).map((x) => x.tool);
  }

  listExecutions(ownerUid = 'local', limit = 60): ToolDispatchResult[] {
    return this.history
      .filter((h) => ownerUid === '*' || h.ownerUid === ownerUid)
      .slice(-Math.max(1, Math.min(200, limit)))
      .map((h) => h.result)
      .reverse();
  }

  private recordResult(
    ownerUid: string,
    result: ToolDispatchResult,
    descriptor?: UniversalToolDescriptor
  ): ToolDispatchResult {
    const prev = this.stats.get(result.toolId);
    this.stats.set(result.toolId, {
      count: (prev?.count ?? 0) + 1,
      successCount: (prev?.successCount ?? 0) + (result.ok ? 1 : 0),
      lastStatus: result.status,
      lastExecutedAt: result.executedAt,
    });
    this.history.push({ ownerUid, result });
    if (this.history.length > UniversalExecutionDispatcher.MAX_HISTORY) {
      this.history.shift();
    }
    const auditDecision =
      result.status === 'WAITING_APPROVAL'
        ? 'requires_approval'
        : result.status === 'BLOCKED' || result.status === 'DENIED'
          ? 'denied'
          : result.status === 'UNAVAILABLE'
            ? 'unavailable'
            : result.status === 'UNSUPPORTED'
              ? 'unsupported'
              : result.status === 'VERIFICATION_FAILED'
                ? 'verification_failed'
                : result.status === 'TIMEOUT' || result.status === 'TIMED_OUT'
                  ? 'timed_out'
                  : result.status === 'CANCELLED'
                    ? 'cancelled'
                    : result.status === 'SIMULATED'
                      ? 'simulated'
                      : result.status === 'EXECUTED' || result.status === 'SUCCEEDED'
                        ? 'verified'
                        : 'failed';
    this.verifier.recordAuditEvent({
      ownerUid,
      actor: result.agentId || 'universal-dispatcher',
      taskId: result.taskId,
      capability: `dispatch:${result.toolId}`,
      decision: auditDecision,
      riskLevel: descriptor?.riskLevel || 'CONTROLLED',
      payload: {
        dispatchId: result.dispatchId,
        status: result.status,
        canonicalStatus: result.canonicalStatus,
        verified: Boolean(result.verified),
        simulated: Boolean(result.simulated),
        verificationMethod: result.verification?.method,
        diffSummary: result.verification?.diffSummary,
        engine: result.engine,
        durationMs: result.durationMs,
        evidenceCount: result.evidences.length,
        error: result.error,
      },
    });
    return result;
  }

  private toCanonicalStatus(
    status: ToolDispatchStatus
  ): Exclude<ToolDispatchStatus, 'EXECUTED' | 'TIMEOUT' | 'BLOCKED'> {
    if (status === 'EXECUTED') return 'SUCCEEDED';
    if (status === 'TIMEOUT') return 'TIMED_OUT';
    if (status === 'BLOCKED') return 'DENIED';
    return status;
  }

  private makeResult(
    req: ToolDispatchRequest,
    dispatchId: string,
    t0: number,
    partial: Omit<ToolDispatchResult, 'dispatchId' | 'toolId' | 'durationMs' | 'executedAt' | 'taskId' | 'agentId'>
  ): ToolDispatchResult {
    let status = partial.status;
    let ok = partial.ok;
    let error = partial.error;
    let simulated = Boolean(partial.simulated || partial.evidences.some((e) => e.simulated));
    let hasVerifiedRealEvidence = partial.evidences.some(
      (e) => e.verified && !e.simulated && e.verificationStatus !== 'verification_failed'
    );
    let verified = Boolean(partial.verified ?? (ok && hasVerifiedRealEvidence && !simulated));

    // HARD M-002 FAIL-CLOSED INVARIANT:
    // Never allow EXECUTED/SUCCEEDED when simulation, ok=false, verification failure, or zero real verified evidence.
    if (status === 'WAITING_APPROVAL') {
      ok = false;
      verified = false;
    } else if (status === 'SIMULATED' || simulated) {
      status = 'SIMULATED';
      simulated = true;
      ok = false;
      verified = false;
      if (!error) {
        error = 'Operación simulada: no constituye ejecución real verificada.';
      }
    } else if (status === 'EXECUTED' || status === 'SUCCEEDED') {
      const hasVerificationFailure =
        partial.verification?.verified === false ||
        partial.evidences.some((e) => e.verificationStatus === 'verification_failed');
      if (!ok || hasVerificationFailure || !hasVerifiedRealEvidence) {
        status = 'VERIFICATION_FAILED';
        ok = false;
        verified = false;
        if (!error) {
          error = hasVerificationFailure
            ? partial.verification?.reason || 'La verificación posterior de la operación falló.'
            : 'No se obtuvo evidencia real verificada para confirmar éxito.';
        }
      } else {
        verified = true;
      }
    } else if (
      status === 'FAILED' ||
      status === 'BLOCKED' ||
      status === 'DENIED' ||
      status === 'UNAVAILABLE' ||
      status === 'UNSUPPORTED' ||
      status === 'TIMEOUT' ||
      status === 'TIMED_OUT' ||
      status === 'CANCELLED' ||
      status === 'VERIFICATION_FAILED'
    ) {
      ok = false;
      verified = false;
    }

    const unifiedState = normalizePipelineState(status, {
      verified,
      simulated,
      hasVerifiedEvidence: hasVerifiedRealEvidence,
    });

    return {
      dispatchId,
      toolId: req.toolId,
      taskId: req.taskId,
      agentId: req.agentId,
      durationMs: Date.now() - t0,
      executedAt: new Date().toISOString(),
      ...partial,
      ok,
      status,
      canonicalStatus: this.toCanonicalStatus(status),
      unifiedState,
      verified,
      simulated: simulated || undefined,
      error,
    };
  }

  private requireProjectContext(
    req: ToolDispatchRequest,
    ownerUid: string
  ): { ok: true; ctx: Readonly<AutonomousExecutionContext> } | { ok: false; error: string } {
    const check = validateAutonomousExecutionContext(req.executionContext, {
      requireProject: true,
      expectedOwnerUid: ownerUid,
      requireCanonicalRootExists: true,
    });
    if (!check.valid) {
      return { ok: false, error: check.reason };
    }
    const overrideCheck = validateNoContextOverrideArgs(
      req.args as Record<string, unknown> | undefined,
      check.context
    );
    if (!overrideCheck.ok) {
      return { ok: false, error: overrideCheck.reason };
    }
    return { ok: true, ctx: check.context };
  }

  private checkPermission(
    ownerUid: string,
    req: ToolDispatchRequest,
    category: PermissionCategory,
    title: string,
    target: string,
    ctx?: Readonly<AutonomousExecutionContext>
  ): { ok: true } | { ok: false; approvalId: string } {
    if (req.approvalId) {
      const consumed = this.permissions.consumeApprovedRequest(req.approvalId, ownerUid, category, {
        expectedTaskId: req.taskId,
        expectedProjectId: ctx?.projectId,
        expectedSessionId: ctx?.sessionId,
        expectedCanonicalProjectRoot: ctx?.canonicalProjectRoot,
        expectedOperationIntent: ctx?.operationIntent,
        expectedTarget: target,
        requestedTools: [req.toolId],
        requireScopeBinding: Boolean(ctx?.projectId),
      });
      if (consumed) return { ok: true };
    }
    const apr = this.permissions.requestApproval({
      ownerUid,
      taskId: req.taskId,
      projectId: ctx?.projectId || undefined,
      projectPath: ctx?.projectPath || undefined,
      canonicalProjectRoot: ctx?.canonicalProjectRoot || undefined,
      sessionId: ctx?.sessionId || undefined,
      operationIntent: ctx?.operationIntent,
      category,
      title,
      description: `Tool dispatcher solicitó ${req.toolId} sobre ${target}.`,
      target,
      payloadSummary: {
        toolId: req.toolId,
        argsKeys: Object.keys(req.args || {}),
        ...(ctx?.projectId ? { projectId: ctx.projectId } : {}),
        ...(ctx?.projectPath ? { projectPath: ctx.projectPath } : {}),
        ...(ctx?.canonicalProjectRoot ? { canonicalProjectRoot: ctx.canonicalProjectRoot } : {}),
        ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
        ...(ctx?.operationIntent ? { operationIntent: ctx.operationIntent } : {}),
      },
    });
    return { ok: false, approvalId: apr.id };
  }

  /**
   * Executes a single registered tool through its REAL adapter with timeout,
   * AbortSignal cancellation, strict AutonomousExecutionContext isolation,
   * mandatory approval checks, and verifiable EvidenceItems.
   */
  async dispatchTool(
    req: ToolDispatchRequest,
    ownerUid = 'local',
    outerSignal?: AbortSignal
  ): Promise<ToolDispatchResult> {
    const t0 = Date.now();
    const dispatchId = `disp-${crypto.randomUUID().slice(0, 8)}`;
    const args = (req.args || {}) as Record<string, unknown>;
    const cleanOwnerUid = typeof ownerUid === 'string' ? ownerUid.trim() : '';
    if (!cleanOwnerUid) {
      return this.recordResult(
        'unknown',
        this.makeResult(req, dispatchId, t0, {
          ok: false,
          status: 'BLOCKED',
          engine: 'orchestrator',
          evidences: [],
          error: 'Operación bloqueada (fail-closed): ownerUid ausente o inválido.',
        })
      );
    }
    const providedRoot =
      req.executionContext &&
      typeof req.executionContext === 'object' &&
      typeof req.executionContext.canonicalProjectRoot === 'string'
        ? req.executionContext.canonicalProjectRoot
        : undefined;
    const tools = this.listTools(cleanOwnerUid, providedRoot);
    const descriptor = tools.find((t) => t.id === req.toolId);

    if (!descriptor) {
      return this.recordResult(
        cleanOwnerUid,
        this.makeResult(req, dispatchId, t0, {
          ok: false,
          status: 'UNAVAILABLE',
          engine: 'orchestrator',
          evidences: [],
          error: `Herramienta "${req.toolId}" no está registrada en Universal Tool Registry.`,
        })
      );
    }

    // If caller provided an executionContext, validate it up front (fail-closed).
    if (req.executionContext !== undefined) {
      const preCheck = validateAutonomousExecutionContext(req.executionContext, {
        requireProject: false,
        expectedOwnerUid: cleanOwnerUid,
      });
      if (!preCheck.valid) {
        return this.recordResult(
          cleanOwnerUid,
          this.makeResult(req, dispatchId, t0, {
            ok: false,
            status: 'BLOCKED',
            engine: descriptor.engine,
            evidences: [],
            error: preCheck.reason,
          }),
          descriptor
        );
      }
      const preOverride = validateNoContextOverrideArgs(args, preCheck.context);
      if (!preOverride.ok) {
        return this.recordResult(
          cleanOwnerUid,
          this.makeResult(req, dispatchId, t0, {
            ok: false,
            status: 'BLOCKED',
            engine: descriptor.engine,
            evidences: [],
            error: preOverride.reason,
          }),
          descriptor
        );
      }
      // M-003 identity continuity check: taskId context must match dispatch executionContext
      if (req.taskId) {
        const linkedTask = this.verifier.getTask(req.taskId, cleanOwnerUid);
        if (linkedTask) {
          const continuity = verifyContextIdentityContinuity(
            {
              ownerUid: linkedTask.ownerUid,
              projectId: linkedTask.projectId,
              canonicalProjectRoot: linkedTask.canonicalProjectRoot,
              sessionId: linkedTask.sessionId,
            },
            extractIdentityFromContext(preCheck.context)
          );
          if (!continuity.ok) {
            return this.recordResult(
              cleanOwnerUid,
              this.makeResult(req, dispatchId, t0, {
                ok: false,
                status: 'BLOCKED',
                engine: descriptor.engine,
                evidences: [],
                error: continuity.reason,
              }),
              descriptor
            );
          }
        }
      }
    }

    // HARD BACKEND IMMUTABLE READ-ONLY ISOLATION:
    // Enforce whether the caller explicitly requested readOnly OR executionContext.readOnly
    // OR the linked task OR ANY ancestor task has an immutable READ policy.
    // Passing readOnly: false can NEVER weaken a parent, task, or context policy.
    const taskPolicy = req.taskId ? this.verifier.getEffectivePolicy(req.taskId, cleanOwnerUid) : undefined;
    const parentPolicy = req.parentTaskId ? this.verifier.getEffectivePolicy(req.parentTaskId, cleanOwnerUid) : undefined;
    const effectiveReadOnly =
      req.readOnly === true ||
      req.executionContext?.readOnly === true ||
      taskPolicy?.isReadOnly === true ||
      parentPolicy?.isReadOnly === true;
    if (effectiveReadOnly) {
      const blockReason = getReadOnlyBlockReason(descriptor);
      if (blockReason) {
        return this.recordResult(
          cleanOwnerUid,
          this.makeResult(req, dispatchId, t0, {
            ok: false,
            status: 'BLOCKED',
            engine: descriptor.engine,
            evidences: [],
            error: `Bloqueado por política inmutable READ: ${blockReason}`,
          }),
          descriptor
        );
      }
      if (req.toolId.startsWith('mcp:')) {
        const parts = req.toolId.split(':');
        const serverId = parts[1] || '';
        const toolName = parts.slice(2).join(':');
        if (this.mcpManager.isToolMutating(serverId, toolName, cleanOwnerUid)) {
          return this.recordResult(
            cleanOwnerUid,
            this.makeResult(req, dispatchId, t0, {
              ok: false,
              status: 'BLOCKED',
              engine: 'mcp',
              evidences: [],
              error: `Bloqueado por aislamiento de solo lectura: la herramienta MCP "${toolName}" es mutante o no está verificada como solo lectura.`,
            }),
            descriptor
          );
        }
      }
    }

    if (outerSignal?.aborted) {
      return this.recordResult(
        cleanOwnerUid,
        this.makeResult(req, dispatchId, t0, {
          ok: false,
          status: 'CANCELLED',
          engine: descriptor.engine,
          evidences: [],
          error: 'Despacho cancelado antes de iniciar.',
        }),
        descriptor
      );
    }

    const timeoutMs = Math.max(500, Math.min(120_000, req.timeoutMs ?? descriptor.timeoutMs ?? 30_000));
    const localController = new AbortController();
    const onOuterAbort = () => localController.abort(outerSignal?.reason);
    outerSignal?.addEventListener('abort', onOuterAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      localController.abort(new Error(`Timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    const finish = (
      partial: Omit<ToolDispatchResult, 'dispatchId' | 'toolId' | 'durationMs' | 'executedAt' | 'taskId' | 'agentId'>
    ) => this.recordResult(cleanOwnerUid, this.makeResult(req, dispatchId, t0, partial), descriptor);

    try {
      const evidences: EvidenceItem[] = [];

      // 1. Real read-only specialized capability analyzers (`cap:<id>`)
      if (req.toolId.startsWith('cap:')) {
        if (!this.toolRegistry) {
          return finish({
            ok: false,
            status: 'UNAVAILABLE',
            engine: 'capability',
            evidences: [],
            error: 'ToolCapabilityRegistry no está inicializado.',
          });
        }
        const ctxRes = this.requireProjectContext(req, cleanOwnerUid);
        if (!ctxRes.ok) {
          return finish({
            ok: false,
            status: 'BLOCKED',
            engine: 'capability',
            evidences: [],
            error: ctxRes.error,
          });
        }
        if (!ctxRes.ctx.permissions.authorizedRead) {
          return finish({
            ok: false,
            status: 'BLOCKED',
            engine: 'capability',
            evidences: [],
            error: 'Bloqueado: el contexto no tiene permiso authorizedRead para analizar el proyecto.',
          });
        }
        const capId = req.toolId.slice(4);
        const projectRoot = ctxRes.ctx.canonicalProjectRoot;
        const rel = typeof args.relPath === 'string' && args.relPath.trim() ? args.relPath.trim() : '.';
        let targetDir: string;
        try {
          targetDir = this.permissions.assertPathWithinRoot(rel, projectRoot, { rejectAbsolute: true });
        } catch (pathErr) {
          return finish({
            ok: false,
            status: 'BLOCKED',
            engine: 'capability',
            evidences: [],
            error: pathErr instanceof Error ? pathErr.message : String(pathErr),
          });
        }
        if (!this.toolRegistry.hasExecutableAdapter(capId)) {
          return finish({
            ok: false,
            status: 'UNSUPPORTED',
            verified: false,
            engine: 'capability',
            evidences: [],
            error: `Capacidad "${capId}" no cuenta con ejecutor real en ToolCapabilityRegistry.`,
          });
        }
        const execArgs: Record<string, unknown> = {};
        if (typeof args.focus === 'string') execArgs.focus = args.focus;
        if (typeof args.query === 'string') execArgs.query = args.query;
        if (typeof args.maxFiles === 'number') execArgs.maxFiles = args.maxFiles;

        const run = this.toolRegistry.executeCapability(capId, targetDir, execArgs);
        const notExecuted = run.metrics?.executed === false;
        const validSha = typeof run.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(run.sha256);
        const detail = `${run.summary}${run.findings.length > 0 ? ` [hallazgos=${run.findings.length}${run.ok ? '' : ', gate=FAIL'}]` : ''}`;
        if (notExecuted) {
          return finish({
            ok: false,
            status: run.metrics?.status === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'UNSUPPORTED',
            verified: false,
            engine: 'capability',
            output: run,
            evidences: [],
            error: run.summary,
          });
        }
        const ev = this.verifier.createEvidence({
          type: 'tool_response',
          label: `Capability ${capId}${run.domain ? ` (${run.domain})` : ''}`,
          verified: run.ok && validSha,
          verificationStatus: run.ok ? (validSha ? 'verified' : 'verification_failed') : 'unverified',
          detail,
          sha256: run.sha256,
          path: targetDir,
        });
        evidences.push(ev);
        if (run.ok && !validSha) {
          return finish({
            ok: false,
            status: 'VERIFICATION_FAILED',
            verified: false,
            engine: 'capability',
            output: run,
            evidences,
            verification: {
              verified: false,
              method: 'capability_scan_hash',
              hashMatches: false,
              reason: `La capacidad "${capId}" no produjo evidencia SHA-256 válida.`,
            },
            error: `Verificación fallida: la capacidad "${capId}" no devolvió un hash SHA-256 válido.`,
          });
        }
        return finish({
          ok: run.ok,
          status: run.ok ? 'EXECUTED' : 'FAILED',
          verified: run.ok && validSha,
          engine: 'capability',
          output: run,
          evidences,
          verification: {
            verified: run.ok && validSha,
            method: 'capability_scan_hash',
            observedSha256: run.sha256,
            hashMatches: validSha,
            reason: run.ok ? undefined : run.summary,
          },
          error: run.ok ? undefined : run.summary,
        });
      }

      // 2. MCP remote tool (`mcp:<serverId>:<toolName>`)
      if (req.toolId.startsWith('mcp:')) {
        const parts = req.toolId.split(':');
        const serverId = parts[1];
        const toolName = parts.slice(2).join(':');
        if (!serverId || !toolName) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'mcp',
            evidences: [],
            error: `Identificador MCP inválido: ${req.toolId}`,
          });
        }
        if (!descriptor.available) {
          return finish({
            ok: false,
            status: 'UNAVAILABLE',
            engine: 'mcp',
            evidences: [],
            error: `Servidor MCP "${serverId}" no está conectado.`,
          });
        }
        const ctxRes = this.requireProjectContext(req, cleanOwnerUid);
        if (!ctxRes.ok) {
          return finish({
            ok: false,
            status: 'BLOCKED',
            engine: 'mcp',
            evidences: [],
            error: ctxRes.error,
          });
        }
        const mcpCtx = ctxRes.ctx;
        const pathCheck = validatePathArgsWithinRoot(
          args,
          mcpCtx.canonicalProjectRoot,
          (cand, root) => this.permissions.assertPathWithinRoot(cand, root)
        );
        if (!pathCheck.ok) {
          return finish({
            ok: false,
            status: 'BLOCKED',
            engine: 'mcp',
            evidences: [],
            error: `Acceso MCP bloqueado: ${pathCheck.reason}`,
          });
        }
        const isMutatingMcp = this.mcpManager.isToolMutating(serverId, toolName, cleanOwnerUid);
        let approvedMutating = false;
        if (isMutatingMcp) {
          if (effectiveReadOnly || !mcpCtx.permissions.canMutateFiles) {
            return finish({
              ok: false,
              status: 'BLOCKED',
              engine: 'mcp',
              evidences: [],
              error: `Bloqueado por aislamiento de solo lectura: MCP "${toolName}" es mutante.`,
            });
          }
          const perm = this.checkPermission(
            cleanOwnerUid,
            req,
            'mcp_tool_mutate',
            `Ejecutar herramienta MCP mutante ${toolName}`,
            `mcp:${serverId}:${toolName}`,
            mcpCtx
          );
          if (!perm.ok) {
            return finish({
              ok: false,
              status: 'WAITING_APPROVAL',
              engine: 'mcp',
              evidences: [],
              pendingApprovalId: perm.approvalId,
              error: `Herramienta MCP "${toolName}" requiere aprobación explícita de un solo uso.`,
            });
          }
          approvedMutating = true;
        }
        const mcpRes = await this.mcpManager.callTool(serverId, toolName, args, {
          ownerUid: cleanOwnerUid,
          executionContext: mcpCtx,
          projectId: mcpCtx.projectId,
          sessionId: mcpCtx.sessionId,
          canonicalProjectRoot: mcpCtx.canonicalProjectRoot,
          readOnly: effectiveReadOnly,
          approvedMutating,
          signal: localController.signal,
        });
        const isEmptyContent =
          !Array.isArray(mcpRes.content) || mcpRes.content.length === 0;
        const rawPayload = JSON.stringify(mcpRes.content ?? null);
        const mcpSha256 = crypto.createHash('sha256').update(rawPayload).digest('hex');
        if (!mcpRes.isError && isEmptyContent) {
          const evEmpty = this.verifier.createEvidence({
            type: 'tool_response',
            label: `MCP ${serverId}/${toolName} (respuesta vacía)`,
            verified: false,
            verificationStatus: 'verification_failed',
            sha256: mcpSha256,
            detail: 'La herramienta MCP respondió sin contenido verificable.',
          });
          evidences.push(evEmpty);
          return finish({
            ok: false,
            status: 'VERIFICATION_FAILED',
            verified: false,
            engine: 'mcp',
            output: mcpRes,
            evidences,
            verification: {
              verified: false,
              method: 'mcp_response_check',
              observedSha256: mcpSha256,
              reason: 'Respuesta MCP vacía o malformada.',
            },
            error: 'Verificación fallida: la herramienta MCP devolvió una respuesta vacía.',
          });
        }
        const ev = this.verifier.createEvidence({
          type: 'tool_response',
          label: `MCP ${serverId}/${toolName}`,
          verified: !mcpRes.isError && !isEmptyContent,
          verificationStatus: !mcpRes.isError ? 'verified' : 'unverified',
          sha256: mcpSha256,
          detail: rawPayload.slice(0, 400),
        });
        evidences.push(ev);
        return finish({
          ok: !mcpRes.isError,
          status: mcpRes.isError ? 'FAILED' : 'EXECUTED',
          verified: !mcpRes.isError,
          engine: 'mcp',
          output: mcpRes,
          evidences,
          verification: {
            verified: !mcpRes.isError,
            method: 'mcp_response_check',
            observedSha256: mcpSha256,
            hashMatches: !mcpRes.isError,
          },
          error: mcpRes.isError ? 'La herramienta MCP devolvió isError=true.' : undefined,
        });
      }

      // 3. Computer Use tools
      if (req.toolId === 'native:computer_use.probe') {
        const probeRes = await this.computerUse.executeAction({ action: 'probe' }, ownerUid, localController.signal);
        if (probeRes.evidence) evidences.push(probeRes.evidence);
        return finish({
          ok: probeRes.ok,
          status: probeRes.ok ? 'EXECUTED' : 'FAILED',
          engine: 'computer_use',
          output: probeRes.data,
          evidences,
          error: probeRes.error,
        });
      }

      if (req.toolId === 'native:computer_use.interact') {
        const cuReq = {
          ...(args as unknown as DesktopActionRequest),
          approvalId: req.approvalId || (typeof args.approvalId === 'string' ? args.approvalId : undefined),
        };
        if (!cuReq.action) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'computer_use',
            evidences: [],
            error: 'Se requiere args.action para native:computer_use.interact.',
          });
        }
        const res = await this.computerUse.executeAction(cuReq, ownerUid, localController.signal);
        if (res.evidence) evidences.push(res.evidence);
        return finish({
          ok: res.ok,
          status: res.requiresApproval
            ? 'WAITING_APPROVAL'
            : res.unavailableReason
              ? 'UNAVAILABLE'
              : res.ok
                ? 'EXECUTED'
                : 'FAILED',
          engine: 'computer_use',
          output: res,
          evidences,
          pendingApprovalId: res.approvalRequest?.id,
          error: res.error,
        });
      }

      if (req.toolId === 'native:computer_use.linux_worker') {
        const shouldConnect = Boolean(args.connect);
        const toolName = typeof args.toolName === 'string' ? args.toolName.trim() : '';
        if (toolName) {
          const ctxRes = this.requireProjectContext(req, cleanOwnerUid);
          if (!ctxRes.ok) {
            return finish({
              ok: false,
              status: 'BLOCKED',
              engine: 'computer_use',
              evidences: [],
              error: `Bloqueado en linux_worker: ${ctxRes.error}`,
            });
          }
          const workerCtx = ctxRes.ctx;
          const workerArgs =
            args.args && typeof args.args === 'object' && !Array.isArray(args.args)
              ? (args.args as Record<string, unknown>)
              : {};
          const overrideCheck = validateNoContextOverrideArgs(workerArgs, workerCtx);
          if (!overrideCheck.ok) {
            return finish({
              ok: false,
              status: 'BLOCKED',
              engine: 'computer_use',
              evidences: [],
              error: overrideCheck.reason,
            });
          }
          const pathCheck = validatePathArgsWithinRoot(
            workerArgs,
            workerCtx.canonicalProjectRoot,
            (cand, root) => this.permissions.assertPathWithinRoot(cand, root)
          );
          if (!pathCheck.ok) {
            return finish({
              ok: false,
              status: 'BLOCKED',
              engine: 'computer_use',
              evidences: [],
              error: `Bloqueado en linux_worker: ${pathCheck.reason}`,
            });
          }
          const readOnlySafe = isLinuxWorkerToolReadOnly(toolName);
          let approvedMutating = false;
          if (!readOnlySafe) {
            if (effectiveReadOnly || !workerCtx.permissions.canMutateFiles) {
              return finish({
                ok: false,
                status: 'BLOCKED',
                engine: 'computer_use',
                evidences: [],
                error: `Bloqueado en linux_worker: modo solo lectura no permite ejecutar "${toolName}".`,
              });
            }
            const perm = this.checkPermission(
              cleanOwnerUid,
              req,
              'desktop_input',
              `Ejecutar operación en linux_worker: ${toolName}`,
              `linux_worker:${toolName}`,
              workerCtx
            );
            if (!perm.ok) {
              return finish({
                ok: false,
                status: 'WAITING_APPROVAL',
                engine: 'computer_use',
                evidences: [],
                pendingApprovalId: perm.approvalId,
                error: `La operación "${toolName}" en linux_worker requiere aprobación explícita.`,
              });
            }
            approvedMutating = true;
          }
          const workerSt = this.linuxWorker.getStatus();
          if (!workerSt.connected) {
            return finish({
              ok: false,
              status: 'UNAVAILABLE',
              engine: 'computer_use',
              output: workerSt,
              evidences: [],
              error: `computer-use-linux worker no está conectado (etapa actual: ${workerSt.stage}).`,
            });
          }
          const callRes = await this.linuxWorker.callTool(toolName, workerArgs, {
            ownerUid: cleanOwnerUid,
            executionContext: workerCtx,
            readOnly: effectiveReadOnly,
            approvedMutating,
            timeoutMs,
            signal: localController.signal,
          });
          const ev = this.verifier.createEvidence({
            type: 'desktop_action',
            label: `computer-use-linux:${toolName}`,
            verified: callRes.ok,
            detail: callRes.ok
              ? `Roundtrip stdio MCP completado (${callRes.durationMs}ms).`
              : callRes.error || 'Error en worker stdio MCP.',
          });
          evidences.push(ev);
          return finish({
            ok: callRes.ok,
            status: callRes.blocked ? 'BLOCKED' : callRes.ok ? 'EXECUTED' : 'FAILED',
            engine: 'computer_use',
            output: { ...callRes, workerStatus: this.linuxWorker.getStatus() },
            evidences,
            error: callRes.error,
          });
        }

        const status = shouldConnect
          ? await this.linuxWorker.connect({ timeoutMs })
          : await this.linuxWorker.probe();
        const probeOk = shouldConnect ? status.connected : status.detected;
        const probeDetail = `stage=${status.stage}, detected=${status.detected}, available=${status.available}, connected=${status.connected}, tools=${status.toolsCount}`;
        const probeSha = crypto.createHash('sha256').update(probeDetail).digest('hex');
        const ev = this.verifier.createEvidence({
          type: 'desktop_probe',
          label: `computer-use-linux worker (${status.stage})`,
          verified: probeOk,
          verificationStatus: probeOk ? 'verified' : 'unverified',
          sha256: probeSha,
          detail: probeDetail,
        });
        evidences.push(ev);
        return finish({
          ok: probeOk,
          status: probeOk ? 'EXECUTED' : 'UNAVAILABLE',
          verified: probeOk,
          engine: 'computer_use',
          output: status,
          evidences,
          verification: {
            verified: probeOk,
            method: 'probe_check',
            observedSha256: probeSha,
            reason: probeOk
              ? undefined
              : shouldConnect
                ? status.lastError || 'No se pudo conectar el worker.'
                : 'Binario computer-use-linux no detectado en este entorno.',
          },
          error: probeOk
            ? undefined
            : shouldConnect
              ? status.lastError || 'No se pudo conectar el worker.'
              : 'computer-use-linux worker no detectado en este entorno.',
        });
      }

      // 4. Browser tools
      if (req.toolId === 'native:browser.extract') {
        const url = typeof args.url === 'string' ? args.url.trim() : '';
        if (!url) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'browser',
            evidences: [],
            error: 'Se requiere args.url para native:browser.extract.',
          });
        }
        const tab = await this.browser.openAndExtract({
          url,
          ownerUid,
          preferEngine:
            (args.preferEngine as 'auto' | 'http_dom' | 'cdp_remote' | 'firefox_webdriver') || 'auto',
          signal: localController.signal,
        });
        const ev = this.verifier.createEvidence({
          type: 'dom_extract',
          label: `URL extraída: ${tab.title}`,
          verified: tab.status === 'ready',
          url: tab.url,
          detail: `${tab.linksCount} enlaces, ${tab.headings.length} encabezados, motor=${tab.engine}.`,
        });
        evidences.push(ev);
        return finish({
          ok: tab.status === 'ready',
          status: tab.status === 'ready' ? 'EXECUTED' : 'FAILED',
          engine: 'browser',
          output: tab,
          evidences,
          error: tab.lastError,
        });
      }

      if (req.toolId === 'native:browser.research') {
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        if (!query) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'browser',
            evidences: [],
            error: 'Se requiere args.query para native:browser.research.',
          });
        }
        const maxSources = typeof args.maxSources === 'number' ? Math.max(1, Math.min(5, args.maxSources)) : 3;
        const report = await this.browser.researchAndCompare({
          query: query.slice(0, 200),
          maxSources,
          ownerUid,
          signal: localController.signal,
        });
        const ev = this.verifier.createEvidence({
          type: 'report',
          label: `Investigación web (${report.totalSourcesOpened}/${report.sources.length} fuentes)`,
          verified: report.totalSourcesOpened > 0,
          detail: report.query,
        });
        evidences.push(ev);
        return finish({
          ok: report.totalSourcesOpened > 0,
          status: report.totalSourcesOpened > 0 ? 'EXECUTED' : 'FAILED',
          engine: 'browser',
          output: report,
          evidences,
          error: report.totalSourcesOpened === 0 ? 'No se pudo abrir ninguna fuente web.' : undefined,
        });
      }

      if (req.toolId === 'native:browser.interact') {
        const brReq: BrowserInteractiveActionRequest = {
          ...(args as unknown as BrowserInteractiveActionRequest),
          approvalId: req.approvalId || (typeof args.approvalId === 'string' ? args.approvalId : undefined),
        };
        if (!brReq.action) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'browser',
            evidences: [],
            error: 'Se requiere args.action para native:browser.interact.',
          });
        }
        const res = await this.browser.performAction(brReq, ownerUid);
        if (res.evidence) evidences.push(res.evidence);
        return finish({
          ok: res.ok,
          status: res.requiresApproval ? 'WAITING_APPROVAL' : res.ok ? 'EXECUTED' : 'FAILED',
          engine: 'browser',
          output: res,
          evidences,
          pendingApprovalId: res.approvalRequest?.id,
          error: res.error,
        });
      }

      // 5. Workflow tools
      if (req.toolId === 'native:workflow.status' || req.toolId === 'native:workflow.engine') {
        const wfs = this.workflows.listWorkflows(ownerUid);
        const sched = this.workflows.getSchedulerStatus(ownerUid);
        const ev = this.verifier.createEvidence({
          type: 'report',
          label: 'Estado de Workflows y Programador',
          verified: true,
          detail: `${wfs.length} flujo(s) guardado(s), ${sched.scheduledActive} programado(s), ${sched.recoveredOverdueCount} vencido(s).`,
        });
        evidences.push(ev);
        return finish({
          ok: true,
          status: 'EXECUTED',
          engine: 'workflow',
          output: { workflows: wfs, scheduler: sched },
          evidences,
        });
      }

      if (req.toolId === 'native:workflow.run') {
        const ctxRes = this.requireProjectContext(req, cleanOwnerUid);
        if (!ctxRes.ok) {
          return finish({
            ok: false,
            status: 'BLOCKED',
            engine: 'workflow',
            evidences: [],
            error: ctxRes.error,
          });
        }
        const workflowId = typeof args.workflowId === 'string' ? args.workflowId.trim() : '';
        if (!workflowId) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workflow',
            evidences: [],
            error: 'Se requiere args.workflowId para native:workflow.run.',
          });
        }
        const run = await this.workflows.runWorkflow(workflowId, cleanOwnerUid, {
          approvalId: req.approvalId,
          executionContext: ctxRes.ctx,
        });
        const wfCompleted = run.status === 'COMPLETED';
        const wfDetail = `${run.workflowName}: ${run.status} (${run.stepResults.length} pasos).`;
        const wfSha = crypto.createHash('sha256').update(JSON.stringify({ id: run.id, status: run.status, steps: run.stepResults.length })).digest('hex');
        const ev = this.verifier.createEvidence({
          type: 'report',
          label: `Workflow run ${run.id}`,
          verified: wfCompleted,
          verificationStatus: wfCompleted ? 'verified' : 'unverified',
          sha256: wfSha,
          detail: wfDetail,
        });
        evidences.push(ev);
        return finish({
          ok: wfCompleted,
          status:
            run.status === 'WAITING_APPROVAL'
              ? 'WAITING_APPROVAL'
              : run.status === 'CANCELLED'
                ? 'CANCELLED'
                : wfCompleted
                  ? 'EXECUTED'
                  : 'FAILED',
          verified: wfCompleted,
          engine: 'workflow',
          output: run,
          evidences,
          verification: {
            verified: wfCompleted,
            method: 'workflow_status_check',
            observedSha256: wfSha,
            reason: wfCompleted ? undefined : `El workflow terminó con estado "${run.status}" (no COMPLETED).`,
          },
          pendingApprovalId: run.pendingApprovalId,
          error: wfCompleted
            ? undefined
            : run.status === 'WAITING_APPROVAL'
              ? 'El workflow está pendiente de aprobación explícita.'
              : `El workflow no completó satisfactoriamente (estado=${run.status}).`,
        });
      }

      if (req.toolId === 'native:workflow.organize_propose') {
        const ctxRes = this.requireProjectContext(req, cleanOwnerUid);
        if (!ctxRes.ok) {
          return finish({
            ok: false,
            status: 'BLOCKED',
            engine: 'workflow',
            evidences: [],
            error: ctxRes.error,
          });
        }
        const wfCtx = ctxRes.ctx;
        const projectPath =
          typeof args.projectPath === 'string' && args.projectPath.trim()
            ? args.projectPath.trim()
            : wfCtx.canonicalProjectRoot;
        const prop = this.workflows.proposeFileOrganization(projectPath, cleanOwnerUid, wfCtx);
        const apr = this.workflows.requestOrganizationApproval(prop.id, cleanOwnerUid, wfCtx);
        const ev = this.verifier.createEvidence({
          type: 'report',
          label: `Propuesta de organización (${prop.id})`,
          verified: false,
          verificationStatus: 'unverified',
          detail: `${prop.totalFilesScanned} archivo(s) escaneado(s) sin mover disco. Esperando aprobación ${apr.id}.`,
        });
        evidences.push(ev);
        return finish({
          ok: false,
          status: 'WAITING_APPROVAL',
          verified: false,
          engine: 'workflow',
          output: { proposal: prop, approval: apr },
          evidences,
          pendingApprovalId: apr.id,
          error: `Propuesta registrada sin ejecutar cambios. Se requiere aprobación ${apr.id}.`,
        });
      }

      // 6. Workspace 3.0 project-isolated tools (NO getSandboxRoot fallback)
      if (
        req.toolId === 'native:workspace.inspect' ||
        req.toolId === 'native:workspace.sandbox' ||
        req.toolId === 'native:workspace.list'
      ) {
        const ctxRes = this.requireProjectContext(req, cleanOwnerUid);
        if (!ctxRes.ok) {
          return finish({
            ok: false,
            status: 'BLOCKED',
            engine: 'workspace',
            evidences: [],
            error: ctxRes.error,
          });
        }
        if (!ctxRes.ctx.permissions.authorizedRead) {
          return finish({
            ok: false,
            status: 'BLOCKED',
            engine: 'workspace',
            evidences: [],
            error: 'Bloqueado: el contexto no autoriza lectura del proyecto.',
          });
        }
        const projectRoot = ctxRes.ctx.canonicalProjectRoot;
        const rel = typeof args.relPath === 'string' && args.relPath.trim() ? args.relPath.trim() : '.';
        let absDir: string;
        try {
          absDir = this.permissions.assertPathWithinRoot(rel, projectRoot, { rejectAbsolute: true });
        } catch (pathErr) {
          return finish({
            ok: false,
            status: 'BLOCKED',
            engine: 'workspace',
            evidences: [],
            error: pathErr instanceof Error ? pathErr.message : String(pathErr),
          });
        }
        if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
          return finish({
            ok: false,
            status: 'FAILED',
            verified: false,
            engine: 'workspace',
            evidences: [],
            error: `El directorio solicitado no existe en el proyecto autorizado: ${rel}`,
          });
        }
        const entries = fs.readdirSync(absDir, { withFileTypes: true }).slice(0, 80);
        const names = entries.map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
        const keyFiles = ['package.json', 'tsconfig.json', 'index.html', 'src', 'tests'].filter((k) =>
          fs.existsSync(path.join(absDir, k))
        );
        const listingSha = crypto.createHash('sha256').update(JSON.stringify(names)).digest('hex');
        const detail = `Inspeccionado proyecto "${ctxRes.ctx.projectId}" (solo lectura): ${names.length} entrada(s). Clave: ${keyFiles.join(', ') || 'ninguno'}.`;
        const ev = this.verifier.createEvidence({
          type: 'report',
          label: 'Inspección de solo lectura del proyecto',
          verified: true,
          verificationStatus: 'verified',
          sha256: listingSha,
          path: absDir,
          detail,
        });
        evidences.push(ev);
        return finish({
          ok: true,
          status: 'EXECUTED',
          verified: true,
          engine: 'workspace',
          output: { root: absDir, projectId: ctxRes.ctx.projectId, relPath: rel, entries: names, keyFiles },
          evidences,
          verification: {
            verified: true,
            method: 'read_hash_check',
            existsAfter: true,
            observedSha256: listingSha,
            hashMatches: true,
          },
        });
      }

      if (req.toolId === 'native:workspace.read') {
        const ctxRes = this.requireProjectContext(req, cleanOwnerUid);
        if (!ctxRes.ok) {
          return finish({
            ok: false,
            status: 'BLOCKED',
            engine: 'workspace',
            evidences: [],
            error: ctxRes.error,
          });
        }
        if (!ctxRes.ctx.permissions.authorizedRead) {
          return finish({
            ok: false,
            status: 'BLOCKED',
            engine: 'workspace',
            evidences: [],
            error: 'Bloqueado: el contexto no autoriza lectura del proyecto.',
          });
        }
        const rel = typeof args.relPath === 'string' ? args.relPath.trim() : '';
        if (!rel) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: 'Se requiere args.relPath para native:workspace.read.',
          });
        }
        const projectRoot = ctxRes.ctx.canonicalProjectRoot;
        let absPath: string;
        try {
          absPath = this.permissions.assertPathWithinRoot(rel, projectRoot, { rejectAbsolute: true });
        } catch (pathErr) {
          return finish({
            ok: false,
            status: 'BLOCKED',
            engine: 'workspace',
            evidences: [],
            error: pathErr instanceof Error ? pathErr.message : String(pathErr),
          });
        }
        const relFromProject = path.relative(projectRoot, absPath);
        if (isSensitiveSecretPath(rel) || isSensitiveSecretPath(relFromProject)) {
          const hasSecretApproval = req.approvalId
            ? this.permissions.consumeApprovedRequest(req.approvalId, cleanOwnerUid, 'security_config', {
                expectedProjectId: ctxRes.ctx.projectId,
                expectedSessionId: ctxRes.ctx.sessionId,
                expectedCanonicalProjectRoot: projectRoot,
                expectedOperationIntent: ctxRes.ctx.operationIntent,
                expectedTarget: rel,
                requestedTools: [req.toolId],
                requireScopeBinding: true,
              })
            : false;
          if (!hasSecretApproval) {
            this.verifier.recordAuditEvent({
              ownerUid: cleanOwnerUid,
              actor: req.agentId || 'universal-dispatcher',
              taskId: req.taskId,
              capability: `dispatch:${req.toolId}`,
              decision: 'denied',
              riskLevel: 'SENSITIVE',
              payload: { relPath: rel, projectId: ctxRes.ctx.projectId, reason: 'secret_file_protection' },
            });
            return finish({
              ok: false,
              status: 'BLOCKED',
              engine: 'workspace',
              evidences: [],
              error: `Acceso bloqueado por protección de secretos: "${rel}" contiene credenciales o claves sensibles.`,
            });
          }
        }
        if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: `Archivo no encontrado en el proyecto autorizado: ${rel}`,
          });
        }
        const maxBytes = typeof args.maxBytes === 'number' ? Math.max(128, Math.min(200_000, args.maxBytes)) : 65_536;
        const stat = fs.statSync(absPath);
        const raw = fs.readFileSync(absPath);
        const truncated = raw.byteLength > maxBytes;
        const content = raw.subarray(0, maxBytes).toString('utf-8');
        const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
        const ev = this.verifier.createEvidence({
          type: 'file_verified',
          label: `Lectura: ${rel}`,
          verified: true,
          path: absPath,
          sha256,
          detail: `Leídos ${Math.min(raw.byteLength, maxBytes)}/${stat.size} bytes.`,
        });
        evidences.push(ev);
        return finish({
          ok: true,
          status: 'EXECUTED',
          engine: 'workspace',
          output: { relPath: rel, content, sha256, sizeBytes: stat.size, truncated },
          evidences,
        });
      }

      if (req.toolId === 'native:workspace.write') {
        const ctxRes = this.requireProjectContext(req, cleanOwnerUid);
        if (!ctxRes.ok) {
          return finish({
            ok: false,
            status: 'BLOCKED',
            engine: 'workspace',
            evidences: [],
            error: ctxRes.error,
          });
        }
        const writeCtx = ctxRes.ctx;
        if (effectiveReadOnly || !writeCtx.permissions.canMutateFiles || !writeCtx.permissions.authorizedWrite) {
          return finish({
            ok: false,
            status: 'BLOCKED',
            engine: 'workspace',
            evidences: [],
            error: 'Escritura bloqueada: el contexto de ejecución es de solo lectura o no autoriza mutaciones.',
          });
        }
        const rel = typeof args.relPath === 'string' ? args.relPath.trim() : '';
        const content = typeof args.content === 'string' ? args.content : null;
        if (!rel || content === null) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: 'Se requieren args.relPath y args.content (string) para native:workspace.write.',
          });
        }
        const projectRoot = writeCtx.canonicalProjectRoot;
        let absPath: string;
        try {
          absPath = this.permissions.assertPathWithinRoot(rel, projectRoot, { rejectAbsolute: true });
        } catch (pathErr) {
          return finish({
            ok: false,
            status: 'BLOCKED',
            engine: 'workspace',
            evidences: [],
            error: pathErr instanceof Error ? pathErr.message : String(pathErr),
          });
        }
        const relFromProject = path.relative(projectRoot, absPath);
        if (isSensitiveSecretPath(rel) || isSensitiveSecretPath(relFromProject)) {
          const perm = this.checkPermission(
            cleanOwnerUid,
            req,
            'security_config',
            `Escribir archivo sensible ${rel}`,
            rel,
            writeCtx
          );
          if (!perm.ok) {
            return finish({
              ok: false,
              status: 'WAITING_APPROVAL',
              engine: 'workspace',
              evidences: [],
              pendingApprovalId: perm.approvalId,
              error: `Escritura bloqueada por protección de secretos: "${rel}" requiere aprobación security_config.`,
            });
          }
        } else {
          // M-001 Fase 2: file creation/modification ALWAYS requires valid scoped file_write approval
          const perm = this.checkPermission(
            cleanOwnerUid,
            req,
            'file_write',
            `Escribir archivo ${rel}`,
            rel,
            writeCtx
          );
          if (!perm.ok) {
            return finish({
              ok: false,
              status: 'WAITING_APPROVAL',
              engine: 'workspace',
              evidences: [],
              pendingApprovalId: perm.approvalId,
              error: 'Escritura bloqueada: se requiere aprobación explícita file_write vinculada a este proyecto y sesión.',
            });
          }
        }
        const resolvedTarget = path.resolve(absPath);
        const ownerProjects = this.workspace.listProjectRecords(cleanOwnerUid, {
          includeArchived: true,
          includeTrashed: true,
        });
        const containingProject = ownerProjects.find((p) => {
          if (!p.path) return false;
          const pRoot = path.resolve(p.path);
          return resolvedTarget === pRoot || resolvedTarget.startsWith(`${pRoot}${path.sep}`);
        });
        if (containingProject?.deletedAt) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: `Operación bloqueada: "${containingProject.name}" está en la papelera. Restáuralo antes de modificar sus archivos.`,
          });
        }
        if (containingProject?.archived) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: `Operación bloqueada: "${containingProject.name}" está archivado. Desarchívalo antes de modificar sus archivos.`,
          });
        }
        if (fs.existsSync(absPath)) {
          const expectedSha = typeof args.expectedSha256 === 'string' ? args.expectedSha256.trim() : '';
          const overwrite = args.overwrite !== false;
          const currentSha = computeFileSha256Safe(absPath);
          if (expectedSha && currentSha && expectedSha !== currentSha) {
            return finish({
              ok: false,
              status: 'FAILED',
              engine: 'workspace',
              evidences: [],
              error: `Conflicto optimista detectado en "${rel}": SHA-256 actual (${currentSha.slice(0, 12)}) no coincide con expectedSha256 (${expectedSha.slice(0, 12)}).`,
            });
          }
          if (!overwrite) {
            return finish({
              ok: false,
              status: 'FAILED',
              engine: 'workspace',
              evidences: [],
              error: `El archivo "${rel}" ya existe y overwrite=false.`,
            });
          }
          if (containingProject?.path) {
            const relFile = path.relative(containingProject.path, absPath).split(path.sep).join('/');
            if (relFile && !relFile.startsWith('..')) {
              try {
                this.workspace.createBackupRecord(
                  relFile,
                  absPath,
                  containingProject.path,
                  '',
                  cleanOwnerUid
                );
              } catch {
                return finish({
                  ok: false,
                  status: 'FAILED',
                  engine: 'workspace',
                  evidences: [],
                  error: `No se pudo crear respaldo previo antes de sobrescribir "${rel}". Se conservó el archivo original.`,
                });
              }
            }
          }
        }
        const previousContent =
          fs.existsSync(absPath) && fs.statSync(absPath).isFile()
            ? fs.readFileSync(absPath, 'utf-8')
            : null;
        fs.mkdirSync(path.dirname(absPath), { recursive: true });
        fs.writeFileSync(absPath, content, 'utf-8');
        const verified = this.verifier.verifyFileWritten(
          absPath,
          content,
          previousContent,
          `Archivo guardado: ${rel}`
        );
        evidences.push(verified.evidence);
        return finish({
          ok: verified.check.passed,
          status: verified.check.passed ? 'EXECUTED' : 'VERIFICATION_FAILED',
          verified: verified.check.passed,
          engine: 'workspace',
          output: {
            relPath: rel,
            absPath,
            sha256: verified.verification.observedSha256,
            expectedSha256: verified.verification.expectedSha256,
            previousSha256: verified.verification.previousSha256,
            changed: verified.verification.changed,
            diffSummary: verified.verification.diffSummary,
            sizeBytes: Buffer.byteLength(content, 'utf-8'),
            verified: verified.check.passed,
          },
          verification: verified.verification,
          evidences,
          error: verified.check.passed ? undefined : verified.check.detail,
        });
      }

      if (req.toolId === 'native:workspace.mkdir') {
        const ctxRes = this.requireProjectContext(req, cleanOwnerUid);
        if (!ctxRes.ok) {
          return finish({
            ok: false,
            status: 'BLOCKED',
            engine: 'workspace',
            evidences: [],
            error: ctxRes.error,
          });
        }
        const mkCtx = ctxRes.ctx;
        if (effectiveReadOnly || !mkCtx.permissions.canMutateFiles || !mkCtx.permissions.authorizedWrite) {
          return finish({
            ok: false,
            status: 'BLOCKED',
            engine: 'workspace',
            evidences: [],
            error: 'Creación de directorio bloqueada: el contexto de ejecución es de solo lectura o no autoriza mutaciones.',
          });
        }
        const rel = typeof args.relPath === 'string' ? args.relPath.trim() : '';
        if (!rel) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: 'Se requiere args.relPath para native:workspace.mkdir.',
          });
        }
        const projectRoot = mkCtx.canonicalProjectRoot;
        let absDir: string;
        try {
          absDir = this.permissions.assertPathWithinRoot(rel, projectRoot, { rejectAbsolute: true });
        } catch (pathErr) {
          return finish({
            ok: false,
            status: 'BLOCKED',
            engine: 'workspace',
            evidences: [],
            error: pathErr instanceof Error ? pathErr.message : String(pathErr),
          });
        }
        // M-001 Fase 2: directory creation ALWAYS requires scoped file_write approval
        const perm = this.checkPermission(
          cleanOwnerUid,
          req,
          'file_write',
          `Crear directorio ${rel}`,
          rel,
          mkCtx
        );
        if (!perm.ok) {
          return finish({
            ok: false,
            status: 'WAITING_APPROVAL',
            engine: 'workspace',
            evidences: [],
            pendingApprovalId: perm.approvalId,
            error: 'Creación de directorio bloqueada: se requiere aprobación explícita file_write.',
          });
        }
        const resolvedDir = path.resolve(absDir);
        const ownerProjects = this.workspace.listProjectRecords(cleanOwnerUid, {
          includeArchived: true,
          includeTrashed: true,
        });
        const containingProject = ownerProjects.find((p) => {
          if (!p.path) return false;
          const pRoot = path.resolve(p.path);
          return resolvedDir === pRoot || resolvedDir.startsWith(`${pRoot}${path.sep}`);
        });
        if (containingProject?.deletedAt) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: `Operación bloqueada: "${containingProject.name}" está en la papelera. Restáuralo antes de modificar sus carpetas.`,
          });
        }
        if (containingProject?.archived) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: `Operación bloqueada: "${containingProject.name}" está archivado. Desarchívalo antes de modificar sus carpetas.`,
          });
        }
        const existed = fs.existsSync(absDir);
        fs.mkdirSync(absDir, { recursive: true });
        const existsNow = fs.existsSync(absDir) && fs.statSync(absDir).isDirectory();
        const dirSha = crypto.createHash('sha256').update(`${rel}:${existsNow ? 'dir' : 'missing'}`).digest('hex');
        const ev = this.verifier.createEvidence({
          type: 'file_verified',
          label: `Directorio creado: ${rel}`,
          verified: existsNow,
          verificationStatus: existsNow ? 'verified' : 'verification_failed',
          sha256: dirSha,
          diffSummary: !existsNow
            ? `verificación fallida: directorio ausente tras mkdir`
            : existed
              ? `sin cambios (directorio ya existía: ${rel})`
              : `creado directorio: ${rel}`,
          path: absDir,
          detail: !existsNow
            ? `Verificación fallida: el directorio ${rel} no existe tras la operación.`
            : existed
              ? `Directorio ya existía: ${rel}`
              : `Directorio creado y verificado: ${rel}`,
        });
        evidences.push(ev);
        return finish({
          ok: existsNow,
          status: existsNow ? 'EXECUTED' : 'VERIFICATION_FAILED',
          verified: existsNow,
          engine: 'workspace',
          output: { relPath: rel, absPath: absDir, created: !existed && existsNow, verified: existsNow },
          verification: {
            verified: existsNow,
            method: 'directory_exists_check',
            existsBefore: existed,
            existsAfter: existsNow,
            changed: !existed && existsNow,
            diffSummary: ev.diffSummary,
            reason: existsNow ? undefined : ev.detail,
          },
          evidences,
          error: existsNow ? undefined : ev.detail,
        });
      }

      if (req.toolId === 'native:workspace.delete') {
        const ctxRes = this.requireProjectContext(req, cleanOwnerUid);
        if (!ctxRes.ok) {
          return finish({
            ok: false,
            status: 'BLOCKED',
            engine: 'workspace',
            evidences: [],
            error: ctxRes.error,
          });
        }
        const delCtx = ctxRes.ctx;
        if (effectiveReadOnly || !delCtx.permissions.canMutateFiles || !delCtx.permissions.authorizedWrite) {
          return finish({
            ok: false,
            status: 'BLOCKED',
            engine: 'workspace',
            evidences: [],
            error: 'Eliminación bloqueada: el contexto de ejecución es de solo lectura o no autoriza mutaciones.',
          });
        }
        const rel = typeof args.relPath === 'string' ? args.relPath.trim() : '';
        if (!rel) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: 'Se requiere args.relPath para native:workspace.delete.',
          });
        }
        const projectRoot = delCtx.canonicalProjectRoot;
        let absPath: string;
        try {
          absPath = this.permissions.assertPathWithinRoot(rel, projectRoot, { rejectAbsolute: true });
        } catch (pathErr) {
          return finish({
            ok: false,
            status: 'BLOCKED',
            engine: 'workspace',
            evidences: [],
            error: pathErr instanceof Error ? pathErr.message : String(pathErr),
          });
        }
        const perm = this.checkPermission(
          cleanOwnerUid,
          req,
          'file_delete',
          `Eliminar archivo ${rel}`,
          rel,
          delCtx
        );
        if (!perm.ok) {
          return finish({
            ok: false,
            status: 'WAITING_APPROVAL',
            engine: 'workspace',
            evidences: [],
            pendingApprovalId: perm.approvalId,
            error: 'Eliminación detenida en espera de aprobación explícita de un solo uso.',
          });
        }
        if (!fs.existsSync(absPath)) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: `La ruta no existe en el proyecto autorizado: ${rel}`,
          });
        }
        if (path.resolve(absPath) === path.resolve(projectRoot)) {
          return finish({
            ok: false,
            status: 'BLOCKED',
            engine: 'workspace',
            evidences: [],
            error: 'Prohibido eliminar la raíz completa del proyecto.',
          });
        }
        const resolvedTarget = path.resolve(absPath);
        const ownerProjects = this.workspace.listProjectRecords(cleanOwnerUid, {
          includeArchived: true,
          includeTrashed: true,
        });
        const containingProject = ownerProjects.find((p) => {
          if (!p.path) return false;
          const pRoot = path.resolve(p.path);
          return resolvedTarget === pRoot || resolvedTarget.startsWith(`${pRoot}${path.sep}`);
        });
        if (containingProject?.deletedAt) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: `Operación bloqueada: "${containingProject.name}" está en la papelera. Restáuralo antes de modificar sus archivos.`,
          });
        }
        if (containingProject?.archived) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: `Operación bloqueada: "${containingProject.name}" está archivado. Desarchívalo antes de modificar sus archivos.`,
          });
        }
        // Prevent silent deletion: back up affected files before removing from disk
        const backupRoot = containingProject?.path || projectRoot;
        const backupTargets = (cur: string) => {
          const st = fs.lstatSync(cur);
          if (st.isSymbolicLink()) return;
          if (st.isFile()) {
            const relFile = path.relative(backupRoot, cur).split(path.sep).join('/');
            if (relFile && !relFile.startsWith('..')) {
              this.workspace.createBackupRecord(relFile, cur, backupRoot, 'before-delete-', cleanOwnerUid);
            }
          } else if (st.isDirectory()) {
            for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
              backupTargets(path.join(cur, entry.name));
            }
          }
        };
        try {
          backupTargets(absPath);
        } catch {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: `No se pudo crear respaldo previo antes de eliminar ${rel}. Se conservó el archivo original.`,
          });
        }
        const previousSha256 =
          fs.existsSync(absPath) && fs.statSync(absPath).isFile()
            ? computeFileSha256Safe(absPath)
            : undefined;
        fs.rmSync(absPath, { recursive: true, force: false });
        const verified = this.verifier.verifyFileDeleted(
          absPath,
          `Eliminado (con respaldo): ${rel}`,
          previousSha256
        );
        evidences.push(verified.evidence);
        return finish({
          ok: verified.check.passed,
          status: verified.check.passed ? 'EXECUTED' : 'VERIFICATION_FAILED',
          verified: verified.check.passed,
          engine: 'workspace',
          output: {
            relPath: rel,
            deleted: verified.check.passed,
            previousSha256,
            diffSummary: verified.verification.diffSummary,
            verified: verified.check.passed,
          },
          verification: verified.verification,
          evidences,
          error: verified.check.passed ? undefined : verified.check.detail,
        });
      }

      if (req.toolId === 'native:workspace.test_runner') {
        const ctxRes = this.requireProjectContext(req, cleanOwnerUid);
        if (!ctxRes.ok) {
          return finish({
            ok: false,
            status: 'BLOCKED',
            engine: 'workspace',
            evidences: [],
            error: ctxRes.error,
          });
        }
        const script = typeof args.script === 'string' ? args.script.trim() : '';
        if (!script || !ALLOWED_TEST_RUNNER_SCRIPTS.has(script)) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: `Script "${script}" no permitido. Allowlist estricta: ${Array.from(ALLOWED_TEST_RUNNER_SCRIPTS).join(', ')}.`,
          });
        }
        const projectRoot = ctxRes.ctx.canonicalProjectRoot;
        const rel = typeof args.relPath === 'string' && args.relPath.trim() ? args.relPath.trim() : '.';
        let cwd: string;
        try {
          cwd = this.permissions.assertPathWithinRoot(rel, projectRoot, { rejectAbsolute: true });
        } catch (pathErr) {
          return finish({
            ok: false,
            status: 'BLOCKED',
            engine: 'workspace',
            evidences: [],
            error: pathErr instanceof Error ? pathErr.message : String(pathErr),
          });
        }
        const pkgPath = path.join(cwd, 'package.json');
        if (!fs.existsSync(pkgPath)) {
          return finish({
            ok: false,
            status: 'UNAVAILABLE',
            engine: 'workspace',
            evidences: [],
            error: `No se encontró package.json en ${rel}.`,
          });
        }
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as { scripts?: Record<string, string> };
        if (!pkg.scripts || !pkg.scripts[script]) {
          return finish({
            ok: false,
            status: 'UNAVAILABLE',
            engine: 'workspace',
            evidences: [],
            error: `El script "${script}" no está definido en package.json.`,
          });
        }
        try {
          const { stdout, stderr } = await execFileAsync('npm', ['run', script], {
            cwd,
            timeout: timeoutMs,
            signal: localController.signal,
            shell: false,
          });
          const combinedOutput = (stdout || stderr || '').trim();
          const outSha = crypto
            .createHash('sha256')
            .update(`npm run ${script}|exit=0|${stdout}|${stderr}`)
            .digest('hex');
          const ev = this.verifier.createEvidence({
            type: 'command_output',
            label: `npm run ${script} (exit 0)`,
            verified: true,
            verificationStatus: 'verified',
            sha256: outSha,
            path: cwd,
            detail: combinedOutput
              ? combinedOutput.slice(0, 400)
              : `npm run ${script} finalizó con exit code 0 (sin salida de texto).`,
          });
          evidences.push(ev);
          return finish({
            ok: true,
            status: 'EXECUTED',
            verified: true,
            engine: 'workspace',
            output: {
              script,
              exitOk: true,
              stdout: stdout.slice(0, 8000),
              stderr: stderr.slice(0, 4000),
            },
            verification: {
              verified: true,
              method: 'command_output_hash',
              observedSha256: outSha,
              hashMatches: true,
            },
            evidences,
          });
        } catch (runErr) {
          const e = runErr as { message?: string; stdout?: string; stderr?: string; code?: number | string };
          const ev = this.verifier.createEvidence({
            type: 'command_output',
            label: `npm run ${script} (falló)`,
            verified: false,
            path: cwd,
            detail: String(e.stderr || e.stdout || e.message || 'Error').trim().slice(0, 400),
          });
          evidences.push(ev);
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            output: {
              script,
              exitOk: false,
              code: e.code,
              stdout: String(e.stdout || '').slice(0, 4000),
              stderr: String(e.stderr || '').slice(0, 4000),
            },
            evidences,
            error: e.message || `npm run ${script} falló.`,
          });
        }
      }

      if (req.toolId === 'native:workspace.git_status' || req.toolId === 'native:workspace.git_diff') {
        const ctxRes = this.requireProjectContext(req, cleanOwnerUid);
        if (!ctxRes.ok) {
          return finish({
            ok: false,
            status: 'BLOCKED',
            engine: 'workspace',
            evidences: [],
            error: ctxRes.error,
          });
        }
        const gitAvail = await this.isGitBinaryAvailable();
        if (!gitAvail) {
          return finish({
            ok: false,
            status: 'UNAVAILABLE',
            engine: 'workspace',
            evidences: [],
            error: 'Binario git no disponible en PATH.',
          });
        }
        const projectRoot = ctxRes.ctx.canonicalProjectRoot;
        const rel = typeof args.relPath === 'string' && args.relPath.trim() ? args.relPath.trim() : '.';
        let cwd: string;
        try {
          cwd = this.permissions.assertPathWithinRoot(rel, projectRoot, { rejectAbsolute: true });
        } catch (pathErr) {
          return finish({
            ok: false,
            status: 'BLOCKED',
            engine: 'workspace',
            evidences: [],
            error: pathErr instanceof Error ? pathErr.message : String(pathErr),
          });
        }
        if (!this.detectGitRepoSync(cleanOwnerUid, rel, projectRoot)) {
          return finish({
            ok: false,
            status: 'UNAVAILABLE',
            engine: 'workspace',
            evidences: [],
            error: `El directorio "${rel}" no pertenece a un repositorio Git (.git no encontrado).`,
          });
        }
        const gitArgs =
          req.toolId === 'native:workspace.git_status'
            ? ['status', '--short', '--branch']
            : args.statOnly === false
              ? ['diff']
              : ['diff', '--stat'];
        const allowed = this.permissions.isCommandAllowed('git', gitArgs);
        if (!allowed.allowed) {
          return finish({
            ok: false,
            status: 'FAILED',
            engine: 'workspace',
            evidences: [],
            error: allowed.reason || 'Comando git rechazado por política de seguridad.',
          });
        }
        const { stdout } = await execFileAsync('git', gitArgs, {
          cwd,
          timeout: timeoutMs,
          signal: localController.signal,
        });
        const ev = this.verifier.createEvidence({
          type: 'command_output',
          label: `git ${gitArgs[0]} (solo lectura)`,
          verified: true,
          path: cwd,
          detail: stdout.trim().slice(0, 400) || '(sin cambios / limpio)',
        });
        evidences.push(ev);
        return finish({
          ok: true,
          status: 'EXECUTED',
          engine: 'workspace',
          output: {
            command: `git ${gitArgs.join(' ')}`,
            output: stdout.slice(0, 12_000),
            clean: stdout.trim().length === 0,
          },
          evidences,
        });
      }

      return finish({
        ok: false,
        status: 'UNAVAILABLE',
        engine: descriptor.engine,
        evidences: [],
        error: `No existe adaptador ejecutable registrado para "${req.toolId}".`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isCancelled = localController.signal.aborted && !timedOut;
      this.recovery.diagnoseAndRecord({
        ownerUid,
        engine: descriptor.engine === 'capability' || descriptor.engine === 'orchestrator' ? 'workspace' : descriptor.engine,
        agentName: req.agentId || 'Universal Dispatcher',
        toolName: req.toolId,
        error: err,
        isIdempotent: descriptor.riskLevel === 'LOW',
      });
      return finish({
        ok: false,
        status: timedOut ? 'TIMEOUT' : isCancelled ? 'CANCELLED' : 'FAILED',
        engine: descriptor.engine,
        evidences: [],
        error: timedOut ? `Timeout ejecutando ${req.toolId} (${timeoutMs}ms).` : msg,
      });
    } finally {
      clearTimeout(timer);
      outerSignal?.removeEventListener('abort', onOuterAbort);
    }
  }
}
