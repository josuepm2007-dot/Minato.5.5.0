# M-004 — INFORME FINAL: SISTEMA INTELIGENTE DE PRESUPUESTOS DE AGENTES

**Proyecto:** MINATO AI STUDIO 5.4.0  
**Fase:** M-004  
**Veredicto Final:** **PASS**  
**Alcance:** M-004 exclusivamente (no se inició M-005 ni M-006)

---

## 1. Resumen Ejecutivo

Se implementó, integró y verificó un sistema centralizado, jerárquico y seguro ante concurrencia de presupuestos y control de consumo para todos los agentes de MINATO (`AgentBudgetManager`). La solución preserva íntegramente M-001 (aislamiento estricto por usuario/proyecto/sesión), M-002 (verificación real sin falsos ceros ni éxitos simulados), M-003 (semántica unificada de estados), las 40 definiciones de agentes especializados, los 40 agentes de ingeniería, las 25 Skills, Firebase, proveedores (sin alterar políticas de reintento) y el sistema de respaldos automáticos.

---

## 2. Auditoría Inicial

Antes de modificar código se auditaron:
- `server/usageTracker.ts`: registraba `provider_reported` vs `minato_estimated` únicamente por `ownerUid`, sin aislamiento por `projectId`/`sessionId`/`executionId`/`taskId`/`workflowId`, sin `reasoningTokens`/`cachedTokens`, sin estado explícito `'unknown'`, sin reservas concurrentes ni límites activos.
- `server/autonomous/multiAgentCoordinator.ts`: mantenía un contador local desconectado `let runTokensUsed = 0`.
- `server/autonomous/workflowEngine.ts`: no aplicaba límites de presupuesto/llamadas ni guardias de bucle por paso.
- `server/providers.ts`: `ProviderRegistry.ask` ya retornaba `usage?: TokenUsageBreakdown` y soportaba `freeModeOnly?: boolean`, pero no normalizaba tokens de razonamiento ni caché en `CallTelemetryCapture`.
- `server/autonomous/autonomousControlHub.ts`, `server/routes/autonomous.ts`, `src/components/GlobalChatTab.tsx` y `src/components/AutonomousControlTab.tsx`: no exponían presupuestos unificados ni controles de modo.

---

## 3. Arquitectura Implementada

Se estableció `server/autonomous/agentBudgetManager.ts` como **única fuente de verdad** para contabilidad de tokens, reservas TTL, enforcement jerárquico, guardias contra bucles y persistencia atómica:

```
project -> session -> workflow -> task -> execution -> agent
```

Ningún ámbito inferior puede evadir un límite superior. Todas las operaciones se aíslan por `ownerUid`, `projectId`, `canonicalProjectRoot`, `sessionId`, `runId`, `executionId`, `taskId`, `workflowId` y `agentId`.

---

## 4. `AgentBudgetManager`

Capacidades principales:
- **Contabilidad honesta en libro único (`entries`):** clasifica cada llamada como `provider_confirmed`, `estimated` o `unknown`. Nunca fabrica `0` tokens confirmados cuando el proveedor omite telemetría.
- **Deduplicación estricta:** `idempotencyKey` y `reservationId` impiden el doble conteo en reintentos o liquidaciones repetidas.
- **Reservas TTL seguras ante concurrencia:** `reserveBudget`, `settleUsage`, `releaseReservation` y `sweepExpiredReservations`. Las reservas activas **no** se contabilizan como consumo confirmado.
- **Paradas granulares:** al agotarse el presupuesto de un agente, solo ese agente queda detenido; otros agentes dentro de la misma ejecución continúan operando si los límites superiores lo permiten.
- **Parada global por ámbito:** al agotarse `execution`/`task`/`workflow`/`session`/`project`, se emite estado unificado `'BLOCKED'` y nunca `'SUCCEEDED'`.

---

## 5. Contabilidad de Tokens (`extractProviderUsageDetails`)

Normaliza de forma honesta y sin inventar ceros:
- **Gemini:** `promptTokenCount`, `candidatesTokenCount`, `thoughtsTokenCount` (`reasoningTokens`), `cachedContentTokenCount` (`cachedTokens`), `totalTokenCount`.
- **OpenAI-compatible:** `prompt_tokens`, `completion_tokens`, `completion_tokens_details.reasoning_tokens`, `prompt_tokens_details.cached_tokens`, `total_tokens`.
- **Anthropic:** `input_tokens`, `output_tokens`, `cache_read_input_tokens` + `cache_creation_input_tokens` (`cachedTokens`).
- **Ausente o vacío:** retorna `source: 'unknown'` y campos numéricos en `null`.

