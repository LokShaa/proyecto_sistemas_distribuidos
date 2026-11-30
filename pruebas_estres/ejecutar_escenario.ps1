param(
    [Parameter(Mandatory = $true)]
    [ValidateSet("0", "1", "2", "3", "4", "5", "6", "7")]
    [string]$Escenario,

    [int]$VUs = 15,
    [int]$SegundoFalla = 30
)

$ErrorActionPreference = "Stop"

# Asegurar ejecucion desde la raiz del repositorio
$RootDir = Split-Path -Parent $PSScriptRoot
Set-Location $RootDir

$ResultsDir = Join-Path $PSScriptRoot "resultados"
if (-not (Test-Path $ResultsDir)) {
    New-Item -ItemType Directory -Path $ResultsDir | Out-Null
}

$ComposeArgs = @("-f", "docker-compose.yml", "-f", "pruebas_estres/docker-compose.observabilidad.yml")

$EscenarioMeta = @{
    "0"  = @{ Id = "escenario_0_linea_base";       Nombre = "Escenario 0: Linea Base";                  Falla = "Operacion normal (sin fallos)" }
    "1"  = @{ Id = "escenario_1_caida_modulo_b";   Nombre = "Escenario 1: Caida de Nodo App (Mod B)";   Falla = "Terminacion abrupta de 1 replica de modulo-b (docker kill)" }
    "2"  = @{ Id = "escenario_2_fallo_bd_primaria";Nombre = "Escenario 2: Fallo de Nodo Primario BD";   Falla = "Desconexion abrupta de bd-relacional (failover a backup)" }
    "3"  = @{ Id = "escenario_3_latencia_300ms";   Nombre = "Escenario 3: Latencia de Red (+300 ms)";   Falla = "Inyeccion de +300 ms (+/-30 ms jitter) via Toxiproxy A->B" }
    "4"  = @{ Id = "escenario_4_particion_red";    Nombre = "Escenario 4: Particion Total de Red A->B"; Falla = "Corte total de conectividad TCP (15 s) via Toxiproxy A->B" }
    "5"  = @{ Id = "escenario_5_caida_modulo_a";   Nombre = "Escenario 5: Caida de Nodo Gateway (Mod A)"; Falla = "Terminacion abrupta de 1 replica de modulo-a (docker kill)" }
    "6"  = @{ Id = "escenario_6_caida_modulo_c";   Nombre = "Escenario 6: Caida 1 Replica Auditoria";   Falla = "Terminacion abrupta de 1 replica de modulo-c (docker kill)" }
    "7" = @{ Id = "escenario_7_caida_total_c";   Nombre = "Escenario 7: Caida Total Modulo C";       Falla = "Detencion de las 2 replicas de modulo-c (aislamiento de fallo)" }
}

$Meta = $EscenarioMeta[$Escenario]
$EscenarioId = $Meta.Id

Write-Host ""
Write-Host "====================================================================" -ForegroundColor Cyan
Write-Host "  EJECUTANDO: $($Meta.Nombre)" -ForegroundColor Cyan
Write-Host "  Falla     : $($Meta.Falla)" -ForegroundColor Yellow
Write-Host "  Perfil    : $VUs VUs | Rampa 15s -> Carga 60s -> Enfriamiento 15s" -ForegroundColor Gray
Write-Host "  Grafana   : http://localhost:3000" -ForegroundColor Green
Write-Host "====================================================================" -ForegroundColor Cyan
Write-Host ""

function Clear-AllToxics {
    foreach ($proxy in @("modulo_b", "modulo_c")) {
        try {
            $body = @{ enabled = $true } | ConvertTo-Json
            Invoke-RestMethod -Method Post -Uri "http://localhost:8474/proxies/$proxy" -ContentType "application/json" -UserAgent "toxiproxy-cli" -Body $body -TimeoutSec 3 | Out-Null
            $toxics = Invoke-RestMethod -Method Get -Uri "http://localhost:8474/proxies/$proxy/toxics" -UserAgent "toxiproxy-cli" -TimeoutSec 3
            foreach ($t in $toxics) {
                Invoke-RestMethod -Method Delete -Uri "http://localhost:8474/proxies/$proxy/toxics/$($t.name)" -UserAgent "toxiproxy-cli" -TimeoutSec 3 | Out-Null
            }
        } catch {
            # Toxiproxy puede no tener toxics activos
        }
    }
}

