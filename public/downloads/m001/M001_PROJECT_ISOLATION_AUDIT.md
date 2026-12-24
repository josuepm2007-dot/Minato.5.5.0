# M001_PROJECT_ISOLATION_AUDIT — Auditoría Completa de Aislamiento por Proyecto

## 1. Identidad y alcance verificado

- **Versión interna verificada**: `MINATO Beta` / `5.1.0` en `package.json:2-3`, `metadata.json:2-3` y `shared/version.ts:5-6`. La etiqueta del repositorio/ZIP (`5.3.1`) no coincide con la identidad interna del código fuente.
- **Catálogo verificado estáticamente**:
  - **40 agentes especializados** (`server/engineering/agents/catalog.ts`, 40 entradas `id:`).
  - **25 Skills** (`server/engineering/skills/registry.ts`, 25 `id:` únicos).
- **Alcance**: Auditoría exclusivamente de lectura (análisis estático). **Ningún archivo del proyecto fue modificado.**
- **Distinción clave**: MINATO ya implementa aislamiento razonablemente sólido **entre usuarios (`ownerUid`)** en la mayoría de sus almacenes y endpoints, pero presenta **brechas estructurales críticas en el aislamiento entre proyectos de una misma cuenta (`projectId` / `projectPath`)** dentro del subsistema autónomo, los adaptadores del dispatcher y varias consultas de memoria/errores/checkpoints.

---

## 2. Arquitectura actual (dos mundos desalineados)

| Capa | Flujo normal de Chat Global (`runStream`) | Flujo autónomo (`autonomous-plan` / `autonomous-execute` / `AutonomousControlTab`) |
|---|---|---|
| **Identificación en frontend** | `activeSession` → `boundProjectId`, `boundProjectPath`, `boundProjectName`, `projectBindingMode` (`src/components/GlobalChatTab.tsx:618-646`) | **Ninguna.** Envía solo `{ instruction }` y opcionalmente `plannedAgentIds`/`plannedSkillIds`/`planId`/`approvalId` (`src/components/GlobalChatTab.tsx:3533-3538, 3607-3622, 3825-3839`; `src/components/AutonomousControlTab.tsx:1464-1472, 1501-1508`). |
| **Vinculación del plan** | N/A | `AutonomousPlanLifecycleController` vincula el plan a `instructionSnapshot` y `planId`, **no** a `projectId`/`projectPath`/`sessionId` (`src/utils/autonomousPlanState.ts:11-17, 121-155`). |
| **Contratos API backend** | `POST /api/global-chat/stream` recibe `sessionId`, `projectId`, `projectName`, `projectPath`, `operationIntent`, `memoryScopes` (`server/routes/globalChat.ts:587-671`). | `POST /api/global-chat/autonomous-plan` (`globalChat.ts:1069-1101`), `POST /api/global-chat/autonomous-execute` (`globalChat.ts:1103-1143`), `POST /api/autonomous/execute` (`server/routes/autonomous.ts:103-108, 210-223`) y `toolDispatchSchema` (`autonomous.ts:110-119`) **no definen ni aceptan `projectId` ni `projectPath`**. |
| **Autorización de proyecto** | `verifyProjectIdentity` (`server/workspace.ts:5913-5976`) + `resolveExecutionContext` (`server/engineering/coordination/contextIsolation.ts:60-250`) invocados desde `server/orchestrator.ts:2810-2915`. | **Inexistente.** `AutonomousControlHub.executeUniversalInstruction` (`server/autonomous/autonomousControlHub.ts:792-805`) no acepta `projectId` ni `projectPath` en sus opciones. |
| **Raíz de archivos utilizada** | `executionContext.projectPath` confinado al proyecto autorizado + `workspace.safePath` (`server/workspace.ts:6071-6126`). | `this.workspace.getSandboxRoot(ownerUid)` (`server/workspace.ts:1443-1445`), que apunta al **sandbox completo del usuario** con **todos** sus proyectos. |
| **Protección de ruta/symlink** | `workspace.safePath` bloquea absolutas, `..`, `.git`, symlinks por segmento, escape `realpathSync` y nombres sensibles (`server/workspace.ts:6071-6126`). | `permissionManager.assertPathWithinRoot` (`server/autonomous/permissionManager.ts:223-249`) valida contra `allowedRoot` (que en el dispatcher es `sandboxRoot`, no el proyecto), permite rutas absolutas si caen dentro de `sandboxRoot` y no bloquea `.git`. |