---

## 6. Presupuestos Jerárquicos

Se validan secuencialmente en `reserveBudget`:
1. `project` (`maxProjectTokens` / `maxProjectCalls`)
2. `session` (`maxSessionTokens` / `maxSessionCalls`)
3. `workflow` (`maxWorkflowTokens` / `maxWorkflowCalls`)
4. `task` (`maxTaskTokens` / `maxTaskCalls`)
5. `execution` (`maxExecutionTokens` / `maxExecutionCalls`)
6. `agent` (`maxAgentTokens` / `maxAgentCalls`)

---

## 7. Modos de Presupuesto y Techos Duros de Seguridad

Modos soportados: `ECONOMY`, `BALANCED` (predeterminado), `QUALITY`, `CUSTOM`.
- `ECONOMY`: prioriza proveedores gratuitos (`preferFreeProviders: true`), desactiva agentes secundarios (`allowSecondaryAgents: false`) y aplica límites estrictos.
- `BALANCED`: equilibrio entre costo y calidad con agentes secundarios permitidos.
- `QUALITY`: límites ampliados para tareas complejas.
- `CUSTOM`: personalizable por usuario/proyecto, siempre **acotado** bajo `BUDGET_HARD_SAFETY_CEILINGS` (no negociables; ningún modo ni ruta HTTP puede superarlos).

---

## 8. Escalado Dinámico por Complejidad

`computeDynamicRecommendation`:
- Consultas simples -> 1 agente.
- Errores de compilación -> 2 agentes (1 en `ECONOMY`).
- Investigaciones amplias o tareas complejas -> escalado dinámico (>8 permitido cuando se justifica, sin tope fijo artificial de 8 y **sin activar jamás los 40 agentes automáticamente**).

---

## 9. Prevención de Bucles y Falta de Progreso (`checkExecutionGuard`)

Detiene y marca `'BLOCKED'` ante:
- Llamadas idénticas repetidas (`maxRepeatedCalls`).
- Salidas sin cambios / ausencia de progreso (`maxNoProgressSteps`).
- Ciclos de reparación sin progreso (`maxRepairCyclesWithoutProgress`).
- Duración máxima excedida (`maxDurationSec`).
- Profundidad máxima de delegación (`maxDelegationDepth`).
- Cantidad excesiva de delegaciones (`maxDelegationsPerExecution`).
- Quema de tokens sin progreso (`zeroProgressTokenBurnLimit`).

El progreso verificable reinicia los contadores consecutivos de no-progreso y reparación.

---

## 10. Concurrencia, Reservas TTL y Liberación

- Reservas paralelas (`Promise.all`) evaluadas de forma síncrona sobre el estado en memoria evitan sobrepasar el presupuesto.
- Expiración automática por TTL (`sweepExpiredReservations`) libera reservas vencidas sin registrar consumo falso.
- `releaseReservation` libera reservas canceladas o fallidas.

---

## 11. Integración con Proveedores

- `server/types.ts`: se agregaron `reasoningTokens?: number` y `cachedTokens?: number` a `TokenUsageBreakdown`.
- `server/providers.ts`: captura de `thoughtsTokenCount`/`cachedContentTokenCount` (Gemini) y `completion_tokens_details.reasoning_tokens`/`prompt_tokens_details.cached_tokens` (OpenAI-compatible). Las políticas de reintento no se modificaron.

---

## 12. Integración en Backend (Coordinator, WorkflowEngine, Hub, Rutas)

- `MultiAgentCoordinator`: verifica `checkExecutionGuard` y `reserveBudget` antes de invocar `providerRegistry.ask`; aplica `freeModeOnly` en modo `ECONOMY`; liquida uso real/estimado/desconocido una sola vez; usa bandera limpia `budgetBlockedThisSubtask` marcando `'VERIFICATION_REQUIRED'` al detenerse; adjunta `budgetSummary`, `budgetHalted` y `budgetHaltReason` a `MultiAgentExecutionReport`.
- `WorkflowEngine`: acepta `budgetManager` opcional; evalúa guardia y reserva antes de cada paso; registra pasos no-LLM como `'unknown'` sin inventar ceros; preserva checkpoint y `PARTIALLY_COMPLETED` al detenerse.
- `AutonomousControlHub`: instancia `readonly budgets = new AgentBudgetManager({ dataDir })`, lo comparte con `WorkflowEngine` y `MultiAgentCoordinator`, soporta `budgetMode`/`customBudgetLimits` en `executeUniversalInstruction`, emite eventos `budget_update` y expone `budgetSnapshot` en el dashboard.
- `server/routes/autonomous.ts`:
  - `GET /api/autonomous/budgets` (aislado por `ownerUid` + filtros opcionales de proyecto/sesión/ejecución/tarea/workflow).
  - `PUT /api/autonomous/budgets/config` (validación Zod estricta y clamping contra `BUDGET_HARD_SAFETY_CEILINGS`).
  - `POST /api/autonomous/budgets/reset-stop` (aislado por `ownerUid` + `scopeKey`/`projectId`).

