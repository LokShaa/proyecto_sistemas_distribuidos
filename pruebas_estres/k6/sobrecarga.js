import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Trend } from 'k6/metrics';

const ESCENARIO = __ENV.ESCENARIO || 'sobrecarga_punto_quiebre';
const BASE_URL = (__ENV.BASE_URL || 'http://nginx-publico').replace(/\/+$/, '');
const ESCALONES = (__ENV.ESCALONES || '10,25,50,80,100')
  .split(',')
  .map((v) => parseInt(v.trim(), 10))
  .filter((v) => !Number.isNaN(v) && v > 0);
const RAMPA_SEG = parseInt(__ENV.RAMPA_SEG || '5', 10);
const HOLD_SEG = parseInt(__ENV.HOLD_SEG || '25', 10);
const ENFRIAMIENTO_SEG = parseInt(__ENV.ENFRIAMIENTO_SEG || '10', 10);
const THINK_TIME = parseFloat(__ENV.THINK_TIME || '0.25');

function parseNodos(raw) {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

const NODOS_A = parseNodos(__ENV.NODOS_A);
const NODOS_B = parseNodos(__ENV.NODOS_B);
const NODOS_C = parseNodos(__ENV.NODOS_C);

// Construir etapas escalonadas (rampa corta + meseta por cada nivel de VUs)
const stages = [];
const ventanasEscalones = [];
let cursorMs = 0;

for (const vus of ESCALONES) {
  const inicioMs = cursorMs;
  stages.push({ duration: `${RAMPA_SEG}s`, target: vus });
  cursorMs += RAMPA_SEG * 1000;
  stages.push({ duration: `${HOLD_SEG}s`, target: vus });
  cursorMs += HOLD_SEG * 1000;
  ventanasEscalones.push({
    vus,
    inicioMs,
    finMs: cursorMs,
    duracionSeg: RAMPA_SEG + HOLD_SEG,
  });
}
stages.push({ duration: `${ENFRIAMIENTO_SEG}s`, target: 0 });

export const options = {
  tags: {
    escenario: ESCENARIO,
  },
  stages,
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

// Metricas por escalon de VUs
const metricasEscalon = {};
for (const vus of ESCALONES) {
  metricasEscalon[vus] = {
    reqs: new Counter(`esc_reqs_vus_${vus}`),
    errs: new Counter(`esc_errs_vus_${vus}`),
    err5xx: new Counter(`esc_5xx_vus_${vus}`),
    latencia: new Trend(`esc_lat_vus_${vus}`, true),
  };
}

// Metricas por endpoint (mezcla lecturas + escrituras)
const metricasEndpoint = {
  post_transacciones: {
    reqs: new Counter('ep_post_tx_reqs'),
    errs: new Counter('ep_post_tx_errs'),
    lat: new Trend('ep_post_tx_lat', true),
  },
  get_auditorias: {
    reqs: new Counter('ep_get_aud_reqs'),
    errs: new Counter('ep_get_aud_errs'),
    lat: new Trend('ep_get_aud_lat', true),
  },
  get_transacciones_bds: {
    reqs: new Counter('ep_get_bds_reqs'),
    errs: new Counter('ep_get_bds_errs'),
    lat: new Trend('ep_get_bds_lat', true),
  },
  get_monitor_salud: {
    reqs: new Counter('ep_get_salud_reqs'),
    errs: new Counter('ep_get_salud_errs'),
    lat: new Trend('ep_get_salud_lat', true),
  },
};

const errores5xxTotal = new Counter('errores_http_5xx');

// Contadores de distribucion por replica (A, B, C)
function crearContadoresModulo(prefijo, ids) {
  const mapa = {};
  ids.forEach((id, idx) => {
    mapa[id] = new Counter(`dist_${prefijo}_r${idx + 1}`);
  });
  return {
    ids,
    mapa,
    otro: new Counter(`dist_${prefijo}_otro`),
  };
}

const distA = crearContadoresModulo('modulo_a', NODOS_A);
const distB = crearContadoresModulo('modulo_b', NODOS_B);
const distC = crearContadoresModulo('modulo_c', NODOS_C);

function registrarNodo(dist, nodeId) {
  if (!nodeId || nodeId === '—' || nodeId === '-') return;
  const limpio = String(nodeId).trim();
  if (!limpio) return;
  if (dist.mapa[limpio]) {
    dist.mapa[limpio].add(1);
    return;
  }
  // Coincidencia por prefijo de 12 caracteres (hostname corto de Docker)
  const match = dist.ids.find((id) => limpio.startsWith(id) || id.startsWith(limpio));
  if (match && dist.mapa[match]) {
    dist.mapa[match].add(1);
  } else {
    dist.otro.add(1);
  }
}

const PRODUCTOS = [
  { nombre: 'Nike Air Max 90', precio: 89990 },
  { nombre: 'Adidas Ultraboost', precio: 119990 },
  { nombre: 'Puma Suede Classic', precio: 59990 },
  { nombre: 'New Balance 574', precio: 79990 },
];

export function setup() {
  return { startMs: Date.now() };
}

function obtenerEscalonActual(elapsedMs) {
  for (const w of ventanasEscalones) {
    if (elapsedMs >= w.inicioMs && elapsedMs < w.finMs) {
      return w.vus;
    }
  }
  return null;
}

function registrarResultado(res, epKey, okEsperado, escalonVus) {
  const es5xx = res.status >= 500 || res.status === 0;
  const fallo = !okEsperado;

  metricasEndpoint[epKey].reqs.add(1);
  metricasEndpoint[epKey].lat.add(res.timings.duration);
  if (fallo) metricasEndpoint[epKey].errs.add(1);

  if (es5xx) errores5xxTotal.add(1);

  if (escalonVus !== null && metricasEscalon[escalonVus]) {
    metricasEscalon[escalonVus].reqs.add(1);
    metricasEscalon[escalonVus].latencia.add(res.timings.duration);
    if (fallo) metricasEscalon[escalonVus].errs.add(1);
    if (es5xx) metricasEscalon[escalonVus].err5xx.add(1);
  }

  // Header X-Node-Id siempre identifica la replica de modulo-a
  const headerNodeA = res.headers['X-Node-Id'] || res.headers['x-node-id'];
  if (headerNodeA) {
    registrarNodo(distA, headerNodeA);
  }
}

export default function (data) {
  const elapsedMs = Date.now() - data.startMs;
  const escalonVus = obtenerEscalonActual(elapsedMs);
  const r = Math.random();

  if (r < 0.50) {
    // 50% Escrituras: POST /api/transacciones (A -> B -> PostgreSQL -> C -> MongoDB/Redis)
    const prod = PRODUCTOS[(__VU + __ITER) % PRODUCTOS.length];
    const talla = 39 + ((__VU + __ITER) % 6);
    const payload = JSON.stringify({
      cuenta_origen: `CLI-STRESS-VU${__VU}`,
      cuenta_destino: 'COMERCIO-SNEAKERSTORE',
      monto: prod.precio,
      moneda: 'CLP',
      descripcion: `Estres ${escalonVus || 'cool'}VU #${__ITER}: ${prod.nombre} (EU ${talla})`,
    });

    const res = http.post(`${BASE_URL}/api/transacciones`, payload, {
      headers: { 'Content-Type': 'application/json' },
      timeout: '10s',
      tags: { escenario: ESCENARIO, endpoint: 'post_transacciones' },
    });

    const ok = check(res, { 'POST /api/transacciones -> 201': (x) => x.status === 201 });
    registrarResultado(res, 'post_transacciones', ok, escalonVus);

    // Extraer replicas de modulo-b y modulo-c desde el cuerpo JSON
    if (res.status === 201 && res.body) {
      try {
        const body = JSON.parse(res.body);
        if (body && body.nodos) {
          registrarNodo(distB, body.nodos.modulo_b);
          registrarNodo(distC, body.nodos.modulo_c);
        }
      } catch (_) {
        // Ignorar errores de parseo en respuestas truncadas
      }
    }
  } else if (r < 0.70) {
    // 20% Lecturas: GET /api/auditorias (A -> C -> Redis/MongoDB)
    const res = http.get(`${BASE_URL}/api/auditorias`, {
      timeout: '10s',
      tags: { escenario: ESCENARIO, endpoint: 'get_auditorias' },
    });
    const ok = check(res, { 'GET /api/auditorias -> 200': (x) => x.status === 200 });
    registrarResultado(res, 'get_auditorias', ok, escalonVus);
  } else if (r < 0.85) {
    // 15% Lecturas: GET /api/transacciones-bds (A -> B -> PostgreSQL Primaria + Standby)
    const res = http.get(`${BASE_URL}/api/transacciones-bds`, {
      timeout: '12s',
      tags: { escenario: ESCENARIO, endpoint: 'get_transacciones_bds' },
    });
    const ok = check(res, { 'GET /api/transacciones-bds -> 200': (x) => x.status === 200 });
    registrarResultado(res, 'get_transacciones_bds', ok, escalonVus);
  } else {
    // 15% Lecturas: GET /api/monitor/salud (A -> A/B/C + PostgreSQL + MongoDB)
    const res = http.get(`${BASE_URL}/api/monitor/salud`, {
      timeout: '10s',
      tags: { escenario: ESCENARIO, endpoint: 'get_monitor_salud' },
    });
    const ok = check(res, { 'GET /api/monitor/salud -> 200': (x) => x.status === 200 });
    registrarResultado(res, 'get_monitor_salud', ok, escalonVus);
  }

  if (THINK_TIME > 0) {
    sleep(THINK_TIME);
  }
}

function resumirDistribucion(data, prefijo, ids) {
  const filas = [];
  let total = 0;

  ids.forEach((id, idx) => {
    const count = data.metrics[`dist_${prefijo}_r${idx + 1}`]?.values?.count || 0;
    total += count;
    filas.push({ replica: `${prefijo} #${idx + 1}`, node_id: id, requests: count, porcentaje: 0 });
  });

  const otros = data.metrics[`dist_${prefijo}_otro`]?.values?.count || 0;
  if (otros > 0) {
    total += otros;
    filas.push({ replica: `${prefijo} (otros)`, node_id: 'otro', requests: otros, porcentaje: 0 });
  }

  filas.forEach((f) => {
    f.porcentaje = total > 0 ? Number(((f.requests / total) * 100).toFixed(2)) : 0;
  });

  return { total_contabilizado: total, replicas: filas };
}

export function handleSummary(data) {
  const duracionSeg = (data.state?.testRunDurationMs || 0) / 1000;
  const reqs = data.metrics.http_reqs?.values || {};
  const dur = data.metrics.http_req_duration?.values || {};
  const failed = data.metrics.http_req_failed?.values || {};
  const total5xx = data.metrics.errores_http_5xx?.values?.count || 0;

  // Resumen por escalon
  const porEscalon = ventanasEscalones.map((w) => {
    const rCount = data.metrics[`esc_reqs_vus_${w.vus}`]?.values?.count || 0;
    const eCount = data.metrics[`esc_errs_vus_${w.vus}`]?.values?.count || 0;
    const e5xx = data.metrics[`esc_5xx_vus_${w.vus}`]?.values?.count || 0;
    const lat = data.metrics[`esc_lat_vus_${w.vus}`]?.values || {};
    const tps = w.duracionSeg > 0 ? rCount / w.duracionSeg : 0;
    const errPct = rCount > 0 ? (eCount / rCount) * 100 : 0;

    return {
      vus: w.vus,
      duracion_seg: w.duracionSeg,
      requests: rCount,
      tps: Number(tps.toFixed(2)),
      latencia_avg_ms: Number((lat.avg || 0).toFixed(2)),
      latencia_p95_ms: Number((lat['p(95)'] || 0).toFixed(2)),
      latencia_p99_ms: Number((lat['p(99)'] || 0).toFixed(2)),
      errores_totales: eCount,
      errores_5xx: e5xx,
      tasa_error_pct: Number(errPct.toFixed(2)),
    };
  });

  // Detectar punto de quiebre (primer escalon con error > 1%, 5xx > 0, o p95 > 1000 ms)
  const quiebre = porEscalon.find(
    (e) => e.errores_5xx > 0 || e.tasa_error_pct > 1.0 || e.latencia_p95_ms > 1000
  );

  // Resumen por endpoint
  const epDefs = [
    { key: 'post_transacciones', nombre: 'POST /api/transacciones', pref: 'ep_post_tx' },
    { key: 'get_auditorias', nombre: 'GET /api/auditorias', pref: 'ep_get_aud' },
    { key: 'get_transacciones_bds', nombre: 'GET /api/transacciones-bds', pref: 'ep_get_bds' },
    { key: 'get_monitor_salud', nombre: 'GET /api/monitor/salud', pref: 'ep_get_salud' },
  ];

  const porEndpoint = epDefs.map((ep) => {
    const rCount = data.metrics[`${ep.pref}_reqs`]?.values?.count || 0;
    const eCount = data.metrics[`${ep.pref}_errs`]?.values?.count || 0;
    const lat = data.metrics[`${ep.pref}_lat`]?.values || {};
    return {
      endpoint: ep.nombre,
      requests: rCount,
      errores: eCount,
      tasa_error_pct: rCount > 0 ? Number(((eCount / rCount) * 100).toFixed(2)) : 0,
      latencia_avg_ms: Number((lat.avg || 0).toFixed(2)),
      latencia_p95_ms: Number((lat['p(95)'] || 0).toFixed(2)),
      latencia_p99_ms: Number((lat['p(99)'] || 0).toFixed(2)),
    };
  });

  // Distribucion entre replicas
  const distribucion = {
    modulo_a: resumirDistribucion(data, 'modulo_a', NODOS_A),
    modulo_b: resumirDistribucion(data, 'modulo_b', NODOS_B),
    modulo_c: resumirDistribucion(data, 'modulo_c', NODOS_C),
  };

  const resumen = {
    escenario: ESCENARIO,
    timestamp_utc: new Date().toISOString(),
    escalones_vus: ESCALONES,
    duracion_segundos: Number(duracionSeg.toFixed(2)),
    total_requests: reqs.count || 0,
    requests_fallidas: failed.passes || 0,
    errores_5xx: total5xx,
    tps_promedio: Number((reqs.rate || 0).toFixed(2)),
    latencia_avg_ms: Number((dur.avg || 0).toFixed(2)),
    latencia_p95_ms: Number((dur['p(95)'] || 0).toFixed(2)),
    latencia_p99_ms: Number((dur['p(99)'] || 0).toFixed(2)),
    latencia_max_ms: Number((dur.max || 0).toFixed(2)),
    tasa_error_pct: Number(((failed.rate || 0) * 100).toFixed(2)),
    punto_de_quiebre: quiebre
      ? {
          detectado: true,
          vus: quiebre.vus,
          motivo:
            quiebre.errores_5xx > 0
              ? `Aparicion de ${quiebre.errores_5xx} errores 5xx/timeout`
              : quiebre.tasa_error_pct > 1.0
              ? `Tasa de error supero 1% (${quiebre.tasa_error_pct}%)`
              : `Latencia p95 supero 1000 ms (${quiebre.latencia_p95_ms} ms)`,
        }
      : {
          detectado: false,
          vus: null,
          motivo: `El sistema soporto hasta ${ESCALONES[ESCALONES.length - 1]} VUs sin superar umbrales de quiebre (p95 <= 1000 ms, error <= 1%).`,
        },
    por_escalon: porEscalon,
    por_endpoint: porEndpoint,
    distribucion_replicas: distribucion,
  };

  const lineas = [
    '',
    '============================================================================',
    `  PRUEBA DE SOBRECARGA ESCALONADA — ${ESCENARIO}`,
    '============================================================================',
    `  Duracion total     : ${resumen.duracion_segundos} s | Escalones: ${ESCALONES.join(' -> ')} VUs`,
    `  Total peticiones   : ${resumen.total_requests} (Fallidas: ${resumen.requests_fallidas} | 5xx/Timeout: ${resumen.errores_5xx})`,
    `  TPS Promedio       : ${resumen.tps_promedio} req/s`,
    `  Latencia Global    : avg=${resumen.latencia_avg_ms} ms | p95=${resumen.latencia_p95_ms} ms | p99=${resumen.latencia_p99_ms} ms`,
    `  Punto de Quiebre   : ${resumen.punto_de_quiebre.detectado ? `${resumen.punto_de_quiebre.vus} VUs (${resumen.punto_de_quiebre.motivo})` : resumen.punto_de_quiebre.motivo}`,
    '----------------------------------------------------------------------------',
    '  ESCALON   |  REQS |   TPS  |  AVG(ms) |  P95(ms) |  P99(ms) | ERR% | 5xx',
    ...porEscalon.map(
      (e) =>
        `  ${String(e.vus).padStart(4)} VUs  | ${String(e.requests).padStart(5)} | ${String(e.tps).padStart(6)} | ${String(e.latencia_avg_ms).padStart(8)} | ${String(e.latencia_p95_ms).padStart(8)} | ${String(e.latencia_p99_ms).padStart(8)} | ${String(e.tasa_error_pct).padStart(4)}% | ${e.errores_5xx}`
    ),
    '----------------------------------------------------------------------------',
    '  DISTRIBUCION ENTRE REPLICAS (X-Node-Id):',
  ];

  for (const [mod, info] of Object.entries(distribucion)) {
    const detalle = info.replicas.map((r) => `${r.replica} [${r.node_id}]: ${r.requests} (${r.porcentaje}%)`).join(' | ');
    lineas.push(`  ${mod.padEnd(10)} -> ${detalle || 'Sin datos'}`);
  }

  lineas.push('============================================================================', '');

  return {
    stdout: lineas.join('\n'),
    [`/resultados/${ESCENARIO}_summary.json`]: JSON.stringify(resumen, null, 2),
  };
}
