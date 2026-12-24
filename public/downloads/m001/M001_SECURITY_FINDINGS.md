# M001_SECURITY_FINDINGS — Hallazgos de Seguridad y Severidad

> Clasificación: **Confirmado** (evidencia directa en código fuente), **Riesgo potencial** (condicional al entorno/configuración), **No verificable** (depende de sistemas externos o runtime no ejecutado).

---

## Hallazgos Críticos

### F-001 — El flujo autónomo descarta completamente `projectId` y `projectPath` (Confirmado · **CRÍTICO**)
- **Evidencia**:
  - `src/components/GlobalChatTab.tsx:3533-3538` (`autonomous-plan` envía solo `{ instruction }`).
  - `src/components/GlobalChatTab.tsx:3607-3622` y `:3825-3839` (`autonomous-execute` sin proyecto).
  - `src/components/AutonomousControlTab.tsx:1464-1472, 1501-1508` (`/api/autonomous/execute` sin proyecto).
  - `server/routes/globalChat.ts:1069-1143` (ni acepta ni valida `projectId`/`projectPath`).
  - `server/routes/autonomous.ts:103-119, 210-223` (`executeUniversalSchema` y `toolDispatchSchema` sin proyecto).
  - `server/autonomous/autonomousControlHub.ts:792-805` (`executeUniversalInstruction` sin parámetros de proyecto).
- **Impacto**: Todo el subsistema autónomo se ejecuta sin saber a qué proyecto está autorizado, invalidando el aislamiento por proyecto dentro de la cuenta del usuario.

### F-002 — Las herramientas de workspace del dispatcher operan sobre todo el `sandboxRoot` del usuario (Confirmado · **CRÍTICO**)
- **Evidencia**:
  - `server/autonomous/universalDispatcher.ts:1002-1004` (`cap:*`), `:1395-1397` (`inspect`/`sandbox`/`list`), `:1434-1435` (`read`), `:1507-1508` (`write`), `:1639-1640` (`mkdir`), `:1700-1701` (`delete`), `:1810-1812` (`test_runner`), `:1898-1900` (`git_status`/`git_diff`).
  - `server/autonomous/autonomousControlHub.ts:1289` (`projectPath: '.'`), `:1432-1435` (`getSandboxRoot`).
  - `server/autonomous/workflowEngine.ts:515-517, 975, 1022-1079`.
- **Impacto**: Dentro de la misma cuenta, un agente o workflow puede leer, modificar, ejecutar `npm run <script>` o proponer movimientos/eliminaciones sobre **otro proyecto** (`proyecto-b/...`) sin autorización explícita de ese proyecto.

### F-003 — `native:computer_use.linux_worker` omite `ownerUid`, control `readOnly` y aprobación (Confirmado · **CRÍTICO**)
- **Evidencia**: `server/autonomous/universalDispatcher.ts:1154-1191`.
  - Cuando `args.toolName` está presente, llama directamente a `this.linuxWorker.callTool(toolName, args.args, { timeoutMs, signal })`.
  - No invoca `this.checkPermission(...)`, no evalúa `effectiveReadOnly` y no vincula la llamada al `ownerUid` ni a `projectId`.
- **Impacto**: Si el worker global `computer-use-linux` está conectado, cualquier tarea autónoma (incluso marcada como solo lectura) puede invocar herramientas del escritorio Linux sin gate de aprobación ni aislamiento por proyecto/usuario.

---

## Hallazgos Altos

### F-004 — Aprobaciones (`ApprovalRequestRecord`) no están ligadas a `projectId` ni `projectPath` (Confirmado · **ALTO**)
- **Evidencia**: `server/autonomous/types.ts:89-105` y `server/autonomous/permissionManager.ts:372-425`.
- **Impacto**: `consumeApprovedRequest` verifica `ownerUid`, `category`, `taskId`, `instructionHash` y `selectedTools`, pero no valida que el proyecto destino coincida con el proyecto aprobado. Una aprobación concedida en el contexto de un proyecto podría aplicarse sobre una ruta distinta dentro del sandbox si se reutiliza por un adaptador sin contexto.

### F-005 — `native:workspace.write` y `native:workspace.mkdir` no requieren aprobación por defecto fuera de archivos sensibles (Confirmado · **ALTO**)
- **Evidencia**: `server/autonomous/universalDispatcher.ts:1522-1534` (solo exige `file_write` si `args.requireApproval === true`), `:1632-1688` (`mkdir` sin `checkPermission`).
- **Impacto**: Combinado con F-002, una escritura o creación de carpetas puede afectar a otro proyecto activo del mismo usuario sin confirmación humana (solo se bloquean proyectos archivados o en papelera).