---

## 3. Auditoría del Frontend

### A. Almacenamiento del proyecto activo
- **Nivel aplicación (`src/App.tsx:342-343`)**: `activeProjectPath` y `activeProjectId` son estados de React independientes. Se sincronizan desde `/api/workspace` (`App.tsx:810-843`) y se pasan como props a las pestañas (`App.tsx:3767-4289`).
- **Nivel Chat Global (`src/components/GlobalChatTab.tsx:174-175, 618-646`)**: `GlobalChatTab` **ignora explícitamente** los props globales renombrándolos a `_unusedGlobalProjectPath` y `_unusedGlobalProjectId`. Su proyecto activo deriva exclusivamente de `activeSession` (`boundProjectId`, `boundProjectPath`, `boundProjectName`, `projectBindingMode`).
- **Fallback implícito en `handleRunGlobalChat` (`GlobalChatTab.tsx:1291-1308`)**: Si `boundProjectId`/`boundProjectPath` están vacíos, toma `liveProjectLifecycle?.projectId` o `displayedHistoryRun?.projectId` (y `liveRunProjectPath` / `displayedHistoryRun?.projectPath`). Esto puede rescatar el proyecto de un run histórico si la sesión carece de vínculo explícito.

### B. Identificadores utilizados
- `projectId`, `projectPath`, `projectName` (`GlobalChatTab.tsx:636-643`).
- `ownerUid` no se envía como fuente de verdad desde `GlobalChatTab` en llamadas API; el backend lo resuelve desde la sesión autenticada vía `resolveOwnerUid(req)` (`server/routes/globalChat.ts:274, 362, 423, 588, 1070, 1104`).
- En `src/utils/projectSync.ts:89-127`, la fusión local/Firestore utiliza exclusivamente `projectId` y filtra por `ownerUid`.

### C. Transmisión durante conversación normal (`handleRunGlobalChat`)
- `POST /api/global-chat/stream` (`GlobalChatTab.tsx:1434-1463`) envía `sessionId`, `projectId`, `projectName`, `projectPath`, `operationIntent`, `memoryScopes`.
- **Estado**: Confirmado — transmite contexto completo del proyecto.

### D. Transmisión durante `autonomous-plan`
- `GlobalChatTab.tsx:3533-3538`:
  `body: JSON.stringify({ instruction: text })`
- **Estado**: **Confirmado (crítico)** — pierde `sessionId`, `projectId`, `projectPath`, `projectName` y `operationIntent`.

### E. Transmisión durante `autonomous-execute`
- Ejecución directa (`GlobalChatTab.tsx:3607-3622`): envía `instruction`, `plannedAgentIds`, `plannedSkillIds`, `planId`. **Sin** `projectId`/`projectPath`/`sessionId`.
- Re-ejecución tras aprobación (`GlobalChatTab.tsx:3825-3839`): envía `instruction`, `approvalId`, `plannedAgentIds`, `plannedSkillIds`, `planId`. **Sin** `projectId`/`projectPath`/`sessionId`.
- Pestaña de Control Autónomo (`src/components/AutonomousControlTab.tsx:1464-1472, 1501-1508`): envía `instruction`, `writeReportToWorkspace` y opcionalmente `approvalId`. **Sin** `projectId`/`projectPath`.
- **Estado**: **Confirmado (crítico)** — pérdida total del contexto de proyecto.

### F. Conservación en tareas secundarias
- Al no entrar `projectId`/`projectPath` al flujo autónomo, ninguna subtarea creada por `MultiAgentCoordinator` (`server/autonomous/multiAgentCoordinator.ts:1036-1046`) recibe ni puede propagar proyecto alguno.

### G. Cambio de proyecto durante ejecución
- `handleSelectSession` (`GlobalChatTab.tsx:712-723`) y `handleSelectProjectForUpdate` (`GlobalChatTab.tsx:1054-1128`) bloquean la acción mientras `running === true` (flujo normal).
- **Hueco detectado**: el bloqueo solo consulta `running`, **no** `autoBusy !== null`. Además, `handleSelectSession` (`GlobalChatTab.tsx:712-723`) **no** invoca `invalidateAutonomousPlan()`, por lo que un plan generado en la sesión/proyecto A sigue vigente en memoria si el usuario cambia a la sesión/proyecto B (`AutonomousPlanLifecycleController` solo invalida cuando cambia `instruction`, `src/utils/autonomousPlanState.ts:36-45`).

