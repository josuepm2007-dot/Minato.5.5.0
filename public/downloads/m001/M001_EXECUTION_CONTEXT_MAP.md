# M001_EXECUTION_CONTEXT_MAP — Mapa de Transmisión de Contexto y Diagramas

## 1. Matriz de transmisión actual del contexto

| Punto de origen → destino | `ownerUid` | `projectId` | `projectPath` | `sessionId` | Validación de proyecto | Estado |
|---|---|---|---|---|---|---|
| `App.tsx:342-343` → `GlobalChatTab.tsx:174-175` | Sesión cookie | Prop renombrado `_unusedGlobalProjectId` | Prop renombrado `_unusedGlobalProjectPath` | Estado interno | Ignorado en `GlobalChatTab` | **Roto (divergencia UI)** |
| `GlobalChatTab.tsx:1434-1463` → `POST /api/global-chat/stream` | `resolveOwnerUid` | Sí (`effProjectId`) | Sí (`effProjectPath`) | Sí | `verifyProjectIdentity` + `resolveExecutionContext` | **OK (con fallback histórico `:1291-1308`)** |
| `GlobalChatTab.tsx:3533-3538` → `POST /api/global-chat/autonomous-plan` | `resolveOwnerUid` | **NO** | **NO** | **NO** | **Ninguna** | **Pérdida total** |
| `GlobalChatTab.tsx:3607-3622` → `POST /api/global-chat/autonomous-execute` | `resolveOwnerUid` | **NO** | **NO** | **NO** | **Ninguna** | **Pérdida total** |
| `GlobalChatTab.tsx:3825-3839` → `POST /api/global-chat/autonomous-execute` (post-aprobación) | `resolveOwnerUid` | **NO** | **NO** | **NO** | **Ninguna** | **Pérdida total** |
| `AutonomousControlTab.tsx:1464-1472, 1501-1508` → `POST /api/autonomous/execute` | `resolveOwnerUid` | **NO** | **NO** | **NO** | **Ninguna** | **Pérdida total** |
| `globalChat.ts:1129` → `AutonomousControlHub.executeUniversalInstruction` | Sí | **NO aceptado** | **NO aceptado** | **NO aceptado** | **Ninguna** | **Pérdida total** |
| `autonomousControlHub.ts` → `MultiAgentCoordinator` (`:1036-1046`) | Sí | **NO** | **NO** | **NO** | **Ninguna** | **Pérdida total** |
| `MultiAgentCoordinator` / `AutonomousControlHub` → `UniversalExecutionDispatcher` | Sí | **NO** | **NO** | **NO** | `assertPathWithinRoot` contra `sandboxRoot` | **Expuesto a todo el sandbox del usuario** |
| `UniversalExecutionDispatcher` → `WorkflowEngine` (`:1343, :1370`) | Sí | **NO** | `'.'` por defecto | **NO** | `assertPathWithinRoot` contra `sandboxRoot` | **Expuesto a todo el sandbox** |
| `globalChat.ts:1093` → `TaskMemoryStore.list` | Sí | **NO enviado** | N/A | N/A | Solo `ownerUid` | **Mezcla proyectos** |
| `errorRecovery.ts:146-163` → `TaskMemoryStore` + `ErrorIntelligenceVault` | Sí | **NO enviado** | **NO enviado** | N/A | Solo `ownerUid` | **Mezcla proyectos** |
| `errorRecovery.ts:245` → `ErrorIntelligenceVault.recordError` | Sí | Hardcodeado `'autonomous-control'` | N/A | N/A | No asocia proyecto real | **Pérdida de trazabilidad** |
| `operationalMemory.ts:376, 409` → `continuity` + `errorVault` | Sí | **NO enviado** | **NO enviado** | N/A | Solo `ownerUid` | **Mezcla proyectos** |
| `permissionManager.ts:372-425` (`ApprovalRequestRecord`) | Sí | **NO existe** | **NO existe** | **NO existe** | Valida `ownerUid` + `category` + `taskId` + `instructionHash` | **Aprobación sin alcance de proyecto** |

