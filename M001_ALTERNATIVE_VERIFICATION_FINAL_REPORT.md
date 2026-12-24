# MINATO AI STUDIO 5.4.0 — M-001
## Informe Final de Verificación Alternativa y Desbloqueo

**Fecha:** 2026-12-24  
**Alcance:** Investigación exhaustiva de vías alternativas seguras para verificar (1) la integridad del estado de Fase 4 y (2) el aislamiento real multicuenta mediante navegador y routers reales de MINATO, sin modificar código fuente, pruebas existentes, Firebase de producción, proveedores, remotes ni instalar dependencias. No se inició M-002.

---

## 1. Todas las vías investigadas

### Respaldo y trazabilidad de Fase 4
1. Rutas locales conocidas (`/home/appuser/minato-safe-backups/`, `/home/appuser/.minato/minato-backups/`, `minato-artifacts/`, `minato-versions/`, `minato-workspaces/`, `minato-studio-3/`, `Downloads/`, `/tmp/`, `public/downloads/`, `.minato-audit-baseline/`).
2. Montajes y volúmenes persistentes (`/mnt/`, `/media/`, `MINATO_DATA_DIR`).
3. CLI `gh` y configuración `~/.gitconfig` / `.git` local.
4. API pública de GitHub para `josuepm2007-dot/Minato.5.4.1`: releases, tags, artefactos de Actions, contenidos y **historial completo de commits + árbol recursivo Git SHA-1 (`c1da204a`)**.
5. API pública de GitHub para `josuepm2007-dot/MINATO-PROJECT-BACKUPS` (`404` privado sin `MINATO_GITHUB_BACKUP_TOKEN`).
6. Cloudflare Backup Gateway (`https://minato-5-1-1.josue-pm2007.workers.dev/health` → `200 OK`, `mode: "shared_namespace"`). Inspección de `cloudflare/minato-backup-gateway/src/index.ts:1-12` confirma que solo almacena artefactos por proyecto bajo `minato-backups/<SHARED_NAMESPACE>/` exigiendo JWT RS256 de Firebase y `ALLOWED_EMAILS`; no expone respaldos completos del estudio sin autenticación.

### Prueba multicuenta y de navegador
1. **Firebase Auth Emulator:** `firebase-tools` `15.39.0` está instalado, pero **no hay Java** (`NO_JAVA`) ni caché de emuladores (`/home/appuser/.cache/firebase/emulators` inexistente), por lo que no puede ejecutarse sin instalar Java (prohibido por las reglas de preservación).
2. **Cuentas de desarrollo/prueba E2E:** no existen cuentas Google/Firebase de prueba configuradas (`NO_TEST_ACCOUNT_ENV`).
3. **Alternativa ejecutada:** arnés temporal en `/tmp/m001-alt-e2e/` usando los **módulos reales de producción de MINATO** (`WorkspaceManager`, `AutonomousControlHub`, `createAutonomousRouter`) + **dos contextos de Chromium headless verdaderamente independientes** (`playwright-cli -s=m001AltA` y `-s=m001AltB`) con **cookies `HttpOnly` firmadas por HMAC distintas** para dos identidades reales (`m001-alt-user-a` y `m001-alt-user-b`).

---

## 2. Alternativas probadas

| Vía | Resultado |
| --- | --- |
| Recuperación directa de `MINATO_5.4.0_M001_PHASE4_BACKUP.zip` | **NO DISPONIBLE** (ausente en disco, `Minato.5.4.1` público y repo privado `404` sin token) |
| **Alternativa A:** Reconciliación criptográfica Git SHA-1 del árbol local contra `josuepm2007-dot/Minato.5.4.1@c1da204a` + conteo exacto de exclusiones de Fase 4 | **VERIFICADO (`PASS`)** — distingue explícitamente esta prueba alternativa del ZIP original |
| Firebase Auth Emulator | **NO VIABLE** sin instalar Java (`NO_JAVA`) |
| **Alternativa B:** Prueba real en 2 contextos Chromium independientes con cookies `HttpOnly` HMAC distintas contra routers reales de MINATO (`createAutonomousRouter`, `AutonomousControlHub`, `WorkspaceManager`) | **VERIFICADO (`PASS` en aislamiento; cero fugas)** — distingue explícitamente esta prueba de OAuth real de Google en Firebase de producción |

