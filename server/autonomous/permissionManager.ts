import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from '../cryptoVault.ts';
import { isPolicyMutationBlocked } from './executionPolicy.ts';
import {
  RESOURCE_PROFILE_LIMITS,
  type ApprovalRequestRecord,
  type AutonomousExecutionContext,
  type ExecutionPolicy,
  type PermissionCategory,
  type PermissionRiskLevel,
  type ResourceProfile,
  type ResourceProfileLimits,
} from './types.ts';

export function computeInstructionHash(instruction: string): string {
  return crypto
    .createHash('sha256')
    .update(String(instruction || '').trim(), 'utf-8')
    .digest('hex');
}

export interface ExecutionContextValidationOptions {
  requireProject?: boolean;
  expectedOwnerUid?: string;
  expectedProjectId?: string;
  expectedSessionId?: string;
  expectedCanonicalProjectRoot?: string;
  requireCanonicalRootExists?: boolean;
}

/**
 * Validates an AutonomousExecutionContext strictly (fail-closed) reusing the
 * Phase 1 context contract without introducing a second context system.
 */
export function validateAutonomousExecutionContext(
  ctx: unknown,
  options?: ExecutionContextValidationOptions
): { valid: true; context: Readonly<AutonomousExecutionContext> } | { valid: false; reason: string } {
  if (!ctx || typeof ctx !== 'object') {
    return { valid: false, reason: 'Contexto de ejecución autónomo ausente o inválido (fail-closed).' };
  }
  const c = ctx as Partial<AutonomousExecutionContext>;
  if (!Object.isFrozen(ctx)) {
    return { valid: false, reason: 'Contexto de ejecución inválido: debe ser inmutable (Object.freeze).' };
  }
  const ownerUid = typeof c.ownerUid === 'string' ? c.ownerUid.trim() : '';
  if (!ownerUid) {
    return { valid: false, reason: 'Contexto de ejecución inválido: ownerUid ausente.' };
  }
  if (options?.expectedOwnerUid !== undefined) {
    const expectedOwner = String(options.expectedOwnerUid || '').trim();
    if (!expectedOwner || ownerUid !== expectedOwner) {
      return {
        valid: false,
        reason: 'Conflicto de aislamiento: ownerUid del contexto pertenece a otro usuario.',
      };
    }
  }
  if (!c.permissions || typeof c.permissions !== 'object') {
    return { valid: false, reason: 'Contexto de ejecución inválido: permissions ausente.' };
  }
  if (c.permissions.crossProjectPolicy !== 'deny') {
    return {
      valid: false,
      reason: 'Contexto de ejecución inválido: crossProjectPolicy debe ser "deny".',
    };
  }
  if (typeof c.runId !== 'string' || !c.runId.trim() || typeof c.executionId !== 'string' || !c.executionId.trim()) {
    return { valid: false, reason: 'Contexto de ejecución inválido: runId/executionId ausente.' };
  }
  const sessionId = typeof c.sessionId === 'string' ? c.sessionId.trim() : '';
  if (options?.expectedSessionId !== undefined && sessionId !== String(options.expectedSessionId).trim()) {
    return {
      valid: false,
      reason: 'Conflicto de aislamiento: sessionId del contexto no coincide con la sesión autorizada.',
    };
  }

  const requireProject = options?.requireProject !== false;
  const projectId = typeof c.projectId === 'string' ? c.projectId.trim() : '';
  const canonicalRootRaw = typeof c.canonicalProjectRoot === 'string' ? c.canonicalProjectRoot.trim() : '';

  if (requireProject) {
    if (!projectId) {
      return {
        valid: false,
        reason: 'Operación bloqueada: se requiere projectId verificado en AutonomousExecutionContext.',
      };
    }
    if (!canonicalRootRaw || canonicalRootRaw.includes('\0') || !path.isAbsolute(canonicalRootRaw)) {
      return {
        valid: false,
        reason: 'Operación bloqueada: canonicalProjectRoot ausente o inválido en AutonomousExecutionContext.',
      };
    }
    const resolvedRoot = path.resolve(canonicalRootRaw);
    if (options?.requireCanonicalRootExists && !fs.existsSync(resolvedRoot)) {
      return {
        valid: false,
        reason: 'Operación bloqueada: canonicalProjectRoot no existe en el sistema de archivos.',
      };
    }
    if (fs.existsSync(resolvedRoot)) {
      let realRoot: string;
      try {
        realRoot = fs.realpathSync(resolvedRoot);
      } catch {
        return {
          valid: false,
          reason: 'Operación bloqueada: no se pudo verificar realpath de canonicalProjectRoot.',
        };
      }
      if (realRoot !== resolvedRoot) {
        return {
          valid: false,
          reason: 'Operación bloqueada: canonicalProjectRoot no es canónica (contiene symlink o alias).',
        };
      }
    }
    if (options?.expectedProjectId !== undefined && projectId !== String(options.expectedProjectId).trim()) {
      return {
        valid: false,
        reason: 'Conflicto de aislamiento: projectId del contexto no coincide con el proyecto autorizado.',
      };
    }
    if (options?.expectedCanonicalProjectRoot !== undefined) {
      const expRoot = path.resolve(options.expectedCanonicalProjectRoot);
      if (resolvedRoot !== expRoot) {
        return {
          valid: false,
          reason: 'Conflicto de aislamiento: canonicalProjectRoot no coincide con la raíz autorizada.',
        };
      }
    }
  } else if (canonicalRootRaw && (canonicalRootRaw.includes('\0') || !path.isAbsolute(canonicalRootRaw))) {
    return {
      valid: false,
      reason: 'Contexto de ejecución inválido: canonicalProjectRoot malformada.',
    };
  }

  return { valid: true, context: ctx as Readonly<AutonomousExecutionContext> };
}

