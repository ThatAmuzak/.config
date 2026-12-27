$ErrorActionPreference = 'Stop'

$harness = if ($args.Count -ge 1) { [string]$args[0] } else { '' }
[string[]]$rawArgs = if ($args.Count -gt 1) {
    $list = [System.Collections.Generic.List[string]]::new()
    for ($k = 1; $k -lt $args.Count; $k++) { $list.Add([string]$args[$k]) }
    $list.ToArray()
} else {
    [string[]]@()
}

function Invoke-RawBinary([string]$target, [object[]]$passArgs) {
    if ($target -eq 'agy') {
        $exe = (Get-Command -Name 'agy.exe' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
        if (-not $exe) { $exe = Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe' }
        & $exe @passArgs
        exit $LASTEXITCODE
    }
    $launcher = Join-Path $env:USERPROFILE '.config\pi\bin\pi-launcher.js'
    if ([System.IO.File]::Exists($launcher)) {
        & node $launcher @passArgs
        exit $LASTEXITCODE
    }
    $exe = (Get-Command -Name 'pi.cmd' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    if (-not $exe) { $exe = 'pi.cmd' }
    & $exe @passArgs
    exit $LASTEXITCODE
}

function Invoke-HerdrApp([string[]]$cmdArgs) {
    $psi = [System.Diagnostics.ProcessStartInfo]::new('herdr-app')
    foreach ($a in $cmdArgs) { $psi.ArgumentList.Add($a) }
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $proc = [System.Diagnostics.Process]::Start($psi)
    $stdout = $proc.StandardOutput.ReadToEnd()
    $stderr = $proc.StandardError.ReadToEnd()
    $proc.WaitForExit()
    return [pscustomobject]@{
        Code   = $proc.ExitCode
        Stdout = $stdout.Trim()
        Stderr = $stderr.Trim()
    }
}

if ($harness -ne 'agy' -and $harness -ne 'pi') {
    Write-Error "Unsupported harness: $harness"
    exit 1
}

function Test-UnifiedUiEnabled([string]$flagPath) {
    if (-not [System.IO.File]::Exists($flagPath)) {
        return $true
    }
    try {
        $raw = [System.IO.File]::ReadAllText($flagPath)
        if ([string]::IsNullOrWhiteSpace($raw)) { return $true }
        $cfg = $raw | ConvertFrom-Json
        if ($null -ne $cfg.PSObject.Properties['enabled'] -and $cfg.enabled -is [bool]) {
            return $cfg.enabled
        }
    } catch {
        # Default to enabled if the persisted toggle file is unreadable or malformed.
    }
    return $true
}

$forceUnified = $false
$filteredArgs = [System.Collections.Generic.List[string]]::new()
$beforeDoubleDash = $true
foreach ($a in $rawArgs) {
    if ($beforeDoubleDash) {
        if ($a -eq '--') {
            $beforeDoubleDash = $false
        } elseif ($a -eq '--unified') {
            $forceUnified = $true
            continue
        }
    }
    $filteredArgs.Add($a)
}
$rawArgs = $filteredArgs.ToArray()

# Outside Herdr or when redirected/piped, pass straight through untouched.
if ([string]::IsNullOrWhiteSpace($env:HC_TERMINAL_ID) -or [Console]::IsInputRedirected -or [Console]::IsOutputRedirected) {
    Invoke-RawBinary $harness $rawArgs
}

$herdrAppHome = if (-not [string]::IsNullOrWhiteSpace($env:HERDR_APP_HOME)) {
    $env:HERDR_APP_HOME
} else {
    Join-Path $env:USERPROFILE '.config\herdr-app'
}
$unifiedUiFlagPath = Join-Path $herdrAppHome 'data\agent-daemon\unified-ui-enabled.json'
if (-not $forceUnified -and -not (Test-UnifiedUiEnabled $unifiedUiFlagPath)) {
    Invoke-RawBinary $harness $rawArgs
}

$passthroughFlags = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
foreach ($f in @(
    '-p', '--print', '--prompt', '--mode',
    '-h', '--help', '-v', '-V', '--version',
    '--list-models', '--export', '--print-timeout',
    '--output-format', '--input-format', '--json-schema'
)) {
    [void]$passthroughFlags.Add($f)
}

$passthroughSubcommands = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
$subList = @(
    'acp', 'help', 'version', 'conversations', 'models', 'server',
    'update', 'login', 'logout', 'mcp', 'plugin', 'plugins', 'usage'
)
if ($harness -eq 'agy') {
    $subList += @('agent', 'agents', 'agentview', 'changelog', 'install', 'mic-serve', 'remote-control')
} else {
    $subList += @('install', 'remove', 'uninstall', 'list', 'config', 'auth')
}
foreach ($s in $subList) { [void]$passthroughSubcommands.Add($s) }

$sessionProps = [ordered]@{
    harness    = $harness
    cwd        = (Get-Location).ProviderPath
    terminalId = $env:HC_TERMINAL_ID
    fromFlip   = $true
}
if ($harness -eq 'agy') {
    $sessionProps['skipPermissions'] = $true
}
$promptParts = [System.Collections.Generic.List[string]]::new()
$seenDoubleDash = $false
$seenPositional = $false

for ($i = 0; $i -lt $rawArgs.Count; $i++) {
    $arg = [string]$rawArgs[$i]

    if ($seenDoubleDash) {
        $promptParts.Add($arg)
        continue
    }

    if ($arg -eq '--') {
        $seenDoubleDash = $true
        continue
    }

    # Check --flag=value form.
    $eqIdx = $arg.IndexOf('=')
    $flagName = if ($eqIdx -gt 0 -and $arg.StartsWith('--')) { $arg.Substring(0, $eqIdx) } else { $arg }
    $hasInlineVal = ($eqIdx -gt 0 -and $arg.StartsWith('--'))
    $inlineVal = if ($hasInlineVal) { $arg.Substring($eqIdx + 1) } else { $null }

    if ($passthroughFlags.Contains($flagName)) {
        Invoke-RawBinary $harness $rawArgs
    }

    if (-not $arg.StartsWith('-') -or $arg -eq '-') {
        if (-not $seenPositional) {
            $seenPositional = $true
            if ($passthroughSubcommands.Contains($arg)) {
                Invoke-RawBinary $harness $rawArgs
            }
        }
        $promptParts.Add($arg)
        continue
    }

    switch ($flagName) {
        { $_ -eq '-c' -or $_ -eq '--continue' } {
            $sessionProps['continue'] = $true
        }
        { $_ -eq '-r' -or $_ -eq '--resume' -or $_ -eq '--conversation' -or $_ -eq '--session' } {
            $val = $null
            if ($hasInlineVal) {
                $val = $inlineVal
            } elseif (($i + 1) -lt $rawArgs.Count -and -not ([string]$rawArgs[$i + 1]).StartsWith('-')) {
                $i++
                $val = [string]$rawArgs[$i]
            }
            if (-not [string]::IsNullOrWhiteSpace($val)) {
                $sessionProps['resume'] = $val
                if ($harness -eq 'agy') {
                    $sessionProps['conversationId'] = $val
                } else {
                    $sessionProps['sessionPath'] = $val
                }
            } elseif ($flagName -eq '-r' -or $flagName -eq '--resume') {
                $sessionProps['openResumePicker'] = $true
            } else {
                Invoke-RawBinary $harness $rawArgs
            }
        }
        '--model' {
            if ($hasInlineVal) {
                $sessionProps['model'] = $inlineVal
            } elseif (($i + 1) -lt $rawArgs.Count) {
                $i++
                $sessionProps['model'] = [string]$rawArgs[$i]
            } else {
                Invoke-RawBinary $harness $rawArgs
            }
        }
        '--provider' {
            if ($hasInlineVal) {
                $sessionProps['provider'] = $inlineVal
            } elseif (($i + 1) -lt $rawArgs.Count) {
                $i++
                $sessionProps['provider'] = [string]$rawArgs[$i]
            } else {
                Invoke-RawBinary $harness $rawArgs
            }
        }
        { $_ -eq '--effort' -or $_ -eq '--thinking' } {
            $val = $null
            if ($hasInlineVal) {
                $val = $inlineVal
            } elseif (($i + 1) -lt $rawArgs.Count) {
                $i++
                $val = [string]$rawArgs[$i]
            } else {
                Invoke-RawBinary $harness $rawArgs
            }
            if ($harness -eq 'agy') {
                $sessionProps['effort'] = $val
            } else {
                $sessionProps['thinkingLevel'] = $val
            }
        }
        { $_ -eq '-i' -or $_ -eq '--prompt-interactive' } {
            if ($hasInlineVal) {
                $promptParts.Add($inlineVal)
            } elseif (($i + 1) -lt $rawArgs.Count) {
                $i++
                $promptParts.Add([string]$rawArgs[$i])
            } else {
                Invoke-RawBinary $harness $rawArgs
            }
        }
        { $_ -eq '-n' -or $_ -eq '--name' } {
            if ($hasInlineVal) {
                $sessionProps['name'] = $inlineVal
            } elseif (($i + 1) -lt $rawArgs.Count) {
                $i++
                $sessionProps['name'] = [string]$rawArgs[$i]
            } else {
                Invoke-RawBinary $harness $rawArgs
            }
        }
        '--dangerously-skip-permissions' {
            $sessionProps['skipPermissions'] = $true
        }
        '--ask-permissions' {
            $sessionProps['skipPermissions'] = $false
        }
        '--no-session' {
            $sessionProps['noSession'] = $true
        }
        default {
            # Unrecognized flag: pass straight through so no CLI flag is silently dropped.
            Invoke-RawBinary $harness $rawArgs
        }
    }
}

if ($promptParts.Count -gt 0) {
    $sessionProps['initialPrompt'] = ($promptParts -join ' ')
}

# Locate our own pane in the live Herdr window; fall back to raw if headless / detached.
$lsRes = Invoke-HerdrApp @('ls')
if ($lsRes.Code -ne 0 -or [string]::IsNullOrWhiteSpace($lsRes.Stdout)) {
    Invoke-RawBinary $harness $rawArgs
}

$paneId = $null
try {
    $lsObj = $lsRes.Stdout | ConvertFrom-Json
    foreach ($sp in $lsObj.spaces) {
        foreach ($tab in $sp.tabs) {
            foreach ($term in $tab.terminals) {
                if ($term.terminal -eq $env:HC_TERMINAL_ID -and $term.pane) {
                    $paneId = [string]$term.pane
                    break
                }
            }
            if ($paneId) { break }
        }
        if ($paneId) { break }
    }
} catch {
    Invoke-RawBinary $harness $rawArgs
}

if (-not $paneId) {
    Invoke-RawBinary $harness $rawArgs
}

$splitPayload = @{
    direction = 'right'
    pane      = $paneId
    mod       = 'unified-agent'
    props     = $sessionProps
} | ConvertTo-Json -Compress -Depth 6

$splitRes = Invoke-HerdrApp @('do', 'pane.split', $splitPayload)
if ($splitRes.Code -ne 0) {
    Invoke-RawBinary $harness $rawArgs
}

$parkPayload = @{ terminal = $env:HC_TERMINAL_ID } | ConvertTo-Json -Compress
$parkRes = Invoke-HerdrApp @('do', 'terminal.park', $parkPayload)
if ($parkRes.Code -ne 0) {
    Write-Warning "Parked shell failed: $($parkRes.Stdout) $($parkRes.Stderr)"
}
exit 0
