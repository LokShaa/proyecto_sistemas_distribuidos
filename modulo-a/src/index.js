const path = require('path');
const dns = require('dns').promises;
const { hostname } = require('os');
const fastify = require('fastify')({ logger: true });
const fastifyStatic = require('@fastify/static');
const { request } = require('undici');

// Variables de entorno definidas en docker-compose
const MODULO_B_URL = process.env.MODULO_B_URL || 'http://modulo-b:5000';
const MODULO_C_URL = process.env.MODULO_C_URL || 'http://modulo-c:6000';
const NODE_ID = hostname();

// --- Patrones de Resiliencia (Punto 4.2: Timeout + Exponential Backoff + Circuit Breaker) ---
const circuitBreakers = {
  'modulo-b': { fallosConsecutivos: 0, abiertoHasta: 0, umbral: 5, cooldownMs: 8000 },
  'modulo-c': { fallosConsecutivos: 0, abiertoHasta: 0, umbral: 4, cooldownMs: 10000 }
};

function verificarCircuito(servicio) {
  const cb = circuitBreakers[servicio];
  if (!cb) return;
  if (Date.now() < cb.abiertoHasta) {
    const err = new Error(`Circuit Breaker ABIERTO para ${servicio} (fail-fast activo)`);
    err.code = 'CIRCUIT_OPEN';
    throw err;
  }
}

function registrarExitoCircuito(servicio) {
  const cb = circuitBreakers[servicio];
  if (cb) {
    cb.fallosConsecutivos = 0;
    cb.abiertoHasta = 0;
  }
}

function registrarFalloCircuito(servicio) {
  const cb = circuitBreakers[servicio];
  if (!cb) return;
  cb.fallosConsecutivos += 1;
  if (cb.fallosConsecutivos >= cb.umbral) {
    cb.abiertoHasta = Date.now() + cb.cooldownMs;
    fastify.log.warn(`[CIRCUIT-BREAKER] Circuito abierto para ${servicio} durante ${cb.cooldownMs} ms`);
  }
}

const esperar = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function requestResiliente(servicio, url, opciones, { timeoutMs = 4000, maxRetries = 2, baseDelayMs = 150 } = {}) {
  verificarCircuito(servicio);

  let ultimoError;
  for (let intento = 0; intento <= maxRetries; intento++) {
    try {
      const res = await request(url, {
        ...opciones,
        signal: AbortSignal.timeout(timeoutMs)
      });

      if ([502, 503, 504].includes(res.statusCode) && intento < maxRetries) {
        await res.body.dump();
        const backoff = baseDelayMs * Math.pow(2, intento) + Math.floor(Math.random() * 50);
        await esperar(backoff);
        continue;
      }

      if (res.statusCode >= 500) {
        registrarFalloCircuito(servicio);
      } else {
        registrarExitoCircuito(servicio);
      }
      return res;
    } catch (err) {
      ultimoError = err;
      if (intento < maxRetries) {
        const backoff = baseDelayMs * Math.pow(2, intento) + Math.floor(Math.random() * 50);
        await esperar(backoff);
        continue;
      }
    }
  }

  registrarFalloCircuito(servicio);
  throw ultimoError;
}

fastify.addHook('onRequest', async (_req, reply) => {
  reply.header('X-Node-Id', NODE_ID);
});

// Endpoint de salud individual para cada réplica de Módulo A
fastify.get('/health', async () => {
  return { status: 'ok', servicio: 'modulo-a', nodo: NODE_ID };
});

// Servir la interfaz gráfica estática desde public/
fastify.register(fastifyStatic, {
  root: path.join(__dirname, '..', 'public'),
  prefix: '/'
});

