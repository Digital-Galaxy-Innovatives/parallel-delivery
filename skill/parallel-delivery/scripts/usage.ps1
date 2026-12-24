# Report local agent usage and active limit hits. Reads delivery.yml and local records only.
#Requires -Version 7
[CmdletBinding()]
param([string]$Agent = '', [switch]$Preflight)
$ErrorActionPreference = 'Stop'

if ($Agent.StartsWith('-')) {
  [Console]::Error.WriteLine('usage: --agent requires a value')
  exit 1
}

function Get-Setting([string]$Key) {
  foreach ($line in $config) {
    if ($line -cmatch "^$($Key):\s*(.*)$") {
      $value = ($Matches[1] -replace '\s+#.*$', '').Trim()
      if (-not $value.StartsWith('#')) { return $value }
      return ''
    }
  }
}

# Names each line that has one of these keys in other letter case or with a space before the colon. A setting is read as
# "key:" exactly, so such a line would be passed over without a word. The same in every script and its twin.
function Get-Misspelt([string[]]$Keys) {
  $right = @{}; foreach ($k in $Keys) { $right[$k] = $k }
  $n = 0
  foreach ($line in $config) {
    $n++
    if ($line -cnotmatch '^([A-Za-z0-9_.-]+)[ \t]*:') { continue }
    $key = $line.Substring(0, $line.IndexOf(':')); $want = $right[$Matches[1]]
    if ($want -and $key -cne $want) { "delivery.yml line ${n}: '${key}:' is not read. Write '${want}:', in this letter case and with no space before the colon." }
  }
}

function Read-Json([string]$Text) {
  try { ConvertFrom-Json -InputObject $Text -AsHashtable -NoEnumerate -ErrorAction Stop }
  catch { $null }
}

function Get-Epoch($Value) {
  if ($Value -is [long] -or $Value -is [int] -or ($Value -is [string] -and $Value -cmatch '^[0-9]{1,12}$')) {
    $Value = [long]$Value
    if ($Value -ge 0 -and $Value -le 253402300799) { return [long]$Value }
  } elseif ($Value -is [datetime]) {
    return ([datetimeoffset]$Value).ToUnixTimeSeconds()
  } elseif ($Value -is [string] -and $Value -cmatch '^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$') {
    $valueTime = [datetimeoffset]::MinValue
    if ([datetimeoffset]::TryParse($Value, $culture, [Globalization.DateTimeStyles]::None, [ref]$valueTime)) {
      return $valueTime.ToUnixTimeSeconds()
    }
  }
}

function Get-RecentFiles([string]$Folder, [long]$Back = $week) {
  Get-ChildItem -LiteralPath $Folder -Filter '*.jsonl' -File -Recurse -Force -ErrorAction SilentlyContinue |
    Where-Object {
      $modified = ([datetimeoffset]$_.LastWriteTimeUtc).ToUnixTimeSeconds()
      $modified -ge ($now - $Back) -and $modified -le $now
    } |
    Sort-Object @{ Expression = { $_.LastWriteTimeUtc }; Descending = $true }, FullName
}

function Get-Window($Entry, [string]$Field, $At, [int]$Length) {
  $used = $Entry.$Field
  if ($null -eq $At -or $At -gt $now -or ($used -isnot [ValueType]) -or $used -is [bool] -or $used -lt 0 -or -not [double]::IsFinite($used)) {
    return @{ Used = $null; Reset = $null }
  }
  $reset = Get-Epoch $Entry.resets_at
  if ($null -ne $reset) {
    if ($At -lt ($reset - $Length)) { return @{ Used = $null; Reset = $null } }
    if ($reset -le $now) { return @{ Used = 0; Reset = $null } }
  } elseif (($now - $At) -ge $Length) {
    return @{ Used = $null; Reset = $null }
  }
  return @{ Used = $used; Reset = $reset }
}

function Format-Epoch([long]$Epoch) {
  [datetimeoffset]::FromUnixTimeSeconds($Epoch).ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", $culture)
}