### F-006 — Contaminación cruzada de memoria y errores entre proyectos del mismo usuario (Confirmado · **ALTO**)
- **Evidencia**:
  - `server/routes/globalChat.ts:1093` (`taskMemory.list(ownerUid, { query })` sin `projectId`).
  - `server/autonomous/taskMemory.ts:146-172` (`recordErrorSolution` no almacena `projectId`) y `:186` (deja pasar registros sin `projectId` aunque se filtre por proyecto).
  - `server/autonomous/errorRecovery.ts:146-163` (busca en `taskMemory` y `errorVault` sin `projectId`/`project`) y `:245` (graba siempre `project: 'autonomous-control'`).
  - `server/operationalMemory.ts:376-386` (carga checkpoints de **otros proyectos**) y `:409-414` (carga errores pendientes de `errorVault` sin filtrar por `project`).
- **Impacto**: Errores, soluciones o checkpoints de `proyecto-A` se inyectan en el razonamiento/reparación de `proyecto-B`, pudiendo inducir parches incorrectos o fugas de nombres de archivo/rutas entre proyectos.

### F-007 — `assertPathWithinRoot` no impone las mismas garantías que `workspace.safePath` (Confirmado · **ALTO**)
- **Evidencia**: Comparación entre `server/autonomous/permissionManager.ts:223-249` y `server/workspace.ts:6071-6126`.
  - `assertPathWithinRoot` no rechaza rutas absolutas si caen dentro de `allowedRoot`, no bloquea `.git` ni nombres de archivo sensibles por sí mismo (depende de cada adaptador).
  - Tampoco verifica en cada segmento intermedio con `lstatSync` si un path inexistente atraviesa un symlink.
- **Impacto**: Mayor superficie de error en adaptadores que solo llamen a `assertPathWithinRoot` sin reutilizar `workspace.safePath`.

### F-008 — `AutonomousPlanLifecycleController` no invalida planes al cambiar de sesión/proyecto (Confirmado · **ALTO**)
- **Evidencia**:
  - `src/utils/autonomousPlanState.ts:11-17, 36-45, 121-155` (no almacena `projectId`, `projectPath` ni `sessionId`).
  - `src/components/GlobalChatTab.tsx:712-723` (`handleSelectSession` no llama `invalidateAutonomousPlan()`).
  - `src/components/GlobalChatTab.tsx:713, 1055` (bloquean cambio de sesión/proyecto por `running`, no por `autoBusy !== null`).
- **Impacto**: Un plan/aprobación creado estando en la sesión del proyecto A puede ejecutarse después de cambiar a la sesión del proyecto B.

---

## Hallazgos Medios

### F-009 — Divergencia entre el proyecto activo global (`App.tsx`) y `GlobalChatTab` + fallback a historial (Confirmado · **MEDIO**)
- **Evidencia**: `src/components/GlobalChatTab.tsx:174-175` (`_unusedGlobalProjectPath`, `_unusedGlobalProjectId`) y `:1291-1308` (si `boundProjectId`/`boundProjectPath` están vacíos, usa `liveProjectLifecycle` o `displayedHistoryRun`).
- **Impacto**: Confusión de contexto en sesiones sin vínculo explícito o expectativas inconsistentes entre pestañas.

### F-010 — `TaskContinuityManager.getCheckpointByRunId` sin filtro obligatorio de `ownerUid` y excepción `'local'` en `resume` (Confirmado · **MEDIO**)
- **Evidencia**:
  - `server/taskContinuity.ts:128` (`getCheckpointByRunId(runId)` no exige `ownerUid`).
  - `server/orchestrator.ts:8323-8329` (omite el rechazo `Acceso denegado` cuando `requestedOwner === 'local'`).
- **Impacto**: Defensa en profundidad debilitada si alguna ruta interna o futura llamada pasa `'local'` o no comprueba `cp.ownerUid`.

### F-011 — `McpClientManager` sin alcance de proyecto (Confirmado · **MEDIO**)
- **Evidencia**: `server/mcp/client.ts:203-729` (aislamiento únicamente por `ownerUid`).
- **Impacto**: Herramientas MCP remotas conectadas por el usuario no saben a qué proyecto están acotadas.

### F-012 — `ExecutionHistoryStore` indexa por `projectPath` (no `projectId`) y solo filtra si se pasa (Confirmado · **MEDIO**)
- **Evidencia**: `server/executionHistory.ts:102, 138, 764-766`.
- **Impacto**: Renombrar o mover un proyecto rompe la correlación histórica; consultas sin `projectPath` devuelven todos los proyectos del usuario.

---

## Riesgos Potenciales y Aspectos No Verificables

- **R-001 (No verificable)**: Acceso real al sistema de archivos dentro de servidores MCP externos o del binario externo `computer-use-linux`.
- **R-002 (Riesgo potencial)**: Si existen symlinks preexistentes en disco dentro de `userSandboxRoot` creados fuera de MINATO, un adaptador que use `assertPathWithinRoot` sin `lstatSync` por segmento podría comportarse distinto a `workspace.safePath`.
- **R-003 (No verificable)**: Estado persistido de registros históricos en Firestore o en JSONs locales con `projectId` ausente o `project: 'autonomous-control'`.