---

## 13. Integración Mínima en UI

- `src/components/GlobalChatTab.tsx`: muestra barra compacta con modo, tokens confirmados/estimados/desconocidos, agentes activos/detenidos y mensaje claro de detención por presupuesto.
- `src/components/AutonomousControlTab.tsx`: agrega tarjeta compacta de presupuesto con selector `ECONOMY | BALANCED | QUALITY | CUSTOM` (`PUT /api/autonomous/budgets/config`), consumo confirmado/estimado/reservado/desconocido, saldo restante del proyecto y banner de parada.

---

## 14. Persistencia y Cuarentena de Datos Legados

- Persistencia atómica en `dataDir/agent-budgets.json` (archivo temporal + `renameSync`).
- Al reiniciar: las paradas y el consumo confirmado/estimado persisten; las reservas activas en memoria **no** se convierten en consumo confirmado.
- Entradas legadas sin `ownerUid` verificable o con `scope: 'project'` sin `projectId` quedan marcadas como `legacyUnverified: true` y excluidas de los presupuestos privados de proyectos.

---

## 15. Archivos Creados y Modificados

**Creados:**
- `server/autonomous/agentBudgetManager.ts`
- `tests/m004AgentBudgetManager.test.ts`
- `M004_AGENT_BUDGETS_FINAL_REPORT.md`

**Modificados:**
- `server/types.ts`
- `server/providers.ts`
- `server/autonomous/types.ts`
- `server/autonomous/workflowEngine.ts`
- `server/autonomous/multiAgentCoordinator.ts`
- `server/autonomous/autonomousControlHub.ts`
- `server/routes/autonomous.ts`
- `src/components/GlobalChatTab.tsx`
- `src/components/AutonomousControlTab.tsx`

---

## 16. Pruebas M-004 (`tests/m004AgentBudgetManager.test.ts`)

**Resultado:** **11/11 bloques PASS** (363 ms) cubriendo los escenarios obligatorios:
- Límites jerárquicos en los 6 ámbitos y no-evasión de límites superiores.
- Extracción real de Gemini, OpenAI, Anthropic y ausencia de telemetría (`unknown`, sin ceros falsos).
- Deduplicación por `idempotencyKey` y `reservationId`.
- Concurrencia (`Promise.all`), no-contabilización de reservas como confirmadas, expiración TTL y liberación.
- Detención aislada de agente agotado manteniendo operativos otros agentes.
- Prevención de llamadas repetidas, salidas idénticas, ciclos de reparación sin progreso, duración máxima, profundidad/cantidad de delegaciones y quema de tokens sin progreso.
- Modos `ECONOMY`, `BALANCED`, `QUALITY`, `CUSTOM` y techos duros de seguridad (`BUDGET_HARD_SAFETY_CEILINGS`).
- Escalado dinámico por complejidad (>8 permitido sin activar 40 agentes).
- Persistencia y recuperación tras reinicio + cuarentena legada + aislamiento estricto M-001 + `clearStop` acotado.
- Integración real con `MultiAgentCoordinator` (espía sobre `providerRegistry.ask` con uso confirmado vs ausente, `freeModeOnly: true` en `ECONOMY` y parada limpia).
- Integración real con `WorkflowEngine` (pasos no-LLM como `unknown` y parada con checkpoint sin `COMPLETED`).
- Integración real con `AutonomousControlHub`, rutas Express (`/budgets`, `/budgets/config` rechazando valores > techo duro con HTTP 400, `/budgets/reset-stop` aislado) e invariantes `40/40/25`.

---

## 17. Pruebas de Regresión

Ejecutadas con `vitest --no-file-parallelism`:

