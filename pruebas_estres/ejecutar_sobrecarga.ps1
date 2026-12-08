param(
    [string]$Escalones = "10,25,50,80,100",
    [int]$RampaSeg = 5,
    [int]$HoldSeg = 25,
    [double]$ThinkTime = 0.25,
    [int]$IntervaloStatsSeg = 3
)

$ErrorActionPreference = "Stop"

# Asegurar ejecucion desde la raiz del repositorio
$RootDir = Split-Path -Parent $PSScriptRoot
Set-Location $RootDir

$ResultsDir = Join-Path $PSScriptRoot "resultados"
if (-not (Test-Path $ResultsDir)) {
    New-Item -ItemType Directory -Path $ResultsDir | Out-Null
}

$EscenarioId = "sobrecarga_punto_quiebre"
$ComposeArgs = @("-f", "docker-compose.yml", "-f", "pruebas_estres/docker-compose.observabilidad.yml")
$EscalonesArr = $Escalones.Split(",") | ForEach-Object { [int]$_.Trim() }
$DuracionPorEscalon = $RampaSeg + $HoldSeg
$DuracionEstimada = ($EscalonesArr.Count * $DuracionPorEscalon) + 10

function Parse-DoubleInvariant {
    param([string]$Text)
    $clean = ($Text -replace '[^0-9\.,-]', '').Replace(',', '.')
    $val = 0.0
    [void][double]::TryParse($clean, [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$val)
    return $val
}

function Convert-MemToMiB {
    param([string]$MemUsageRaw)
    # Formato esperado: "45.2MiB / 7.77GiB" -> toma la primera parte
    $usedPart = ($MemUsageRaw -split '/')[0].Trim()
    $num = Parse-DoubleInvariant $usedPart
    if ($usedPart -match 'GiB|GB') { return [Math]::Round($num * 1024, 2) }
    if ($usedPart -match 'MiB|MB') { return [Math]::Round($num, 2) }
    if ($usedPart -match 'KiB|KB') { return [Math]::Round($num / 1024, 2) }
    return [Math]::Round($num / (1024 * 1024), 4)
}

function Get-ServiceReplicas {
    param([string]$ServiceName)
    $lines = @(docker ps --filter "label=com.docker.compose.service=$ServiceName" --format "{{.ID}}|{{.Names}}")
    $result = @()
    foreach ($line in $lines) {
        if (-not [string]::IsNullOrWhiteSpace($line)) {
            $parts = $line.Split("|")
            $result += [PSCustomObject]@{
                Id   = $parts[0].Trim()
                Name = $parts[1].Trim()
            }
        }
    }
    return @($result | Sort-Object Name)
}

Write-Host ""
Write-Host "====================================================================" -ForegroundColor Cyan
Write-Host "  PRUEBA DE SOBRECARGA ESCALONADA + CPU/RAM + BALANCEO DE REPLICAS" -ForegroundColor Cyan
Write-Host "  Escalones : $($EscalonesArr -join ' -> ') VUs ($RampaSeg`s rampa + $HoldSeg`s meseta c/u)" -ForegroundColor Yellow
Write-Host "  Duracion  : ~$DuracionEstimada segundos | Muestreo docker stats cada $IntervaloStatsSeg`s" -ForegroundColor Gray
Write-Host "====================================================================" -ForegroundColor Cyan
Write-Host ""

# 1. Pre-check de disponibilidad
Write-Host "[1/4] Verificando disponibilidad en http://localhost/api/monitor/salud..." -ForegroundColor Gray
try {
    $saludResp = Invoke-WebRequest -Method Get -Uri "http://localhost/api/monitor/salud" -TimeoutSec 8 -UseBasicParsing
    if ($saludResp.StatusCode -ne 200) {
        throw "HTTP $($saludResp.StatusCode)"
    }
} catch {
    Write-Host "ERROR: El sistema no respondio en http://localhost/api/monitor/salud ($($_.Exception.Message))." -ForegroundColor Red
    Write-Host "Levanta el stack antes de ejecutar la prueba:" -ForegroundColor Yellow
    Write-Host "  docker compose -f docker-compose.yml -f pruebas_estres/docker-compose.observabilidad.yml up -d" -ForegroundColor White
    exit 1
}

# Descubrir replicas activas de A, B y C para mapear X-Node-Id
$RepA = Get-ServiceReplicas -ServiceName "modulo-a"
$RepB = Get-ServiceReplicas -ServiceName "modulo-b"
$RepC = Get-ServiceReplicas -ServiceName "modulo-c"

$NodeNameMap = @{}
foreach ($r in ($RepA + $RepB + $RepC)) { $NodeNameMap[$r.Id] = $r.Name }

$NodosAEnv = ($RepA | ForEach-Object { $_.Id }) -join ","
$NodosBEnv = ($RepB | ForEach-Object { $_.Id }) -join ","
$NodosCEnv = ($RepC | ForEach-Object { $_.Id }) -join ","

Write-Host "      Replicas detectadas:" -ForegroundColor Green
Write-Host "        modulo-a ($($RepA.Count)): $(($RepA | ForEach-Object { "$($_.Name) [$($_.Id)]" }) -join ', ')" -ForegroundColor Gray
Write-Host "        modulo-b ($($RepB.Count)): $(($RepB | ForEach-Object { "$($_.Name) [$($_.Id)]" }) -join ', ')" -ForegroundColor Gray
Write-Host "        modulo-c ($($RepC.Count)): $(($RepC | ForEach-Object { "$($_.Name) [$($_.Id)]" }) -join ', ')" -ForegroundColor Gray

# Verificar si Prometheus esta activo para enviar metricas en vivo a Grafana
$PromActivo = [bool](docker ps --filter "name=obs-prometheus" --filter "status=running" --format "{{.Names}}")
if ($PromActivo) {
    Write-Host "      Prometheus detectado: enviando metricas en vivo a http://localhost:3000" -ForegroundColor Cyan
} else {
    Write-Host "      Prometheus no esta activo: ejecutando k6 en modo local (igual genera JSON/CSV/MD)." -ForegroundColor Yellow
}

# 2. Lanzar k6 en segundo plano
Write-Host "[2/4] Iniciando prueba escalonada k6 (sobrecarga.js)..." -ForegroundColor Gray
$K6Job = Start-Job -ScriptBlock {
    param($WorkDir, $ArgsCompose, $EscId, $EscStr, $Ramp, $Hold, $Think, $NA, $NB, $NC, $UseProm)
    Set-Location $WorkDir
    $k6Cmd = @("compose") + $ArgsCompose + @(
        "run", "--rm", "--no-deps",
        "-e", "ESCENARIO=$EscId",
        "-e", "ESCALONES=$EscStr",
        "-e", "RAMPA_SEG=$Ramp",
        "-e", "HOLD_SEG=$Hold",
        "-e", "THINK_TIME=$Think",
        "-e", "NODOS_A=$NA",
        "-e", "NODOS_B=$NB",
        "-e", "NODOS_C=$NC",
        "k6", "run"
    )
    if ($UseProm) {
        $k6Cmd += @("-o", "experimental-prometheus-rw")
    }
    $k6Cmd += "/scripts/sobrecarga.js"
    & docker @k6Cmd 2>&1
} -ArgumentList $RootDir, $ComposeArgs, $EscenarioId, $Escalones, $RampaSeg, $HoldSeg, $ThinkTime, $NodosAEnv, $NodosBEnv, $NodosCEnv, $PromActivo

# 3. Capturar docker stats (CPU y RAM) mientras k6 corre
Write-Host "[3/4] Capturando CPU y RAM por contenedor (docker stats) durante la prueba..." -ForegroundColor Gray
$StatsSamples = New-Object System.Collections.Generic.List[object]
$InicioPrueba = Get-Date
$UltimoEscalonImpreso = -1

try {
    while ($K6Job.State -eq "Running") {
        $elapsed = [Math]::Round(((Get-Date) - $InicioPrueba).TotalSeconds, 1)
        $idxEscalon = [Math]::Floor($elapsed / $DuracionPorEscalon)
        $escalonActual = if ($idxEscalon -lt $EscalonesArr.Count) { $EscalonesArr[$idxEscalon] } else { 0 }

        if ($escalonActual -ne $UltimoEscalonImpreso) {
            if ($escalonActual -gt 0) {
                Write-Host "      [t=${elapsed}s] Escalon activo: $escalonActual VUs..." -ForegroundColor Cyan
            } else {
                Write-Host "      [t=${elapsed}s] Fase de enfriamiento (ramp-down a 0 VUs)..." -ForegroundColor Gray
            }
            $UltimoEscalonImpreso = $escalonActual
        }

        $rawStats = @(docker stats --no-stream --format "{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}|{{.MemPerc}}" 2>$null)
        $tsNow = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")

        foreach ($line in $rawStats) {
            if ([string]::IsNullOrWhiteSpace($line)) { continue }
            $p = $line.Split("|")
            if ($p.Count -lt 4) { continue }
            $cname = $p[0].Trim()
            # Excluir contenedores efimeros de k6 del reporte de infraestructura del sistema
            if ($cname -match "k6") { continue }

            $StatsSamples.Add([PSCustomObject]@{
                Timestamp    = $tsNow
                Segundo      = $elapsed
                Escalon_VUs  = $escalonActual
                Contenedor   = $cname
                CPU_Pct      = Parse-DoubleInvariant $p[1]
                Mem_Uso      = $p[2].Trim()
                Mem_Uso_MiB  = Convert-MemToMiB $p[2]
                Mem_Pct      = Parse-DoubleInvariant $p[3]
            })
        }

        Start-Sleep -Seconds $IntervaloStatsSeg
    }

    Write-Host "[4/4] Esperando cierre y generando reportes..." -ForegroundColor Gray
    $k6Output = Receive-Job -Job $K6Job -Wait
    $k6Output | ForEach-Object { Write-Host $_ }
}
finally {
    Remove-Job -Job $K6Job -Force -ErrorAction SilentlyContinue
}

# Guardar serie temporal completa de docker stats
$StatsCsvPath = Join-Path $ResultsDir "sobrecarga_docker_stats.csv"
if ($StatsSamples.Count -gt 0) {
    $StatsSamples | Export-Csv -Path $StatsCsvPath -NoTypeInformation -Encoding UTF8
}

# Calcular resumen agregado de CPU y RAM por contenedor
$RecursosResumen = @()
if ($StatsSamples.Count -gt 0) {
    $grupos = $StatsSamples | Group-Object Contenedor | Sort-Object Name
    foreach ($g in $grupos) {
        $cpuStats = $g.Group | Measure-Object -Property CPU_Pct -Average -Maximum
        $memMiBStats = $g.Group | Measure-Object -Property Mem_Uso_MiB -Average -Maximum
        $memPctStats = $g.Group | Measure-Object -Property Mem_Pct -Average -Maximum

        $RecursosResumen += [PSCustomObject]@{
            Contenedor           = $g.Name
            Muestras             = $g.Count
            CPU_Promedio_Pct     = [Math]::Round($cpuStats.Average, 2)
            CPU_Pico_Pct         = [Math]::Round($cpuStats.Maximum, 2)
            RAM_Promedio_MiB     = [Math]::Round($memMiBStats.Average, 2)
            RAM_Pico_MiB         = [Math]::Round($memMiBStats.Maximum, 2)
            RAM_Promedio_Pct     = [Math]::Round($memPctStats.Average, 2)
            RAM_Pico_Pct         = [Math]::Round($memPctStats.Maximum, 2)
        }
    }
    $RecursosCsvPath = Join-Path $ResultsDir "sobrecarga_recursos_resumen.csv"
    $RecursosResumen | Export-Csv -Path $RecursosCsvPath -NoTypeInformation -Encoding UTF8
}

# Generar reporte consolidado en Markdown (Seccion 4.3 y 4.4)
$SummaryFile = Join-Path $ResultsDir "${EscenarioId}_summary.json"
$MdPath = Join-Path $ResultsDir "sobrecarga_reporte.md"

if (Test-Path $SummaryFile) {
    $s = Get-Content $SummaryFile -Raw | ConvertFrom-Json

    $md = New-Object System.Collections.Generic.List[string]
    $md.Add("# Reporte de Sobrecarga, Punto de Quiebre, Recursos y Balanceo")
    $md.Add("")
    $md.Add("- **Fecha (UTC):** $($s.timestamp_utc)")
    $md.Add("- **Escalones ejecutados:** $($s.escalones_vus -join ' -> ') VUs")
    $md.Add("- **Duración total:** $($s.duracion_segundos) s")
    $md.Add("- **Total peticiones:** $($s.total_requests) (Fallidas: $($s.requests_fallidas) | Errores 5xx/Timeout: $($s.errores_5xx))")
    $md.Add("- **TPS promedio global:** $($s.tps_promedio) req/s")
    $md.Add("- **Latencia global:** avg=$($s.latencia_avg_ms) ms | p95=$($s.latencia_p95_ms) ms | p99=$($s.latencia_p99_ms) ms | max=$($s.latencia_max_ms) ms")
    $pqTexto = if ($s.punto_de_quiebre.detectado) { "$($s.punto_de_quiebre.vus) VUs - $($s.punto_de_quiebre.motivo)" } else { $s.punto_de_quiebre.motivo }
    $md.Add("- **Punto de quiebre:** $pqTexto")
    $md.Add("")

    $md.Add("## 1. Evolución por Escalón (Punto de Quiebre)")
    $md.Add("")
    $md.Add("| Escalón (VUs) | Peticiones | TPS | Latencia Prom (ms) | Latencia p95 (ms) | Latencia p99 (ms) | Tasa Error (%) | Errores 5xx |")
    $md.Add("| :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |")
    foreach ($e in $s.por_escalon) {
        $md.Add("| $($e.vus) | $($e.requests) | $($e.tps) | $($e.latencia_avg_ms) | $($e.latencia_p95_ms) | $($e.latencia_p99_ms) | $($e.tasa_error_pct)% | $($e.errores_5xx) |")
    }
    $md.Add("")

    $md.Add("## 2. Desempeño por Endpoint (Escrituras + Lecturas)")
    $md.Add("")
    $md.Add("| Endpoint | Peticiones | Errores | Tasa Error (%) | Latencia Prom (ms) | Latencia p95 (ms) | Latencia p99 (ms) |")
    $md.Add("| :--- | :---: | :---: | :---: | :---: | :---: | :---: |")
    foreach ($ep in $s.por_endpoint) {
        $md.Add("| ``$($ep.endpoint)`` | $($ep.requests) | $($ep.errores) | $($ep.tasa_error_pct)% | $($ep.latencia_avg_ms) | $($ep.latencia_p95_ms) | $($ep.latencia_p99_ms) |")
    }
    $md.Add("")

    $md.Add("## 3. Distribución de Carga entre Réplicas (``X-Node-Id``)")
    $md.Add("")
    $md.Add("| Módulo | Réplica | Contenedor | Node ID | Peticiones | Porcentaje |")
    $md.Add("| :--- | :--- | :--- | :---: | :---: | :---: |")
    foreach ($modKey in @("modulo_a", "modulo_b", "modulo_c")) {
        $distMod = $s.distribucion_replicas.$modKey
        if ($distMod -and $distMod.replicas) {
            foreach ($r in $distMod.replicas) {
                $cname = if ($NodeNameMap.ContainsKey($r.node_id)) { $NodeNameMap[$r.node_id] } else { "-" }
                $md.Add("| $modKey | $($r.replica) | ``$cname`` | ``$($r.node_id)`` | $($r.requests) | **$($r.porcentaje)%** |")
            }
        }
    }
    $md.Add("")

    $md.Add("## 4. Consumo de CPU y RAM por Contenedor (``docker stats``)")
    $md.Add("")
    $md.Add("| Contenedor | Muestras | CPU Prom (%) | CPU Pico (%) | RAM Prom (MiB) | RAM Pico (MiB) | RAM Prom (%) | RAM Pico (%) |")
    $md.Add("| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |")
    foreach ($rec in $RecursosResumen) {
        $md.Add("| ``$($rec.Contenedor)`` | $($rec.Muestras) | $($rec.CPU_Promedio_Pct)% | $($rec.CPU_Pico_Pct)% | $($rec.RAM_Promedio_MiB) | $($rec.RAM_Pico_MiB) | $($rec.RAM_Promedio_Pct)% | $($rec.RAM_Pico_Pct)% |")
    }

    $md | Out-File -FilePath $MdPath -Encoding UTF8

    Write-Host ""
    Write-Host "====================================================================" -ForegroundColor Green
    Write-Host "  REPORTES GENERADOS EN pruebas_estres/resultados/:" -ForegroundColor Green
    Write-Host "  1. sobrecarga_reporte.md            (4 tablas listas para informe)" -ForegroundColor White
    Write-Host "  2. sobrecarga_punto_quiebre_summary.json" -ForegroundColor Gray
    Write-Host "  3. sobrecarga_docker_stats.csv      (serie temporal CPU/RAM)" -ForegroundColor Gray
    Write-Host "  4. sobrecarga_recursos_resumen.csv  (promedios y picos por nodo)" -ForegroundColor Gray
    Write-Host "====================================================================" -ForegroundColor Green
}
