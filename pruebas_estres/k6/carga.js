import http from 'k6/http';
import { check, sleep } from 'k6';

const ESCENARIO = __ENV.ESCENARIO || 'escenario_0_linea_base';
const TARGET_URL = __ENV.TARGET_URL || 'http://nginx-publico/api/transacciones';
const VUS = parseInt(__ENV.VUS || '15', 10);
const RAMP_UP = __ENV.RAMP_UP || '15s';
const HOLD = __ENV.HOLD || '60s';
const RAMP_DOWN = __ENV.RAMP_DOWN || '15s';
const THINK_TIME = parseFloat(__ENV.THINK_TIME || '0.4');

export const options = {
  tags: {
    escenario: ESCENARIO,
  },
  stages: [
    { duration: RAMP_UP, target: VUS },
    { duration: HOLD, target: VUS },
    { duration: RAMP_DOWN, target: 0 },
  ],
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

const PRODUCTOS = [
  { nombre: 'Nike Air Max 90', precio: 89990 },
  { nombre: 'Adidas Ultraboost', precio: 119990 },
  { nombre: 'Puma Suede Classic', precio: 59990 },
];

export default function () {
  const prod = PRODUCTOS[(__VU + __ITER) % PRODUCTOS.length];
  const talla = 40 + ((__VU + __ITER) % 4);

  const payload = JSON.stringify({
    cuenta_origen: `CLI-K6-VU${__VU}`,
    cuenta_destino: 'COMERCIO-SNEAKERSTORE',
    monto: prod.precio,
    moneda: 'CLP',
    descripcion: `Carga ${ESCENARIO} VU${__VU}#${__ITER}: ${prod.nombre} (EU ${talla})`,
  });

  const params = {
    headers: { 'Content-Type': 'application/json' },
    timeout: '10s',
    tags: { escenario: ESCENARIO },
  };

  const res = http.post(TARGET_URL, payload, params);

  check(res, {
    'HTTP 201 Created': (r) => r.status === 201,
  });

  if (THINK_TIME > 0) {
    sleep(THINK_TIME);
  }
}

export function handleSummary(data) {
  const duracionSeg = (data.state?.testRunDurationMs || 0) / 1000;
  const reqs = data.metrics.http_reqs?.values || {};
  const dur = data.metrics.http_req_duration?.values || {};
  const failed = data.metrics.http_req_failed?.values || {};

  const totalReqs = reqs.count || 0;
  const tpsPromedio = reqs.rate || (duracionSeg > 0 ? totalReqs / duracionSeg : 0);
  const p95Ms = dur['p(95)'] || 0;
  const p99Ms = dur['p(99)'] || 0;
  const avgMs = dur.avg || 0;
  const maxMs = dur.max || 0;
  const errorRatePct = (failed.rate || 0) * 100;
  const failedCount = failed.passes || 0;

  const resumen = {
    escenario: ESCENARIO,
    timestamp_utc: new Date().toISOString(),
    vus_objetivo: VUS,
    duracion_segundos: Number(duracionSeg.toFixed(2)),
    total_requests: totalReqs,
    requests_fallidas: failedCount,
    tps_promedio: Number(tpsPromedio.toFixed(2)),
    latencia_avg_ms: Number(avgMs.toFixed(2)),
    latencia_p95_ms: Number(p95Ms.toFixed(2)),
    latencia_p99_ms: Number(p99Ms.toFixed(2)),
    latencia_max_ms: Number(maxMs.toFixed(2)),
    tasa_error_pct: Number(errorRatePct.toFixed(2)),
  };

  const texto = [
    '',
    '====================================================================',
    `  RESUMEN K6 — ${ESCENARIO}`,
    '====================================================================',
    `  Duracion total     : ${resumen.duracion_segundos} s (VUs: ${VUS})`,
    `  Total peticiones   : ${resumen.total_requests} (Fallidas: ${resumen.requests_fallidas})`,
    `  TPS Promedio       : ${resumen.tps_promedio} req/s`,
    `  Latencia Promedio  : ${resumen.latencia_avg_ms} ms`,
    `  Latencia p95       : ${resumen.latencia_p95_ms} ms`,
    `  Latencia p99       : ${resumen.latencia_p99_ms} ms`,
    `  Latencia Max       : ${resumen.latencia_max_ms} ms`,
    `  Tasa de Error      : ${resumen.tasa_error_pct}%`,
    '====================================================================',
    '',
  ].join('\n');

  return {
    stdout: texto,
    [`/resultados/${ESCENARIO}_summary.json`]: JSON.stringify(resumen, null, 2),
  };
}