| Suite | Resultado |
|---|---|
| `tests/m003UnifiedPipelineSemantics.test.ts` | **9/9 PASS** |
| `tests/m002RealExecutionVerification.test.ts` | **12/12 PASS** |
| `tests/m001Phase1Context.test.ts` | **5/5 PASS** |
| `tests/m001Phase2Isolation.test.ts` | **15/15 PASS** |
| `tests/m001Phase2WorkflowRoutesE2E.test.ts` | **6/6 PASS** |
| `tests/m001Phase3MemoryIsolation.test.ts` | **20/20 PASS** |
| `tests/m001Phase4FrontendIsolation.test.ts` | **17/17 PASS** |
| `tests/autonomousControl.test.ts` | **14/14 PASS** |
| `tests/approvalsFlow.test.ts` | **4/4 PASS** |
| `tests/falseSuccessPrevention480.test.ts` | **5/5 PASS** |
| `tests/multiAgentWriteCoordination.test.ts` | **10/10 PASS** |
| `tests/globalChatAutonomous480.test.ts` | **15/15 PASS** |

**Total suites verificadas en M-004 (incluyendo M-004 + 12 regresiones):** **13/13 suites, 143/143 pruebas PASS.**

---

## 18. Verificaciones Técnicas (TypeScript, Build, Secretos, Invariantes)

- **`compile_applet` (build de producción):** **PASS** (`Build succeeded - the applet is compiled`).
- **`lint_applet` (`tsc --noEmit`):** **PASS** (`0` errores).
- **Escaneo de secretos (`server/` y `src/`):** **PASS** (`CLEAN_NO_SECRETS`).
- **Invariantes:** `{"specializedAgents":40,"engineeringAgents":40,"skills":25}` — **PASS**.

---

## 19. Corrección Aplicada Durante la Verificación

- En `server/autonomous/agentBudgetManager.ts` (`ensureLoopState`) faltaba inicializar `tokensSinceLastProgress: 0` en el objeto `ExecutionLoopState`; se corrigió antes de las pruebas y compilación.

---

## 20. Respaldos Locales Verificados (Pre y Post M-004)

- **Pre-M-004:** `/home/appuser/minato-safe-backups/MINATO_5.4.0_M004_PRE_BACKUP.zip`
  - Manifiesto: `/home/appuser/minato-safe-backups/MINATO_5.4.0_M004_PRE_MANIFEST.json`
  - Archivos: `375` | Tamaño: `5,970,781` bytes
  - SHA-256: `bfb639edb0d7e23281c70c217776dad63738a0a5fc2745776bc28c6d4f17b044`
  - Extracción temporal: **OK (0 discrepancias)**
- **Post-M-004:** `/home/appuser/minato-safe-backups/MINATO_5.4.0_M004_POST_BACKUP.zip`
  - Manifiesto: `/home/appuser/minato-safe-backups/MINATO_5.4.0_M004_POST_MANIFEST.json`
  - Archivos: `377` | Tamaño: `5,994,924` bytes
  - SHA-256: `553a77a1eb0eb61a2905613edacdb490beac59df1ab31a0d2f206bff1d0f9237`
  - Extracción temporal: **OK (0 faltantes, 0 discrepancias)**

---

## 21. Limitaciones Conocidas del Entorno

- No hay token de respaldo externo (`MINATO_GITHUB_BACKUP_TOKEN`) ni repositorio `.git` local configurado en este entorno; los respaldos verificados se conservaron localmente en `/home/appuser/minato-safe-backups/`.

---

## 22. Fallos Preexistentes (Documentados, No Modificados)

Se mantienen documentados sin cambios por estar fuera del alcance de M-004:
1. `tests/autonomous32.test.ts:167` — `'javascript_runtime:js_syntax_error'` vs `'code_syntax_or_runtime'`.
2. `tests/surgicalRepair490.test.ts:409` — `'5.1.0'` vs `'5.0.0'`.
3. `tests/minato440Evolution.test.ts:138`, `:378` — pruebas previas a M-001 sin `projectId`/`executionContext`.
4. `tests/engineeringRefinement460.test.ts:360` — invocación previa a M-001 sin `projectId`/`executionContext`.

---

## 23. Seguridad y Preservación

- Ninguna clave API, secreto, configuración de Firebase, Firestore, Cloudflare, Git remote, política de reintentos de proveedores ni sistema de backups automáticos fue alterado.
- Todas las rutas nuevas aplican `resolveOwnerUid(req)` y validación Zod acotada.

---

## 24. Veredicto y Siguiente Paso

**Veredicto M-004:** **PASS**  
**Estado:** Detenido a la espera de autorización explícita antes de iniciar M-005.
