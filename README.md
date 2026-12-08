# Proyecto Sistemas Distribuidos - Sistema Alta Disponibilidad (Unidad 3)

Plataforma distribuida de compras de zapatillas y auditoría, diseñada para tener una alta disponibilidad, tolerancia a fallos, balanceo de carga y escalabilidad horizontal.

## Arquitectura del Sistema

Esta nueva version del proyecto se compone de:
* 2 balanceadores de carga 
   - nginx-publico: Es el reverse proxy de entrada el cual distribuye el trafico entre las replicas del Módulo a
   - nginx-interno: Es el balanceador interno que detecta los fallos y distribuye hacia los Módulos b y c
* Replicas
   - Módulo a: Este tiene 2 replicas en Node.js / Fastify en el puerto 8080
   - Módulo b: Tiene 2 replicas en Python /FastAPI en el puerto 5000
   - Módulo c: Tiene 2 replicas en Go en el puerto 6000
* Capa de persistencia y escalabilidad:
   - PostgreSQL: Topologia Primaria-Standby con replicas streaming, failover automático y particionamiento de tabla (`PARTITION BY HASH` en 4 particiones).
   - MongoDB Atlas: Replica Set de 3 nodos para registrar la auditoría con particionamiento lógico distribuido (`auditorias_p0` a `auditorias_p3`).
   - Redis (`redis-cache`): Caché local compartida (últimas 100 auditorías) y cola de contingencia offline (`cola:pendientes_mongo`, hasta 2.000 eventos) con persistencia AOF (`--appendonly yes`) y sincronización automática hacia MongoDB Atlas al recuperar conectividad, manteniendo *stateless* a ambas réplicas del Módulo C.
## Requisitos Previos
* Docker y Docker Compose v2 instalados.
* PowerShell o terminal para poder ejecutar los scripts de pruebas 
* Cadena conexion valida al MongoDB Atlas

## Instrucciones de Despliegue
1. Clonar el repositorio:
   ```bash
   git clone https://github.com/LokShaa/proyecto_sistemas_distribuidos.git
   cd proyecto_sistemas_distribuidos
   ```
2. Crear un archivo .env en el Módulo C utilizando como referencia la plantilla .env.example, colocando URI reales del MongoDB Atlas
   - Para PowerShell: Copy-Item modulo-c\.env.example modulo-c\.env
   - Para Linux/Mac: cp modulo-c/.env.example modulo-c/.env
3. Levantar los servicios:
   ```bash
   docker compose up --build -d
   ```
4. Verificar que los contenedores esten activos y en healthy
   docker compose ps


## Acceso al Frontend

Una vez que se comprueba que todo este activo y en un estado healthy abrimos el navegador, donde podemos utilizar los siguientes links para acceder o trasladarse a traves de las paginas.

   - Operaciones de transacciones: http://localhost
   - Visualizacion de estados en tiempo real: http://localhost/estado.html
   - Monitoreo de salud: http://localhost/salud.html

## Pruebas de estres, caos y observabilidad

Los scripts de carga, inyección de fallos y monitoreo se encuentran dentro de la carpeta "pruebas_estres", donde dentro se encontraran mas detalles en "GUIA_EJECUCION.md"

## Evidencia del flujo de información

Para verificar que la informacion viajo en el orden requerido se debe realizar los siguientes comandos en la terminal

1. Recepción en el Gateway (Módulo A)
   docker compose logs modulo-a

2. Procesamiento y persistencia en PostgreSQL (Módulo B)
   docker compose logs modulo-b

3. Registro de auditoría en MongoDB (Módulo C)
   docker compose logs modulo-c

4. Para detener los servicios y limpiar los volúmenes locales:
   docker compose down -v