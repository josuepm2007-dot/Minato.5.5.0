# M-002 — Verificación Real de Ejecución de Herramientas (Informe Final)

**Proyecto:** MINATO AI STUDIO 5.4.0  
**Alcance ejecutado:** Exclusivamente M-002 (no se inició M-003, M-004, M-005 ni M-006).  
**Veredicto M-002:** **PASS** (con fallos preexistentes documentados de forma transparente).

---

## 1. Decisiones confirmadas aplicadas
1. **Compatibilidad de estados:** Se mantiene `EXECUTED` como alias compatible de `SUCCEEDED` (con `canonicalStatus: 'SUCCEEDED'`), asignándose únicamente tras ejecución real y verificación posterior exitosa.
2. **Respaldo local verificado:** Pre y post-cambios creados en `/home/appuser/minato-safe-backups/` con manifiesto SHA-256 y prueba de extracción temporal (`0` discrepancias). Canal externo no disponible en este entorno por ausencia de `MINATO_GITHUB_BACKUP_TOKEN`.
3. **Profundidad de verificación posterior:** Toda operación de escritura exige existencia, coincidencia exacta de SHA-256 y cálculo real de diff previo/posterior (`verifyFileWritten`); borrados registran `previousSha256` y ausencia comprobada; discrepancias devuelven `VERIFICATION_FAILED`.
4. **Interfaz:** Etiquetas, badges e íconos actualizados tanto en **Chat Global** (`src/components/GlobalChatTab.tsx`) como en **Control Autónomo** (`src/components/AutonomousControlTab.tsx`).

---

## 2. Respaldos verificados
| Momento | Archivo | Archivos | Tamaño | SHA-256 | Extracción temporal |
| --- | --- | ---: | ---: | --- | --- |
| Pre-M-002 | `/home/appuser/minato-safe-backups/MINATO_5.4.0_M002_PRE_BACKUP.zip` | 367 | 5,932,209 B | `ac9820c652e2a3c9aa4947ad5bc1ab635bf200b7632d94157d8db20d4401e4f2` | PASS (0 mismatch) |
| Post-M-002 | `/home/appuser/minato-safe-backups/MINATO_5.4.0_M002_POST_BACKUP.zip` | 368 | 5,942,603 B | `d211af2e7effbb87306c91f2601b1779ad274a4b7bbfa88587c4478093ccec2e` | PASS (0 mismatch) |

Manifiestos correspondientes:
- `/home/appuser/minato-safe-backups/MINATO_5.4.0_M002_PRE_MANIFEST.json`
- `/home/appuser/minato-safe-backups/MINATO_5.4.0_M002_POST_MANIFEST.json`

---

## 3. Falsos positivos corregidos (10 etapas)
- **Registro de capacidades (`server/capabilities/toolRegistry.ts`, `server/routes/autonomous.ts`):**
  - Se definió `EXECUTABLE_CAPABILITY_IDS` (8 capacidades con ejecutor real) y `hasExecutableAdapter`.
  - `listUniversalTools` marca capacidades sin ejecutor como `UNSUPPORTED` (`available: false`, `executable: false`, `hasRealExecutor: false`) y `native:browser.interact` como `unavailable` sin sesión CDP/WebDriver.
  - `executeCapability` y `runSelfTest` dejan de devolver `ok: true` en sus ramas genéricas (`default`); devuelven `ok: false` con `executed: false` y `status: 'UNSUPPORTED' | 'UNAVAILABLE'`.
  - `resolveMissingCapability` y `POST /api/autonomous/tools/custom` registran capacidades dinámicas con `verified: false`.
- **Contratos y auditoría (`server/autonomous/types.ts`):**
  - `ToolDispatchStatus` ampliado con `SUCCEEDED`, `UNSUPPORTED`, `DENIED`, `READY`, `QUEUED`, `RUNNING`, `SIMULATED`, `TIMED_OUT`, `VERIFICATION_FAILED` manteniendo alias `EXECUTED`, `BLOCKED`, `TIMEOUT`.
  - `AuditEventRecord.decision` ampliado con `unavailable`, `unsupported`, `verification_failed`, `timed_out`, `cancelled`, `simulated`.
  - `EvidenceItem` ampliado con `expectedSha256`, `previousSha256`, `diffSummary`, `simulated`, `verificationStatus`.
  - `ToolDispatchResult` ampliado con `canonicalStatus`, `verified`, `simulated` y `verification` (`ToolVerificationDetails`).
- **Verificador (`server/autonomous/executionVerifier.ts`):**
  - `createEvidence` degrada automáticamente `verified: true` si `simulated: true`, si falta sustento en `file_verified` o si `detail` está vacío en `tool_response`/`command_output`.
  - Se añadió `verifyFileWritten` (existencia + coincidencia exacta de SHA-256 + diff real de líneas/bytes) y se reforzó `verifyFileDeleted` (`previousSha256`, `verificationStatus: 'verification_failed'`).
  - `updateTask` impide `COMPLETED` si existen evidencias simuladas o con `verification_failed`.
