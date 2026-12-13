# Validación de Codex en Target

Usar Node 24, los tres proyectos en directorios hermanos y las dependencias instaladas.
Las pruebas en vivo usan la cuenta activa de Codex y consumen cuota. Cada prueba
crea bases temporales. Los rollouts permanecen en el historial del CLI. La prueba
remota requiere Docker y la imagen target-agent-codex:latest.

| Comando desde Target | Criterio |
| --- | --- |
| `node QA/codex/install.mjs` | Simular ausencia en PATH, sincronizar dos veces, crear por MCP y preservar archivos ajenos al desinstalar. |
| `node QA/codex/install.mjs --live` | Codex invoca create_workflow contra el Hub de prueba. Solo esa herramienta recibe aprobación en ese proceso. |
| `node QA/codex/live.mjs` | Crear y probar una calculadora, validar dos command, dos standalone, cuatro turnos Agent y el contexto. |
| `node QA/codex/remote.mjs > /tmp/target-remote.log` | Crear un workflow local y otro desde el servidor. Verificar los dos clientes, Docker, sesiones, texto con consentimiento completo y consumo. |
| `node QA/codex/compare.mjs /tmp/target-remote.log` | Contrastar los últimos eventos turn.completed de cada sesión remota con los rollouts y la respuesta del dashboard. |

La prueba de calculadora usa workspace-write por defecto. El argumento opcional
`--full-access` permite actuar fuera del directorio de prueba. Se usó para la
ejecución registrada porque el sandbox de Linux fallaba al inicializarse.

## Regresión

Ejecutar `npm test` y `npm run typecheck` en Target. En el bridge ejecutar
`npm test` y el compilador TypeScript con su tsconfig. En el servidor ejecutar
`node --test --test-concurrency=2` y `npm run typecheck`. Compilar las dos interfaces.
Para comprobar el instalador sin modificar la máquina, usar copias temporales de
los proyectos y un HOME temporal, apuntar AWB_DIR al bridge de prueba y ejecutar
`npm run target:install` dos veces. El segundo pase debe informar unchanged.