---

## 2. Diagrama del FLUJO ACTUAL

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ FRONTEND                                                                   │
│  GlobalChatTab.tsx                                                         │
│   ├─ Flujo normal (handleRunGlobalChat :1434)                              │
│   │    Envía: { sessionId, projectId, projectPath, operationIntent }       │
│   │                                                                        │
│   └─ Flujo autónomo (:3533 plan / :3607 execute / :3825 re-execute)        │
│        [X] PIERDE projectId, projectPath, projectName, sessionId           │
│        Envía: { instruction, plannedAgentIds, plannedSkillIds, planId }    │
│                                                                            │
│  AutonomousControlTab.tsx (:1464 / :1501)                                  │
│        [X] PIERDE projectId, projectPath                                   │
└───────────────────┬───────────────────────────────────────┬────────────────┘
                    │                                       │
         (Flujo Normal)                           (Flujo Autónomo)
                    │                                       │
                    ▼                                       ▼
┌──────────────────────────────────┐    ┌────────────────────────────────────┐
│ POST /api/global-chat/stream     │    │ POST /api/global-chat/autonomous-* │
│ globalChat.ts:587                │    │ POST /api/autonomous/execute       │
│   ✓ resolveOwnerUid(req)         │    │   ✓ resolveOwnerUid(req)           │
│   ✓ Pasa projectId/projectPath   │    │   [X] NO acepta projectId/Path     │
└───────────────────┬──────────────┘    └───────────────────┬────────────────┘
                    ▼                                       ▼
┌──────────────────────────────────┐    ┌────────────────────────────────────┐
│ GlobalOrchestrator.runStream     │    │ AutonomousControlHub               │
│ orchestrator.ts:2810-2915        │    │ autonomousControlHub.ts:792        │
│   ✓ verifyProjectIdentity        │    │   [X] Sin projectId / projectPath  │
│   ✓ resolveExecutionContext      │    │   [X] Sin resolveExecutionContext  │
│   ✓ workspace.safePath           │    │   [X] inspect usa getSandboxRoot   │
│   ✓ Confinado al proyecto        │    │   [X] organize usa projectPath='.' │
└──────────────────────────────────┘    └───────────────────┬────────────────┘
                                                            ▼
                                        ┌────────────────────────────────────┐
                                        │ MultiAgentCoordinator (:1036)      │
                                        │   [X] Solo pasa ownerUid/taskId    │
                                        │   [X] Sin contexto de proyecto     │
                                        └───────────────────┬────────────────┘
                                                            ▼
                                        ┌────────────────────────────────────┐
                                        │ UniversalExecutionDispatcher       │
                                        │   [X] allowedRoot = sandboxRoot    │
                                        │       (TODOS los proyectos del UID)│
                                        │   [X] linux_worker sin ownerUid/   │
                                        │       aprobación/readOnly          │
                                        │   [X] Approvals sin projectId      │
                                        └───────────────────┬────────────────┘
                                                            ▼
                                        ┌────────────────────────────────────┐
                                        │ WorkspaceManager.getSandboxRoot    │
                                        │   ├── proyecto-A/ (activo en UI)   │
                                        │   ├── proyecto-B/ [ACCESIBLE!]     │
                                        │   └── proyecto-C/ [ACCESIBLE!]     │
                                        └────────────────────────────────────┘
