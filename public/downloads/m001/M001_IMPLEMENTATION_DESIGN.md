# M001_IMPLEMENTATION_DESIGN — Diseño Técnico Propuesto (Sin Implementación)

> Este documento define el diseño recomendado para una fase posterior aprobada. **No contiene código de implementación ni modifica archivos.**

---

## 1. Principio arquitectónico

MINATO **ya posee** las piezas base correctas en el flujo normal:
- `WorkspaceManager.verifyProjectIdentity` (`server/workspace.ts:5913-5976`)
- `resolveExecutionContext` (`server/engineering/coordination/contextIsolation.ts:60-250`)
- `WorkspaceManager.safePath` (`server/workspace.ts:6071-6126`)

El objetivo de la implementación futura es **reutilizar e integrar** estas piezas existentes dentro del subsistema autónomo mediante un **Contexto de Ejecución Inmutable (`AutonomousExecutionContext`)**, eliminando por completo el uso implícito de `getSandboxRoot(ownerUid)` como raíz operativa en tareas ligadas a proyecto.

---

## 2. Contrato de Contexto Inmutable (Diseño Conceptual)

Campos obligatorios del objeto congelado (`Object.freeze`) creado **una sola vez** al entrar al backend:
- `ownerUid`: resuelto exclusivamente vía `resolveOwnerUid(req)` (nunca del body).
- `sessionId`: sesión origen de Chat Global (o `'autonomous-control'` explícito si procede de `AutonomousControlTab`).
- `mode`: `EXPLICIT_PATH_CONTEXT | PROJECT_CONTEXT | NEW_PROJECT_CONTEXT | GLOBAL_CONTEXT | INDEPENDENT_CONTEXT`.
- `projectId`: ID estable verificado (o `''` solo en modos no ligados a proyecto).
- `canonicalProjectRoot`: ruta absoluta verificada en disco vía `verifyProjectIdentity` + `realpathSync` (o `''` si no hay proyecto autorizado).
- `authorizedRead` / `authorizedWrite`: booleanos efectivos.
- `allowedMemoryScopes`: alcance exacto (`['global']`, `['global', 'conversation']`, `['global', 'project']`).
- `crossProjectPolicy`: `'deny'` por defecto.
- `createdAt`, `runId`, `taskId`: trazabilidad completa.

Regla *fail-closed*: si una herramienta de archivos (`native:workspace.*`, `cap:*`, paso de archivo de `WorkflowEngine`) se invoca con `canonicalProjectRoot === ''`, **rechaza** con estado `BLOCKED` en lugar de caer a `getSandboxRoot(ownerUid)`.

---

## 3. Mapa de archivos a modificar (y responsabilidad exacta)