### H. Estados desactualizados o inconsistentes
- `GlobalChatTab.tsx:1291-1308`: fallback silencioso a `displayedHistoryRun` o `liveProjectLifecycle`.
- `GlobalChatTab.tsx:174-175`: divergencia deliberada entre `activeProjectId`/`activeProjectPath` de `App.tsx` y `boundProjectId`/`boundProjectPath` de `GlobalChatTab`.
- `src/utils/autonomousPlanState.ts:11-17`: `BoundAutonomousPlan` no guarda ni valida `projectId`/`projectPath`/`sessionId`.

---

## 4. Auditoría del Backend y Motores Autónomos

### A. Endpoints verificados
- `POST /api/global-chat/new-project` (`server/routes/globalChat.ts:360-419`): crea proyecto aislado bajo `ownerUid` y vincula nueva sesión.
- `POST /api/global-chat/select-project` (`server/routes/globalChat.ts:421-494`): llama a `ws.verifyProjectIdentity(parsed.projectId, parsed.projectPath || undefined, ownerUid)` y rechaza con HTTP `409` si la sesión ya pertenece a otro `projectId`.
- `POST /api/global-chat/stream` (`server/routes/globalChat.ts:587-672`): propaga `projectId`, `projectName`, `projectPath`, `operationIntent`, `memoryScopes`, `ownerUid` a `orchestrator.runStream`.
- `POST /api/global-chat/autonomous-plan` (`server/routes/globalChat.ts:1069-1101`): **no recibe ni valida proyecto**.
- `POST /api/global-chat/autonomous-execute` (`server/routes/globalChat.ts:1103-1143`): **no recibe ni valida proyecto**.
- `POST /api/autonomous/execute` (`server/routes/autonomous.ts:103-108, 210-223`): **no recibe ni valida proyecto**.
- `toolDispatchSchema` (`server/routes/autonomous.ts:110-119`): **no recibe ni valida proyecto**; tampoco `parentTaskId` transporta un `projectId` obligatorio.

### B–D. Validación de propietario, raíz real y `projectId` vs `ownerUid`
- `workspace.verifyProjectIdentity` (`server/workspace.ts:5913-5976`) sí valida:
  1. Que `projectId` exista en el estado de `ownerUid`.
  2. Que `expectedProjectPath` (si se envía) coincida exactamente con `rec.path`.
  3. Que el directorio exista en disco.
  4. `assertPathAllowedForOwner(state, canonicalRecPath)`.
  5. `assertProjectWritable` si `requireWritable: true`.
  6. Integridad de `project.json` (`meta.id === rec.projectId`).
- **Hallazgo**: Esta función **sí se usa** en `select-project` (`globalChat.ts:426`) y `orchestrator.ts:2812, 2824, 2843, 2911, 8466`, pero **no se usa en ningún lugar** de `server/routes/autonomous.ts`, `server/autonomous/autonomousControlHub.ts`, `server/autonomous/universalDispatcher.ts` ni `server/autonomous/workflowEngine.ts`.

### E–F. `safePath`, `realpath` y riesgo de path traversal / acceso cruzado
- En `workspace.ts:6071-6126`, `safePath` bloquea absolutas, `..`, `.git`, symlinks en cada segmento, escape `realpathSync` y archivos sensibles.
- En `permissionManager.ts:223-249`, `assertPathWithinRoot`:
  - Comprueba prefijo tras `path.resolve(resolvedRoot, candidatePath)`.
  - Verifica symlinks caminando hacia el ancestro existente más cercano con `realpathSync`.
  - **No** bloquea rutas absolutas si apuntan dentro de `sandboxRoot` (por ejemplo `/home/.../u-UID/otro-proyecto/archivo.ts`).
  - **No** bloquea `.git` ni archivos sensibles por sí mismo (depende de cada adaptador).
