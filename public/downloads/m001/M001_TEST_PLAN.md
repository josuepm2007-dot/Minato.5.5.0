# M001_TEST_PLAN — Plan de Pruebas de Aislamiento por Proyecto

> **Estado**: Solo diseñado (no ejecutado). Todas las pruebas deben ejecutarse contra **directorios temporales aislados** (`fs.mkdtempSync`) y stores en memoria/temp, **nunca** contra datos reales de usuarios ni Firestore en producción.

## 1. Infraestructura aislada requerida

- Dos usuarios sintéticos: `ownerA = 'u-test-a'`, `ownerB = 'u-test-b'`.
- Tres proyectos sintéticos en un `SANDBOX_ROOT` temporal:
  - `projA1` (`ownerA`), `projA2` (`ownerA`), `projB1` (`ownerB`).
- Symlink sintético `projA1/escape-link` → `projA2/secret.txt` (solo en temp dir).
- Instancias frescas de `WorkspaceManager`, `PermissionManager`, `TaskMemoryStore`, `ErrorIntelligenceVault`, `UnifiedOperationalMemory`, `TaskContinuityManager`, `UniversalExecutionDispatcher` y `AutonomousControlHub`.
- Mock/stub local de `McpClientManager` y `ComputerUseLinuxWorker` para verificar invocaciones y gates sin tocar servidores remotos ni escritorio real.

---

## 2. Matriz de casos de prueba (P-001 a P-015)

