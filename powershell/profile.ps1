$pwshCacheDir = Join-Path $env:USERPROFILE '.cache\pwsh'

function Get-CachedInitFile {
    param(
        [string]$Name,
        [string]$ExePath,
        [string[]]$InitArgs
    )
    $cacheFile = Join-Path $pwshCacheDir "$Name.ps1"
    if (-not [System.IO.File]::Exists($ExePath)) {
        $cmd = Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $cmd) { return $null }
        $ExePath = $cmd.Source
    }
    $needsRegen = -not [System.IO.File]::Exists($cacheFile) -or
        ([System.IO.File]::GetLastWriteTimeUtc($ExePath) -gt [System.IO.File]::GetLastWriteTimeUtc($cacheFile))
    if ($needsRegen) {
        if (-not [System.IO.Directory]::Exists($pwshCacheDir)) {
            [System.IO.Directory]::CreateDirectory($pwshCacheDir) | Out-Null
        }
        & $ExePath @InitArgs | Set-Content -LiteralPath $cacheFile -Encoding utf8
    }
    return $cacheFile
}

$env:STARSHIP_CONFIG = Join-Path $env:USERPROFILE '.config\starship\starship.toml'
if ($starshipInit = Get-CachedInitFile -Name 'starship' -ExePath "$env:USERPROFILE\scoop\apps\starship\current\starship.exe" -InitArgs @('init', 'powershell', '--print-full-init')) {
    . $starshipInit
}

# Ctrl+D exits the shell (like bash: only when the current line is empty)
Set-PSReadLineKeyHandler -Chord Ctrl+d -Function DeleteCharOrExit

# Predictive IntelliSense: dropdown of the most recent matching commands while typing
try {
    Set-PSReadLineOption -PredictionSource HistoryAndPlugin -PredictionViewStyle ListView -ErrorAction Stop
    Set-PSReadLineOption -HistoryNoDuplicates -MaximumHistoryCount 10000 -ErrorAction Stop
    Set-PSReadLineOption -HistorySaveStyle SaveIncrementally -ErrorAction Stop
} catch {
    # skipped: console is redirected / doesn't support virtual terminal processing
}
# F2 toggles between the dropdown (ListView) and inline ghost suggestion
# Up/Down arrows navigate the dropdown when it's visible

# Fast file listings with Nerd Font icons (replaces slow Terminal-Icons import)
# Drops --git from ls to avoid repo-wide scans on every listing; keeps --git on ll
# Keeps dir/Get-ChildItem intact for PowerShell object pipelines
$env:EZA_CONFIG_DIR = Join-Path $env:USERPROFILE '.config\eza'
$global:__eza_exe = Join-Path $env:USERPROFILE 'scoop\apps\eza\current\eza.exe'
if (-not [System.IO.File]::Exists($global:__eza_exe)) { $global:__eza_exe = 'eza' }
Remove-Item Alias:ls -Force -ErrorAction SilentlyContinue
function ls { & $global:__eza_exe -l --icons --group-directories-first @args }
function l  { & $global:__eza_exe --icons --group-directories-first @args }
function ll { & $global:__eza_exe -l --icons --git --group-directories-first @args }
function la { & $global:__eza_exe -la --icons --group-directories-first @args }
function lt { & $global:__eza_exe --tree --level=2 --icons --group-directories-first @args }

function lg { lazygit @args }

if ($zoxideInit = Get-CachedInitFile -Name 'zoxide' -ExePath "$env:USERPROFILE\scoop\apps\zoxide\current\zoxide.exe" -InitArgs @('init', 'powershell')) {
    . $zoxideInit
    # Run zoxide add detached so directory changes don't block the prompt
    $global:__zoxide_exe = Join-Path $env:USERPROFILE 'scoop\apps\zoxide\current\zoxide.exe'
    if (-not [System.IO.File]::Exists($global:__zoxide_exe)) {
        $global:__zoxide_exe = (Get-Command zoxide -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    }
    if ($global:__zoxide_exe) {
        function global:__zoxide_hook {
            $result = __zoxide_pwd
            if ($result -ne $global:__zoxide_oldpwd) {
                if ($null -ne $result) {
                    $psi = [System.Diagnostics.ProcessStartInfo]::new($global:__zoxide_exe)
                    $psi.ArgumentList.Add('add')
                    $psi.ArgumentList.Add('--')
                    $psi.ArgumentList.Add($result)
                    $psi.UseShellExecute = $false
                    $psi.CreateNoWindow = $true
                    $null = [System.Diagnostics.Process]::Start($psi).Dispose()
                }
                $global:__zoxide_oldpwd = $result
            }
        }
    }
}

$global:__herdr_flip_shim = Join-Path $env:USERPROFILE '.config\herdr-app\agent-daemon\flip-launch.ps1'
function agy-raw {
    $exe = (Get-Command -Name 'agy.exe' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    if (-not $exe) { $exe = Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe' }
    & $exe @args
}
function pi-raw {
    $launcher = Join-Path $env:USERPROFILE '.config\pi\bin\pi-launcher.js'
    if ([System.IO.File]::Exists($launcher)) {
        & node $launcher @args
    } else {
        $exe = (Get-Command -Name 'pi.cmd' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
        if (-not $exe) { $exe = 'pi.cmd' }
        & $exe @args
    }
}
function opencode-raw {
    $exe = (Get-Command -Name 'opencode.exe' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    if (-not $exe) {
        $cmd = (Get-Command -Name 'opencode.cmd' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
        if ($cmd) {
            $siblingExe = Join-Path (Split-Path -Parent $cmd) 'node_modules\@opencode\cli\bin\opencode.exe'
            if ([System.IO.File]::Exists($siblingExe)) {
                $exe = $siblingExe
            } else {
                $exe = $cmd
            }
        }
    }
    if (-not $exe) { $exe = 'opencode.cmd' }
    & $exe @args
}
function codex-raw {
    $exe = (Get-Command -Name 'codex.exe' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    if (-not $exe) { $exe = Join-Path $env:USERPROFILE '.codex\packages\standalone\current\bin\codex.exe' }
    & $exe @args
}
function claude-raw {
    $exe = (Get-Command -Name 'claude.exe' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    if (-not $exe) { $exe = Join-Path $env:USERPROFILE '.local\bin\claude.exe' }
    & $exe @args
}
function agy      { & $global:__herdr_flip_shim 'agy' @args }
function pi       { & $global:__herdr_flip_shim 'pi' @args }
function opencode { & $global:__herdr_flip_shim 'opencode' @args }
function codex    { & $global:__herdr_flip_shim 'codex' @args }
function claude   { & $global:__herdr_flip_shim 'claude' @args }
