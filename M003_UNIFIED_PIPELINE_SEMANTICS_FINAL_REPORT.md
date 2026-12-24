# M-003 — UNIFICACIÓN DE SEMÁNTICA DE PIPELINES · INFORME FINAL

**Proyecto:** MINATO AI STUDIO 5.4.0  
**Fase:** M-003 (única fase ejecutada; M-004, M-005 y M-006 no iniciadas)  
**Veredicto Final:** **PASS**  
**Fecha:** 2026-12-24  

---

## 1. Resumen Ejecutivo

Se unificó la semántica del ciclo de vida de ejecución entre Chat Global, `AutonomousControlHub`, `UniversalExecutionDispatcher`, `ExecutionVerifier`, `WorkflowEngine`, `MultiAgentCoordinator`, rutas HTTP (`/stop`, `/approvals/:id/resolve`) y las tres vistas principales de frontend (`GlobalChatTab`, `AutonomousControlTab`, `AutonomousApprovalPanel`).

Todas las etapas comparten ahora un contrato canónico único de 13 estados (`UnifiedPipelineState`), preservando estrictamente:
- **M-001:** continuidad verificada de identidad (`ownerUid`, `projectId`, `projectPath`, `canonicalProjectRoot`, `sessionId`, `runId`, `executionId`).
- **M-002:** barrera fail-closed contra falsos positivos (`EXECUTED` se interpreta exclusivamente como alias verificado de `SUCCEEDED`; simulaciones permanecen en `SIMULATED`; registros históricos o interrumpidos sin evidencia real verificada nunca se promueven a `SUCCEEDED`).

---

## 2. Respaldos Verificados (Pre y Post M-003)

| Respaldo | Ruta | Archivos | SHA-256 | Verificación |
| --- | --- | ---: | --- | --- |
| Pre-M-003 | `/home/appuser/minato-safe-backups/MINATO_5.4.0_M003_PRE_BACKUP.zip` | 369 | `9c4679fee81c9de860a334fda024bdfc0f1ce2a09cc251817f8c18b90235710c` | Extracción temporal verificada (0 discrepancias) |
| Manifiesto Pre | `/home/appuser/minato-safe-backups/MINATO_5.4.0_M003_PRE_MANIFEST.json` | — | — | Generado y validado |
| Post-M-003 | `/home/appuser/minato-safe-backups/MINATO_5.4.0_M003_POST_BACKUP.zip` | 375 | `7cf658bb5e427ad7e6a96bc06a8bae12a3357e26d007ba170d3f8b595d40e620` | Extracción temporal verificada (0 discrepancias) |
| Manifiesto Post | `/home/appuser/minato-safe-backups/MINATO_5.4.0_M003_POST_MANIFEST.json` | — | — | Generado y validado (5,970,735 bytes) |

**Limitación externa documentada:** `MINATO_GITHUB_BACKUP_TOKEN` no está activo en este entorno y no existe `.git` local; por ello los respaldos se ejecutaron y verificaron íntegramente en almacenamiento local seguro (`/home/appuser/minato-safe-backups/`) sin alterar remotes ni el sistema automático de backups.

---

## 3. Auditoría de Pipelines e Incompatibilidades Resueltas