- **Acceso cruzado confirmado entre proyectos del mismo usuario**: como `universalDispatcher.ts` y `workflowEngine.ts` fijan `allowedRoot = workspace.getSandboxRoot(ownerUid)`, un `relPath` como `proyecto-b/src/secret.ts` (o `./`) pasa `assertPathWithinRoot` sin error aunque el usuario esté trabajando en `proyecto-a`.

### G. Agentes secundarios y contexto
- `MultiAgentCoordinator` (`server/autonomous/multiAgentCoordinator.ts:1036-1046`) despacha herramientas pasando `{ toolId, args, taskId, agentId, readOnly }` y `options.ownerUid`, sin ningún `projectId`/`projectPath`/`executionContext`.

### H. Workflows y MCP
- `WorkflowEngine.executeSingleStep` (`server/autonomous/workflowEngine.ts:975-1088`) usa `this.workspace.getSandboxRoot(ownerUid)` para **todos** los pasos de archivos (`workspace_list`, `workspace_read`, `workspace_write`, `workspace_organize_scan`, `verify_file_exists`) y `this.mcpManager.callTool(..., { ownerUid, signal })` sin alcance de proyecto.
- `WorkflowEngine.proposeFileOrganization` (`workflowEngine.ts:515-556`) y `autonomousControlHub.ts:1289` usan `projectPath: '.'` resuelto contra `sandboxRoot`.
- `McpClientManager` (`server/mcp/client.ts:203-729`) aísla servidores y actividad por `ownerUid`, pero no tiene concepto de `projectId` ni `allowedProjectRoot` para restringir herramientas MCP a un proyecto concreto.

### I. Acceso a otro proyecto del mismo usuario sin autorización explícita
- **Confirmado**: cualquier invocación a través de `UniversalExecutionDispatcher`, `AutonomousControlHub` o `WorkflowEngine` puede leer, listar, inspeccionar, crear directorios, escribir o (con aprobación) eliminar archivos en **cualquier** proyecto dentro de `getSandboxRoot(ownerUid)`.
- `native:workspace.write`, `native:workspace.mkdir` y `native:workspace.delete` verifican únicamente si el proyecto contenedor está en papelera (`deletedAt`) o archivado (`archived`) (`universalDispatcher.ts:1536-1560, 1642-1668, 1732-1758`), **no** si coincide con un proyecto autorizado para la tarea.

---

## 5. Auditoría de Herramientas (`UniversalExecutionDispatcher`)

