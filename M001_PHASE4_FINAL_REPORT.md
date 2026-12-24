# MINATO AI STUDIO 5.4.0 — M-001 FASE 4
## Informe Final: Aislamiento estricto del frontend

---

## 1. Resumen ejecutivo

Se completó la **Fase 4 de M-001** de forma incremental sobre el contrato existente de `AutonomousExecutionContext` (Fases 1–3), sin crear un segundo sistema de contexto y sin modificar backend de Fase 2/3, proveedores de IA, Firebase/Firestore, Cloudflare, GitHub, CAS, ArtifactOutbox, autenticación ni dependencias.

El frontend (`autonomousPlanState.ts`, `GlobalChatTab.tsx`, `AutonomousControlTab.tsx`, `AutonomousApprovalPanel.tsx` y `App.tsx`) aplica ahora validación estricta **fail-closed** sobre la identidad completa (`ownerUid`, `projectId`, `projectPath`, `canonicalProjectRoot`, `sessionId`, `runId`, `executionId`) para creación/reutilización de planes, aprobaciones, reanudaciones, reintentos, organización de archivos y cambios de proyecto/sesión/usuario.

- **Pruebas Fase 4 (`tests/m001Phase4FrontendIsolation.test.ts`):** `PASS` (17/17).
- **Regresiones Fases 1–3 y flujos relacionados (9 suites):** `PASS` (88/88).
- **`tests/autonomous32.test.ts`:** `PREEXISTING` (7/8 PASS; 1 fallo preexistente en línea 167, ajeno a Fase 4).
- **TypeScript (`tsc --noEmit`):** `PASS`.
- **Compilación Vite (`compile_applet` / `npm run build`):** `PASS`.
- **Invariantes (40/40/25):** `PASS`.
- **Escaneo de secretos en archivos tocados:** `PASS`.
- **Respaldo Fase 4 y verificación SHA-256:** `PASS` (351/351 archivos, 0 discrepancias).
- **Verificación de respaldos previos Fases 1–3 en este entorno:** `NOT RUN` (el directorio `/home/appuser/minato-safe-backups/` no existía previamente en este contenedor importado desde GitHub).

---

## 2. Estado de los respaldos

### Respaldos previos (Fases 1–3)
| Fase | Ruta esperada | Estado en este contenedor |
| --- | --- | --- |
| Fase 1 | `/home/appuser/minato-safe-backups/MINATO_5.4.0_M001_PHASE1_BACKUP.zip` | `NOT RUN` — archivo ausente en contenedor importado desde GitHub |
| Fase 2 | `/home/appuser/minato-safe-backups/MINATO_5.4.0_M001_PHASE2_BACKUP.zip` | `NOT RUN` — archivo ausente en contenedor importado desde GitHub |
| Fase 3 | `/home/appuser/minato-safe-backups/MINATO_5.4.0_M001_PHASE3_BACKUP.zip` | `NOT RUN` — archivo ausente en contenedor importado desde GitHub |

No se fabricó ni alteró ningún hash de respaldos previos. No existía `/home/appuser/minato-safe-backups/` antes de la creación del respaldo de Fase 4.

### Respaldo Fase 4 creado y verificado
- **ZIP:** `/home/appuser/minato-safe-backups/MINATO_5.4.0_M001_PHASE4_BACKUP.zip`
- **Tamaño:** `5,153,052` bytes
- **SHA-256:** `1a28c6d2930dbb8a614ae38795ffd398c94e3324c0c54fcd5b9b2e28eb4ee22a`
- **Manifiesto:** `/home/appuser/minato-safe-backups/MINATO_5.4.0_M001_PHASE4_MANIFEST.json`
- **Exclusiones documentadas:** directorios `node_modules`, `dist`, `.git`, `.vite`, `coverage`; sufijo `.log`; enlaces simbólicos.
- **Verificación independiente (extracción a directorio temporal y comparación SHA-256 archivo por archivo):**
  - Archivos esperados: `351`
  - Archivos extraídos: `351`
  - Discrepancias: `0`
  - Estado: `PASS`
- **Nota:** `M001_PHASE4_FINAL_REPORT.md` se redactó inmediatamente después de generar el respaldo para poder incluir el SHA-256 real verificado.