1. **Fragmentación de vocabularios de estado:** `AutonomousControlHub`, `WorkflowEngine` y `ExecutionVerifier` usaban `AutonomousTaskStatus`; `UniversalExecutionDispatcher` usaba `ToolDispatchStatus`; `GlobalOrchestrator` usaba cadenas en minúscula (`ok`, `error`, `cancelled`, `user_cancelled`, `interrupted`). **Resuelto** mediante `normalizePipelineState` y el contrato único `UnifiedPipelineState`.
2. **Recuperación tras reinicio sin comprobación de evidencia:** `ExecutionVerifier.loadFromDisk` y `WorkflowEngine.loadFromDisk` marcaban registros `RUNNING` como `PARTIALLY_COMPLETED` sin evaluar si existía evidencia/progreso real ni forzar `verified: false`. **Resuelto** con recuperación honesta (`PARTIALLY_COMPLETED` solo con progreso/checkpoint verificable, `FAILED` si no hubo progreso, `verified: false` siempre, y `VERIFICATION_REQUIRED` para `COMPLETED`/`EXECUTED` persistidos sin evidencia).
3. **Transiciones inválidas no bloqueadas:** `ExecutionVerifier.updateTask` permitía reabrir estados terminales o saltar directamente de `WAITING_APPROVAL` a `COMPLETED`. **Resuelto** con `assertPipelineTransition` e `isTerminalPipelineState`.
4. **Eventos sin correlación estándar ni redacción garantizada:** `AutonomousControlHub.emitEvent` no incluía campos correlacionados homogéneos (`executionId`, `runId`, `projectId`, `sessionId`, `component`, `operation`, `previousState`, `currentState`, `result`, `error`, `evidenceReference`). **Resuelto** con `buildUnifiedPipelineEvent` + `redactSecrets`.
5. **Ausencia de verificación compartida de continuidad de identidad:** No existía un guard común entre Hub, Dispatcher, Coordinator y WorkflowEngine. **Resuelto** con `verifyContextIdentityContinuity`.
6. **Tres mapeadores independientes en UI:** `GlobalChatTab.tsx`, `AutonomousControlTab.tsx` y `AutonomousApprovalPanel.tsx` interpretaban los estados con ternarios locales divergentes. **Resuelto** delegando en el espejo seguro para navegador `src/utils/pipelineSemantics.ts`.

---

## 4. Contrato Canónico Unificado (`UnifiedPipelineState`)

| Estado | Terminal | Fallo | Regla clave |
| --- | :---: | :---: | --- |
| `IDENTIFIED` | No | No | Solicitud recibida con identidad registrada. |
| `PLANNING` | No | No | Selección de agentes, Skills y capacidades. |
| `READY` | No | No | Plan/permisos validados; listo para encolar o ejecutar. |
| `WAITING_APPROVAL` | No | No | Detenido hasta aprobación explícita; prohibido saltar directo a `SUCCEEDED`. |
| `QUEUED` | No | No | En espera con contexto válido. |
| `RUNNING` | No | No | Operación real en curso. |
| `SIMULATED` | Sí | No | Simulación; nunca equivale a `SUCCEEDED`. |
| `SUCCEEDED` | Sí | No | Ejecución real verificada según M-002 (`EXECUTED` solo con `verified: true`). |
| `FAILED` | Sí | Sí | Fallo en planificación o ejecución. |
| `TIMED_OUT` | Sí | Sí | Límite de tiempo superado. |
| `CANCELLED` | Sí | Sí | Cancelación explícita o por señal abortada. |
| `VERIFICATION_FAILED` | Sí | Sí | Sin evidencia verificada o comprobación posterior fallida. |
| `BLOCKED` | Sí | Sí | Bloqueado por aislamiento M-001, permisos o falta de ejecutor. |

---

## 5. Archivos Creados y Modificados

**Creados:**
- `server/autonomous/pipelineSemantics.ts` — máquina de estados canónica, transiciones permitidas/prohibidas, `canDeclarePipelineSucceeded`, `normalizePipelineState`, `recoverInterruptedPipelineState`, `verifyContextIdentityContinuity`, `buildUnifiedPipelineEvent` con redacción de secretos.
- `src/utils/pipelineSemantics.ts` — espejo seguro para navegador con paridad 1:1 verificada por prueba automatizada.
- `tests/m003UnifiedPipelineSemantics.test.ts` — suite integral de 9 bloques que cubren los 28 escenarios obligatorios.
- `M003_UNIFIED_PIPELINE_SEMANTICS_FINAL_REPORT.md` — este informe final.

