# M001_EXECUTIVE_SUMMARY — Resumen Ejecutivo

## 1. Veredicto general

**Confirmado con evidencia directa:** MINATO Beta `5.1.0` (etiquetado externamente como `5.3.1`) dispone de un aislamiento por proyecto **sólido en el flujo normal de Chat Global** (`verifyProjectIdentity` + `resolveExecutionContext` + `workspace.safePath`), pero **no aplica ese aislamiento en el flujo autónomo**.

Mientras el aislamiento **entre usuarios (`ownerUid`)** está mayormente cubierto, el aislamiento **entre proyectos de una misma cuenta (`projectId`/`projectPath`)** presenta **3 hallazgos críticos**, **5 altos** y **4 medios** en el subsistema autónomo, los adaptadores del dispatcher y el sistema de memoria/errores/checkpoints.

---

## 2. Problemas críticos encontrados

1. **Pérdida total de contexto de proyecto en el flujo autónomo (F-001 · Crítico):**
   - `GlobalChatTab` (`:3533, :3607, :3825`), `AutonomousControlTab` (`:1464, :1501`), `server/routes/globalChat.ts` (`:1069-1143`), `server/routes/autonomous.ts` (`:103-119, :210-223`) y `AutonomousControlHub.executeUniversalInstruction` (`:792-805`) no envían, aceptan ni validan `projectId` ni `projectPath`.
2. **Herramientas autónomas expuestas a todo el sandbox del usuario (F-002 · Crítico):**
   - `UniversalExecutionDispatcher` (`universalDispatcher.ts:1002-1900`), `AutonomousControlHub` (`:1289, :1432`) y `WorkflowEngine` (`:515-1079`) resuelven rutas contra `workspace.getSandboxRoot(ownerUid)` en lugar del proyecto autorizado. Cualquier proyecto del mismo usuario es accesible.
3. **`native:computer_use.linux_worker` sin aislamiento, sin `readOnly` y sin aprobación (F-003 · Crítico):**
   - `universalDispatcher.ts:1154-1191` invoca `linuxWorker.callTool(...)` omitiendo `ownerUid`, `effectiveReadOnly` y `checkPermission`.

---

## 3. Otros hallazgos relevantes

- **Aprobaciones sin vínculo a proyecto (F-004 · Alto):** `ApprovalRequestRecord` no incluye `projectId`/`canonicalProjectRoot`.
- **Escritura/creación de carpetas sin gate por defecto (F-005 · Alto):** `workspace.write` y `workspace.mkdir` solo bloquean proyectos archivados o en papelera.
- **Mezcla de memoria, errores y checkpoints entre proyectos (F-006 · Alto):** `TaskMemoryStore` (`recordErrorSolution` sin `projectId`, `list` deja pasar sin `projectId`), `ErrorRecoveryEngine` (graba `project: 'autonomous-control'` y busca sin filtro) y `UnifiedOperationalMemory.buildResumeSnapshot` (carga checkpoints y errores pendientes de todos los proyectos del usuario).
- **Endurecimiento pendiente en `assertPathWithinRoot` (F-007 · Alto), `AutonomousPlanLifecycleController` (F-008 · Alto), divergencia UI `_unusedGlobalProject*` (F-009 · Medio), excepción `'local'` en `resume` (F-010 · Medio), MCP sin alcance de proyecto (F-011 · Medio) e historial indexado por `projectPath` (F-012 · Medio).**

---

## 4. Solución recomendada

Reutilizar (sin reemplazar) los mecanismos ya probados de MINATO (`verifyProjectIdentity`, `resolveExecutionContext`, `safePath`) creando un **`AutonomousExecutionContext` inmutable** al entrar al backend y propagándolo de extremo a extremo:
1. Frontend (`GlobalChatTab`, `AutonomousControlTab`, `AutonomousPlanLifecycleController`).
2. Contratos API y `AutonomousControlHub`.
3. `MultiAgentCoordinator`, `UniversalExecutionDispatcher`, `WorkflowEngine`, `McpClientManager` y `linux_worker` (*fail-closed* sin fallback a `sandboxRoot`).
4. `TaskMemoryStore`, `ErrorIntelligenceVault`, `ErrorRecoveryEngine`, `UnifiedOperationalMemory` y `TaskContinuityManager`.
5. Verificación mediante la suite aislada `P-001` a `P-015` definida en `M001_TEST_PLAN.md`.

---

## 5. Riesgos pendientes y preparación

- **¿Está MINATO preparado para implementar M-001?** **Sí**, sin necesidad de investigaciones previas sobre el código interno: todas las rutas, interfaces, huecos y dependencias están localizados con línea exacta.
- **Únicas decisiones de producto antes de implementar**:
  1. Política exacta para `AutonomousControlTab` cuando se ejecuta sin proyecto seleccionado (¿exigir elegir proyecto o permitir únicamente modo `GLOBAL_CONTEXT` de solo lectura?).
  2. Política de aprobación para `native:workspace.write` y `native:workspace.mkdir` cuando ya existe un proyecto explícitamente autorizado.
  3. Tratamiento de memorias y errores históricos que no tengan `projectId` (mantenerlos visibles solo en `global` / etiqueta `legacy` sin inyectarlos en proyectos específicos).
- **No modificable / no verificado en esta misión**: Ningún archivo del proyecto fue alterado; los servidores MCP externos y el worker gráfico `computer-use-linux` deben probarse con mocks primero y en su entorno real después.