// Función auxiliar para enviar cualquier evento a Módulo C
async function registrarAuditoria(payloadAuditoria) {
  try {
    const { statusCode, body, headers } = await requestResiliente(
      'modulo-c',
      `${MODULO_C_URL}/auditoria`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...payloadAuditoria, nodo_gateway: NODE_ID })
      },
      { timeoutMs: 3000, maxRetries: 2, baseDelayMs: 120 }
    );
    if (statusCode === 201) {
      const data = await body.json();
      return {
        ...data,
        nodo_gateway: NODE_ID,
        nodo_dominio: payloadAuditoria.nodo_dominio || '',
        nodo_auditoria: headers['x-node-id'] || ''
      };
    }
    await body.dump();
  } catch (auditErr) {
    fastify.log.warn('Aviso: fallo al registrar en auditoría: ' + auditErr.message);
  }
  return null;
}

// Capturar JSON malformado enviado a Módulo A y auditarlo en C
fastify.setErrorHandler(async (error, req, reply) => {
  if (error.statusCode === 400 || error.code === 'FST_ERR_CTP_INVALID_JSON_BODY') {
    await registrarAuditoria({
      transaccion_id: 'N/A',
      cuenta_origen: 'N/A',
      cuenta_destino: 'N/A',
      monto: 'N/A',
      moneda: 'N/A',
      descripcion: 'JSON inválido recibido en Gateway',
      estado: 'ERROR_JSON_INVALIDO',
      detalle_error: error.message
    });
    return reply.status(400).send({ error: 'JSON inválido: ' + error.message });
  }
  reply.status(500).send({ error: error.message });
});

// Endpoint público: Ingesta y orquestación
fastify.post('/api/transacciones', async (req, reply) => {
  const { cuenta_origen, cuenta_destino, monto, moneda, descripcion } = req.body || {};

  const origenLimpio = (cuenta_origen && String(cuenta_origen).trim() !== '') ? String(cuenta_origen).trim() : 'N/A';
  const destinoLimpio = (cuenta_destino && String(cuenta_destino).trim() !== '') ? String(cuenta_destino).trim() : 'N/A';
  const montoLimpio = (monto !== undefined && monto !== null && String(monto).trim() !== '') ? String(monto).trim() : 'N/A';
  const monedaLimpia = (moneda && String(moneda).trim() !== '') ? String(moneda).trim() : 'N/A';

  try {
    // 1. Llamada interna a Módulo B con timeout explícito (4s) + 2 reintentos con exponential backoff
    const { statusCode: statusB, body: bodyB, headers: headersB } = await requestResiliente(
      'modulo-b',
      `${MODULO_B_URL}/transacciones`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cuenta_origen, cuenta_destino, monto, moneda, descripcion })
      },
      { timeoutMs: 4000, maxRetries: 2, baseDelayMs: 150 }
    );

    const dataB = await bodyB.json();

    // 2. Determinar qué ocurrió en B según su respuesta
    let estadoAuditoria = 'EXITOSA';
    let detalleError = '';

    if (statusB !== 201) {
      // Si fue 422 es validación fallida en B; si fue 500/503 es error de B o caída de Postgres
      estadoAuditoria = statusB === 422 ? 'FALLIDA_VALIDACION_B' : `ERROR_MODULO_B_${statusB}`;
      detalleError = typeof dataB.detail === 'string'
        ? dataB.detail
        : JSON.stringify(dataB.detail || dataB);
    }

    const transactionId = dataB.id || dataB.transaccion_id || 'FALLIDA-SIN-ID';

    // 3. Mandar a Módulo C lo que ocurrió en B (éxito o fallo)
    const auditData = await registrarAuditoria({
      transaccion_id: String(transactionId),
      nodo_dominio: headersB['x-node-id'] || '',
      cuenta_origen: origenLimpio,
      cuenta_destino: destinoLimpio,
      monto: montoLimpio,
      moneda: monedaLimpia,
      descripcion: descripcion || 'Sin descripción',
      estado: estadoAuditoria,
      detalle_error: detalleError
    });

    // Si B falló, devolvemos el código de error de B pero habiendo auditado en C
    if (statusB !== 201) {
      return reply.status(statusB).send({
        mensaje: 'Transacción rechazada o fallida en Módulo B (registrada en auditoría)',
        nodos: {
          modulo_a: NODE_ID,
          modulo_b: headersB['x-node-id'] || '—',
          modulo_c: auditData?.nodo_auditoria || '—'
        },
        error: dataB,
        auditoria: auditData
      });
    }

    // 4. Respuesta consolidada al cliente cuando es exitosa
    return reply.status(201).send({
      mensaje: 'Transacción procesada y auditada con éxito',
      nodos: {
        modulo_a: NODE_ID,
        modulo_b: headersB['x-node-id'] || '—',
        modulo_c: auditData?.nodo_auditoria || '—'
      },
      transaccion: dataB,
      auditoria: auditData
    });

  } catch (error) {
    // 5. Si el contenedor B está caído, A se lo informa a C
    fastify.log.error(error);
    const auditData = await registrarAuditoria({
      transaccion_id: 'ERROR-RED',
      cuenta_origen: origenLimpio,
      cuenta_destino: destinoLimpio,
      monto: montoLimpio,
      moneda: monedaLimpia,
      descripcion: descripcion || 'Sin descripción',
      estado: 'CAIDA_CONTENEDOR_B',
      detalle_error: 'No se pudo conectar con Módulo B: ' + error.message
    });

    return reply.status(503).send({
      error: 'Módulo B no disponible (evento registrado en auditoría)',
      auditoria: auditData
    });
  }
});

