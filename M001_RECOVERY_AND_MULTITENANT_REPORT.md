# MINATO AI STUDIO 5.4.0 — M-001
## Informe de Investigación, Recuperación de Respaldo Fase 4 y Entorno Multicuenta

**Fecha:** 2026-12-24  
**Modalidad:** Exclusivamente investigación, recuperación y verificación en modo lectura. No se modificó código fuente, pruebas ni configuraciones; no se ejecutó `git init`, no se instalaron dependencias, no se tocaron Firebase/Firestore/Cloudflare/GitHub/proveedores y no se crearon cuentas externas.

---

## 1. Ubicaciones locales investigadas

| Ubicación | Resultado real |
| --- | --- |
| `/home/appuser/minato-safe-backups/` | No existe en esta instancia efímera de contenedor (`No such file or directory`) |
| `/home/appuser/.minato/minato-backups/` | Directorio vacío (`0` archivos) |
| `/home/appuser/.minato/minato-artifacts/` | Solo objetos CAS internos (`objects/u-KGGEQdpyI3YdVwJYdq-9b4d0d66d3c7/...`); sin ZIP de respaldo de Fase 4 |
| `/home/appuser/.minato/minato-versions/` | Versiones de archivos por usuario; sin ZIP de respaldo de Fase 4 |
| `/home/appuser/.minato/minato-workspaces/` | Proyectos de trabajo del usuario; sin ZIP de respaldo de Fase 4 |
| `/home/appuser/.minato/minato-studio-3/` | Estado operativo local (`agents.json`, `execution-history.json`, `key-pool-state.json`, `user-settings.json`); sin ZIP ni manifiesto de Fase 4 |
| `/home/appuser/Downloads/` | No existe (`No such file or directory`) |
| `/tmp/` | Solo directorios temporales de Vitest/tsx/Playwright; sin ZIP de respaldo de Fase 4 |
| `/app/applet/public/downloads/` | Contiene únicamente `M001_AUDIT_REPORTS.zip`, `MINATO_AI_STUDIO_4.8.0_EVOLVED.zip` y `m001/` (documentos `.md` de diseño/auditoría) |
| `/app/applet/.minato-audit-baseline/` | Solo manifiestos JSON históricos previos (`ac2`, `ac3`, `4.4.0`, `4.5.0`, `4.8.1`, `pre-change`) |
| Búsqueda de `MINATO_5.4.0_M001` en `/app/applet` | Solo referencias de texto en `M001_PHASE4_FINAL_REPORT.md`, `M001_PHASE5_FINAL_REPORT.md` y `M001_PENDING_VERIFICATIONS_REPORT.md` |

---

## 2. Repositorios, releases y artefactos revisados (solo lectura)

- **CLI `gh` y `~/.gitconfig`:** `gh` no instalado (`GH_UNAVAILABLE`); sin `~/.gitconfig` ni `.git` local.
- **Variables de entorno de backup/GitHub/Cloudflare/R2:** no existe `MINATO_GITHUB_BACKUP_TOKEN` ni ninguna credencial de acceso a repositorios privados en este entorno.
- **Consultas de solo lectura a la API pública de GitHub:**
  - `josuepm2007-dot/Minato.5.4.1`:
    - `/releases` → `[]` (sin releases publicados).
    - `/tags` → `[]` (sin tags).
    - `/actions/artifacts` → `[]` (sin artefactos).
    - `/contents` → sin archivos `MINATO_5.4.0_M001_PHASE4_BACKUP.zip` ni `MINATO_5.4.0_M001_PHASE4_MANIFEST.json`.
    - `/contents/public/downloads` → únicamente `M001_AUDIT_REPORTS.zip`, `MINATO_AI_STUDIO_4.8.0_EVOLVED.zip`, `m001/`.
  - `josuepm2007-dot/MINATO-PROJECT-BACKUPS` (repositorio configurado por defecto en `server/persistence/gatewayConfig.ts:6`):
    - `/releases` → HTTP `404 Not Found` (privado o inaccesible sin token).
    - `/contents` → HTTP `404 Not Found` (privado o inaccesible sin token).
- No se realizó ninguna escritura ni se invocó `git` contra ningún remoto.

---

## 3. Resultado de recuperación del respaldo de Fase 4

- **Archivo buscado:** `MINATO_5.4.0_M001_PHASE4_BACKUP.zip` (SHA-256 esperado: `1a28c6d2930dbb8a614ae38795ffd398c94e3324c0c54fcd5b9b2e28eb4ee22a`).
- **Manifiesto buscado:** `MINATO_5.4.0_M001_PHASE4_MANIFEST.json`.
- **Resultado:** **`NO ENCONTRADO / BLOCKED`**.
- **SHA-256, integridad ZIP, conteo de `351` archivos y extracción temporal:** no ejecutables al no existir el archivo original en el contenedor ni en fuentes públicas accesibles. No se fabricó ni reconstruyó ningún ZIP.

---

## 4. Herramientas de navegador e instancia MINATO disponibles

**Corrección factual importante respecto a la auditoría previa:** el navegador automatizado **SÍ está disponible en este contenedor**, en `/ms-playwright` (fuera del `PATH` y de `node_modules/` del proyecto):