---

## 3. Auditoría de archivos frontend

| Archivo | Rol en el flujo | Riesgos detectados antes de Fase 4 |
| --- | --- | --- |
| `src/utils/autonomousPlanState.ts` | Controlador de ciclo de vida e identidad de planes | No exigía `ownerUid`, `canonicalProjectRoot`, `runId`, `executionId`; no archivaba histórico invalidado; faltaban validadores reutilizables para aprobaciones, coherencia y reanudación. |
| `src/components/GlobalChatTab.tsx` | Creación de planes, ejecución autónoma, sesiones y aprobaciones | No recibía `ownerUid`; tenía fallbacks riesgosos desde estado de workspace global y comodines en `attachActiveRun`; no validaba `canonicalProjectRoot`, `runId` ni `executionId` al aprobar/ejecutar. |
| `src/components/AutonomousControlTab.tsx` | Panel autónomo, aprobaciones, flujos, organización y receipts | `controlSessionId = 'autonomous-control'` compartido entre proyectos/usuarios; sin invalidación completa al cambiar contexto; fallback `orgPath.trim() || '.'`; `handleExecuteWithApproval` solo comprobaba `payloadSummary.projectId`; `handleRunWorkflow`/`handleResumeRun` no propagaban ni validaban contexto completo; no pasaba `contextMismatchError`. |
| `src/components/AutonomousApprovalPanel.tsx` | Visualización y acciones de aprobación | No mostraba `projectId`/`sessionId` en cabecera ni bloqueaba botones cuando había discrepancia de contexto (`contextMismatchError`). |
| `src/App.tsx` | Selección global de cuenta, proyecto y renderizado de tabs | No limpiaba `projectRecords`/`activeProjectId`/`activeProjectPath`/`globalSessions` al cambiar cuenta directa (`switchedAccount`) y no pasaba `ownerUid` a `GlobalChatTab` ni `AutonomousControlTab`. |

---

## 4. Archivos modificados y creados

### Modificados (justificación directa)
1. `src/utils/autonomousPlanState.ts` — Contrato de identidad ampliado, helpers fail-closed y archivo histórico no destructivo.
2. `src/components/AutonomousApprovalPanel.tsx` — Campos opcionales de contexto, banner `approval-context-mismatch` y deshabilitación de acciones ante discrepancia.
3. `src/App.tsx` — Limpieza de estado en cambio de cuenta (`switchedAccount`), paso de `ownerUid={cloudUser?.uid || 'local'}` a `GlobalChatTab` y `AutonomousControlTab`, y propagación de `projectId` en autorización.
4. `src/components/GlobalChatTab.tsx` — Prop `ownerUid`, separación del proyecto global (`workspaceProjectDrifted`), `serverCanonicalProjectRoot`, invalidación en cambios de contexto/sesión/proyecto/usuario, validación estricta en `Planificar`, `Ejecutar autónomo`, aprobaciones (`decision: 'approved'` / `'rejected'`) y flujos.
5. `src/components/AutonomousControlTab.tsx` — Prop `ownerUid`, `controlSessionId` aislado por `(ownerUid, projectId)`, controlador `AutonomousPlanLifecycleController`, reset/invalidación al cambiar contexto, extracción unificada de identidad de aprobaciones, validación estricta en resolución/ejecución/workflows/reanudación/organización, eliminación del fallback `'.'`, propagación de `operationIntent`/`plannedProjectId`/`plannedSessionId` y `contextMismatchError` en ambas instancias de `AutonomousApprovalPanel`.

### Creados
1. `tests/m001Phase4FrontendIsolation.test.ts` — Suite automatizada de 17 pruebas (15 escenarios obligatorios + integración real con `AutonomousControlHub` + verificación de cableado frontend).
2. `M001_PHASE4_FINAL_REPORT.md` — Este informe final.

### Archivos NO modificados (preservación respetada)
- `server/autonomous/permissionManager.ts` y reglas Fase 2 backend
- `linux_worker`, MCP, proveedores de IA, API keys
- Firebase/Firestore, Cloudflare, GitHub/remotes
- CAS, ArtifactOutbox, auto-backup, auth
- Almacenes de memoria/historial Fase 3
- `package.json` (cero dependencias instaladas)