function Format-Window([string]$Label, $Window) {
  if ($null -eq $Window.Used) { return "$Label unknown" }
  $line = "$Label $($Window.Used.ToString('G15', $culture).ToLowerInvariant())%"
  if ($null -ne $Window.Reset) { $line += " (resets $(Format-Epoch $Window.Reset))" }
  return $line
}

function Format-Age([long]$At) {
  $age = $now - $At
  if ($age -ge $day) { return "$([math]::Floor($age / $day))d" }
  if ($age -ge $hour) { return "$([math]::Floor($age / $hour))h" }
  if ($age -ge 60) { return "$([math]::Floor($age / 60))m" }
  return "$($age)s"
}

function Get-HitReset([string]$Text, [long]$At, [int]$Length) {
  $fallback = $At + $Length
  if ($Text -notmatch '\b(?:resets(?: at)?|try again at)\s+(?:(?<month>[a-z]{3})\s+(?<day>\d{1,2}),?\s+)?(?<clock>\d{1,2}(?::\d\d)?\s*[ap]m)(?:\s*\((?<zone>[^)]+)\))?\s*[.!]?\s*$') {
    return $fallback
  }
  $dayText = $Matches['day']
  $monthText = $Matches['month']
  $clock = $Matches['clock'] -replace '\s+', ''
  $time = [datetime]::MinValue
  if (-not [datetime]::TryParseExact($clock, [string[]]@('h:mmtt', 'htt'), $culture, [Globalization.DateTimeStyles]::None, [ref]$time)) {
    return $fallback
  }
  $local = [datetimeoffset]::FromUnixTimeSeconds($At).ToOffset($localOffset)
  $date = $local.Date
  if ($monthText) {
    $year = $local.Year
    if ($local.Month -eq 12 -and $monthText -ieq 'Jan') { ++$year }
    $parsed = [datetime]::MinValue
    if (-not [datetime]::TryParseExact("$year $monthText $dayText", 'yyyy MMM d', $culture, [Globalization.DateTimeStyles]::None, [ref]$parsed)) {
      return $fallback
    }
    $date = $parsed
  }
  $target = [datetimeoffset]::new($date.Add($time.TimeOfDay), $localOffset)
  if (-not $monthText -and $target.ToUnixTimeSeconds() -le $At) {
    $target = $target.AddDays(1)
  }
  $reset = $target.ToUnixTimeSeconds()
  return $reset
}

function Save-Hit([string]$Scope, [long]$At, [long]$Reset, [string]$Type) {
  if ($Reset -gt $now -and ($null -eq $hits[$Scope] -or $Reset -gt $hits[$Scope].Reset)) {
    $hits[$Scope] = @{ Reset = $Reset; At = $At; Type = $Type }
  }
}