| Identificador | Implementación | Contexto recibido | Ruta utilizada | Validación actual | Permisos / Aprobación | Riesgo |
|---|---|---|---|---|---|---|
| `native:workspace.inspect`, `native:workspace.sandbox`, `native:workspace.list` | `universalDispatcher.ts:1390-1421`; inspección profunda en `autonomousControlHub.ts:1432-1442` (`runReadOnlyWorkspaceInspection`) | `ownerUid`, `args.relPath` (default `.`) | `getSandboxRoot(ownerUid)` | `assertPathWithinRoot(rel, sandboxRoot)` (+ `lstatSync`/`realpathSync` en `workspaceInspector.ts:160-376`) | Solo lectura; sin filtro por proyecto | **Alto** (lectura cruzada entre proyectos del mismo usuario) |
| `native:workspace.read` | `universalDispatcher.ts:1423-1495` | `ownerUid`, `args.relPath` | `getSandboxRoot(ownerUid)` | `assertPathWithinRoot` + `isSensitiveSecretPath` | Secretos requieren `security_config` | **Alto** (lee archivos de cualquier proyecto del usuario) |
| `native:workspace.write` | `universalDispatcher.ts:1497-1630` | `ownerUid`, `args.relPath`, `args.content` | `getSandboxRoot(ownerUid)` | `assertPathWithinRoot` + `isSensitiveSecretPath` + check `archived`/`deletedAt` | Solo exige `file_write` si `args.requireApproval === true`; secretos exigen `security_config` | **Crítico** (puede escribir en otro proyecto del mismo usuario sin proyecto autorizado) |
| `native:workspace.mkdir` | `universalDispatcher.ts:1632-1688` | `ownerUid`, `args.relPath` | `getSandboxRoot(ownerUid)` | `assertPathWithinRoot` + check `archived`/`deletedAt` | Sin aprobación explícita ni filtro por proyecto | **Alto** |
| `native:workspace.delete` | `universalDispatcher.ts:1690-1797` | `ownerUid`, `args.relPath`, `approvalId` | `getSandboxRoot(ownerUid)` | `assertPathWithinRoot` + bloquea borrar raíz `sandboxRoot` + check `archived`/`deletedAt` + backup previo | Exige `file_delete` single-use (no ligado a `projectId`) | **Crítico** (aprobación no vinculada a `projectId`) |
| `native:workspace.test_runner` | `universalDispatcher.ts:1799-1885` | `ownerUid`, `args.relPath`, `args.script` | `getSandboxRoot(ownerUid)` | Allowlist `ALLOWED_TEST_RUNNER_SCRIPTS` + `assertPathWithinRoot` + `shell: false` | Sin filtro por proyecto | **Alto** (ejecuta scripts `package.json` de cualquier proyecto del usuario) |
| `native:workspace.git_status`, `native:workspace.git_diff` | `universalDispatcher.ts:1887-1950` | `ownerUid`, `args.relPath` | `getSandboxRoot(ownerUid)` | `assertPathWithinRoot` + `detectGitRepoSync` + `isCommandAllowed` | Solo lectura; sin filtro por proyecto | **Medio** |
| `cap:<capabilityId>` (`ToolCapabilityRegistry`) | `universalDispatcher.ts:991-1029`; `server/capabilities/toolRegistry.ts:603-680` | `ownerUid`, `args.relPath` | `getSandboxRoot(ownerUid)` | `assertPathWithinRoot(rel, sandboxRoot)` | Solo lectura; sin filtro por proyecto | **Medio** |
| `native:workflow.status`, `native:workflow.engine` | `universalDispatcher.ts:1313-1330` | `ownerUid` | Almacén de workflows por `ownerUid` | Filtrado por `ownerUid` | Sin filtro por proyecto | **Bajo** |
| `native:workflow.run` | `universalDispatcher.ts:1332-1366`; `workflowEngine.ts:670-1088` | `ownerUid`, `args.workflowId`, `approvalId` | `getSandboxRoot(ownerUid)` en pasos de archivo | `getWorkflow(id, ownerUid)` + `assertPathWithinRoot` contra `sandboxRoot` | Aprobación por paso mutante; sin alcance de proyecto | **Alto** |
| `native:workflow.organize_propose` | `universalDispatcher.ts:1368-1388`; `workflowEngine.ts:515-605` | `ownerUid`, `args.projectPath` (hardcodeado a `'.'` en `autonomousControlHub.ts:1289`) | `getSandboxRoot(ownerUid)` | `assertPathWithinRoot` | Crea aprobación `file_move` sin vincular `projectId` | **Alto** |
| `native:browser.extract`, `native:browser.research`, `native:browser.interact` | `universalDispatcher.ts:1213-1310`; `browserAutomationEngine.ts:384-450` | `ownerUid`, `args.url`/`query`/`action` | No usa sistema de archivos de proyecto | Aislado por `ownerUid` (tabs/history); dominio/política en engine | Interactivo requiere aprobación en acciones sensibles | **Medio** (no tiene concepto de `projectId` para trazabilidad/restricción) |
| `native:computer_use.probe`, `native:computer_use.interact` | `universalDispatcher.ts:1108-1152`; `computerUseEngine.ts:496-590` | `ownerUid`, `args.action`, `approvalId` | Escritorio OS real del host | `consumeApprovedRequest(..., 'desktop_input')` | Aprobación single-use en `desktop_input` (no vinculada a `projectId`) | **Alto** (riesgo inherente de escritorio compartido) |
| `native:computer_use.linux_worker` | `universalDispatcher.ts:1154-1211` | **`args.toolName`, `args.args` (NO pasa `ownerUid`, NO valida `readOnly`, NO pide aprobación)** | Proceso worker stdio MCP global del servidor | Solo comprueba `workerSt.connected` | **Ninguno** en `universalDispatcher.ts:1157-1191` | **Crítico** |
| `mcp:<serverId>:<toolName>` | `universalDispatcher.ts:1032-1105`; `server/mcp/client.ts:637-703` | `ownerUid`, `args`, `approvalId` | Servidor MCP remoto del usuario | `rec.ownerUid === ownerUid` + `isToolMutating` | Mutantes requieren `mcp_tool_mutate` single-use (no ligado a `projectId`); solo lectura bloquea mutantes | **Medio–Alto** (sin alcance de proyecto ni garantía sobre el filesystem del servidor MCP remoto) |