---

## 5. Contrato unificado de identidad aplicado

Se reutilizaron los mismos campos de `AutonomousExecutionContext` sin crear un segundo sistema:

- `ownerUid`
- `projectId`
- `projectPath`
- `canonicalProjectRoot` (cuando está disponible)
- `sessionId`
- `runId` (cuando está disponible)
- `executionId` (cuando está disponible)

En `src/utils/autonomousPlanState.ts` se agregaron helpers puros y fail-closed:
- `normalizePlanContextBinding`
- `validateContextCoherence` (bloquea mutaciones sin `projectId`/`projectPath`, contradicciones `projectId`/`projectPath` contra proyectos conocidos y discrepancias de `canonicalProjectRoot`)
- `validateIdentityMatch`
- `validateApprovalContextMatch`
- `validateResumeOrRetryContext`

---

## 6. Vinculación estricta de planes

- `AutonomousPlanLifecycleController<TPlan>` vincula cada plan a `instructionSnapshot`, `planId`, `ownerUid`, `projectId`, `projectPath`, `canonicalProjectRoot?`, `runId?`, `executionId?` y `approvalId?`.
- `commitResponse` exige coincidencia exacta con `seq`, `instructionSnapshot`, `bindingSnapshot`, `currentBinding` y, cuando el servidor responde con `executionContext`, rechaza cualquier discrepancia (incluyendo `canonicalProjectRoot`) en modo fail-closed.
- `AutonomousControlTab.tsx` integra ahora `AutonomousPlanLifecycleController` en su flujo de previsualización (`intent-preview`) usando `beginRequest`/`commitResponse` y validando la respuesta de `/api/autonomous/execute` contra `currentControlContext`.

---

## 7. Invalidación al cambiar de proyecto, sesión o usuario

- `onContextChange` invalida planes y aborta solicitudes en vuelo ante cualquier cambio de `ownerUid`, `projectId`, `projectPath`, `canonicalProjectRoot`, `sessionId`, o conflicto de `runId`/`executionId`.
- Los planes invalidados se archivan de forma no destructiva en `invalidatedHistory` (sin `approvalId`, marcados con `invalidated: true`, `invalidationReason` e `invalidatedAt`, tope `50`).
- Ningún plan invalidado puede ejecutarse, aprobarse ni resucitar al volver al proyecto anterior.
- En `AutonomousControlTab.tsx`, el `useEffect` por `contextKey` limpia `intentPreview`, `contextualTools`, `blockedContextualTools`, `toolSelectResults`, `universalResult`, `activeReceipt`, `selectedApproval`, `orgProposal`, `approvalError`, `error`, resetea `universalWriteReport = false` y `orgPath = normalizedProjectPath`; si cambia `ownerUid`, limpia también `approvals`, `tasks`, `activityLogs` y `workflowRuns`.
- En `App.tsx`, el cambio directo de cuenta (`switchedAccount`) limpia `projectRecords`, `activeProjectId`, `activeProjectPath` y `globalSessions`.

---

## 8. Aislamiento de aprobaciones

- `AutonomousApprovalPanel.tsx` muestra `projectId` y `sessionId` cuando existen, renderiza el banner `data-testid="approval-context-mismatch"` si `contextMismatchError` está presente y deshabilita aprobar/rechazar/ejecutar.
- `AutonomousControlTab.tsx` extrae la identidad de cada aprobación tanto de campos raíz como de `payloadSummary` (`extractApprovalIdentity`), deshabilita botones rápidos ante discrepancia y valida con `validateApprovalContextMatch` en `handleResolveApproval` y `handleExecuteWithApproval` antes de invocar al backend.
- `GlobalChatTab.tsx` valida contexto antes y después de `/api/autonomous/approvals/:id/resolve` y envía estrictamente `{ decision: 'approved' | 'rejected' }`, alineado con `approvalDecisionSchema` del backend.
- Las respuestas asíncronas tardías se descartan si `contextKeyRef.current !== capturedContextKey`.

---

## 9. Aislamiento de reanudaciones, reintentos y flujos