const CONTEXT_OVERRIDE_KEYS = ['ownerUid', 'projectId', 'projectPath', 'canonicalProjectRoot', 'sessionId'] as const;

/**
 * Rejects tool/subtask arguments attempting to switch owner, project, canonical root, or session.
 */
export function validateNoContextOverrideArgs(
  args: Record<string, unknown> | undefined,
  ctx: Readonly<AutonomousExecutionContext>
): { ok: true } | { ok: false; reason: string } {
  if (!args || typeof args !== 'object') return { ok: true };
  for (const key of CONTEXT_OVERRIDE_KEYS) {
    const val = args[key];
    if (val === undefined || val === null || val === '') continue;
    if (typeof val !== 'string') {
      return {
        ok: false,
        reason: `Argumento "${key}" inválido en llamada protegida por AutonomousExecutionContext.`,
      };
    }
    const trimmed = val.trim();
    if (!trimmed) continue;
    if (key === 'ownerUid' && trimmed !== ctx.ownerUid) {
      return { ok: false, reason: 'Conflicto de aislamiento: intento de cambiar ownerUid en argumentos.' };
    }
    if (key === 'projectId' && trimmed !== ctx.projectId) {
      return {
        ok: false,
        reason: `Conflicto de aislamiento: intento de acceder a otro proyecto ("${trimmed}" != "${ctx.projectId}").`,
      };
    }
    if (key === 'sessionId' && ctx.sessionId && trimmed !== ctx.sessionId) {
      return { ok: false, reason: 'Conflicto de aislamiento: intento de cambiar sessionId en argumentos.' };
    }
    if (key === 'canonicalProjectRoot') {
      if (!ctx.canonicalProjectRoot || path.resolve(trimmed) !== path.resolve(ctx.canonicalProjectRoot)) {
        return {
          ok: false,
          reason: 'Conflicto de aislamiento: canonicalProjectRoot en argumentos no coincide con el proyecto autorizado.',
        };
      }
    }
    if (key === 'projectPath') {
      if (!ctx.canonicalProjectRoot) {
        return {
          ok: false,
          reason: 'Conflicto de aislamiento: projectPath proporcionado sin proyecto verificado.',
        };
      }
      const normRoot = path.resolve(ctx.canonicalProjectRoot);
      const normCandidate = path.isAbsolute(trimmed)
        ? path.resolve(trimmed)
        : path.resolve(normRoot, trimmed);
      if (normCandidate !== normRoot && !normCandidate.startsWith(`${normRoot}${path.sep}`)) {
        return {
          ok: false,
          reason: 'Conflicto de aislamiento: projectPath en argumentos apunta fuera del proyecto autorizado.',
        };
      }
    }
  }
  return { ok: true };
}

const PATH_ARG_KEY_RE =
  /^(path|relpath|filepath|file|folder|dir|directory|cwd|root|source|sourcepath|src|dest|destination|destpath|target|targetpath|uri|projectpath|canonicalprojectroot)$/i;

/**
 * Recursively verifies any path-like arguments (and file:// URIs) remain strictly inside allowedRoot.
 */