| Recurso | Estado real |
| --- | --- |
| `PLAYWRIGHT_BROWSERS_PATH` | `/ms-playwright` |
| `PLAYWRIGHT_CLI_VERSION` | `0.1.22` |
| Binario Chromium headless | `/ms-playwright/chrome-headless-shell-linux64` (presente) |
| CLI de automatización | `/usr/local/bin/playwright-cli` (funcional) |
| Paquetes E2E en `package.json` / `node_modules` | Ninguno (`vitest` únicamente) |
| Instancia viva de MINATO | **`http://127.0.0.1:3000`** (`GET /api/health` → `200 OK`, `{"ok":true,"brandName":"MINATO Beta","version":"5.1.0"}`) |

**Evidencia real de navegador capturada (solo lectura):**
- `playwright-cli -s=m001audit open http://127.0.0.1:3000` abrió Chromium headless, navegó a `http://127.0.0.1:3000/` (`MINATO Beta`), renderizó la aplicación completa (Dashboard, navegación, `Sin proyecto`, `Sesión local lista`) y mostró el botón **`"Entrar con Google"`** con el texto: *"Activa tu espacio privado con Google para sincronizar proyectos y bóveda."*
- Log de consola: `0` errores y `0` advertencias (solo el mensaje informativo de React DevTools).
- Sesión cerrada (`playwright-cli close`) y directorio temporal `.playwright-cli/` eliminado para no dejar residuos.

---

## 5. Disponibilidad de cuentas autorizadas y prueba multicuenta

- **Cuentas de prueba autorizadas (Usuario A y Usuario B):** **no disponibles** (`NO_TEST_ACCOUNT_ENV`, cero credenciales Google/Firebase en el entorno).
- **Mecanismo de autenticación observado en la UI real (`http://127.0.0.1:3000`):** únicamente **"Entrar con Google"** (OAuth de Firebase) y la sesión local única (`ownerUid: 'local'`). No existe selector de cuentas locales múltiples ni cuentas de prueba preconfiguradas.
- **Resultado de la prueba visual multicuenta real:** **`BLOCKED`** — el navegador y la app en ejecución **sí existen**, pero **faltan dos cuentas Google/Firebase de prueba autorizadas** para iniciar sesión como Usuario A y Usuario B en contextos aislados sin crear cuentas externas ni modificar Firebase.
- **Cobertura ya existente (no sustituye la prueba visual real):** la separación de usuarios/proyectos/sesiones en frontend/backend está probada en `tests/m001Phase1Context.test.ts`–`tests/m001Phase4FrontendIsolation.test.ts` (63/63 PASS en Fase 5).

---

## 6. Fallo preexistente

- `tests/autonomous32.test.ts:167` **no fue modificado**. Conserva la clasificación **`PREEXISTING`** y la evidencia técnica ya documentada (`server/supervisor.ts:212-223` + `server/diagnostics/runtimeErrorEngine.ts:1338`, ajeno a M-001; sin `git blame` por ausencia de `.git`).

---

## 7. Limitaciones y mínima acción necesaria para desbloquear

1. **Para desbloquear la verificación del respaldo de Fase 4:**
   - Montar o proporcionar el archivo original `MINATO_5.4.0_M001_PHASE4_BACKUP.zip` y `MINATO_5.4.0_M001_PHASE4_MANIFEST.json` en una ruta accesible (por ejemplo `/home/appuser/minato-safe-backups/`), **o** facilitar acceso de solo lectura (ej. `MINATO_GITHUB_BACKUP_TOKEN` si fue subido al repo privado `josuepm2007-dot/MINATO-PROJECT-BACKUPS`), **o** ejecutar la verificación SHA-256 en el host original donde se generó el respaldo.
2. **Para desbloquear la prueba visual multicuenta con `playwright-cli` (ya instalado):**
   - Proporcionar dos cuentas Google/Firebase de prueba autorizadas en un entorno donde se pueda iniciar sesión en dos perfiles aislados de Playwright (`-s=userA` y `-s=userB`) contra la instancia de MINATO, **o** ejecutar dicha prueba manualmente en dos ventanas de incógnito autenticadas como Usuario A y Usuario B capturando consola y respuestas HTTP. No es necesario instalar ningún navegador adicional.

---

## 8. Estado de Git, archivos modificados e invariantes

- **Git:** sin `.git` local (`fatal: not a git repository`). No se ejecutó `git init`, no se cambiaron remotes ni se hicieron commits/pushes.
- **Archivos de código, pruebas o configuraciones modificados:** **ninguno**.
- **Residuos temporales:** `.playwright-cli/` eliminado tras la captura de lectura.
- **Único archivo creado:** `M001_RECOVERY_AND_MULTITENANT_REPORT.md`.
- **Invariantes confirmados (`npx tsx`):**
  - `SPECIALIZED_AGENT_CATALOG.length`: **`40`** (`PASS`)
  - `createInitialEngineeringAgents().length`: **`40`** (`PASS`)
  - `new SkillRegistry().list().length`: **`25`** (`PASS`)

---

## 9. Veredicto de cierre

# **BLOCKED**

- **Bloqueo 1 — Backup original de Fase 4:** **`BLOCKED`** (ausente en el contenedor, en `Minato.5.4.1` público y sin acceso autenticado a `MINATO-PROJECT-BACKUPS`).
- **Bloqueo 2 — Prueba visual multicuenta real:** **`BLOCKED`** (el navegador `playwright-cli` + Chromium headless **sí está disponible** y la app en `http://127.0.0.1:3000` **sí carga sin errores**, pero **faltan dos cuentas Google/Firebase de prueba autorizadas**).

No se inició M-002, no se implementaron mejoras y no se modificó código ni configuraciones externas. Quedo a la espera de autorización explícita.