| Fase | Archivo | Responsabilidad del cambio | Depende de |
|---|---|---|---|
| **Fase 1: Contrato y autorización** | `server/autonomous/types.ts` | Extender `ApprovalRequestRecord` (`projectId?`, `canonicalProjectRoot?`), `AutonomousTaskRecord` (`sessionId?`, `projectPath?`, `executionContext?`), `ToolDispatchRequest` (`executionContext?` o `projectId?`/`canonicalProjectRoot?`). | — |
| **Fase 1** | `server/autonomous/permissionManager.ts` | Endurecer `assertPathWithinRoot` (rechazar absolutas fuera/dentro cuando se espere relativa, rechazar `.git`, comprobar `lstatSync` por segmento) o delegar en `workspace.safePath`. Vincular `projectId` / `canonicalProjectRoot` en `consumeApprovedRequest`. | `types.ts` |
| **Fase 2: Endpoints y Hub** | `server/routes/globalChat.ts` | Validar y aceptar `sessionId`, `projectId`, `projectPath`, `operationIntent` en `/global-chat/autonomous-plan` (`:1069`) y `/global-chat/autonomous-execute` (`:1103`). Pasar `projectId` a `taskMemory.list`. | Fase 1 |
| **Fase 2** | `server/routes/autonomous.ts` | Extender `executeUniversalSchema` (`:103`) y `toolDispatchSchema` (`:110`) con `projectId`, `projectPath`, `sessionId`, `operationIntent` opcionales/obligatorios según modo. | Fase 1 |
| **Fase 2** | `server/autonomous/autonomousControlHub.ts` | Resolver `verifyProjectIdentity` + `resolveExecutionContext` al inicio de `analyzeAutonomousIntent` y `executeUniversalInstruction` (`:792`). Guardar contexto inmutable en `task`. Eliminar `projectPath: '.'` hardcodeado (`:1289`) y `getSandboxRoot` (`:1432`). | Fase 1 |
| **Fase 3: Coordinación y herramientas** | `server/autonomous/multiAgentCoordinator.ts` | Aceptar `executionContext` inmutable en opciones y propagarlo intacto a **todas** las subtareas, reintentos y llamadas a `dispatcher.dispatchTool` (`:1036`). | Fase 2 |
| **Fase 3** | `server/autonomous/universalDispatcher.ts` | Resolver raíz efectiva exclusivamente desde `executionContext.canonicalProjectRoot` usando `workspace.safePath` en todos los adaptadores (`cap:*`, `inspect`, `list`, `read`, `write`, `mkdir`, `delete`, `test_runner`, `git_status`, `git_diff`). **En `native:computer_use.linux_worker` (`:1154-1191`)**: exigir `ownerUid`, respetar `effectiveReadOnly` y gate de aprobación `desktop_input`. En `workspace.write`/`mkdir`: definir política explícita de aprobación cuando no exista alcance previo. | Fase 1–2 |
| **Fase 3** | `server/autonomous/workflowEngine.ts` | Recibir `executionContext` en `runWorkflow` / `executeSingleStep` / `proposeFileOrganization`; confinar pasos de archivo a `canonicalProjectRoot` y vincular aprobación `file_move` a `projectId`. | Fase 1–2 |
| **Fase 3** | `server/mcp/client.ts` | Registrar `projectId` opcional en `activityLog` y exigir permiso explícito si una herramienta MCP se invoca con un proyecto distinto o es mutante. | Fase 1 |
| **Fase 4: Memoria, errores y continuidad** | `server/autonomous/taskMemory.ts` | Aceptar `projectId` en `recordErrorSolution` (`:146`). En `list()` (`:174`), distinguir estrictamente entradas `scope='project'` (`projectId === filter.projectId`) de entradas globales explícitas (sin filtrar entradas de otros proyectos). | Fase 1 |
| **Fase 4** | `server/autonomous/errorRecovery.ts` | Recibir `projectId`/`projectPath`; guardar `project: projectId` real en vez del literal `'autonomous-control'` (`:245`); filtrar `taskMemory.list` y `errorVault.listPaged` por proyecto. | Fase 4 (`taskMemory`) |
| **Fase 4** | `server/errorIntelligenceVault.ts` | Añadir soporte de filtro exacto por `projectId` (manteniendo compatibilidad con `project`). | Fase 1 |
| **Fase 4** | `server/operationalMemory.ts` | Filtrar `activeCheckpoints` (`:376`), `recentVaultErrors` (`:409`) y `learningPatterns` (`:443`) por `projectId`/`projectPath` en `buildResumeSnapshot`. | Fase 4 |
| **Fase 4** | `server/taskContinuity.ts` & `server/orchestrator.ts` | Exigir `ownerUid` (o verificación explícita) en `getCheckpointByRunId` (`:128`); eliminar la excepción `requestedOwner !== 'local'` en `orchestrator.ts:8326` cuando `targetOwnerUid !== 'local'`; añadir filtro `projectPath` opcional a `listCheckpoints`. | Fase 1 |
| **Fase 5: Frontend** | `src/utils/autonomousPlanState.ts` | Añadir `sessionId`, `projectId`, `projectPath` a `BoundAutonomousPlan` y validar coincidencia en `validateForExecution`. Invalidar plan ante cambio de proyecto o sesión. | Fase 2 |
| **Fase 5** | `src/components/GlobalChatTab.tsx` | Enviar `sessionId`, `projectId`, `projectPath`, `operationIntent` en `autonomous-plan` (`:3533`), `autonomous-execute` (`:3607`) y re-ejecución tras aprobación (`:3825`). Llamar `invalidateAutonomousPlan()` en `handleSelectSession` (`:712`) y bloquear cambios mientras `autoBusy !== null`. Eliminar fallback silencioso a `displayedHistoryRun` (`:1291-1308`) cuando `projectBindingMode === 'unselected'`. | Fase 2 + `autonomousPlanState.ts` |
| **Fase 5** | `src/components/AutonomousControlTab.tsx` | Permitir seleccionar explícitamente el proyecto objetivo (o modo global de solo lectura) y enviar `projectId`/`projectPath` en `/api/autonomous/execute` (`:1464, :1501`). | Fase 2 |

