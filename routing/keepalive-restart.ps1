# Recreates the keepalive-proxy.js process on the given port (default :20133).
#   powershell -NoProfile -ExecutionPolicy Bypass -File keepalive-restart.ps1 -Port 20155
# Instances: 20133 = AgentRouter, 20155 = Tabi, 20156 = GoRouter, 20157 = XPeach,
#            20158 = JustWoker, 20159 = SeekAi, 20160 = TrueSOTA, 20161 = KKtoken,
#            20162 = HCNsec, 20163 = AIPM, 20164 = WisdomSatan.
#
# Normal path is the dashboard button (Health tab -> POST /__switch/api/keepalive/restart).
# This script is the fallback for when the dashboard itself is down.
#
# Was WMI Win32_Process.Create: it silently failed to start node (port stayed
# empty) and $ErrorActionPreference='SilentlyContinue' hid the reason. Now it is
# Start-Process plus a check that the port actually answers.
# ASCII only on purpose: PowerShell 5.1 reads .ps1 as ANSI and mangles UTF-8.
param([int]$Port = 20133)

$dir = $PSScriptRoot
$node = 'C:\Program Files\nodejs\node.exe'
if (-not (Test-Path $node)) { $node = (Get-Command node -ErrorAction SilentlyContinue).Source }
if (-not $node) { Write-Error 'node.exe not found'; exit 1 }
$script = Join-Path $dir 'keepalive-proxy.js'
# a6api owns a converter and a keepalive. Use its shared launcher, not a bare keepalive.
if ($Port -eq 20191) {
  $gateway = Join-Path $dir 'lib\a6api-gateway.js'
  & $node $gateway restart
  exit $LASTEXITCODE
}
$profileDir = $env:USERPROFILE