**Modificados:**
- `server/autonomous/types.ts` — campos opcionales `unifiedState`, `executionId`, `runId` y correlación en `AutonomousStreamEvent`.
- `server/autonomous/executionVerifier.ts` — recuperación honesta en `loadFromDisk`, propagación de `executionId`/`runId`/`unifiedState` en `createTask`, barrera de transiciones en `updateTask`.
- `server/autonomous/universalDispatcher.ts` — asignación de `unifiedState` en `makeResult` y validación de continuidad de identidad entre `taskId` y `executionContext`.
- `server/autonomous/autonomousControlHub.ts` — eventos correlacionados y redactados en `emitEvent`, cálculo fail-closed de `finalUnifiedState` y `finalOk` en `executeUniversalInstruction`.
- `server/autonomous/workflowEngine.ts` — recuperación honesta en `loadFromDisk` usando `recoverInterruptedPipelineState` y validación de continuidad de identidad al reanudar runs.
- `server/autonomous/multiAgentCoordinator.ts` — validación de continuidad de identidad en subtareas DAG con `verifyContextIdentityContinuity`.
- `server/routes/autonomous.ts` — eventos correlacionados con `previousState`/`currentState`/`projectId`/`sessionId`/`executionId`/`runId` en `/stop` y `/approvals/:id/resolve`.
- `src/components/GlobalChatTab.tsx`, `src/components/AutonomousControlTab.tsx`, `src/components/AutonomousApprovalPanel.tsx` — interpretación unificada de badges, iconos y verificación mediante `src/utils/pipelineSemantics.ts`.

---

## 6. Resultados de Pruebas y Verificaciones

| Suite / Verificación | Resultado |
| --- | --- |
| `tests/m003UnifiedPipelineSemantics.test.ts` (28 escenarios) | **PASS (9/9 bloques)** |
| `tests/m002RealExecutionVerification.test.ts` (31 escenarios) | **PASS (12/12 bloques)** |
| M-001 completo (5 suites: Phase 1–4 + WorkflowRoutesE2E) | **PASS (63/63 pruebas)** |
| `tests/autonomousControl.test.ts` | **PASS (14/14)** |
| `tests/globalChatAutonomous480.test.ts` | **PASS (15/15)** |
| `tests/multiAgentWriteCoordination.test.ts` | **PASS (10/10)** |
| `tests/falseSuccessPrevention480.test.ts` | **PASS (5/5)** |
| `tests/approvalsFlow.test.ts` | **PASS (4/4)** |
| Build de producción (`compile_applet`) | **PASS** |
| TypeScript (`tsc --noEmit` / `lint_applet`) | **PASS (0 errores)** |
| Escaneo de secretos (`server/`, `src/`) | **CLEAN_NO_SECRETS** |
| Invariantes de catálogo | **40 agentes especializados / 40 agentes de ingeniería / 25 Skills** |

### Fallos Preexistentes Documentados (NO modificados, fuera de alcance M-003)
- `PREEXISTING` — `tests/autonomous32.test.ts:167` (`'javascript_runtime:js_syntax_error'` vs `'code_syntax_or_runtime'`).
- `PREEXISTING` — `tests/surgicalRepair490.test.ts:409` (`'5.1.0'` vs `'5.0.0'`).
- `PREEXISTING` — `tests/minato440Evolution.test.ts:138`, `:378` (tests pre-M-001 sin `projectId`/`executionContext`).
- `PREEXISTING` — `tests/engineeringRefinement460.test.ts:360` (invocación pre-M-001 sin `projectId`/`executionContext`).

---

## 7. Garantías de Alcance Preservadas

No se modificaron Firebase, Firestore, Cloudflare, Git remotes, proveedores, API keys, el mecanismo automático de backups, las 40 definiciones de agentes ni las 25 Skills. No se inició M-004, M-005 ni M-006.

**Estado:** Cierre técnico de M-003 completado. En espera de autorización explícita para la siguiente fase.
