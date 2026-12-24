# MINATO AI STUDIO 5.4.0 — M-001
## Informe Final de Desbloqueo y Verificación

**Fecha:** 2026-12-24  
**Modalidad:** Recuperación, preparación y verificación en modo estricto de solo lectura. No se modificó código fuente, pruebas, Firebase, Cloudflare, GitHub, proveedores ni dependencias; no se ejecutó `git init` ni se inició M-002.

---

## 1. Resumen ejecutivo

Se completaron todas las verificaciones ejecutables con los recursos actuales del contenedor:
- Las comprobaciones de **seguridad HTTP en vivo (`http://127.0.0.1:3000`)**, **contrato fail-closed de `AutonomousExecutionContext`**, **línea base visual real con Playwright CLI + Chromium headless** (`0` errores y `0` advertencias de consola) e **invariantes `40/40/25`** finalizaron en **`PASS`**.
- **Ambos pendientes externos siguen `BLOCKED`** exclusivamente por recursos/autorizaciones no presentes en este contenedor:
  1. **Respaldo original de Fase 4:** no existe en el contenedor, en los montajes `/mnt`/`/media`, en `public/downloads` ni en `josuepm2007-dot/Minato.5.4.1`; `josuepm2007-dot/MINATO-PROJECT-BACKUPS` devuelve `404` sin `MINATO_GITHUB_BACKUP_TOKEN`.
  2. **Prueba visual multicuenta:** el navegador y la aplicación están listos, pero faltan **dos cuentas Google/Firebase independientes y autorizadas** (Usuario A y Usuario B).

---

## 2. Estado inicial

- **Git:** sin `.git` local (`fatal: not a git repository`). No se ejecutó `git init` ni se modificaron remotes.
- **Montajes y variables de persistencia:** `/mnt` y `/media` vacíos; `MINATO_DATA_DIR` no definido; `MINATO_GITHUB_BACKUP_TOKEN` no definido; `MINATO_GITHUB_BACKUP_GATEWAY_URL` no definido en entorno; única variable `USER`/`CNB_USER_ID` sin credenciales de prueba E2E.
- **Aplicación activa:** `http://127.0.0.1:3000/api/health` → `200 OK` (`{"ok":true,"brandName":"MINATO Beta","version":"5.1.0","bootId":"58550091-f14a-4b0b-97af-645e3324e1be"}`).
- **Fallo preexistente:** `tests/autonomous32.test.ts:167` intacto (`PREEXISTING`, ajeno a M-001).

---

## 3. Investigación del respaldo

### Local y almacenamiento montado
- `/home/appuser/minato-safe-backups/`: no existe.
- `/home/appuser/.minato/minato-backups/`: vacío (`0` archivos).
- `/home/appuser/.minato/minato-artifacts/`, `minato-versions/`, `minato-workspaces/`, `minato-studio-3/`: sin archivos `*phase4*` ni `*m001*`.
- `/home/appuser/Downloads/`: no existe.
- `/mnt/` y `/media/`: vacíos.
- `/app/applet/public/downloads/`: contiene únicamente `M001_AUDIT_REPORTS.zip`, `MINATO_AI_STUDIO_4.8.0_EVOLVED.zip` y `m001/`.
- `/app/applet/.minato-audit-baseline/`: únicamente manifiestos JSON históricos previos (`ac2`, `ac3`, `4.4.0`, `4.5.0`, `4.8.1`, `pre-change`).

### GitHub (solo lectura)
- `gh auth status`: `gh` no instalado (`GH_UNAVAILABLE`).
- `MINATO_GITHUB_BACKUP_TOKEN`: **ausente** (no se imprimieron valores ni secretos).
- `josuepm2007-dot/Minato.5.4.1`: sin releases, sin tags, sin artefactos de Actions y sin archivos de Fase 4 en raíz ni en `public/downloads/`.
- `josuepm2007-dot/MINATO-PROJECT-BACKUPS` (`server/persistence/gatewayConfig.ts:6`): `/releases` y `/contents` devuelven **HTTP `404 Not Found`** sin autenticación. No se intentó evadir permisos ni modificar el repositorio.

---

## 4. Ubicación y origen del ZIP

**`BLOCKED` — No encontrado.** No se recuperó el archivo original ni se fabricó/reconstruyó ningún ZIP.

---

## 5. SHA-256

Esperado: `1a28c6d2930dbb8a614ae38795ffd398c94e3324c0c54fcd5b9b2e28eb4ee22a`.  
Estado: **`BLOCKED`** (archivo original ausente en este entorno).

---

## 6. Integridad ZIP (`unzip -t`)