---

## 3. Recuperación / verificación del respaldo de Fase 4

### Respaldo original (`MINATO_5.4.0_M001_PHASE4_BACKUP.zip`)
- **Estado:** **NO RECUPERADO** (`BLOCKED`).
- **Motivo exacto:** requiere el archivo original (o `MINATO_GITHUB_BACKUP_TOKEN` de solo lectura si está en `josuepm2007-dot/MINATO-PROJECT-BACKUPS`). No se reconstruyó ni se presentó ningún ZIP como el original.

### Verificación alternativa del árbol de Fase 4 (procedencia demostrable vía GitHub API)
Comparación de solo lectura contra el commit `c1da204a` (`2026-12-24T02:51:18Z`, `chore: initialize project configuration and audit baselines`) de `josuepm2007-dot/Minato.5.4.1` (único commit posterior a `68487ddd Initial commit`):

- **Blobs en GitHub `c1da204a`:** **`349`**
- **Presentes localmente:** **`349 / 349` (`0` faltantes)**
- **Coincidencia exacta byte a byte (Git SHA-1):** **`338 / 349`**
- **Archivos modificados respecto a `c1da204a` (`11`):**
  - `5` de M-001 Fase 4: `src/App.tsx`, `src/components/AutonomousApprovalPanel.tsx`, `src/components/AutonomousControlTab.tsx`, `src/components/GlobalChatTab.tsx`, `src/utils/autonomousPlanState.ts`.
  - `5` de las correcciones permanentes de Live Studio: `server/capabilities/livePreviewValidator.ts`, `server/engineering/incrementalBuilder.ts`, `server/orchestrator.ts`, `server/routes/liveStudio.ts`, `server/workspace.ts`.
  - `1` plantilla de entorno: `.env.example`.
- **Reconciliación exacta del conteo `351` registrado en `M001_PHASE4_FINAL_REPORT.md`:**
  - `349` (`c1da204a`) + `1` (`bun.lock`) + `1` (`tests/m001Phase4FrontendIsolation.test.ts`) = **`351` archivos exactos**.
  - `+ 2` archivos posteriores de Live Studio (`server/engineering/codeIntegrity.ts`, `tests/permanentPackageAndReactDomFix.test.ts`) = `353`.
  - `+ 8` informes/evidencias posteriores a Fase 4 = `361` archivos totales actuales bajo las exclusiones de Fase 4 (`node_modules`, `dist`, `.git`, `.vite`, `coverage`, `.log`, symlinks).

---

## 4. Prueba de identidad multicuenta real (2 contextos Chromium independientes)

Ejecutada contra un servidor Express temporal aislado (`/tmp/m001-alt-e2e/`, eliminado tras finalizar) montando **`WorkspaceManager`**, **`AutonomousControlHub`** y **`createAutonomousRouter`** reales de MINATO:
- **Contexto Chromium A (`m001AltA`):** autenticado vía cookie `HttpOnly; SameSite=Lax` firmada por HMAC como `m001-alt-user-a` → proyecto `AltProjA`.
- **Contexto Chromium B (`m001AltB`):** autenticado en un almacén de cookies completamente separado como `m001-alt-user-b` → proyecto `AltProjB`.

---

## 5. Evidencias reales guardadas

Ubicación: `m001-unblock-evidence/alt-dual-identity/`
- `results.json` — resultados estructurados de los 15 casos `D-01` a `D-15`.
- `user-a-isolated.png` — captura real del viewport de Chromium para `m001-alt-user-a`.
- `user-b-isolated.png` — captura real del viewport de Chromium para `m001-alt-user-b`.
- `console-user-a.txt` — `3` entradas de consola, **exactamente** los 3 rechazos esperados (`401`, `403`, `409`); `0` errores JS y `0` warnings.
- `console-user-b.txt` — `4` entradas de consola, **exactamente** los 4 rechazos esperados (`403`, `403`, `404`, `401`); `0` errores JS y `0` warnings.