```

---

## 3. Diagrama del FLUJO PROPUESTO (Contexto de Ejecución Inmutable)

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ 1. FRONTEND (GlobalChatTab + AutonomousControlTab + PlanController)        │
│    • BoundAutonomousPlan incluye { planId, sessionId, projectId,           │
│      projectPath, instructionSnapshot }.                                   │
│    • Cambio de sesión o proyecto invalida el plan autónomo y bloquea       │
│      ejecución si autoBusy !== null.                                       │
│    • plan / execute / re-execute / autonomous/execute envían:              │
│      { instruction, sessionId, projectId, projectPath, operationIntent }   │
└───────────────────────────────────┬────────────────────────────────────────┘
                                    ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 2. ENDPOINT + AUTENTICACIÓN                                                │
│    • resolveOwnerUid(req) autentica al propietario (sin confiar en cliente)│
│    • Esquemas Zod aceptan projectId/projectPath/sessionId/operationIntent  │
└───────────────────────────────────┬────────────────────────────────────────┘
                                    ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 3. RESOLUCIÓN Y AUTORIZACIÓN DEL PROYECTO (Fail-Closed)                    │
│    • Reutiliza WorkspaceManager.verifyProjectIdentity(projectId,           │
│      projectPath, ownerUid, { requireWritable })                           │
│    • Reutiliza resolveExecutionContext(...) (contextIsolation.ts)          │
│    • Si operationIntent='update_project' o tool requiere proyecto y falta  │
│      projectId → HTTP 400/409 (nunca fallback a sandboxRoot).              │
│    • Construye ExecutionContext INMUTABLE (Object.freeze):                 │
│      { ownerUid, sessionId, projectId, canonicalProjectRoot, mode,         │
│        authorizedRead, authorizedWrite, allowedMemoryScopes,               │
│        crossProjectPolicy: 'deny', createdAt }                             │
└───────────────────────────────────┬────────────────────────────────────────┘
                                    ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 4. PROPAGACIÓN INMUTABLE EN AUTONOMOUS CONTROL HUB                         │
│    • TaskRecord guarda executionContext.projectId y canonicalProjectRoot   │
│    • ApprovalRequestRecord vincula { projectId, canonicalProjectRoot,      │
│      instructionHash, toolId } (un solo uso)                               │
│    • MultiAgentCoordinator recibe executionContext y lo clona (congelado)  │
│      hacia CADA subtarea / agente secundario / reintento                   │
└───────────────────────────────────┬────────────────────────────────────────┘
                                    ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 5. ENFORCEMENT EN UNIVERSAL EXECUTION DISPATCHER + ADAPTADORES             │
│    • Herramientas native:workspace.* y cap:* resuelven SIEMPRE contra      │
│      workspace.safePath(rel, executionContext.canonicalProjectRoot)        │
│      (prohibido fallback a getSandboxRoot(ownerUid)).                      │
│    • WorkflowEngine recibe executionContext en cada paso de archivo.       │
│    • MCP: etiqueta alcance de proyecto y exige permiso explícito si la     │
│      herramienta es mutante o declara acceso externo.                      │
│    • Browser / Computer Use / linux_worker: exigen ownerUid + readOnly +   │
│      aprobación explícita vinculada a executionContext.                    │
└───────────────────────────────────┬────────────────────────────────────────┘
                                    ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 6. MEMORIA, ERRORES Y CHECKPOINTS CON ALCANCE ESTRICTO                     │
│    • TaskMemoryStore: filtro estricto (projectId exacto vs scope='global') │
│    • ErrorIntelligenceVault: almacenar projectId real (no literal          │
│      'autonomous-control') y filtrar siempre por projectId cuando aplique  │
│    • UnifiedOperationalMemory.buildResumeSnapshot: filtrar checkpoints,    │
│      errores y learning patterns por projectId/projectPath                 │
│    • TaskContinuityManager: ownerUid obligatorio en getCheckpointByRunId   │
│      y sin bypass para 'local' si hay dueño distinto                       │
└───────────────────────────────────┬────────────────────────────────────────┘
                                    ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 7. RESULTADO, RECIBO Y TRAZABILIDAD                                        │
│    • El recibo final, los logs y las evidencias registran                  │
│      { runId, taskId, ownerUid, projectId, sessionId } de principio a fin. │
└────────────────────────────────────────────────────────────────────────────┘
```