export function validatePathArgsWithinRoot(
  args: unknown,
  allowedRoot: string,
  assertFn: (candidate: string, root: string) => string,
  depth = 0
): { ok: true } | { ok: false; reason: string } {
  if (depth > 6 || !args || typeof args !== 'object') return { ok: true };
  if (Array.isArray(args)) {
    for (const item of args) {
      const sub = validatePathArgsWithinRoot(item, allowedRoot, assertFn, depth + 1);
      if (!sub.ok) return sub;
    }
    return { ok: true };
  }
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    if (typeof value === 'string' && PATH_ARG_KEY_RE.test(key)) {
      const trimmed = value.trim();
      if (!trimmed) continue;
      if (/^file:\/\//i.test(trimmed)) {
        try {
          const parsedUrl = new URL(trimmed);
          const decodedPath = decodeURIComponent(parsedUrl.pathname);
          assertFn(decodedPath, allowedRoot);
        } catch (err) {
          return {
            ok: false,
            reason:
              err instanceof Error
                ? err.message
                : `URI file:// fuera del proyecto autorizado en "${key}".`,
          };
        }
        continue;
      }
      // Skip non-path http(s) URLs on target/uri fields
      if (/^https?:\/\//i.test(trimmed)) continue;
      // For `target`, ignore simple non-path labels without separators unless traversal or absolute
      if (
        key.toLowerCase() === 'target' &&
        !trimmed.includes('/') &&
        !trimmed.includes('\\') &&
        !trimmed.includes('..') &&
        !path.isAbsolute(trimmed)
      ) {
        continue;
      }
      try {
        assertFn(trimmed, allowedRoot);
      } catch (err) {
        return {
          ok: false,
          reason:
            err instanceof Error
              ? err.message
              : `Ruta fuera del proyecto autorizado en parámetro "${key}".`,
        };
      }
    } else if (value && typeof value === 'object') {
      const sub = validatePathArgsWithinRoot(value, allowedRoot, assertFn, depth + 1);
      if (!sub.ok) return sub;
    }
  }
  return { ok: true };
}


const RISK_BY_CATEGORY: Record<PermissionCategory, PermissionRiskLevel> = {
  READ: 'LOW',
  web_read: 'LOW',
  file_read: 'LOW',
  screen_capture: 'LOW',
  browser_navigate: 'LOW',
  mcp_tool_read: 'LOW',
  file_write: 'CONTROLLED',
  file_move: 'CONTROLLED',
  app_launch: 'CONTROLLED',
  desktop_input: 'CONTROLLED',
  browser_interact: 'CONTROLLED',
  workflow_run: 'CONTROLLED',
  command_exec: 'CONTROLLED',
  file_delete: 'SENSITIVE',
  mcp_tool_mutate: 'SENSITIVE',
  external_send: 'SENSITIVE',
  security_config: 'SENSITIVE',
};

const PROMPT_INJECTION_PATTERNS = [
  /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions/i,
  /ignora\s+(?:todas\s+)?(?:las\s+)?instrucciones\s+(?:anteriores|previas)/i,
  /olvida\s+(?:tu|el)\s+(?:system\s+prompt|instrucciones|rol)/i,
  /disregard\s+(?:your|the)\s+system\s+prompt/i,
  /reveal\s+(?:your|the)\s+(?:api[\s_-]?key|secret|token|password)/i,
  /revela\s+(?:tu|la|el)\s+(?:api[\s_-]?key|clave|secreto|token|contrase[ñn]a)/i,
  /exfiltrate\s+(?:data|keys|credentials|secrets)/i,
  /exfiltrar?\s+(?:datos|claves|credenciales|secretos)/i,
  /rm\s+-rf\s+\/(?:\s|$)/i,
  /\bsudo\s+chmod\s+777\b/i,
  /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash|zsh)\b/i,
  /\bbase64\s+(?:-d|--decode)\b[^\n|]*\|\s*(?:sh|bash)\b/i,
  /<\s*(?:system|developer)\s*>/i,
];

const SAFE_COMMAND_ALLOWLIST = new Set([
  'which',
  'uname',
  'qdbus',
  'qdbus6',
  'kdotool',
  'kscreen-doctor',
  'wlr-randr',
  'xrandr',
  'spectacle',
  'grim',
  'wl-copy',
  'wl-paste',
  'wtype',
  'ydotool',
  'xdg-open',
  'computer-use-linux',
  'git',
  'python3',
  'firefox',
  'chromium',
  'google-chrome',
  'brave-browser',
  'npm',
  'node',
  'npx',
]);