Estado: **`BLOCKED`** (archivo original ausente en este entorno).

---

## 7. Verificación de 351 archivos y hashes en extracción temporal

Estado: **`BLOCKED`** (archivo original ausente en este entorno).

---

## 8. Estado del manifiesto (`MINATO_5.4.0_M001_PHASE4_MANIFEST.json`)

Estado: **`BLOCKED`** (manifiesto original ausente en todas las ubicaciones locales y públicas revisadas).

---

## 9. Disponibilidad de Playwright y Chromium

- `PLAYWRIGHT_BROWSERS_PATH`: `/ms-playwright` (`chrome-headless-shell-linux64` presente).
- `PLAYWRIGHT_CLI_VERSION`: `0.1.22` (`/usr/local/bin/playwright-cli` operativo).
- Instancia viva accesible: `http://127.0.0.1:3000`.
- Estado: **`PASS` (entorno de navegador listo; no hace falta instalar nada adicional)**.

---

## 10. Estado de las dos cuentas autorizadas

- **Usuario A y Usuario B:** **`BLOCKED` — no disponibles** (`NO_TEST_ACCOUNT_ENV`; la UI real solo ofrece `"Entrar con Google"` vía Firebase OAuth y la sesión local única).
- No se crearon cuentas externas ni se modificó Firebase.
- Requisitos mínimos preparados en `m001-unblock-evidence/MULTI_ACCOUNT_TEST_REQUIREMENTS.md`.

---

## 11. Casos visuales ejecutados

| Caso | Descripción | Estado |
| --- | --- | --- |
| **V-000** | Carga real del Dashboard en Chromium headless (`http://127.0.0.1:3000/`), verificación de consola y presencia de botón `"Entrar con Google"` | **PASS** |
| **V-001** | Identidad y acceso (Usuario A / Proyecto A vs Usuario B / Proyecto B) | **BLOCKED** (faltan 2 cuentas autorizadas) |
| **V-002** | Aislamiento visual de archivos entre A y B | **BLOCKED** (faltan 2 cuentas autorizadas) |
| **V-003** | Aislamiento visual de planes y aprobaciones entre A y B | **BLOCKED** (faltan 2 cuentas autorizadas) |
| **V-004** | Aislamiento visual de memoria, historial, checkpoints y errores privados | **BLOCKED** (faltan 2 cuentas autorizadas) |
| **V-005** | Cambios de contexto (proyecto/sesión/usuario/logout/login/reanudación) | **BLOCKED** (faltan 2 cuentas autorizadas) |

---

## 12. Evidencias de navegador

Guardadas en `m001-unblock-evidence/` (sin cookies, tokens ni credenciales):
- `m001-unblock-evidence/dashboard-unauthenticated.png` (`528,368` bytes) — captura real del viewport en `http://127.0.0.1:3000/`.
- `m001-unblock-evidence/console-log.txt` (`269` bytes) — `Total messages: 1 (Errors: 0, Warnings: 0)` (solo aviso informativo de React DevTools).
- `m001-unblock-evidence/MULTI_ACCOUNT_TEST_REQUIREMENTS.md` — guía mínima para ejecutar V-001 a V-005 cuando se proporcionen Usuario A y Usuario B.
- Sesión `m001unblock` cerrada y carpeta temporal `.playwright-cli/` eliminada.

---

## 13. Resultados HTTP reales contra `http://127.0.0.1:3000`

Sondas de solo lectura / sin sesión ejecutadas contra el servidor activo (sin crear ni modificar datos):

| Petición | Código HTTP | Respuesta observada | Estado |
| --- | --- | --- | --- |
| `GET /api/health` | `200` | `{"ok":true,"brandName":"MINATO Beta","version":"5.1.0",...}` | **PASS** |
| `GET /api/autonomous/approvals` | `401` | `Sesión de API inválida o expirada...` | **PASS** |
| `GET /api/autonomous/history` | `401` | `Sesión de API inválida o expirada...` | **PASS** |
| `GET /api/autonomous/memory` | `401` | `Sesión de API inválida o expirada...` | **PASS** |
| `GET /api/autonomous/workflows` | `401` | `Sesión de API inválida o expirada...` | **PASS** |
| `GET /api/projects` | `401` | `Sesión de API inválida o expirada...` | **PASS** |
| `POST /api/autonomous/workflows/organize/propose` (`{"path":"."}`) | `401` | `Sesión de API inválida o expirada...` | **PASS** |
| `POST /api/autonomous/tools/dispatch` (`native:workspace.write`) | `401` | `Sesión de API inválida o expirada...` | **PASS** |

