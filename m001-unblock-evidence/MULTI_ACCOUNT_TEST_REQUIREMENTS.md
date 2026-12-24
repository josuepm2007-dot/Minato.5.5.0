# Requisitos mínimos para la prueba visual multicuenta de M-001

El entorno de navegador **ya está listo** (no hace falta instalar nada):
- Aplicación activa: `http://127.0.0.1:3000` (`GET /api/health` → `200 OK`)
- Automatización: `playwright-cli` `v0.1.22`
- Navegador: Chromium headless en `/ms-playwright/chrome-headless-shell-linux64`

## Recurso faltante
Dos cuentas Google/Firebase independientes y autorizadas para pruebas:
- **Usuario A** → creará/usará únicamente **Proyecto A (ficticio, p. ej. `m001-visual-test-a`)**.
- **Usuario B** → creará/usará únicamente **Proyecto B (ficticio, p. ej. `m001-visual-test-b`)**.

## Procedimiento de ejecución (cuando existan las dos cuentas)
1. Abrir dos sesiones aisladas en `playwright-cli` (`-s=userA` y `-s=userB`) o dos ventanas de incógnito independientes contra la misma instancia de MINATO.
2. Iniciar sesión con Google en `userA` (Usuario A) y en `userB` (Usuario B), sin guardar cookies ni tokens en el informe.
3. Ejecutar y capturar evidencia (captura + consola + códigos HTTP) de:
   - Visibilidad exclusiva: A ve solo Proyecto A; B ve solo Proyecto B.
   - Archivos: A crea/lee en A; B crea/lee en B; intento cruzado de lectura/escritura/borrado bloqueado.
   - Planes y aprobaciones: aprobación de A rechazada en B y en sesión distinta.
   - Memoria, historial, checkpoints y errores privados: cero aparición cruzada.
   - Cambios de contexto: proyecto, sesión, usuario, logout/login y reanudación (planes/permisos obsoletos invalidados).
   - Respuestas HTTP: `401`/`403`/`404`/`409` según contrato, sin filtrar datos del otro usuario.
4. Cerrar ambas sesiones y eliminar perfiles temporales tras guardar las evidencias limpias (sin cookies ni tokens).
