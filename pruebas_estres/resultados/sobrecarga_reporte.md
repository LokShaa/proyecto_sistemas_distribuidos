# Reporte de Sobrecarga, Punto de Quiebre, Recursos y Balanceo

- **Fecha (UTC):** 2026-12-08T15:17:06.931Z
- **Escalones ejecutados:** 10 -> 25 -> 50 -> 80 -> 100 VUs
- **DuraciÃ³n total:** 161 s
- **Total peticiones:** 5324 (Fallidas: 376 | Errores 5xx/Timeout: 376)
- **TPS promedio global:** 33.07 req/s
- **Latencia global:** avg=1319.14 ms | p95=6012.61 ms | p99=6098.49 ms | max=10004.88 ms
- **Punto de quiebre:** 10 VUs - Latencia p95 supero 1000 ms (1057.41 ms)

## 1. EvoluciÃ³n por EscalÃ³n (Punto de Quiebre)

| EscalÃ³n (VUs) | Peticiones | TPS | Latencia Prom (ms) | Latencia p95 (ms) | Latencia p99 (ms) | Tasa Error (%) | Errores 5xx |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| 10 | 578 | 19.27 | 226.94 | 1057.41 | 1459.33 | 0% | 0 |
| 25 | 982 | 32.73 | 502.12 | 2473.18 | 3321.82 | 0% | 0 |
| 50 | 1132 | 37.73 | 1072.42 | 6008.9 | 6024.96 | 6.63% | 75 |
| 80 | 1193 | 39.77 | 1738.74 | 6015.89 | 6039.3 | 11.48% | 137 |
| 100 | 1162 | 38.73 | 2331.62 | 6055.16 | 9906.97 | 12.39% | 144 |

## 2. DesempeÃ±o por Endpoint (Escrituras + Lecturas)

| Endpoint | Peticiones | Errores | Tasa Error (%) | Latencia Prom (ms) | Latencia p95 (ms) | Latencia p99 (ms) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `POST /api/transacciones` | 2683 | 12 | 0.45% | 1104.93 | 3217.86 | 7502.6 |
| `GET /api/auditorias` | 1041 | 0 | 0% | 124.07 | 205.45 | 373.48 |
| `GET /api/transacciones-bds` | 804 | 364 | 45.27% | 4422.43 | 6036.39 | 6066.55 |
| `GET /api/monitor/salud` | 796 | 0 | 0% | 469.58 | 1377.94 | 2388.38 |

## 3. DistribuciÃ³n de Carga entre RÃ©plicas (`X-Node-Id`)

| MÃ³dulo | RÃ©plica | Contenedor | Node ID | Peticiones | Porcentaje |
| :--- | :--- | :--- | :---: | :---: | :---: |
| modulo_a | modulo_a #1 | `proyecto_sistemas_distribuidos-modulo-a-1` | `6c0db5c9c774` | 2643 | **49.76%** |
| modulo_a | modulo_a #2 | `proyecto_sistemas_distribuidos-modulo-a-2` | `d8bb45b72cf5` | 2669 | **50.24%** |
| modulo_b | modulo_b #1 | `proyecto_sistemas_distribuidos-modulo-b-1` | `8e5f31d5f07e` | 1331 | **49.83%** |
| modulo_b | modulo_b #2 | `proyecto_sistemas_distribuidos-modulo-b-2` | `3b7bb6821913` | 1340 | **50.17%** |
| modulo_c | modulo_c #1 | `proyecto_sistemas_distribuidos-modulo-c-1` | `9b63ab59559a` | 1340 | **50.17%** |
| modulo_c | modulo_c #2 | `proyecto_sistemas_distribuidos-modulo-c-2` | `9fd9b5761070` | 1331 | **49.83%** |

## 4. Consumo de CPU y RAM por Contenedor (`docker stats`)

| Contenedor | Muestras | CPU Prom (%) | CPU Pico (%) | RAM Prom (MiB) | RAM Pico (MiB) | RAM Prom (%) | RAM Pico (%) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `bd-relacional` | 29 | 354.09% | 559.55% | 64.39 | 98.79 | 1% | 1.53% |
| `bd-relacional-backup` | 29 | 440.52% | 854.16% | 64.59 | 104 | 1% | 1.61% |
| `chaos-toxiproxy` | 29 | 4.96% | 10.23% | 21.15 | 35.55 | 0.33% | 0.55% |
| `nginx-interno` | 29 | 4.48% | 8.21% | 7.11 | 9.12 | 0.11% | 0.14% |
| `nginx-publico` | 29 | 3.03% | 5.33% | 4.98 | 6.36 | 0.08% | 0.1% |
| `obs-grafana` | 29 | 0.59% | 9.2% | 66.99 | 67.76 | 1.04% | 1.05% |
| `obs-prometheus` | 29 | 1.14% | 7.76% | 43.22 | 44.79 | 0.67% | 0.69% |
| `proyecto_sistemas_distribuidos-modulo-a-1` | 29 | 26.82% | 92.23% | 66.22 | 119.9 | 1.03% | 1.86% |
| `proyecto_sistemas_distribuidos-modulo-a-2` | 29 | 23.28% | 117.71% | 68 | 112.9 | 1.05% | 1.75% |
| `proyecto_sistemas_distribuidos-modulo-b-1` | 29 | 22.84% | 37.24% | 50.08 | 62.65 | 0.78% | 0.97% |
| `proyecto_sistemas_distribuidos-modulo-b-2` | 29 | 26.12% | 52.36% | 50.06 | 63.23 | 0.78% | 0.98% |
| `proyecto_sistemas_distribuidos-modulo-c-1` | 29 | 9.37% | 25.95% | 10.71 | 11.96 | 0.17% | 0.19% |
| `proyecto_sistemas_distribuidos-modulo-c-2` | 29 | 9.34% | 26.69% | 11.16 | 12.58 | 0.17% | 0.19% |
| `redis-cache` | 29 | 3.12% | 12.26% | 9.43 | 10.21 | 0.15% | 0.16% |