function Read-Transcript($File, [string]$Tool) {
  try {
    foreach ($line in [IO.File]::ReadLines($File.FullName)) {
      if ($Tool -eq 'claude' -and -not ($line.Contains('"assistant"') -and $line.Contains('hit your', [StringComparison]::OrdinalIgnoreCase))) { continue }
      if ($Tool -eq 'codex' -and -not $line.Contains('"error"') -and
        ($codexReading.Found -or -not $line.Contains('"rate_limits"'))) { continue }
      $record = Read-Json $line
      if ($record -isnot [System.Collections.IDictionary]) { continue }
      if ($Tool -eq 'codex') {
        $payload = $record.payload
        $limits = $payload.rate_limits ?? $record.rate_limits
        if (-not $codexReading.Found -and $limits -is [System.Collections.IDictionary]) {
          $codexReading.InFile = $true
          $codexReading.At = Get-Epoch $record.timestamp
          $codexReading.Windows = $limits
        }
        if ($record.type -cne 'error' -and $payload.type -cne 'error') { continue }
        $errorInfo = $payload.codex_error_info
        $errorBody = $payload.error
        $errorText = [string]($payload.message ?? $errorBody.message ?? $record.message)
        $codes = @($payload.code, $errorBody.code, $errorInfo, $record.code)
        if (-not ($codes -match '^(usage_limit_(reached|exceeded)|rate_limit_(reached|exceeded))$') -and
          $errorText -notmatch "(?:you(?:'ve| have) hit your .*limit|usage[ _-]limit|rate[ _-]limit|too many requests|\b429\b)") { continue }
        $at = Get-Epoch $record.timestamp
        if ($null -eq $at -or $at -gt $now) { continue }
        $reset = Get-Epoch ($payload.resets_at ?? $errorBody.resets_at ?? $record.resets_at)
        if ($null -eq $reset) { $reset = Get-HitReset $errorText $at $fiveHours }
        Save-Hit 'codex' $at $reset 'limit'
      } elseif ($record.type -ceq 'assistant') {
        $at = Get-Epoch $record.timestamp
        if ($null -eq $at -or $at -gt $now) { continue }
        foreach ($content in $record.message.content) {
          if ($content.type -cne 'text' -or $content.text -isnot [string] -or
            $content.text -notmatch "^\s*you(?:'ve|’ve| have) hit your (?:5-hour|session) limit\s*·") { continue }
          # Claude may add more after the time: "· out of usage credits".
          $resetText = ($content.text.Substring($Matches[0].Length) -split '·', 2)[0]
          Save-Hit 'claude' $at (Get-HitReset $resetText $at $fiveHours) 'limit'
        }
      }
    }
  } catch [IO.IOException] {
    # The agent may rotate a transcript while it is being read.
  } catch [UnauthorizedAccessException] {}
}