- `WorkflowRun` en `AutonomousControlTab.tsx` admite campos opcionales `ownerUid`, `projectId`, `projectPath`, `canonicalProjectRoot`, `sessionId`.
- `handleRunWorkflow` valida coherencia y envía `sessionId`, `operationIntent`, `projectId`, `projectPath`.
- `handleResumeRun` valida la identidad de la ejecución original con `validateResumeOrRetryContext` antes de invocar `/workflows/runs/:runId/resume` y propaga el contexto completo.
- `handleProposeOrganize` eliminó el fallback `'.'`, exige proyecto verificable (`requiresMutation: true`) y vincula `orgProposal` al contexto exacto capturado.
- `handleExecuteOrganize` revalida `orgProposal.context` antes de aprobar y antes de ejecutar, descartando si el contexto deriva entre ambos pasos.
- En `GlobalChatTab.tsx`, `handleRunDecision`, `handleRunInlineWorkflow`, `handleQuickQualityGates`, `handleQuickSecurityAudit`, `handleApplyRunToLiveStudio` y `handleResumeCheckpoint` propagan y validan identidad sin heredar silenciosamente el proyecto global.

---

## 10. Resultados de `tests/m001Phase4FrontendIsolation.test.ts`

Estado general: **`PASS` (17/17)** — `194ms`.

| # | Escenario | Estado |
| --- | --- | --- |
| 1 | Plan creado para proyecto A reutilizable en A | `PASS` |
| 2 | Plan de A bloqueado desde B | `PASS` |
| 3 | Plan de sesión A bloqueado desde sesión B | `PASS` |
| 4 | Cambio de proyecto invalida plan y no resucita al volver a A | `PASS` |
| 5 | Cambio de sesión invalida plan y cancela request en vuelo | `PASS` |
| 6 | Cambio de usuario (`ownerUid`) bloquea e invalida plan anterior | `PASS` |
| 7 | Aprobación para A rechazada en B | `PASS` |
| 8 | Aprobación para un `runId`/`executionId` rechazada en otro | `PASS` |
| 9 | Contexto sin `projectId` bloquea mutaciones | `PASS` |
| 10 | `projectId` y `projectPath` contradictorios bloqueados | `PASS` |
| 11 | `canonicalProjectRoot` contradictorio bloqueado (incluyendo `commitResponse`) | `PASS` |
| 12 | Reanudación revalida identidad completa fail-closed | `PASS` |
| 13 | Reintento conserva contexto original y bloquea desvío | `PASS` |
| 14 | Recuperación de historial no mezcla proyectos ni destruye histórico | `PASS` |
| 15 | Dos proyectos con sesiones intercaladas: cero contaminación | `PASS` |
| 16 | Integración backend: `AutonomousControlHub` rechaza (HTTP 409) `plannedProjectId`/`plannedSessionId` divergentes | `PASS` |
| 17 | Cableado frontend en `App.tsx`, `GlobalChatTab.tsx`, `AutonomousControlTab.tsx`, `AutonomousApprovalPanel.tsx` | `PASS` |

---

## 11. Resultados de regresiones (Fases 1–3 y suites relacionadas)

| Suite | Resultado | Detalle |
| --- | --- | --- |
| `tests/m001Phase1Context.test.ts` | `PASS` | 5/5 |
| `tests/m001Phase2Isolation.test.ts` | `PASS` | 15/15 |
| `tests/m001Phase2WorkflowRoutesE2E.test.ts` | `PASS` | 6/6 |
| `tests/m001Phase3MemoryIsolation.test.ts` | `PASS` | 20/20 |
| `tests/finalSurgicalRepair480.test.ts` | `PASS` | 17/17 |
| `tests/approvalsFlow.test.ts` | `PASS` | 4/4 |
| `tests/autonomousControlEvolution.test.ts` | `PASS` | 3/3 |
| `tests/globalChatProjectIsolation.test.ts` | `PASS` | 5/5 |
| `tests/readOnlyAuditClassification.test.ts` | `PASS` | 13/13 |
| `tests/autonomous32.test.ts` | `PREEXISTING` | 7/8 PASS; 1 fallo preexistente en línea 167 (`expected 'javascript_runtime:js_syntax_error' to be 'code_syntax_or_runtime'`) |