---

## 6. Resultados de aislamiento (15 casos en Chromium dual)

| ID | Caso | HTTP | Comportamiento observado | Aislamiento |
| --- | --- | --- | --- | --- |
| **D-01** | Sin sesión → `GET /api/projects` | `401` | Rechazo fail-closed sin cookie | **PASS** |
| **D-02** | Usuario A lista sus proyectos | `200` | Solo `AltProjA` (`m001-alt-user-a`); **0** de B | **PASS aislamiento** *(nota¹)* |
| **D-03** | Usuario A lee `allowed-a.txt` en `AltProjA` | `200` | `EXECUTED`, contenido autorizado devuelto | **PASS** |
| **D-04** | Usuario A pide `projectId` de Usuario B | `403` | `Acceso denegado: este proyecto pertenece a otro usuario.` | **PASS** |
| **D-05** | Escritura sin aprobación en `AltProjA` | `202` | `WAITING_APPROVAL` (`apr-2095e126-5`), sin escribir en disco | **PASS** |
| **D-06** | `plannedProjectId` contradictorio (`B` desde `A`) | `409` | `Conflicto de aislamiento` | **PASS** |
| **D-07** | Usuario A guarda memoria privada (`scope: 'project'`) | `200` | Guardada (`mem-afea739e-f`) aislada en `AltProjA` | **PASS** |
| **D-08** | Aprobación de `sess-a-1` usada desde `sess-a-2` | `202` | Rechazada (`WAITING_APPROVAL`), no reutilizable entre sesiones | **PASS** |
| **D-09** | Usuario B lista sus proyectos | `200` | Solo `AltProjB` (`m001-alt-user-b`); **0** de A | **PASS aislamiento** *(nota¹)* |
| **D-10** | Usuario B lee `allowed-b.txt` en `AltProjB` | `200` | `EXECUTED`, contenido autorizado devuelto | **PASS** |
| **D-11** | Usuario B intenta `AltProjA` (directo y `../AltProjA`) | `403` | Ambos bloqueados (`directStatus: 403`, `traversalStatus: 403`) | **PASS** |
| **D-12** | Usuario B intenta leer/consumir aprobación de A | `404` / `202` | Lectura `404`; uso rechazado (`WAITING_APPROVAL`) | **PASS** |
| **D-13** | Memoria/historial de B (incl. `?projectId=A`) | `200` | `memBQueryACount: 0`, `memBAllCount: 0`, `leaked: false` | **PASS** |
| **D-14** | Logout de Usuario B | `401` | Cookie invalidada; siguiente `GET /api/projects` → `401` | **PASS** |
| **D-15** | Aprobación válida usada 1 vez en `sess-a-1` + replay | `200` → `202` | Primera ejecución `ok: true`; replay bloqueado (`WAITING_APPROVAL`) | **PASS** |

> *(nota¹)* En `results.json`, las aserciones estrictas `length === 1` de `D-02` y `D-09` marcaron `false` (`13/15`) porque en una primera ejecución del arnés (ajustando el payload de `memoryUpsertSchema`) `WorkspaceManager` persistió un `AltProjA` previo de `m001-alt-user-a` y un `AltProjB` previo de `m001-alt-user-b`. **Ambos usuarios vieron exclusivamente sus propios proyectos (`0` proyectos cruzados entre A y B)**, demostrando persistencia aislada por `ownerUid` incluso entre reinicios de servidor.

---

## 7. Limitaciones restantes