// Endpoint de apoyo para que la interfaz consulte el listado de MongoDB
fastify.get('/api/auditorias', async (req, reply) => {
  try {
    const { statusCode, body } = await request(`${MODULO_C_URL}/auditorias`, {
      signal: AbortSignal.timeout(8000)
    });
    const data = await body.json();
    return reply.status(statusCode).send(data);
  } catch (err) {
    return reply.status(500).send([]);
  }
});

// Endpoint de apoyo para que la interfaz compare BD 1 (bd-relacional) y BD Backup (bd-relacional-backup)
fastify.get('/api/transacciones-bds', async (req, reply) => {
  try {
    const { statusCode, body } = await request(`${MODULO_B_URL}/transacciones-bds`, {
      signal: AbortSignal.timeout(12000)
    });
    const data = await body.json();
    return reply.status(statusCode).send(data);
  } catch (err) {
    return reply.status(503).send({
      sincronizadas: false,
      ids_en_ambas: [],
      bd_1: { host: 'bd-relacional', online: false, rol: 'MÓDULO B SIN CONEXIÓN', cantidad: 0, transacciones: [] },
      bd_backup: { host: 'bd-relacional-backup', online: false, rol: 'MÓDULO B SIN CONEXIÓN', cantidad: 0, transacciones: [] }
    });
  }
});

// Memoria de réplicas conocidas para que no desaparezcan al apagarse
const historialNodos = {
  'modulo-a': new Map(),
  'modulo-b': new Map(),
  'modulo-c': new Map()
};

const REPLICAS_ESPERADAS = 2;
const eventosFailover = [];
let failoverPostgres;
let ultimoMongo;
let consultaSalud;