# Same env transparent-proxy.js passes when it spawns these instances.
# HEDGE_MS / MAX_ATTEMPTS / MAX_HEDGES / PRE_COMMIT_MS deliberately NOT set here:
# these four are the dashboard knobs, their source of truth is
# keepalive-config-<PORT>.json (highest priority) and the const cfg defaults in
# keepalive-proxy.js. Duplicating them in this script rotted twice already - a
# manual restart silently reset a tab to whatever numbers were frozen here.
$common = @{
  IDLE_MS = '5000'; RETRY_DELAY_MS = '1500';
  COUNT_TOKENS_FALLBACK = '1'; UPSTREAM_TIMEOUT_MS = '600000';
}
# 🪤 Дашборд, к которому ходит ротация, задаётся `DASHBOARD_URL` (иначе `SWITCHER_PORT`).
# Скрипт наследует окружение вызывающей оболочки, и 14.12.2026 keepalive :20133 поднялся
# с ЧУЖИМ портом от прежнего прогона аудита: каждая просьба о подмене аккаунта умирала
# `ECONNREFUSED 127.0.0.1:20999`, а 403 уезжал клиенту - снаружи «авторотация не работает».
# Молчаливое наследование здесь опаснее хардкода: дашборд по умолчанию слушает :8200.
if (-not $env:DASHBOARD_URL) { $env:DASHBOARD_URL = 'http://127.0.0.1:8200' }
$perPort = @{
  20133 = @{ UPSTREAM = 'https://agentrouter.org'; KEY_FILE = "$profileDir\.claude\ar-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'ar-modelmap.json'); LOCAL_EXACT_ADAPTER = '1';
             HAIKU_REMAP = '1'; HAIKU_TO_MODEL = 'gpt-5.6-sol'; HAIKU_GPT_PROXY = 'http://127.0.0.1:20132' }
  20155 = @{ UPSTREAM = 'https://tabitoken.com'; KEY_FILE = "$profileDir\.claude\tabi-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'tabi-modelmap.json') }
  20156 = @{ UPSTREAM = 'https://gorouter.app'; KEY_FILE = "$profileDir\.claude\gorouter-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'gorouter-modelmap.json') }
  20157 = @{ UPSTREAM = 'https://xpeach.codes'; KEY_FILE = "$profileDir\.claude\xpeach-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'xpeach-modelmap.json') }
  # JustWoker: UPSTREAM is the bare root - keepalive appends /v1/messages itself.
  # The /v1 base URL (JW_BASE_URL in transparent-proxy.js) is for model listing only;
  # putting it here would send /v1/v1/messages and the gateway answers 404.
  20158 = @{ UPSTREAM = 'https://api.justwoker.icu'; KEY_FILE = "$profileDir\.claude\justwoker-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'justwoker-modelmap.json') }
  # SeekAi: same trap - bare root, /v1 is for model listing only.
  20159 = @{ UPSTREAM = 'https://seekai.cc'; KEY_FILE = "$profileDir\.claude\seekai-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'seekai-modelmap.json') }
  # TrueSOTA (sub2api): bare root as well. Only claude-opus-5 / -thinking honour our
  # system prompt on this gateway, so truesota-modelmap.json is opus-only in all tiers.
  20160 = @{ UPSTREAM = 'https://true-sota.com'; KEY_FILE = "$profileDir\.claude\truesota-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'truesota-modelmap.json') }
  # KKtoken (New API): bare root here too. KK_BASE_URL in transparent-proxy.js keeps the
  # /v1 suffix for model listing only - putting it here would send /v1/v1/messages and
  # the gateway answers 404 on every request.
  20161 = @{ UPSTREAM = 'https://kktoken.cc'; KEY_FILE = "$profileDir\.claude\kktoken-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'kktoken-modelmap.json') }
  20206 = @{ UPSTREAM = 'https://api.duduplus.cv'; KEY_FILE = "$profileDir\.claude\duduplus-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'duduplus-modelmap.json') }
  # OpenPool: OpenAI-only gateway (/v1/messages -> 405). Keepalive talks to the
  # Anthropic-to-OpenAI converter on :20205, which is spawned below if absent.
  20204 = @{ UPSTREAM = 'http://127.0.0.1:20205'; KEY_FILE = "$profileDir\.claude\openpool-active-key.txt";
             SESSIONS_FILE = (Join-Path $dir 'openpool-sessions.json');
             MODELMAP_FILE = (Join-Path $dir 'openpool-modelmap.json');
             LOCAL_EXACT_ADAPTER = '1'; ABUSE_HUB_LOCAL_HOP_KEY_FILE = "$profileDir\.secrets\abuse-hub-local-hop.key";
             CUSTOM_PROVIDER_ID = 'openpool'; CUSTOM_PROVIDER_NAME = 'OpenPool';
             ROTATE_PROVIDER = 'op'; MAX_HEDGES = '0' }
  20203 = @{ UPSTREAM = 'https://hollow.kz.ci'; KEY_FILE = "$profileDir\.claude\hollow-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'hollow-modelmap.json') }
  # 🪤 Апстрим - СВОЙ КОНВЕРТЕР, а не корень площадки: JarvisAI понимает только
  # /v1/responses, а keepalive шлёт /v1/messages. Прямой форвард = 404 на каждом запросе.
  20201 = @{ UPSTREAM = 'http://127.0.0.1:20202'; KEY_FILE = "$profileDir\.claude\jarvis-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'jarvis-modelmap.json') }
  20200 = @{ UPSTREAM = 'https://api.deepseek.com'; KEY_FILE = "$profileDir\.claude\deepseek-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'deepseek-modelmap.json') }
  20199 = @{ UPSTREAM = 'https://openmo.dev'; KEY_FILE = "$profileDir\.claude\openmo-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'openmo-modelmap.json') }
  20198 = @{ UPSTREAM = 'https://nousai.site'; KEY_FILE = "$profileDir\.claude\nous-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'nous-modelmap.json') }
  20197 = @{ UPSTREAM = 'https://api.inferway.ai'; KEY_FILE = "$profileDir\.claude\inferway-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'inferway-modelmap.json') }
  # Malibu: UPSTREAM — ИНФЕРЕНС-хост `api.malibu.tech`, а не витрина `malibu.tech`.
  # Клон эталона подставил сюда `HOST` из конфига (это панель/рефка), и этот фолбэк поднимал
  # keepalive, который отвечал 404 на каждый запрос: `/v1/messages` на витрине не живёт
  # (замер 12.12.2026). Штатный спавн (`mbKeepaliveSpawn`) берёт верное значение из
  # `MB_UPSTREAM`; строка нужна, когда дашборд лежит и поднимают этим скриптом.
  20195 = @{ UPSTREAM = 'https://api.malibu.tech'; KEY_FILE = "$profileDir\.claude\malibu-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'malibu-modelmap.json') }
  20188 = @{ UPSTREAM = 'https://talosapi.com'; KEY_FILE = "$profileDir\.claude\talos-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'talos-modelmap.json') }
  20193 = @{ UPSTREAM = 'https://uncensoredlabs.dev'; KEY_FILE = "$profileDir\.claude\uncensoredlabs-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'uncensoredlabs-modelmap.json') }
  20186 = @{ UPSTREAM = 'https://api.xingchiapi.com'; KEY_FILE = "$profileDir\.claude\xingchi-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'xingchi-modelmap.json') }
  20184 = @{ UPSTREAM = 'http://127.0.0.1:20185'; KEY_FILE = "$profileDir\.claude\freegg-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'freegg-modelmap.json'); SESSIONS_FILE = (Join-Path $dir 'freegg-sessions.json');
             LOCAL_EXACT_ADAPTER = '1'; CUSTOM_PROVIDER_ID = 'freegg'; CUSTOM_PROVIDER_NAME = 'FreeGG';
             GPT_PROXY_FORCE = '0'; HAIKU_GPT_PROXY = 'http://127.0.0.1:20185'; MAX_HEDGES = '0' }
  20190 = @{ UPSTREAM = 'https://api.apinex.bond'; KEY_FILE = "$profileDir\.claude\apinex-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'apinex-modelmap.json') }
  # KVOTUM: keepalive goes through the Anthropic-to-OpenAI converter on :20183
  # (the platform rejects /v1/messages for EVERY model, measured 2026-10-30).
  # The converter is spawned below if :20183 is not listening yet.
  20182 = @{ UPSTREAM = 'http://127.0.0.1:20183'; KEY_FILE = "$profileDir\.claude\kvotum-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'kvotum-modelmap.json') }
  20181 = @{ UPSTREAM = 'https://api.threerouter.com'; KEY_FILE = "$profileDir\.claude\threerouter-active-key.txt";
             SESSIONS_FILE = (Join-Path $dir 'threerouter-sessions.json');
             MODELMAP_FILE = (Join-Path $dir 'threerouter-modelmap.json') }
  20189 = @{ UPSTREAM = 'https://api.eide.pro'; KEY_FILE = "$profileDir\.secrets\premier-active-key.txt";
             SESSIONS_FILE = "$profileDir\.secrets\premier-sessions.json";
             MODELMAP_FILE = (Join-Path $dir 'premier-modelmap.json') }
  20180 = @{ UPSTREAM = 'https://api.vani.ai'; KEY_FILE = "$profileDir\.claude\vani-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'vani-modelmap.json') }
  20177 = @{ UPSTREAM = 'https://api-ru.dacall.ai'; KEY_FILE = "$profileDir\.claude\dacall-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'dacall-modelmap.json') }
  20176 = @{ UPSTREAM = 'https://api.artbloom.tech'; KEY_FILE = "$profileDir\.claude\artbloom-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'artbloom-modelmap.json') }
  20175 = @{ UPSTREAM = 'https://fxqidian.de5.net'; KEY_FILE = "$profileDir\.claude\fxqidian-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'fxqidian-modelmap.json') }
  20174 = @{ UPSTREAM = 'https://lsapi.cloud'; KEY_FILE = "$profileDir\.claude\lsapi-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'lsapi-modelmap.json') }
  20173 = @{ UPSTREAM = 'https://apichat.budsin.dev'; KEY_FILE = "$profileDir\.claude\budsin-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'budsin-modelmap.json') }
  # Nova (2026-09-17): panel Orbelis, New API. Bare root here too - keepalive appends
  # /v1/messages itself; nova.vcrauo.com/v1 would send /v1/v1/messages and answer 404.
  20172 = @{ UPSTREAM = 'https://nova.vcrauo.com'; KEY_FILE = "$profileDir\.claude\nova-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'nova-modelmap.json') }
  20168 = @{ UPSTREAM = 'https://www.getunikey.ai'; KEY_FILE = "$profileDir\.claude\getunikey-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'getunikey-modelmap.json') }
  20170 = @{ UPSTREAM = 'https://odysseyapi.tech'; KEY_FILE = "$profileDir\.claude\odyssey-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'odyssey-modelmap.json') }
  20169 = @{ UPSTREAM = 'https://chat.b.ai'; KEY_FILE = "$profileDir\.claude\bai-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'bai-modelmap.json') }
  # HCNsec (New API): bare root here too - keepalive appends /v1/messages itself. The
  # /v1 base URL (HN_BASE_URL in transparent-proxy.js) is for model listing only;
  # putting it here would send /v1/v1/messages and the gateway answers 404.
  20162 = @{ UPSTREAM = 'https://api.hcnsec.cn'; KEY_FILE = "$profileDir\.claude\hcnsec-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'hcnsec-modelmap.json') }
  20163 = @{ UPSTREAM = 'https://emtf.aipm9527.xyz'; KEY_FILE = "$profileDir.claude\aipm-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'aipm-modelmap.json') }
  # WisdomSatan (New API v0.11.5): bare root, same as every New API entry above.
  # The panel advertises a second domain in /api/status (server_address =
  # api.hczhw.com) - do NOT use it, it answers 403 from here (measured 2026-09-10).
  20164 = @{ UPSTREAM = 'https://api.wisdomsatan.club'; KEY_FILE = "$profileDir\.claude\wisdomsatan-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'wisdomsatan-modelmap.json') }
  20165 = @{ UPSTREAM = 'https://www.aikeysapi.com'; KEY_FILE = "$profileDir\.claude\aikeysapi-active-key.txt";
             MODELMAP_FILE = (Join-Path $dir 'aikeysapi-modelmap.json') }
}
if (-not $perPort.ContainsKey($Port)) {
  Write-Error "Unknown port $Port (known: 20133 / 20155 / 20156 / 20157 / 20158 / 20159 / 20160 / 20161 / 20162 / 20163 / 20164 / 20165 / 20168 / 20169 / 20170 / 20172)"; exit 1
}

# Kill the current listener
Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
  ForEach-Object { try { Stop-Process -Id $_.OwningProcess -Force -ErrorAction Stop } catch {} }
Start-Sleep -Milliseconds 800

foreach ($kv in $common.GetEnumerator())         { Set-Item "env:$($kv.Key)" $kv.Value }
$env:PORT = "$Port"
$env:LOG_FILE = Join-Path $dir "keepalive-$Port.log"

# Registered provider rate balancing is a persisted user choice, not transient env.
# Missing, malformed, or non-boolean config is OFF - same fail-closed rule as dashboard.
$rateRegistry = Join-Path $dir 'rate-balance-providers.json'
try {
  $registryText = Get-Content -LiteralPath $rateRegistry -Raw -ErrorAction Stop
  # PowerShell 7 enumerates a singleton JSON array into its object. Validate the root first.
  if (-not $registryText.TrimStart().StartsWith('{')) { throw 'rate registry must be a JSON object' }
  $registry = $registryText | ConvertFrom-Json -ErrorAction Stop
  if (-not ($registry -is [System.Array]) -and $registry -is [pscustomobject]) {
    $entry = $registry.PSObject.Properties.Value | Where-Object { $_.port -eq $Port } | Select-Object -First 1
    if ($entry -and $entry.pfx -and $entry.name) {
      $providerProperty = $registry.PSObject.Properties | Where-Object { $_.Value -eq $entry } | Select-Object -First 1
      $providerId = $providerProperty.Name
      $perPort[$Port].CUSTOM_PROVIDER_ID = $providerId
      $perPort[$Port].CUSTOM_PROVIDER_NAME = [string]$entry.name
      if ([string]$entry.sessionsFile -match '^\$ROUTING/([A-Za-z0-9_-]+-sessions\.json)$') {
        $perPort[$Port].SESSIONS_FILE = Join-Path $dir $Matches[1]
      } elseif ([string]$entry.sessionsFile -match '^\$PROF/([.A-Za-z0-9_/-]+-sessions\.json)$' -and $Matches[1] -notmatch '(^|/)\.\.(/|$)') {
        $perPort[$Port].SESSIONS_FILE = Join-Path $profileDir $Matches[1]
      } else {
        throw 'rate registry sessionsFile must be a safe $ROUTING or $PROF sessions path'
      }
      $env:RATE_BALANCE = '0'
      $env:RATE_BALANCE_SCOPE = 'off'
      $rateName = if ($providerId -eq 'freegg') { 'freegg-rate-policy.json' } else { "$providerId-rate-policy.json" }
      $rateCfg = Join-Path $profileDir ".claude\$rateName"
      try {
        $rateText = Get-Content -LiteralPath $rateCfg -Raw -ErrorAction Stop
        if (-not $rateText.TrimStart().StartsWith('{')) { throw 'rate policy must be a JSON object' }
        $rate = $rateText | ConvertFrom-Json -ErrorAction Stop
        if (-not ($rate -is [System.Array]) -and $rate -is [pscustomobject] -and $rate.enabled -is [bool] -and $rate.enabled) {
          $env:RATE_BALANCE = '1'
          $env:RATE_BALANCE_SCOPE = 'account'
        }
      } catch {}
      if ($providerId -eq 'freegg') {
        $env:FREEGG_RATE_BALANCE = $env:RATE_BALANCE
        $env:FREEGG_RATE_SCOPE = $env:RATE_BALANCE_SCOPE
      }
    }
  }
} catch {}

# Apply the final per-port map only after the optional rate registry enriched it.
foreach ($kv in $perPort[$Port].GetEnumerator()) { Set-Item "env:$($kv.Key)" $kv.Value }

# KVOTUM (:20182): make sure the Anthropic-to-OpenAI converter on :20183 is up before
# starting the keepalive. Same job kvConverterSpawn does from the dashboard path.
if ($Port -eq 20182 -and -not (Get-NetTCPConnection -LocalPort 20183 -State Listen -ErrorAction SilentlyContinue)) {
  $kvCfg = Join-Path $profileDir '.claude\kvotum-openai-proxy.json'
  @{ port = 20183; upstream = 'https://myapi.buzz/v1'; keyFile = "$profileDir\.claude\kvotum-active-key.txt"; modelMap = @{}; providerName = 'KVOTUM' } |
    ConvertTo-Json | Set-Content -Path $kvCfg -Encoding UTF8
  Start-Process -FilePath $node -ArgumentList "`"$(Join-Path $dir 'custom-openai-proxy.js')`"", "`"$kvCfg`"" -WorkingDirectory $dir -WindowStyle Hidden
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 250
    if (Get-NetTCPConnection -LocalPort 20183 -State Listen -ErrorAction SilentlyContinue) { break }
  }
}

if ($Port -eq 20204 -and -not (Get-NetTCPConnection -LocalPort 20205 -State Listen -ErrorAction SilentlyContinue)) {
  $opCfg = Join-Path $profileDir '.claude\openpool-openai-proxy.json'
  @{ port = 20205; upstream = 'https://openpool.top/v1'; keyFile = "$profileDir\.claude\openpool-active-key.txt"; modelMap = @{}; providerId = 'openpool'; providerName = 'OpenPool'; localHopSecretPath = "$profileDir\.secrets\abuse-hub-local-hop.key" } |
    ConvertTo-Json | Set-Content -Path $opCfg -Encoding UTF8
  Start-Process -FilePath $node -ArgumentList "`"$(Join-Path $dir 'custom-openai-proxy.js')`"", "`"$opCfg`"" -WorkingDirectory $dir -WindowStyle Hidden
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 250
    if (Get-NetTCPConnection -LocalPort 20205 -State Listen -ErrorAction SilentlyContinue) { break }
  }
}

if ($Port -eq 20184) {
  if (-not (Get-NetTCPConnection -LocalPort 20185 -State Listen -ErrorAction SilentlyContinue)) {
    Start-Process -FilePath $node -ArgumentList "`"$(Join-Path $dir 'freegg-proxy.js')`"" -WorkingDirectory $dir -WindowStyle Hidden
  }
  $ready = $false
  for ($i = 0; $i -lt 40; $i++) {
    try { $r = Invoke-RestMethod 'http://127.0.0.1:20185/health' -TimeoutSec 1; if ($r.ok -and $r.provider -eq 'freegg') { $ready = $true; break } } catch {}
    Start-Sleep -Milliseconds 250
  }
  if (-not $ready) { Write-Error 'FreeGG converter is not ready on :20185'; exit 1 }
}

Start-Process -FilePath $node -ArgumentList "`"$script`"" -WorkingDirectory $dir -WindowStyle Hidden -RedirectStandardOutput (Join-Path $dir "keepalive-$Port.out.log") -RedirectStandardError (Join-Path $dir "keepalive-$Port.err.log")

# Verify the instance is really up (10s max)
for ($i = 0; $i -lt 40; $i++) {
  Start-Sleep -Milliseconds 250
  try {
    $r = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/__keepalive/api/status" -TimeoutSec 1 -ErrorAction Stop
    if ($r.ok) { Write-Host "keepalive :$Port is up (upstream $($r.upstream))"; exit 0 }
  } catch {}
}
Write-Error "keepalive :$Port did not answer in 10s - see keepalive-$Port.err.log"
exit 1