---

## 4. Compatibilidad y conservación de sistemas existentes

- Se **conservan íntegros**: los 40 agentes, las 25 Skills, `GlobalOrchestrator`, `AutonomousControlHub`, `MultiAgentCoordinator`, `UniversalExecutionDispatcher`, `TaskMemoryStore`, `UnifiedOperationalMemory`, `ErrorIntelligenceVault`, `TaskContinuityManager`, Firebase y las reglas de backup.
- No se modifican esquemas de Firestore ni Cloudflare ni GitHub.
- La migración es **incremental y compatible hacia atrás** en cuanto a datos históricos: los registros antiguos sin `projectId` quedan etiquetados como `legacy/unscoped` y nunca se mezclan silenciosamente dentro de una consulta estricta de un proyecto específico.

---

## 5. Análisis conceptual de ECC (Everything Claude Code)

> Nota de evidencia: En el repositorio existe referencia a ECC en `tests/engineeringCore.test.ts:130`, mientras que `server/engineering/coordination/contextIsolation.ts` y `server/autonomous/executionPolicy.ts` ya materializan parte de esa filosofía. No se copian módulos externos; solo se identifican **mecanismos aprovechables**:

| Mecanismo ECC | Aplicación justificada en MINATO M-001 | Qué se reutiliza en MINATO |
|---|---|---|
| **Context propagation (token/envelope inmutable)** | Crear un único `AutonomousExecutionContext` congelado al entrar y pasarlo a todos los agentes, subtareas y tools. | Extiende `resolveExecutionContext` (`contextIsolation.ts`). |
| **Pre-tool / Post-tool validation hooks** | Un hook central antes de ejecutar cualquier adaptador en `UniversalExecutionDispatcher` que verifique `(ownerUid, projectId, canonicalProjectRoot, readOnly, approval)` — cubriendo también `linux_worker` y `mcp:*`. | Unifica los checks dispersos de `universalDispatcher.ts` y `permissionManager.ts`. |
| **Least-privilege tool scoping** | Bloquear por defecto el acceso a `sandboxRoot` cuando la operación no declara un proyecto autorizado (`fail-closed`). | Extiende `executionPolicy.ts`. |
| **Scoped contextual memory** | Separar estrictamente memoria `global`, `conversation` y `project` durante retrieval para evitar *prompt poisoning* entre proyectos. | Se aplica directamente sobre `TaskMemoryStore`, `UnifiedOperationalMemory` y `ErrorIntelligenceVault`. |
| **Verificación y recibo con trazabilidad** | Exigir que cada evidencia, error y checkpoint incluya `projectId` real verificable en el recibo final. | Extiende `ExecutionVerifier` y `AutonomousReceiptPanel`. |
| **Coordinación de agentes con contexto compartido** | Garantizar que las subtareas DAG en `MultiAgentCoordinator` hereden el mismo `executionContext` y no puedan ampliarlo. | Reutiliza el coordinador DAG existente. |