try {
  $root = git rev-parse --show-toplevel 2>$null
  if ($LASTEXITCODE -ne 0 -or -not $root) { throw 'Run from a project with delivery.yml.' }
  $config = Get-Content -LiteralPath (Join-Path $root 'delivery.yml') -ErrorAction Stop
} catch {
  [Console]::Error.WriteLine('usage: could not read delivery.yml from this project')
  exit 1
}
$wrong = Get-Misspelt 'usage_limit', 'agents'
if ($wrong) { [Console]::Error.WriteLine($wrong -join "`n"); exit 1 }
$culture = [Globalization.CultureInfo]::InvariantCulture
$hour = 3600; $day = 24 * $hour; $week = 7 * $day; $fiveHours = 5 * $hour
$now = [datetimeoffset]::UtcNow.ToUnixTimeSeconds()
if ($env:PARALLEL_DELIVERY_USAGE_NOW) {
  if ($env:PARALLEL_DELIVERY_USAGE_NOW -cnotmatch '^[0-9]{1,12}$' -or [long]$env:PARALLEL_DELIVERY_USAGE_NOW -gt 253402300799) {
    [Console]::Error.WriteLine('usage: expected Unix seconds in PARALLEL_DELIVERY_USAGE_NOW')
    exit 1
  }
  $now = [long]$env:PARALLEL_DELIVERY_USAGE_NOW
}
$limit = [string](Get-Setting 'usage_limit')
if ($limit -cnotmatch '^(?:[5-9][0-9]|100)$') { $limit = 90 }
$limit = [int]$limit
$agents = if ($Agent) { $Agent } else { Get-Setting 'agents' }
$agents = @($agents -csplit ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
$tools = @($agents | ForEach-Object { ($_ -csplit ':', 2)[0] })
$hits = [System.Collections.Hashtable]::new([StringComparer]::Ordinal)
$readings = @{}
$localOffset = [datetimeoffset]::Now.Offset
# Claude prints reset times in this computer's own zone, so the zone name in the text is not compared.

if ($tools -ccontains 'codex') {
  $codexHome = $env:PARALLEL_DELIVERY_CODEX_HOME
  if (-not $codexHome) { $codexHome = $env:CODEX_HOME }
  if (-not $codexHome) { $codexHome = Join-Path $HOME '.codex' }
  $codexReading = @{ Found = $false; InFile = $false; At = $null; Windows = @{} }
  # Still check recent files beyond the snapshot lookback for active limit hits.
  $count = 0
  foreach ($file in (Get-RecentFiles (Join-Path $codexHome 'sessions'))) {
    ++$count
    if ($count -gt 20 -and -not $codexReading.Found) { $codexReading.Found = $true }
    Read-Transcript $file 'codex'
    if ($codexReading.InFile) { $codexReading.Found = $true }
  }
  $windows = @{}
  foreach ($key in 'primary', 'secondary') {
    $window = $codexReading.Windows[$key]
    if ($window.window_minutes -is [ValueType] -and $window.window_minutes -isnot [bool] -and
      ($window.window_minutes -eq 300 -or $window.window_minutes -eq 10080)) {
      $windows[[int]$window.window_minutes] = $window
    }
  }
  $at = $codexReading.At
  $readings.codex = @{
    At = $at
    Short = Get-Window $windows[300] 'used_percent' $at $fiveHours
    Long = Get-Window $windows[10080] 'used_percent' $at $week
  }
}

if ($tools -ccontains 'claude') {
  $projects = $env:PARALLEL_DELIVERY_CLAUDE_PROJECTS
  if (-not $projects) { $projects = Join-Path $HOME '.claude/projects' }
  $snapshot = $env:PARALLEL_DELIVERY_CLAUDE_USAGE_FILE
  if (-not $snapshot) { $snapshot = Join-Path $HOME '.agent-usage/claude.json' }
  $data = $null
  $warning = ''
  if (-not (Test-Path -LiteralPath $snapshot -PathType Leaf)) { $warning = 'Claude usage file is missing' }
  else {
    try { $data = Read-Json (Get-Content -LiteralPath $snapshot -Raw) } catch {}
    $at = Get-Epoch $data.updated_at
    if ($null -eq $at -or $at -gt $now -or ($now - $at) -ge $fiveHours) { $warning = 'Claude usage file is stale or unreadable' }
  }
  $at = Get-Epoch $data.updated_at
  $readings.claude = @{
    At = $at
    Short = Get-Window $data.five_hour 'used_percentage' $at $fiveHours
    Long = Get-Window $data.seven_day 'used_percentage' $at $week
  }
  # Only transcripts that mention a limit hit are parsed: the rest can be gigabytes.
  foreach ($file in (Get-RecentFiles $projects $fiveHours)) {
    try {
      $hasHit = Select-String -LiteralPath $file.FullName -SimpleMatch -Pattern 'hit your' -List -Quiet -ErrorAction Stop
    } catch { continue }
    if ($hasHit) { Read-Transcript $file 'claude' }
  }
  if ($Preflight -and $warning) { "warning $warning" }
}

$scoped = @($hits.Keys | Where-Object { $_ -clike 'claude:*' -and $_ -cnotin $agents })
[array]::Sort($scoped, [StringComparer]::Ordinal)
foreach ($item in ($agents + $scoped)) {
  $tool = ($item -csplit ':', 2)[0]
  if ($tool -cnotin 'claude', 'codex') { "$item unknown"; continue }
  $reading = $readings[$tool]
  $hit = $hits[$item]
  if ($hits[$tool] -and ($null -eq $hit -or $hits[$tool].Reset -gt $hit.Reset)) { $hit = $hits[$tool] }
  $short = $reading.Short; $long = $reading.Long
  $status = 'unknown'
  if ($hit -or $short.Used -ge $limit -or $long.Used -ge $limit) { $status = 'over' }
  elseif ($null -ne $short.Used -and $null -ne $long.Used) { $status = 'ok' }
  $line = "$item $status  $(Format-Window '5h' $short)  $(Format-Window 'week' $long)"
  if ($hit) { $line += "  $($hit.Type) hit until $(Format-Epoch $hit.Reset)" }
  $at = $reading.At
  if ($hit -and ($null -eq $at -or $hit.At -gt $at)) { $at = $hit.At }
  if ($null -ne $at -and $at -le $now) { $line += "  as of $(Format-Age $at) ago" }
  $line
}
exit 0
