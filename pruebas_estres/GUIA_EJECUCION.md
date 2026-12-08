# Guía de Ejecución — Pruebas de Estrés y Caos (Sección 3 del Informe)

Esta carpeta contiene todo lo necesario para ejecutar las pruebas de estrés y caos con **k6 + Prometheus + Grafana + Toxiproxy**, **sin modificar el código fuente** de los módulos ni el `docker-compose.yml` original.

---

## Paso 1: Levantar el sistema + Observabilidad (Prometheus, Grafana y Toxiproxy)

Ejecuta desde la raíz del proyecto en PowerShell:

```powershell
docker compose -f docker-compose.yml -f pruebas_estres/docker-compose.observabilidad.yml up -d
```

Espera ~15 segundos a que inicien las réplicas y las bases de datos PostgreSQL. Luego abre en tu navegador:
* **Grafana (Dashboard listo):** http://localhost:3000 *(no pide contraseña; si llegara a pedir, es `admin` / `admin`)*
* **Prometheus:** http://localhost:9090
* **Interfaz SneakerStore:** http://localhost

---

## Paso 2: Ejecutar los Escenarios en Orden

Cada escenario dura **90 segundos** (15s rampa subida + 60s carga sostenida con falla en el segundo 30 + 15s enfriamiento) con **15 VUs** por defecto.

> Si quieres ajustar la cantidad de usuarios concurrentes, agrega `-VUs 20` al comando.

| Comando | Escenario | Qué prueba |
| :--- | :--- | :--- |
| `.\pruebas_estres\ejecutar_escenario.ps1 -Escenario 0` | **Escenario 0: Línea Base** | Operación normal sin fallos (referencia para la tabla 3.2). |
| `.\pruebas_estres\ejecutar_escenario.ps1 -Escenario 1` | **Escenario 1: Caída de Nodo App (Módulo B)** | Mata 1 réplica de `modulo-b` en el seg 30; mide cómo `nginx-interno` conmuta a la réplica restante. |
| `.\pruebas_estres\ejecutar_escenario.ps1 -Escenario 3` | **Escenario 3: Latencia de Red (+300 ms)** | Inyecta `+300 ms` (`±30 ms` jitter) entre A y B por 35s mediante Toxiproxy. |
| `.\pruebas_estres\ejecutar_escenario.ps1 -Escenario 4` | **Escenario 4 (Extra): Partición Total de Red A→B** | Corta completamente la red entre A y B por 15s y luego la restaura para medir timeouts y RTO. |
| `.\pruebas_estres\ejecutar_escenario.ps1 -Escenario 5` | **Escenario 5 (Extra): Caída de Nodo Gateway (Módulo A)** | Mata 1 réplica de `modulo-a` detrás de `nginx-publico`. |
| `.\pruebas_estres\ejecutar_escenario.ps1 -Escenario 6` | **Escenario 6 (Extra): Caída 1 Réplica Auditoría (Módulo C)** | Mata 1 réplica de `modulo-c` detrás de `nginx-interno`. |
| `.\pruebas_estres\ejecutar_escenario.ps1 -Escenario 7` | **Escenario 7 (Extra): Caída Total Módulo C** | Mata ambas réplicas de `modulo-c` para comprobar que las ventas en B siguen exitosas (`201`) al aislarse la falla de auditoría. |
| `.\pruebas_estres\ejecutar_escenario.ps1 -Escenario 2` | **Escenario 2: Fallo de Nodo Primario BD** | *(Ejecutar al final)* Detiene `bd-relacional`, dispara promoción automática de `bd-relacional-backup` y mide **RTO y RPO reales**. |

> **Tip:** Deja el **Escenario 2** para el final de tu tanda porque promueve `bd-relacional-backup` a primaria (escribe `/coord/promoted`). Si luego quieres volver al estado original con `bd-relacional` como primaria, ejecuta:
> ```powershell
> docker compose -f docker-compose.yml -f pruebas_estres/docker-compose.observabilidad.yml down -v
> docker compose -f docker-compose.yml -f pruebas_estres/docker-compose.observabilidad.yml up -d
> ```

---

## Paso 2.5: Prueba de Sobrecarga Escalonada, Punto de Quiebre, CPU/RAM y Balanceo (Sección 4.3 y 4.4)

Además de los escenarios de caos a 15 VUs fijos, puedes ejecutar la prueba de sobrecarga escalonada que sube progresivamente la concurrencia (**10 → 25 → 50 → 80 → 100 VUs**), mezcla escrituras (`POST /api/transacciones`) con lecturas del dashboard (`GET /api/auditorias`, `/api/transacciones-bds`, `/api/monitor/salud`), captura **CPU y RAM por contenedor** vía `docker stats` y contabiliza la **distribución de carga entre réplicas** de A, B y C usando `X-Node-Id`:

```powershell
.\pruebas_estres\ejecutar_sobrecarga.ps1
```

> Puedes personalizar los escalones o duración si quieres empujar más allá el punto de quiebre, por ejemplo:
> ```powershell
> .\pruebas_estres\ejecutar_sobrecarga.ps1 -Escalones "10,25,50,80,100,150" -HoldSeg 30
> ```

Al finalizar, genera automáticamente en `pruebas_estres/resultados/`:
* `sobrecarga_reporte.md`: 4 tablas listas para pegar en el informe (punto de quiebre por escalón, rendimiento por endpoint, distribución `%` entre réplicas de A/B/C y resumen CPU/RAM por contenedor).
* `sobrecarga_docker_stats.csv` y `sobrecarga_recursos_resumen.csv`: datos crudos y promedios/picos de `docker stats`.
* `sobrecarga_punto_quiebre_summary.json`: resumen completo estructurado de k6.

---

## Paso 3: Recolectar Métricas y Capturas para el Informe

1. **Tabla Comparativa (Sección 3.2):** Al terminar cada escenario, el script guarda automáticamente la fila lista en:
   * `pruebas_estres/resultados/tabla_resultados.md`
   * `pruebas_estres/resultados/tabla_resultados.csv`
   * `pruebas_estres/resultados/<escenario>_summary.json`
2. **Capturas de Dashboard (Sección 3.3):**
   * En **Grafana** (`http://localhost:3000`), usa el selector superior **`Escenario`** para elegir el escenario que acabas de correr (ej. `escenario_2_fallo_bd_primaria`) y ajusta el zoom de tiempo a esos ~2 minutos.
   * Toma la captura donde se vean los 4 paneles: **Latencia p95/p99**, **TPS (caída/recuperación)**, **Tasa de Error (RTO)** y **Códigos HTTP**.
3. **Redacción del Análisis (Sección 3.4):**
   * Cuando tengas `tabla_resultados.md` con tus números reales, compártemelo y redactamos juntos el análisis técnico exacto de la sección 3.4 basado en tus resultados reales.

---

## Paso 4: Apagar el entorno de pruebas al terminar

```powershell
docker compose -f docker-compose.yml -f pruebas_estres/docker-compose.observabilidad.yml down
```
