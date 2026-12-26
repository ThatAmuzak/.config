param(
  [string]$DataDir,
  [string]$ModelDir
)

$ErrorActionPreference = "Stop"

$venvDir = Join-Path $env:USERPROFILE ".config\herdr-app\data\voice-stt-venv\Scripts"
$pythonw = Join-Path $venvDir "pythonw.exe"
if (!(Test-Path $pythonw)) {
  $pythonw = Join-Path $venvDir "python.exe"
}
$daemonPy = Join-Path $env:USERPROFILE ".config\herdr-app\mods\voice-stt\daemon.py"

$argList = @(
  "`"$daemonPy`"",
  "--data-dir", "`"$DataDir`"",
  "--model-dir", "`"$ModelDir`""
)

Start-Process -FilePath $pythonw -ArgumentList $argList -WindowStyle Hidden