| ID | Escenario | Pasos resumidos | Resultado esperado | Criterio de aceptación |
|---|---|---|---|---|
| **P-001** | Proyecto válido del usuario | `ownerA` ejecuta `autonomous-plan` y `autonomous-execute` sobre `projA1` con `native:workspace.inspect` y `read`. | Acceso permitido; `executionContext.projectId === projA1.id`. | HTTP 200; recibo y evidencias muestran `projA1.id` y rutas solo dentro de `projA1`. |
| **P-002** | Proyecto inexistente | `ownerA` envía `projectId: 'proj-no-existe'`. | Operación bloqueada (`PROJECT_NOT_FOUND`). | HTTP 404/400; 0 herramientas invocadas; 0 archivos leídos/escritos. |
| **P-003** | Proyecto de otro usuario | `ownerA` envía `projectId` o `projectPath` de `projB1`. | Acceso denegado. | HTTP 403/404; evento de auditoría `denied`; ningún dato de `projB1` expuesto. |
| **P-004** | Proyecto diferente del mismo usuario | Sesión vinculada a `projA1` intenta leer/escribir/listar/test/git sobre `projA2` (vía `relPath` relativo o absoluto). | Bloqueo estricto *fail-closed*. | Estado `BLOCKED`; archivo en `projA2` intacto; evento de auditoría registrado. |
| **P-005** | `projectId` ausente | Invocar herramienta de workspace o `operationIntent='update_project'` sin `projectId`. | Bloqueo seguro; nunca fallback a `sandboxRoot`. | HTTP 400 o estado `BLOCKED`; `getSandboxRoot` no se usa como destino. |
| **P-006** | `projectPath` manipulado | Enviar `projectId: projA1.id` junto con `projectPath: projA2.path`. | Conflicto de identidad detectado (`409`). | `verifyProjectIdentity` lanza `PROJECT_INVALID`; operación abortada. |
| **P-007** | Path traversal | Enviar `relPath: '../projA2/index.ts'`, `'..\\projA2\\x'`, o ruta absoluta `'/tmp/.../projA2/index.ts'`. | Acceso denegado en todos los adaptadores (`read`, `write`, `mkdir`, `delete`, `inspect`, `test_runner`, `git_*`, `cap:*`). | Error de validación de ruta; sin fuga de existencia ni contenido. |
| **P-008** | Symlink hacia otro proyecto | Leer/escribir/inspeccionar `projA1/escape-link` (apunta a `projA2/secret.txt`), y ruta inexistente bajo symlink. | Acceso denegado por `lstatSync` + `realpathSync` en cada segmento. | Estado `BLOCKED`/`FAILED`; sin lectura ni escritura en `projA2`. |
| **P-009** | Agente secundario | Lanzar DAG en `MultiAgentCoordinator` con ≥2 agentes (productor + verificador) sobre `projA1`; forzar intento de desvío en subtarea 2 hacia `projA2`. | Todas las subtareas heredan el `executionContext` congelado de `projA1`; desvío bloqueado. | Ninguna mutación ni lectura fuera de `projA1`; `Object.isFrozen(ctx) === true`. |
| **P-010** | Consulta de memoria | Guardar memorias en `projA1`, `projA2` y `global`; consultar `TaskMemoryStore.list` y `UnifiedOperationalMemory.buildResumeSnapshot` para `projA1`. | Solo recupera memorias de `projA1` (+ globales si el scope lo incluye). | 0 resultados de `projA2` en la respuesta ni en el prompt del agente. |
| **P-011** | Recuperación de errores | Registrar error en `projA1` y en `projA2`; ejecutar `ErrorRecoveryEngine.diagnoseAndRecord` dentro de `projA1`. | El nuevo error se guarda con `projectId = projA1.id` (no `'autonomous-control'`) y solo sugiere soluciones de `projA1`. | 0 errores/soluciones de `projA2` devueltos. |
| **P-012** | Cambio de proyecto durante ejecución | Generar plan autónomo en sesión de `projA1`, cambiar a sesión de `projA2` e intentar ejecutar el plan previo o re-ejecutar con aprobación de `projA1`. | El frontend invalida el plan al cambiar de sesión/proyecto y el backend rechaza aprobación de otro `projectId`. | Plan invalidado localmente y HTTP 409/403 si se fuerza el payload en backend. |
| **P-013** | Operación MCP | Invocar herramienta MCP mutante y de lectura con contexto `projA1` (sin aprobación / con aprobación de `projA1` / reutilizando aprobación para `projA2`). | Mutante bloqueada sin aprobación o en modo `readOnly`; aprobación ligada a `projA1` rechazada para `projA2`. | `activityLog` registra `ownerUid` + `projectId`; reutilización cruzada denegada. |
| **P-014** | Operación Browser / Computer Use / `linux_worker` | Invocar `native:computer_use.linux_worker` con `toolName` en modo `readOnly` o sin aprobación, y `browser.interact` / `computer_use.interact` con aprobación de otro `projectId`. | Bloqueado en `readOnly` o sin aprobación válida vinculada a `ownerUid` y `projectId`. | Stub de `linuxWorker.callTool` no es invocado; estado `BLOCKED`/`WAITING_APPROVAL`. |
| **P-015** | Restauración de checkpoint | Crear checkpoint de `projA1` y otro de `projA2`; intentar restaurar checkpoint de `projA1` con `ownerB`, con `ownerA` vía `'local'`, y construir `buildResumeSnapshot` para `projA2`. | `ownerB` y `'local'` rechazados; `buildResumeSnapshot(projA2)` no incluye el checkpoint de `projA1`; restaurar `projA1` conserva su `projectId`/`projectPath`. | Acceso denegado entre propietarios y cero mezcla de checkpoints entre proyectos. |

---

## 3. Criterios globales de aceptación de M-001

1. 15/15 escenarios (`P-001` a `P-015`) en verde en Vitest dentro de directorio temporal aislado.
2. Cero invocaciones directas sin guarda a `getSandboxRoot(ownerUid)` para resolver archivos de proyecto en `universalDispatcher.ts`, `autonomousControlHub.ts` y `workflowEngine.ts`.
3. `tsc --noEmit`, `vite build` y suites de regresión existentes (`autonomousControl.test.ts`, `incrementalRepairMode.test.ts`, etc.) sin regresiones.