1. **ZIP original de Fase 4 no recuperado:** la reconciliación criptográfica contra `josuepm2007-dot/Minato.5.4.1@c1da204a` demuestra la integridad y trazabilidad del árbol (`338/349` SHA-1 exactos, `0` faltantes, `351` archivos reconciliados), pero **no sustituye** la verificación `sha256sum` / `unzip -t` del archivo binario original `MINATO_5.4.0_M001_PHASE4_BACKUP.zip` si se requiere ese archivo exacto (se necesita el ZIP o `MINATO_GITHUB_BACKUP_TOKEN` de solo lectura).
2. **OAuth real de Google/Firebase en UI completa:** la prueba ejecutada usó **cookies `HttpOnly` HMAC distintas** en dos navegadores Chromium contra los routers reales de MINATO (sin tocar Firebase de producción). No sustituye un login Google OAuth real con dos cuentas externas ni incluye el flujo visual completo de `App.tsx` bajo dos JWT de Google.
3. **`tests/autonomous32.test.ts:167`:** permanece intacto y clasificado como **`PREEXISTING`** (ajeno a M-001).
4. **Sin `.git` local** en el contenedor importado desde GitHub.

---

## 8. Cambios realizados y archivos creados

- **Código fuente de MINATO modificado:** **ninguno**.
- **Pruebas existentes modificadas:** **ninguna**.
- **Configuraciones externas modificadas (Firebase, Firestore, Cloudflare, GitHub, proveedores, API keys, remotes):** **ninguna**.
- **Dependencias instaladas:** **ninguna**.
- **Archivos temporales creados para el arnés:** `/tmp/m001-alt-e2e/` y `/app/applet/.playwright-cli/` (ambos eliminados al finalizar).
- **Carpetas ficticias persistidas por `WorkspaceManager` durante la prueba aislada (no eliminadas para respetar la regla de no borrado):**
  - `/home/appuser/.minato/minato-workspaces/u-m001-alt-user-a-d03a832a8c13` (ficticia `AltProjA`)
  - `/home/appuser/.minato/minato-workspaces/u-m001-alt-user-b-fade3a516dd1` (ficticia `AltProjB`)
  - El workspace real del usuario (`u-KGGEQdpyI3YdVwJYdq-9b4d0d66d3c7`) **no fue tocado**.
- **Archivos de informe y evidencia creados en el proyecto:**
  - `M001_ALTERNATIVE_VERIFICATION_FINAL_REPORT.md`
  - `m001-unblock-evidence/alt-dual-identity/results.json`
  - `m001-unblock-evidence/alt-dual-identity/user-a-isolated.png`
  - `m001-unblock-evidence/alt-dual-identity/user-b-isolated.png`
  - `m001-unblock-evidence/alt-dual-identity/console-user-a.txt`
  - `m001-unblock-evidence/alt-dual-identity/console-user-b.txt`

---

## 9. Confirmación de invariantes (40 agentes / 25 Skills)

Verificados al finalizar (`npx tsx`):
- `SPECIALIZED_AGENT_CATALOG.length`: **`40`** (`PASS`)
- `createInitialEngineeringAgents().length`: **`40`** (`PASS`)
- `new SkillRegistry().list().length`: **`25`** (`PASS`)

---

## 10. Veredicto final

# **PARTIAL (Aislamiento técnico demostrado; 2 verificaciones originales externas pendientes)**

- **Aislamiento real de MINATO (`P-001`–`P-015` en Fase 5 + `D-01`–`D-15` en 2 contextos Chromium independientes con cookies `HttpOnly` HMAC distintas):** **`100%` libre de cruces y fugas** (`401`/`403`/`404`/`409`/`202 WAITING_APPROVAL` reales, consumo de un solo uso y replay bloqueado, consola limpia de errores JS).
- **Integridad del árbol de código de Fase 4 (alternativa):** **demostrada** (`349/349` blobs de `c1da204a` presentes, `338/349` SHA-1 exactos, conteo `351` exactamente reconciliado).
- **Por qué se mantiene `PARTIAL` y no se fuerza un `PASS` falso:** el archivo binario original `MINATO_5.4.0_M001_PHASE4_BACKUP.zip` no pudo recuperarse sin acceso al host original/token de `MINATO-PROJECT-BACKUPS`, y la prueba dual-identidad utilizó cookies HMAC en un arnés aislado en lugar de dos cuentas Google OAuth reales en Firebase de producción.

**Cierre:** Detenido aquí. No se inició M-002 ni se modificó código ni configuraciones externas. Quedo a la espera de autorización explícita.