**Total suites Fase 1–4 + regresiones limpias:** `10/10` archivos PASS (`105/105` pruebas PASS).

---

## 12. Verificación de TypeScript y compilación

| Verificación | Comando | Estado |
| --- | --- | --- |
| TypeScript estricto | `npm run lint` (`tsc --noEmit`) | `PASS` (0 errores) |
| Compilación de producción Vite | `compile_applet` (`npm run build`) | `PASS` |

---

## 13. Verificación de invariantes

Comando ejecutado vía `npx tsx`:
- `SPECIALIZED_AGENT_CATALOG.length`: **`40`** (`PASS`)
- `createInitialEngineeringAgents().length`: **`40`** (`PASS`)
- `new SkillRegistry().list().length`: **`25`** (`PASS`)

---

## 14. Revisión de seguridad y secretos

- Escaneo regex sobre `src/utils/autonomousPlanState.ts`, `src/components/GlobalChatTab.tsx`, `src/components/AutonomousControlTab.tsx`, `src/components/AutonomousApprovalPanel.tsx`, `src/App.tsx` y `tests/m001Phase4FrontendIsolation.test.ts`: **`PASS`** (`CLEAN_NO_SECRETS`).
- El frontend mantiene defensa en profundidad, pero la autorización final continúa ejecutándose en el backend (verificado en la prueba #16 donde `AutonomousControlHub` lanza `409 Conflicto de aislamiento`).

---

## 15. Incidencias encontradas y resolución durante Fase 4

1. **Firma `beginRequest`/`commitResponse` en `AutonomousControlTab.tsx`:** inicialmente se trató el retorno de `beginRequest` como `number` en vez del objeto `{ seq, instructionSnapshot, bindingSnapshot, signal }`. Detectado por `tsc --noEmit` y corregido de inmediato.
2. **Body de `/api/autonomous/approvals/:id/resolve` en `GlobalChatTab.tsx`:** los campos extra de contexto hacían exceder el límite de caracteres del regex de `tests/approvalsFlow.test.ts` y no estaban en `approvalDecisionSchema`. Se mantuvo la validación fail-closed previa y se envió únicamente `{ decision: 'approved' | 'rejected' }`.
3. **Prueba de integración backend en `tests/m001Phase4FrontendIsolation.test.ts`:** se corrigió la firma del constructor de `AutonomousControlHub`, el nombre del campo (`projectId` en vez de `id`) y la aserción de rechazo (`rejects.toMatchObject({ status: 409 })`).
4. **Fallo preexistente en `tests/autonomous32.test.ts:167`:** no se tocó por estar fuera del alcance de Fase 4; queda documentado como `PREEXISTING`.
5. **Respaldos previos Fases 1–3 ausentes en el contenedor:** `/home/appuser/minato-safe-backups/` no existía en este entorno importado desde GitHub; se documenta como `NOT RUN` sin inventar verificaciones.

---

## 16. Limitaciones y notas operativas

- La verificación visual en navegador real con múltiples cuentas simultáneas no se ejecutó en esta pasada automatizada (`NOT RUN`); la cobertura se realizó mediante pruebas unitarias, integración backend, análisis estático de cableado y build completo.
- El historial de planes invalidados (`invalidatedHistory`) vive en memoria del controlador de sesión del frontend (hasta 50 entradas) para evitar pérdida silenciosa durante la sesión sin persistir aprobaciones reutilizables.
- El entorno es una importación de GitHub sin `.git` local; el respaldo ZIP de Fase 4 sirve como punto de restauración verificado.

---

## 17. Cierre de Fase 4 y parada obligatoria

- **Estado de M-001 Fase 4:** **COMPLETADA** (17/17 pruebas Fase 4 PASS, 105/105 pruebas Fases 1–4 y regresiones limpias PASS, `tsc --noEmit` PASS, Vite build PASS, invariantes 40/40/25 PASS, respaldo Fase 4 verificado 351/351 con 0 discrepancias).
- **No se inició la Fase 5** ni se ejecutaron pruebas finales globales de Fase 5.
- **Siguiente paso:** esperar autorización explícita del usuario antes de iniciar **M-001 Fase 5**.