---

## 6. Auditoría de Memoria, Errores, Checkpoints e Historial

| Componente | Archivo y líneas | `ownerUid` | `projectId` / `projectPath` | Filtro por proyecto real | Riesgo de mezcla entre proyectos |
|---|---|---|---|---|---|
| **TaskMemoryStore** | `server/autonomous/taskMemory.ts:83-190` | Sí (`e.ownerUid !== ownerUid`) | `projectId` opcional; **`recordErrorSolution` (`:146-172`) no acepta ni guarda `projectId`** | `list()` (`:186`) solo descarta si `filter.projectId && e.projectId && e.projectId !== filter.projectId`. Si el llamador no pasa `projectId` (`globalChat.ts:1093`, `errorRecovery.ts:146`) o la entrada carece de `projectId`, **se devuelve igual**. | **Alto** (confirmado) |
| **UnifiedOperationalMemory** | `server/operationalMemory.ts:238-475` | Sí | `projectPath` normalizado (default `'global'`) | `ownerEntries` (`:356`) filtra si se pasa `projectPath`. **Pero `buildResumeSnapshot` (`:376-414`) no filtra `activeCheckpoints` ni `recentVaultErrors` por proyecto**, y `learningPatterns` (`:443-446`) deja pasar patrones privados sin `projectPath`. | **Alto** (confirmado) |
| **MemoryEngine** | `server/memoryEngine.ts:1-120` | Motor de ranking/tiers (sin almacenamiento propio) | Depende de los `scope` recibidos del llamador | Solo resuelve `tier` (`resolveMemoryTier`, `:3-9`) y tokenización/scoring. No impone aislamiento por proyecto por sí mismo. | **Depende del llamador** (riesgo indirecto) |
| **ErrorIntelligenceVault** | `server/errorIntelligenceVault.ts:483-670` | Sí (`normalizeStrictOwner`, `:628-636`) | Campo `project` (texto libre, **no** `projectId`) | `applyFilters` (`:643`) filtra por `query.project` solo si se proporciona. **`errorRecovery.ts:159-163` no lo pasa** al buscar soluciones y **`errorRecovery.ts:245` graba siempre `project: 'autonomous-control'`**. **`operationalMemory.ts:409-414` tampoco pasa `project`**. | **Alto** (confirmado) |
| **TaskContinuityManager (Checkpoints)** | `server/taskContinuity.ts:27-225` | `listCheckpoints` y `clearSessionPendingCheckpoints` filtran por `ownerUid`. **`getCheckpointByRunId` (`:128`) no recibe `ownerUid`** | Guarda `projectPath` (`:103`), pero `listCheckpoints` (`:132`) no acepta filtro de proyecto | `orchestrator.ts:8323-8329` comprueba `targetOwnerUid !== requestedOwner`, **excepto** cuando `requestedOwner === 'local'` o `'*'`. Además `operationalMemory.ts:376` inyecta checkpoints pendientes de **otros proyectos** del mismo usuario. | **Medio–Alto** (confirmado) |
| **ExecutionHistoryStore** | `server/executionHistory.ts:91-138, 651-770` | Sí (`scopeEntries`, `:722-727`) | `projectPath` opcional (no `projectId`) | `applyFilters` (`:764-766`) filtra por `projectPath` solo si el llamador lo pasa (comparación `toLowerCase()`). | **Medio** |
| **ApprovalRequestRecord** | `server/autonomous/types.ts:89-105`; `permissionManager.ts:372-425` | Sí | **No existe campo `projectId` ni `projectPath`** | `consumeApprovedRequest` valida `ownerUid`, `category`, `taskId`, `instructionHash` y `selectedTools`, pero **no** proyecto autorizado. | **Alto** (confirmado) |

---

## 7. Aspectos no verificables estáticamente

- Comportamiento real de servidores MCP externos configurados por el usuario (su propio acceso a disco es opaco para MINATO).
- Ejecución real del worker `computer-use-linux` (requiere entorno gráfico KDE/Wayland/X11 y binario externo conectado).
- Estado actual de documentos persistidos en Firestore/disco fuera del entorno de esta auditoría.
- No se ejecutaron ataques dinámicos ni pruebas con efectos secundarios.