function Send-ProbeTransaction {
    param([string]$Tag)
    $payload = @{
        cuenta_origen  = "PROBE-RTO"
        cuenta_destino = "COMERCIO-SNEAKERSTORE"
        monto          = 59990
        moneda         = "CLP"
        descripcion    = "Sonda RTO/RPO ($Tag)"
    } | ConvertTo-Json -Compress

    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    try {
        $resp = Invoke-WebRequest -Method Post -Uri "http://localhost/api/transacciones" `
            -ContentType "application/json" -Body $payload -TimeoutSec 8 -UseBasicParsing
        $sw.Stop()
        $txId = $null
        try {
            $parsed = $resp.Content | ConvertFrom-Json
            $txId = $parsed.transaccion.id
        } catch {}
        return @{ Ok = ($resp.StatusCode -eq 201); Status = [int]$resp.StatusCode; Ms = $sw.ElapsedMilliseconds; TxId = $txId }
    } catch {
        $sw.Stop()
        $status = 0
        if ($_.Exception.Response -and $_.Exception.Response.StatusCode) {
            $status = [int]$_.Exception.Response.StatusCode
        }
        return @{ Ok = $false; Status = $status; Ms = $sw.ElapsedMilliseconds; TxId = $null }
    }
}

# Limpiar cualquier toxic residual antes de comenzar
Clear-AllToxics

# Verificar que el stack base + observabilidad responda
Write-Host "[1/4] Verificando disponibilidad inicial en http://localhost/api/transacciones..." -ForegroundColor Gray
$preCheck = Send-ProbeTransaction -Tag "precheck-$EscenarioId"
if (-not $preCheck.Ok) {
    Write-Host "ERROR: El sistema no respondio HTTP 201 en el chequeo previo (HTTP $($preCheck.Status))." -ForegroundColor Red
    Write-Host "Asegurate de haber levantado el stack con:" -ForegroundColor Yellow
    Write-Host "  docker compose -f docker-compose.yml -f pruebas_estres/docker-compose.observabilidad.yml up -d" -ForegroundColor White
    exit 1
}
Write-Host "      OK (HTTP 201 en $($preCheck.Ms) ms). Iniciando k6..." -ForegroundColor Green

# Lanzar k6 en segundo plano (envia metricas en vivo a Prometheus -> Grafana)
$K6Job = Start-Job -ScriptBlock {
    param($WorkDir, $ArgsCompose, $EscId, $VusCount)
    Set-Location $WorkDir
    & docker compose @ArgsCompose run --rm `
        -e "ESCENARIO=$EscId" `
        -e "VUS=$VusCount" `
        k6 run -o experimental-prometheus-rw /scripts/carga.js 2>&1
} -ArgumentList $RootDir, $ComposeArgs, $EscenarioId, $VUs

$KilledContainers = @()
$RtoTexto = "N/A"
$RpoTexto = "N/A"
$ConfirmadosSonda = New-Object System.Collections.Generic.List[string]
$InicioPrueba = Get-Date

try {
    if ($Escenario -eq "0") {
        Write-Host "[2/4] Escenario 0 (Linea Base): ejecutando 90 segundos sin inyeccion de fallos..." -ForegroundColor Green
        Write-Host "      Observa las graficas en vivo en http://localhost:3000" -ForegroundColor Cyan
    } else {
        Write-Host "[2/4] Esperando $SegundoFalla segundos de carga estable antes de inyectar la falla..." -ForegroundColor Gray

        # Si es Escenario 2, registramos transacciones sonda previas para validar RPO real
        if ($Escenario -eq "2") {
            while (((Get-Date) - $InicioPrueba).TotalSeconds -lt $SegundoFalla) {
                $p = Send-ProbeTransaction -Tag "pre-failover"
                if ($p.Ok -and $p.TxId) { $ConfirmadosSonda.Add($p.TxId) }
                Start-Sleep -Milliseconds 1000
            }
        } else {
            Start-Sleep -Seconds $SegundoFalla
        }

        $MomentoFalla = Get-Date
        Write-Host "[3/4] INYECTANDO FALLA en t=$([Math]::Round(($MomentoFalla - $InicioPrueba).TotalSeconds, 1))s -> $($Meta.Falla)" -ForegroundColor Red

        switch ($Escenario) {
            "1" {
                $target = docker ps --filter "label=com.docker.compose.service=modulo-b" --format "{{.Names}}" | Select-Object -First 1
                if (-not $target) { throw "No se encontro contenedor activo de modulo-b" }
                Write-Host "      Ejecutando: docker kill $target" -ForegroundColor Yellow
                docker kill $target | Out-Null
                $KilledContainers += $target
            }
            "2" {
                Write-Host "      Ejecutando: docker stop -t 1 bd-relacional (dispara failover a bd-relacional-backup)" -ForegroundColor Yellow
                docker stop -t 1 bd-relacional | Out-Null
            }
            "3" {
                Write-Host "      Inyectando +300 ms (+/-30 ms jitter) en Toxiproxy (modulo_b) durante 35 segundos..." -ForegroundColor Yellow
                $toxic = @{
                    name       = "latencia_300ms"
                    type       = "latency"
                    stream     = "downstream"
                    toxicity   = 1.0
                    attributes = @{ latency = 300; jitter = 30 }
                } | ConvertTo-Json -Depth 4
                Invoke-RestMethod -Method Post -Uri "http://localhost:8474/proxies/modulo_b/toxics" -ContentType "application/json" -UserAgent "toxiproxy-cli" -Body $toxic | Out-Null
            }
            "4" {
                Write-Host "      Deshabilitando proxy modulo_b en Toxiproxy (particion total de red por 15 s)..." -ForegroundColor Yellow
                $disable = @{ enabled = $false } | ConvertTo-Json
                Invoke-RestMethod -Method Post -Uri "http://localhost:8474/proxies/modulo_b" -ContentType "application/json" -UserAgent "toxiproxy-cli" -Body $disable | Out-Null
            }
            "5" {
                $target = docker ps --filter "label=com.docker.compose.service=modulo-a" --format "{{.Names}}" | Select-Object -First 1
                if (-not $target) { throw "No se encontro contenedor activo de modulo-a" }
                Write-Host "      Ejecutando: docker kill $target" -ForegroundColor Yellow
                docker kill $target | Out-Null
                $KilledContainers += $target
            }
            "6" {
                $target = docker ps --filter "label=com.docker.compose.service=modulo-c" --format "{{.Names}}" | Select-Object -First 1
                if (-not $target) { throw "No se encontro contenedor activo de modulo-c" }
                Write-Host "      Ejecutando: docker kill $target" -ForegroundColor Yellow
                docker kill $target | Out-Null
                $KilledContainers += $target
            }
            "7" {
                $targets = @(docker ps --filter "label=com.docker.compose.service=modulo-c" --format "{{.Names}}")
                foreach ($t in $targets) {
                    Write-Host "      Ejecutando: docker kill $t" -ForegroundColor Yellow
                    docker kill $t | Out-Null
                    $KilledContainers += $t
                }
            }
        }

        # Sonda en vivo para medir el RTO real (tiempo hasta volver a 2 respuestas 201 consecutivas)
        $huboError = $false
        $primerError = $null
        $consecutivosOk = 0
        $recuperadoEn = $null
        $restauroRed = $false
        $latenciasDegradadas = New-Object System.Collections.Generic.List[double]

        while ($K6Job.State -eq "Running") {
            $elapsedDesdeFalla = ((Get-Date) - $MomentoFalla).TotalSeconds

            # Restaurar red en Escenario 3 (a los 35s) o Escenario 4 (a los 15s)
            if ($Escenario -eq "3" -and -not $restauroRed -and $elapsedDesdeFalla -ge 35) {
                Write-Host "      Removiendo toxic de +300 ms en Toxiproxy..." -ForegroundColor Green
                Clear-AllToxics
                $restauroRed = $true
            }
            if ($Escenario -eq "4" -and -not $restauroRed -and $elapsedDesdeFalla -ge 15) {
                Write-Host "      Restaurando enlace de red A->B en Toxiproxy..." -ForegroundColor Green
                Clear-AllToxics
                $restauroRed = $true
                $MomentoRecuperacionRed = Get-Date
            }

            $sonda = Send-ProbeTransaction -Tag "caos-$EscenarioId"
            if ($sonda.Ok) {
                if ($sonda.TxId) { $ConfirmadosSonda.Add($sonda.TxId) }
                if ($Escenario -eq "3" -and -not $restauroRed) {
                    $latenciasDegradadas.Add($sonda.Ms)
                }
                if ($huboError -and -not $recuperadoEn) {
                    $consecutivosOk++
                    if ($consecutivosOk -ge 2) {
                        $recuperadoEn = Get-Date
                        $rtoSeg = [Math]::Round(($recuperadoEn - $MomentoFalla).TotalSeconds, 2)
                        $RtoTexto = "$rtoSeg s"
                        Write-Host "      RECUPERACION DETECTADA! RTO medido: $RtoTexto (HTTP 201 estable)" -ForegroundColor Green
                    }
                }
            } else {
                $consecutivosOk = 0
                if (-not $huboError) {
                    $huboError = $true
                    $primerError = Get-Date
                    Write-Host "      Falla observada en sonda (HTTP $($sonda.Status) en $($sonda.Ms) ms)..." -ForegroundColor Magenta
                }
            }

            Start-Sleep -Milliseconds 500
        }

        if (-not $huboError) {
            if ($Escenario -eq "3") {
                $RtoTexto = "0.0 s (sin corte; degradacion controlada)"
            } elseif ($Escenario -eq "7") {
                $RtoTexto = "0.0 s (fallo aislado en C; ventas OK)"
            } else {
                $RtoTexto = "< 0.5 s (conmutacion transparente)"
            }
        } elseif (-not $recuperadoEn) {
            $RtoTexto = "No recupero en ventana"
        }
    }

    Write-Host "[4/4] Esperando cierre y resumen final de k6..." -ForegroundColor Gray
    $k6Output = Receive-Job -Job $K6Job -Wait
    $k6Output | ForEach-Object { Write-Host $_ }
}
finally {
    Remove-Job -Job $K6Job -Force -ErrorAction SilentlyContinue
    Clear-AllToxics

    # Restaurar contenedores de aplicacion matados para dejar el cluster sano
    if ($KilledContainers.Count -gt 0) {
        Write-Host ""
        Write-Host "Restaurando replicas detenidas para dejar el cluster listo..." -ForegroundColor Cyan
        foreach ($c in $KilledContainers) {
            docker start $c | Out-Null
            Write-Host "  -> Iniciado: $c" -ForegroundColor Green
        }
    }
}

# Calcular RPO real en Escenario 2 consultando bd-relacional-backup
if ($Escenario -eq "2" -and $ConfirmadosSonda.Count -gt 0) {
    $idsSql = ($ConfirmadosSonda | Select-Object -Unique | ForEach-Object { "'$_'" }) -join ","
    try {
        $presentes = (docker exec bd-relacional-backup psql -U postgres -d negocio_db -t -A -c "SELECT count(*) FROM transacciones WHERE id IN ($idsSql);").Trim()
        $totalSonda = ($ConfirmadosSonda | Select-Object -Unique).Count
        $perdidas = $totalSonda - [int]$presentes
        $RpoTexto = "$perdidas perdidas de $totalSonda confirmadas (RPO = $(if ($perdidas -eq 0) {'0 transacciones'} else {"$perdidas tx"}))"
        Write-Host ""
        Write-Host "VERIFICACION RPO (bd-relacional-backup): $RpoTexto" -ForegroundColor Green
    } catch {
        $RpoTexto = "Error consultando RPO en bd-relacional-backup"
    }
}

# Leer resumen generado por k6 y agregar fila a tabla comparativa
$SummaryFile = Join-Path $ResultsDir "${EscenarioId}_summary.json"
if (Test-Path $SummaryFile) {
    $s = Get-Content $SummaryFile -Raw | ConvertFrom-Json

    $CsvPath = Join-Path $ResultsDir "tabla_resultados.csv"
    $rowObj = [PSCustomObject]@{
        Fecha_UTC         = $s.timestamp_utc
        Escenario         = $Meta.Nombre
        Falla_Inyectada   = $Meta.Falla
        TPS_Promedio      = $s.tps_promedio
        Latencia_p95_ms   = $s.latencia_p95_ms
        Latencia_p99_ms   = $s.latencia_p99_ms
        Tasa_Error_Pct    = "$($s.tasa_error_pct)%"
        RTO               = $RtoTexto
        RPO               = $RpoTexto
    }
    $rowObj | Export-Csv -Path $CsvPath -Append -NoTypeInformation -Encoding UTF8

    $MdPath = Join-Path $ResultsDir "tabla_resultados.md"
    if (-not (Test-Path $MdPath)) {
        "| Escenario Ejecutado | Estado / Falla Inyectada | TPS Promedio | Latencia p95 (ms) | Latencia p99 (ms) | Tasa de Error (%) | Tiempo de Conmutación (RTO) |" | Out-File -FilePath $MdPath -Encoding UTF8
        "| :--- | :--- | :---: | :---: | :---: | :---: | :---: |" | Out-File -FilePath $MdPath -Append -Encoding UTF8
    }
    "| $($Meta.Nombre) | $($Meta.Falla) | $($s.tps_promedio) | $($s.latencia_p95_ms) | $($s.latencia_p99_ms) | $($s.tasa_error_pct)% | $RtoTexto |" | Out-File -FilePath $MdPath -Append -Encoding UTF8

    Write-Host ""
    Write-Host "====================================================================" -ForegroundColor Green
    Write-Host "  FILA LISTA PARA TU INFORME (Seccion 3.2):" -ForegroundColor Green
    Write-Host "  | $($Meta.Nombre) | $($Meta.Falla) | $($s.tps_promedio) | $($s.latencia_p95_ms) | $($s.latencia_p99_ms) | $($s.tasa_error_pct)% | $RtoTexto |" -ForegroundColor White
    Write-Host "  Guardado en: pruebas_estres/resultados/tabla_resultados.md" -ForegroundColor Gray
    Write-Host "  Grafana    : http://localhost:3000  (filtra Escenario = $EscenarioId)" -ForegroundColor Cyan
    Write-Host "====================================================================" -ForegroundColor Green
}

if ($Escenario -eq "2") {
    Write-Host ""
    Write-Host "NOTA IMPORTANTE TRAS ESCENARIO 2:" -ForegroundColor Yellow
    Write-Host "  bd-relacional-backup fue promovida a PRIMARIA." -ForegroundColor Yellow
    Write-Host "  Si quieres volver a levantar bd-relacional como replica:" -ForegroundColor White
    Write-Host "    docker start bd-relacional" -ForegroundColor Cyan
    Write-Host "  O si quieres resetear las BDs desde cero antes de repetir Escenario 2:" -ForegroundColor White
    Write-Host "    docker compose -f docker-compose.yml -f pruebas_estres/docker-compose.observabilidad.yml down -v" -ForegroundColor Cyan
    Write-Host "    docker compose -f docker-compose.yml -f pruebas_estres/docker-compose.observabilidad.yml up -d" -ForegroundColor Cyan
}