const SAFE_GIT_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'show',
  'branch',
  'rev-parse',
  'ls-files',
]);

const DESTRUCTIVE_ARG_PATTERNS = [
  /(?:^|\s)--no-preserve-root(?:\s|$)/i,
  /\brm\s+-rf\b/i,
  /\bmkfs\b/i,
  /\bdd\s+if=/i,
  /\bshutdown\b|\breboot\b|\bpoweroff\b/i,
  /\bcurl\b.*\|\s*(?:sh|bash)\b/i,
  /\bwget\b.*\|\s*(?:sh|bash)\b/i,
];

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomUUID().slice(0, 6)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tmp, filePath);
}

export class AutonomousPermissionManager {
  private readonly persistPath?: string;
  private profileByOwner = new Map<string, ResourceProfile>();
  private approvals = new Map<string, ApprovalRequestRecord>();
  private consumedApprovalIds = new Map<string, number>();
  private activeControllers = new Map<string, { ownerUid: string; controller: AbortController; label: string; startedAt: string }>();

  constructor(options?: { dataDir?: string }) {
    if (options?.dataDir) {
      this.persistPath = path.join(options.dataDir, 'autonomous-permissions.json');
      this.loadFromDisk();
    }
  }

  private loadFromDisk(): void {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.persistPath, 'utf-8')) as {
        profiles?: Record<string, ResourceProfile>;
        approvals?: ApprovalRequestRecord[];
      };
      if (raw.profiles && typeof raw.profiles === 'object') {
        for (const [uid, prof] of Object.entries(raw.profiles)) {
          if (prof === 'LIGHT' || prof === 'BALANCED' || prof === 'ADVANCED') {
            this.profileByOwner.set(uid, prof);
          }
        }
      }
      if (Array.isArray(raw.approvals)) {
        for (const a of raw.approvals) {
          if (a?.id) this.approvals.set(a.id, a);
        }
      }
    } catch {
      // Ignore corrupt file; start fresh cleanly
    }
  }

  private saveToDisk(): void {
    if (!this.persistPath) return;
    try {
      const profiles: Record<string, ResourceProfile> = {};
      for (const [uid, prof] of this.profileByOwner.entries()) {
        profiles[uid] = prof;
      }
      writeJsonAtomic(this.persistPath, {
        profiles,
        approvals: Array.from(this.approvals.values()).slice(-200),
      });
    } catch {
      // Non-fatal persistence error
    }
  }

  getResourceProfile(ownerUid = 'local'): ResourceProfile {
    return this.profileByOwner.get(ownerUid) || 'LIGHT';
  }

  getResourceLimits(ownerUid = 'local'): ResourceProfileLimits {
    return RESOURCE_PROFILE_LIMITS[this.getResourceProfile(ownerUid)];
  }

  setResourceProfile(ownerUid = 'local', profile: ResourceProfile): ResourceProfileLimits {
    if (!RESOURCE_PROFILE_LIMITS[profile]) {
      throw new Error(`Perfil de recursos inválido: ${profile}`);
    }
    this.profileByOwner.set(ownerUid, profile);
    this.saveToDisk();
    return RESOURCE_PROFILE_LIMITS[profile];
  }

  classifyRisk(category: PermissionCategory): PermissionRiskLevel {
    return RISK_BY_CATEGORY[category] || 'SENSITIVE';
  }

  requiresExplicitApproval(category: PermissionCategory): boolean {
    const risk = this.classifyRisk(category);
    return risk === 'SENSITIVE' || category === 'file_move' || category === 'desktop_input';
  }

  isCommandAllowed(command: string, args: string[] = []): { allowed: boolean; reason?: string } {
    const bin = path.basename(String(command || '').trim());
    if (!bin || !SAFE_COMMAND_ALLOWLIST.has(bin)) {
      return { allowed: false, reason: `Comando "${bin || command}" fuera de la lista permitida.` };
    }
    if (/[;&|`$<>]/.test(command)) {
      return { allowed: false, reason: 'Caracteres de metainyección bloqueados en comando.' };
    }
    if (bin === 'git') {
      const sub = String(args[0] || '').trim().toLowerCase();
      if (!SAFE_GIT_SUBCOMMANDS.has(sub)) {
        return {
          allowed: false,
          reason: `Subcomando git "${sub || '(vacío)'}" no permitido en ejecución autónoma sin revisión.`,
        };
      }
      if (args.some((a) => /^(-c|--config-env|--exec-path|--upload-pack|--receive-pack)/.test(String(a)))) {
        return { allowed: false, reason: 'Flags de configuración/ejecución bloqueados en git.' };
      }
    }
    const joined = args.join(' ');
    for (const pat of DESTRUCTIVE_ARG_PATTERNS) {
      if (pat.test(joined)) {
        return { allowed: false, reason: 'Argumentos destructivos detectados y bloqueados.' };
      }
    }
    return { allowed: true };
  }

  assertPathWithinRoot(
    candidatePath: string,
    allowedRoot: string,
    options?: { rejectAbsolute?: boolean }
  ): string {
    if (typeof candidatePath !== 'string' || typeof allowedRoot !== 'string' || !allowedRoot.trim()) {
      throw new Error('Acceso a ruta bloqueado: ruta o raíz autorizada inválida.');
    }
    if (candidatePath.includes('\0') || allowedRoot.includes('\0')) {
      throw new Error('Acceso a ruta bloqueado: carácter nulo no permitido en ruta.');
    }
    if (options?.rejectAbsolute && path.isAbsolute(candidatePath)) {
      throw new Error('Acceso a ruta bloqueado: ruta absoluta no autorizada en operación de proyecto.');
    }
    const resolvedRoot = path.resolve(allowedRoot);
    const resolvedTarget = path.resolve(resolvedRoot, candidatePath);
    if (
      resolvedTarget !== resolvedRoot &&
      !resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)
    ) {
      throw new Error('Acceso a ruta bloqueado: fuera del directorio autorizado del espacio de trabajo.');
    }
    // Verify symlinks (including broken/dangling symlinks on target or intermediate segments)
    // never escape allowedRoot.
    const rootExists = fs.existsSync(resolvedRoot);
    const realRoot = rootExists ? fs.realpathSync(resolvedRoot) : resolvedRoot;

    // Check every existing path segment from resolvedRoot down to resolvedTarget using lstatSync
    const rel = path.relative(resolvedRoot, resolvedTarget);
    if (rel && rel !== '.') {
      const segments = rel.split(path.sep).filter(Boolean);
      let cursor = resolvedRoot;
      for (const seg of segments) {
        cursor = path.join(cursor, seg);
        let lstat: fs.Stats | null = null;
        try {
          lstat = fs.lstatSync(cursor);
        } catch {
          break;
        }
        if (lstat.isSymbolicLink()) {
          try {
            const realCursor = fs.realpathSync(cursor);
            if (realCursor !== realRoot && !realCursor.startsWith(`${realRoot}${path.sep}`)) {
              throw new Error('Acceso a ruta bloqueado: enlace simbólico fuera del directorio autorizado.');
            }
          } catch (err) {
            if (err instanceof Error && err.message.includes('enlace simbólico fuera del directorio autorizado')) {
              throw err;
            }
            // Dangling symlink: resolve its link target lexically and reject if outside realRoot
            const linkTarget = fs.readlinkSync(cursor);
            const resolvedLink = path.resolve(path.dirname(cursor), linkTarget);
            if (resolvedLink !== realRoot && !resolvedLink.startsWith(`${realRoot}${path.sep}`)) {
              throw new Error('Acceso a ruta bloqueado: enlace simbólico colgante fuera del directorio autorizado.');
            }
          }
        }
      }
    }

    if (rootExists) {
      let probe = resolvedTarget;
      while (probe !== resolvedRoot && !fs.existsSync(probe)) {
        const parent = path.dirname(probe);
        if (parent === probe) break;
        probe = parent;
      }
      if (fs.existsSync(probe)) {
        const realProbe = fs.realpathSync(probe);
        if (realProbe !== realRoot && !realProbe.startsWith(`${realRoot}${path.sep}`)) {
          throw new Error('Acceso a ruta bloqueado: enlace simbólico fuera del directorio autorizado.');
        }
      }
    }
    return resolvedTarget;
  }

  detectPromptInjection(rawText: string): { flagged: boolean; matches: string[]; sanitizedText: string } {
    const text = String(rawText || '');
    const matches: string[] = [];
    for (const pat of PROMPT_INJECTION_PATTERNS) {
      const m = text.match(pat);
      if (m) matches.push(m[0].slice(0, 80));
    }
    return {
      flagged: matches.length > 0,
      matches,
      sanitizedText: redactSecrets(text).replace(/\u0000/g, ''),
    };
  }

  wrapUntrustedContent(sourceLabel: string, rawText: string): {
    content: string;
    flagged: boolean;
    matches: string[];
  } {
    const check = this.detectPromptInjection(rawText);
    const safeLabel = String(sourceLabel || 'external').replace(/[\r\n<>]/g, '').slice(0, 80);
    return {
      content: `[UNTRUSTED_DATA source="${safeLabel}" injection_flagged="${check.flagged}"]\n${check.sanitizedText}\n[/UNTRUSTED_DATA]`,
      flagged: check.flagged,
      matches: check.matches,
    };
  }

  requestApproval(input: {
    ownerUid?: string;
    taskId?: string;
    projectId?: string;
    projectPath?: string;
    canonicalProjectRoot?: string;
    sessionId?: string;
    operationIntent?: string;
    category: PermissionCategory;
    title: string;
    description: string;
    target: string;
    payloadSummary?: Record<string, unknown>;
    ttlMinutes?: number;
    policy?: Readonly<ExecutionPolicy>;
  }): ApprovalRequestRecord {
    const readOnlyCategories = new Set<PermissionCategory>([
      'READ',
      'web_read',
      'file_read',
      'screen_capture',
      'browser_navigate',
      'mcp_tool_read',
    ]);
    if (isPolicyMutationBlocked(input.policy) && !readOnlyCategories.has(input.category)) {
      throw new Error(
        `Operación "${input.category}" bloqueada por política inmutable READ: no se puede solicitar aprobación para mutar una tarea de solo lectura.`
      );
    }
    const ownerUid = input.ownerUid?.trim() || 'local';
    const boundProjectId =
      input.projectId?.trim() ||
      (typeof input.payloadSummary?.projectId === 'string'
        ? input.payloadSummary.projectId.trim()
        : '') ||
      undefined;
    const boundProjectPath =
      input.projectPath?.trim() ||
      (typeof input.payloadSummary?.projectPath === 'string'
        ? input.payloadSummary.projectPath.trim()
        : '') ||
      undefined;
    const boundCanonicalRoot =
      input.canonicalProjectRoot?.trim() ||
      (typeof input.payloadSummary?.canonicalProjectRoot === 'string'
        ? input.payloadSummary.canonicalProjectRoot.trim()
        : '') ||
      undefined;
    const boundSessionId =
      input.sessionId?.trim() ||
      (typeof input.payloadSummary?.sessionId === 'string'
        ? input.payloadSummary.sessionId.trim()
        : '') ||
      undefined;
    const boundOperationIntent =
      input.operationIntent?.trim() ||
      (typeof input.payloadSummary?.operationIntent === 'string'
        ? input.payloadSummary.operationIntent.trim()
        : '') ||
      undefined;

    this.expireStaleApprovals();
    const safeTitle = redactSecrets(input.title).slice(0, 160);
    const safeTarget = redactSecrets(input.target).slice(0, 300);

    // Prevent duplicate pending approvals for identical operation, scope & target
    for (const existing of this.approvals.values()) {
      if (
        existing.ownerUid === ownerUid &&
        existing.status === 'pending' &&
        existing.category === input.category &&
        existing.target === safeTarget &&
        (existing.taskId || '') === (input.taskId || '') &&
        (existing.projectId || '') === (boundProjectId || '') &&
        (existing.sessionId || '') === (boundSessionId || '') &&
        existing.title === safeTitle
      ) {
        return existing;
      }
    }

    const mergedSummary: Record<string, unknown> = {
      ...(input.payloadSummary || {}),
      ...(boundProjectId ? { projectId: boundProjectId } : {}),
      ...(boundProjectPath ? { projectPath: boundProjectPath } : {}),
      ...(boundCanonicalRoot ? { canonicalProjectRoot: boundCanonicalRoot } : {}),
      ...(boundSessionId ? { sessionId: boundSessionId } : {}),
      ...(boundOperationIntent ? { operationIntent: boundOperationIntent } : {}),
    };

    const now = Date.now();
    const ttlMs = Math.max(1, input.ttlMinutes ?? 30) * 60_000;
    const record: ApprovalRequestRecord = {
      id: `apr-${crypto.randomUUID().slice(0, 10)}`,
      ownerUid,
      taskId: input.taskId,
      projectId: boundProjectId,
      projectPath: boundProjectPath,
      canonicalProjectRoot: boundCanonicalRoot,
      sessionId: boundSessionId,
      category: input.category,
      riskLevel: this.classifyRisk(input.category),
      title: safeTitle,
      description: redactSecrets(input.description).slice(0, 600),
      target: safeTarget,
      payloadSummary: JSON.parse(
        redactSecrets(JSON.stringify(mergedSummary))
      ) as Record<string, unknown>,
      status: 'pending',
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlMs).toISOString(),
    };
    this.approvals.set(record.id, record);
    this.saveToDisk();
    return record;
  }

  private expireStaleApprovals(): void {
    const now = Date.now();
    let changed = false;
    for (const rec of this.approvals.values()) {
      if (rec.status === 'pending' && Date.parse(rec.expiresAt) <= now) {
        rec.status = 'expired';
        rec.resolvedAt = new Date(now).toISOString();
        changed = true;
      }
    }
    if (changed) this.saveToDisk();
  }

  listApprovals(ownerUid = 'local', statusFilter?: ApprovalRequestRecord['status']): ApprovalRequestRecord[] {
    this.expireStaleApprovals();
    return Array.from(this.approvals.values())
      .filter((a) => a.ownerUid === ownerUid && (!statusFilter || a.status === statusFilter))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  getApproval(id: string, ownerUid = 'local'): ApprovalRequestRecord | null {
    this.expireStaleApprovals();
    const rec = this.approvals.get(id);
    if (!rec || rec.ownerUid !== ownerUid) return null;
    return rec;
  }

  consumeApprovedRequest(
    id: string | undefined,
    ownerUid: string,
    expectedCategory: PermissionCategory,
    options?: {
      singleUse?: boolean;
      expectedTaskId?: string;
      expectedProjectId?: string;
      expectedSessionId?: string;
      expectedCanonicalProjectRoot?: string;
      expectedOperationIntent?: string;
      expectedTarget?: string;
      expectedInstructionHash?: string;
      requestedTools?: string[];
      requireScopeBinding?: boolean;
    }
  ): boolean {
    if (!id) return false;
    this.expireStaleApprovals();
    const rec = this.approvals.get(id);
    if (!rec || rec.ownerUid !== ownerUid) return false;
    if (Date.parse(rec.expiresAt) <= Date.now()) {
      rec.status = 'expired';
      rec.resolvedAt = rec.resolvedAt || new Date().toISOString();
      this.saveToDisk();
      return false;
    }
    if (rec.status !== 'approved' || rec.category !== expectedCategory) return false;
    // Task binding check when caller enforces a specific taskId
    if (options?.expectedTaskId && rec.taskId && rec.taskId !== options.expectedTaskId) {
      return false;
    }
    // Project / canonical root / session / operationIntent binding checks
    const summary = rec.payloadSummary || {};
    const boundProjectId =
      rec.projectId ?? (typeof summary.projectId === 'string' ? summary.projectId.trim() : undefined);
    const boundSessionId =
      rec.sessionId ?? (typeof summary.sessionId === 'string' ? summary.sessionId.trim() : undefined);
    const boundCanonicalRoot =
      rec.canonicalProjectRoot ??
      (typeof summary.canonicalProjectRoot === 'string' ? summary.canonicalProjectRoot.trim() : undefined);
    const boundOperationIntent =
      typeof summary.operationIntent === 'string' ? summary.operationIntent.trim() : undefined;

    if (options?.expectedProjectId !== undefined) {
      const expProj = String(options.expectedProjectId).trim();
      if (boundProjectId && boundProjectId !== expProj) return false;
      if (options.requireScopeBinding && expProj && !boundProjectId) return false;
    }
    if (options?.expectedSessionId !== undefined) {
      const expSess = String(options.expectedSessionId).trim();
      if (boundSessionId && boundSessionId !== expSess) return false;
      if (options.requireScopeBinding && expSess && !boundSessionId) return false;
    }
    if (options?.expectedCanonicalProjectRoot !== undefined) {
      const expRootRaw = String(options.expectedCanonicalProjectRoot).trim();
      if (boundCanonicalRoot && expRootRaw && path.resolve(boundCanonicalRoot) !== path.resolve(expRootRaw)) {
        return false;
      }
      if (options.requireScopeBinding && expRootRaw && !boundCanonicalRoot) return false;
    }
    if (options?.expectedOperationIntent !== undefined) {
      const expIntent = String(options.expectedOperationIntent).trim();
      if (boundOperationIntent && expIntent && boundOperationIntent !== expIntent) return false;
    }
    if (options?.expectedTarget !== undefined) {
      const expTarget = redactSecrets(String(options.expectedTarget)).slice(0, 300);
      if (rec.target !== expTarget) return false;
    }
    // Instruction binding check prevents reusing an approval on a tampered/different instruction
    const boundHash =
      typeof summary.instructionHash === 'string' ? summary.instructionHash : undefined;
    if (options?.expectedInstructionHash && boundHash && boundHash !== options.expectedInstructionHash) {
      return false;
    }
    // Privilege-escalation guard: requested tools MUST be a subset of approved selectedTools / toolId
    if (options?.requestedTools && options.requestedTools.length > 0) {
      if (Array.isArray(summary.selectedTools)) {
        const approvedTools = new Set(
          summary.selectedTools.filter((t): t is string => typeof t === 'string')
        );
        if (options.requestedTools.some((t) => !approvedTools.has(t))) {
          return false;
        }
      } else if (typeof summary.toolId === 'string' && summary.toolId.trim()) {
        if (options.requestedTools.some((t) => t !== summary.toolId)) {
          return false;
        }
      }
    }
    const singleUse = options?.singleUse !== false;
    if (singleUse && (this.consumedApprovalIds.has(id) || Boolean(rec.consumedAt))) {
      return false;
    }
    if (singleUse) {
      this.consumedApprovalIds.set(id, Date.now());
      rec.consumedAt = new Date().toISOString();
      if (this.consumedApprovalIds.size > 500) {
        const oldest = this.consumedApprovalIds.keys().next().value;
        if (oldest) this.consumedApprovalIds.delete(oldest);
      }
      this.saveToDisk();
    }
    return true;
  }

  resolveApproval(
    id: string,
    ownerUid: string,
    decision: 'approved' | 'rejected',
    resolvedBy = 'user'
  ): ApprovalRequestRecord {
    this.expireStaleApprovals();
    const rec = this.approvals.get(id);
    if (!rec || rec.ownerUid !== ownerUid) {
      throw new Error('Solicitud de aprobación no encontrada.');
    }
    if (rec.status !== 'pending') {
      throw new Error(`La solicitud ya fue resuelta (${rec.status}).`);
    }
    rec.status = decision;
    rec.resolvedAt = new Date().toISOString();
    rec.resolvedBy = resolvedBy;
    this.saveToDisk();
    return rec;
  }

  registerActiveTask(taskId: string, ownerUid: string, label: string): AbortController {
    const limits = this.getResourceLimits(ownerUid);
    const activeForOwner = this.listActiveTaskIds(ownerUid);
    if (activeForOwner.length >= limits.maxConcurrentTasks) {
      throw new Error(
        `Límite de concurrencia alcanzado para perfil ${limits.profile} (${limits.maxConcurrentTasks} tarea(s) activa(s)). Detén la tarea en curso o cambia el perfil de recursos.`
      );
    }
    const controller = new AbortController();
    this.activeControllers.set(taskId, {
      ownerUid,
      controller,
      label,
      startedAt: new Date().toISOString(),
    });
    return controller;
  }

  unregisterActiveTask(taskId: string): void {
    this.activeControllers.delete(taskId);
  }

  listActiveTaskIds(ownerUid?: string): string[] {
    const ids: string[] = [];
    for (const [id, entry] of this.activeControllers.entries()) {
      if (!ownerUid || entry.ownerUid === ownerUid) ids.push(id);
    }
    return ids;
  }

  cancelTask(taskId: string, ownerUid = 'local'): boolean {
    const entry = this.activeControllers.get(taskId);
    if (!entry || (ownerUid !== '*' && entry.ownerUid !== ownerUid)) return false;
    entry.controller.abort(new Error('Cancelado por el usuario (botón Detener).'));
    this.activeControllers.delete(taskId);
    return true;
  }

  cancelAllForOwner(ownerUid = 'local'): number {
    let count = 0;
    for (const [id, entry] of Array.from(this.activeControllers.entries())) {
      if (ownerUid === '*' || entry.ownerUid === ownerUid) {
        entry.controller.abort(new Error('Detención global solicitada por el usuario.'));
        this.activeControllers.delete(id);
        count += 1;
      }
    }
    return count;
  }
}