// Descubre todas las IPs activas de un servicio en Docker DNS y consulta cada réplica en simultáneo
async function sondearReplicasServicio(serviceHost, port, endpoint, nombreModulo) {
  let ips = [];
  try {
    ips = await dns.resolve4(serviceHost);
  } catch {
    ips = [];
  }

  ips.sort();
  const registro = historialNodos[serviceHost];
  const ipsActivas = new Set(ips);

  // 1. Sondear las IPs que actualmente responde el DNS de Docker
  await Promise.all(
    ips.map(async (ip) => {
      const targetUrl = `http://${ip}:${port}${endpoint}`;
      try {
        const { statusCode, headers, body } = await request(targetUrl, {
          signal: AbortSignal.timeout(4000)
        });
        if (statusCode !== 200) {
          await body.dump();
          const previo = registro.get(ip);
          registro.set(ip, {
            modulo: nombreModulo,
            ip,
            nodo: headers['x-node-id'] || previo?.nodo || ip,
            estado: 'error',
            datos: null
          });
          return;
        }
        const datos = await body.json();
        registro.set(ip, {
          modulo: nombreModulo,
          ip,
          nodo: headers['x-node-id'] || datos.nodo || ip,
          estado: 'online',
          datos
        });
      } catch {
        const previo = registro.get(ip);
        registro.set(ip, {
          modulo: nombreModulo,
          ip,
          nodo: previo?.nodo || ip,
          estado: 'sin_respuesta',
          datos: null
        });
      }
    })
  );

  // 2. Marcar como "sin_respuesta" (Fuera de línea) las réplicas conocidas cuya IP desapareció del DNS
  for (const [ip, info] of registro.entries()) {
    if (!ipsActivas.has(ip)) {
      registro.set(ip, {
        ...info,
        estado: 'sin_respuesta',
        datos: null
      });
    }
  }

  // 3. Construir la lista final asegurando mostrar siempre al menos las 2 réplicas esperadas
  const lista = Array.from(registro.values()).map((item, idx) => ({
    ...item,
    replica: `${serviceHost} #${idx + 1}`
  }));

  while (lista.length < REPLICAS_ESPERADAS) {
    const idx = lista.length + 1;
    lista.push({
      modulo: nombreModulo,
      replica: `${serviceHost} #${idx}`,
      ip: 'Sin asignar',
      nodo: 'Instancia detenida',
      estado: 'sin_respuesta',
      datos: null
    });
  }

  return lista;
}

function agregarFailover(motor, desde, hacia, fecha) {
  eventosFailover.unshift({ motor, desde, hacia, fecha });
  if (eventosFailover.length > 20) eventosFailover.pop();
}

async function obtenerSalud() {
  // Consulta en paralelo TODAS las réplicas de A, B y C directamente por IP interna
  const [replicasA, replicasB, replicasC] = await Promise.all([
    sondearReplicasServicio('modulo-a', 8080, '/health', 'Módulo A · Gateway'),
    sondearReplicasServicio('modulo-b', 5000, '/monitor', 'Módulo B · Dominio'),
    sondearReplicasServicio('modulo-c', 6000, '/monitor', 'Módulo C · Auditoría')
  ]);

  const fecha = new Date().toISOString();
  const replicaBActiva = replicasB.find(r => r.estado === 'online' && r.datos);
  const replicaCActiva = replicasC.find(r => r.estado === 'online' && r.datos);

  const postgres = replicaBActiva ? replicaBActiva.datos : null;
  const mongo = replicaCActiva ? replicaCActiva.datos : null;

  if (postgres?.failover && failoverPostgres !== postgres.failover.id) {
    failoverPostgres = postgres.failover.id;
    agregarFailover('PostgreSQL', postgres.failover.desde, postgres.failover.hacia, fecha);
  }
  if (mongo?.tipo === 'Replica set' && mongo.primario && mongo.escribible) {
    if (ultimoMongo?.set === mongo.set &&
        (ultimoMongo.primario !== mongo.primario ||
          (ultimoMongo.eleccion && mongo.eleccion && ultimoMongo.eleccion !== mongo.eleccion))) {
      agregarFailover('MongoDB', ultimoMongo.primario, mongo.primario, fecha);
    }
    ultimoMongo = mongo;
  }

  return {
    fecha,
    gateway_actual: NODE_ID,
    servicios: [...replicasA, ...replicasB, ...replicasC],
    resumen_modulos: {
      modulo_a: replicasA,
      modulo_b: replicasB,
      modulo_c: replicasC
    },
    postgres,
    mongo,
    eventos: [...eventosFailover]
  };
}

fastify.get('/api/monitor/salud', async (_req, reply) => {
  reply.header('Cache-Control', 'no-store');
  if (!consultaSalud) {
    consultaSalud = obtenerSalud().finally(() => { consultaSalud = null; });
  }
  return consultaSalud;
});

const start = async () => {
  try {
    await fastify.listen({ port: 8080, host: '0.0.0.0' });
  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }
};

start();