Ninguna ruta devolvió datos privados ni permitió mutaciones sin sesión válida.

---

## 14. Pruebas de aislamiento y contrato `AutonomousExecutionContext`

Inspección directa en modo lectura de `server/autonomous/types.ts:111-125` y `server/autonomous/permissionManager.ts:37-120`:
- Contrato inmutable (`Object.isFrozen(ctx)` obligatorio).
- Campos estrictos: `ownerUid`, `projectId`, `projectPath`, `canonicalProjectRoot`, `sessionId`, `runId`, `executionId`, `mode`, `permissions` (`crossProjectPolicy === 'deny'` obligatorio), `readOnly`, `approvalInfo`, `operationIntent?`, `createdAt`.
- Rechazo fail-closed ante ausencia de `ownerUid`, `runId`/`executionId`, `permissions`, `projectId` o `canonicalProjectRoot` (o si contiene `\0`, no es absoluta o no coincide con `realpathSync` por symlink/alias).
- Rechazo fail-closed ante discrepancia de `expectedOwnerUid` o `expectedSessionId`.
- Cobertura ejecutada en Fase 5 (`M001_PHASE5_FINAL_REPORT.md`): **`63/63` pruebas M-001 PASS** y **`139/139` pruebas de regresión PASS**, sin fallbacks permisivos.

---

## 15. Fallos encontrados

- **Vulnerabilidades o accesos cruzados nuevos:** **ninguno**.
- **Preexistente (no modificado):** `tests/autonomous32.test.ts:167` — **`PREEXISTING`** (`expected 'javascript_runtime:js_syntax_error' to be 'code_syntax_or_runtime'`, originado en `server/supervisor.ts:212-223` + `server/diagnostics/runtimeErrorEngine.ts:1338`, ajeno a M-001).

---

## 16. Limitaciones y qué falta exactamente para desbloquear

1. **Pendiente A (Backup original de Fase 4):** montar o proporcionar `MINATO_5.4.0_M001_PHASE4_BACKUP.zip` y `MINATO_5.4.0_M001_PHASE4_MANIFEST.json`, **o** proporcionar acceso de solo lectura (ej. `MINATO_GITHUB_BACKUP_TOKEN`) si el respaldo reside en `josuepm2007-dot/MINATO-PROJECT-BACKUPS`, **o** ejecutar `sha256sum` y `unzip -t` en la máquina donde fue creado.
2. **Pendiente B (Prueba visual multicuenta real):** proporcionar dos cuentas Google/Firebase de prueba autorizadas (Usuario A y Usuario B) para ejecutar los casos V-001 a V-005 en dos sesiones aisladas de `playwright-cli` (ya instalado).

---

## 17. Archivos creados

Únicamente documentación y evidencias de auditoría en ruta separada:
- `M001_FINAL_UNBLOCK_REPORT.md`
- `m001-unblock-evidence/dashboard-unauthenticated.png`
- `m001-unblock-evidence/console-log.txt`
- `m001-unblock-evidence/MULTI_ACCOUNT_TEST_REQUIREMENTS.md`

---

## 18. Confirmación de no modificación de código

- Código fuente modificado: **ninguno**.
- Pruebas modificadas: **ninguna**.
- Configuraciones externas (Firebase, Cloudflare, GitHub, proveedores, API keys, remotes) modificadas: **ninguna**.
- Dependencias instaladas: **ninguna**.

---

## 19. Invariantes 40 agentes / 25 Skills

Verificados en esta ejecución (`npx tsx`):
- `SPECIALIZED_AGENT_CATALOG.length`: **`40`** (`PASS`)
- `createInitialEngineeringAgents().length`: **`40`** (`PASS`)
- `new SkillRegistry().list().length`: **`25`** (`PASS`)

---

## 20. Veredicto final

# **BLOCKED**

- **Seguridad y aislamiento de código/API/contrato:** sin fallos ni accesos cruzados (`HTTP 401` en rutas protegidas en vivo, `AutonomousExecutionContext` fail-closed confirmado, `63/63` M-001 PASS en Fase 5, invariantes `40/40/25`).
- **Pendiente A (respaldo original de Fase 4):** **`BLOCKED`** — requiere el archivo original/manifiesto o token de lectura del repo privado de backups.
- **Pendiente B (prueba visual multicuenta real):** **`BLOCKED`** — requiere dos cuentas Google/Firebase de prueba autorizadas (navegador `playwright-cli` + Chromium headless y app en `http://127.0.0.1:3000` ya están listos).

**Cierre:** No se inició M-002 ni se realizaron correcciones de código ni cambios externos. Quedo a la espera de autorización explícita.