- **Despachador universal (`server/autonomous/universalDispatcher.ts`):**
  - Invariante fail-closed en `makeResult`: nunca permite `EXECUTED`/`SUCCEEDED` con `ok: false`, `simulated: true`, `verification.verified === false` o sin evidencia real verificada; degrada a `SIMULATED` o `VERIFICATION_FAILED`.
  - Auditoría fiel por cada estado real (sin agrupar todo como `failed`).
  - `cap:*` rechaza capacidades sin ejecutor (`UNSUPPORTED`) y exige SHA-256 hex de 64 caracteres.
  - `mcp:*` rechaza respuestas vacías/malformadas como `VERIFICATION_FAILED` y adjunta hash SHA-256 del payload.
  - `native:computer_use.linux_worker` probe sin binario detectado devuelve `UNAVAILABLE`, `ok: false`, `verified: false`.
  - `native:workflow.run` solo devuelve `EXECUTED`/`SUCCEEDED` cuando `run.status === 'COMPLETED'`.
  - `native:workflow.organize_propose` devuelve `WAITING_APPROVAL`, `ok: false`, `verified: false`.
  - `native:workspace.inspect`/`list` fallan cuando el directorio no existe y adjuntan hash SHA-256 del listado.
  - `native:workspace.write`, `mkdir`, `delete` y `test_runner` ejecutan verificación posterior estricta con SHA-256 y diff real.
- **Coordinación multi-agente y Hub (`server/autonomous/multiAgentCoordinator.ts`, `server/autonomous/autonomousControlHub.ts`):**
  - `isCapScanWithFindings` exige hash SHA-256 válido de 64 caracteres y reconoce `SUCCEEDED` solo si `ok && verified !== false && !simulated`.
  - Auditoría del Hub registra `simulated`, `cancelled`, `verification_failed`, `requires_approval`, `verified` o `failed` fielmente.
- **Interfaz (`src/components/GlobalChatTab.tsx`, `src/components/AutonomousControlTab.tsx`):**
  - Chat Global distingue visualmente `COMPLETED` verificado, `SIMULATED`, `WAITING_APPROVAL`, `PARTIALLY_COMPLETED`, `UNAVAILABLE`/`UNSUPPORTED`/`CANCELLED` y `VERIFICATION_FAILED`, y diferencia `Artefactos verificados:` de `Artefactos reportados (sin verificación completa):`.
  - Control Autónomo distingue `SUCCEEDED`/`EXECUTED`/`VERIFIED` (verde), `READY` (azul), `SIMULATED` (violeta), estados pendientes (ámbar), fallos/verificación fallida/timeout/denegado (rojo) y `UNAVAILABLE`/`UNSUPPORTED`/`CANCELLED` (neutro).

---

## 4. Resultados de pruebas
### Suite nueva M-002
- `tests/m002RealExecutionVerification.test.ts`: **12/12 bloques PASS (31 escenarios)** — 433 ms.

### Suites de aislamiento M-001 (regresión completa)
- `tests/m001Phase1Context.test.ts`: **5/5 PASS**
- `tests/m001Phase2Isolation.test.ts`: **15/15 PASS**
- `tests/m001Phase2WorkflowRoutesE2E.test.ts`: **6/6 PASS**
- `tests/m001Phase3MemoryIsolation.test.ts`: **20/20 PASS**
- `tests/m001Phase4FrontendIsolation.test.ts`: **17/17 PASS**
- **Total M-001: 63/63 PASS.**

### Suites relacionadas
- **PASS (19 suites):** `autonomousControl`, `autonomousControlEvolution`, `autonomousFullRepair460`, `autonomousGlobalChat`, `autonomousRepair460Full`, `falseSuccessPrevention480`, `globalChatAutonomous480`, `readOnlyAuditClassification`, `minatoUnlimited`, `minato460RealExecution`, `minato450RealExecution`, `approvalsFlow`, `engineeringCore`, `universalGlobalChatE2E`, `globalChatProjectIsolation`, `multiAgentWriteCoordination`, `agentAuditIsolation`, `masterEvolution460`, `architecturalRepair460`.
- **Fallos preexistentes documentados (NO modificados, fuera de alcance M-002):**
  1. `tests/autonomous32.test.ts:167` — `expected 'javascript_runtime:js_syntax_error' to be 'code_syntax_or_runtime'` (7/8 PASS; `PREEXISTING`).
  2. `tests/surgicalRepair490.test.ts:409` — `expected '5.1.0' to be '5.0.0'` (`PREEXISTING` por versión actual del proyecto).
  3. `tests/minato440Evolution.test.ts:138` y `:378` — pruebas anteriores a M-001 que invocan sin `projectId`/`executionContext` (`PREEXISTING` por fail-closed M-001).
  4. `tests/engineeringRefinement460.test.ts:360` — invoca `hub.executeUniversalInstruction` sin `projectId`/`executionContext`, bloqueado por fail-closed de M-001 (`PREEXISTING`).

---

## 5. Verificaciones técnicas
- **TypeScript (`tsc --noEmit`):** PASS (`0` errores).
- **Compilación de producción (`compile_applet`):** PASS.
- **Secretos (`server/`, `src/`, `tests/m002RealExecutionVerification.test.ts`):** `CLEAN_NO_SECRETS`.
- **Invariantes:** `SPECIALIZED_AGENT_CATALOG.length = 40`, `createInitialEngineeringAgents().length = 40`, `new SkillRegistry().list().length = 25`.
- **Restricciones preservadas:** Sin cambios a Firebase, Firestore, Cloudflare, GitHub remotes, proveedores, claves API, 40 agentes, 25 Skills ni `git init`.
